/**
 * Durable Redis queue engine for 1,000-URL jobs.
 *
 * Replaces per-URL QStash fan-out with:
 *   - atomic item claims (`CLAIM_NEXT_SCRIPT`: LPOP :q + ZADD :p + HGET :u)
 *   - expired lease reaping (`REAP_EXPIRED_SCRIPT`: :p -> :q)
 *   - waiting-item promotion (`PROMOTE_DUE_SCRIPT`: :w -> :q)
 *   - non-failing deferrals (`DEFER_ITEM_SCRIPT`: :p -> :w, never UNSCORED)
 *   - global chunk lease (`ss:worker:lease`, SET NX PX 290s)
 *   - active job set (`ss:jobs:active`) + 30-min watchdog + 60s-locked lazy kick
 */
import { randomBytes } from "node:crypto";
import {
  activeJobsKey,
  attemptsKey,
  countersKey,
  deletedKey,
  inFlightKey,
  kickLockKey,
  logKey,
  metaKey,
  publishChunk,
  queueKey,
  readCounters,
  readMeta,
  resultsKey,
  urlsKey,
  waitingKey,
  workerLeaseKey,
  type JobConfig,
  type JobMeta,
  type JobView,
  type PauseReason,
  type WaitReason,
} from "./jobs.js";
import { getRedis } from "./redis.js";

export const WORKER_LEASE_MS = 290_000;
export const ITEM_LEASE_MS = 120_000;
export const STALE_HEARTBEAT_MS = 6 * 60_000;
export const KICK_LOCK_MS = 60_000;
export const MAX_QSTASH_DELAY_SECONDS = 7 * 86_400;

/** A just-deleted batch must not be resurrected by an in-flight chunk. */
async function isDeleted(jobId: string): Promise<boolean> {
  return (await getRedis().get(deletedKey(jobId))) !== null;
}

export const CLAIM_NEXT_SCRIPT = `
local status = redis.call('HGET', KEYS[1], 'status')
if not status or status == 'paused' or status == 'cancelled' or status == 'completed' or status == 'failed' then
  return {0, status or 'missing'}
end

for i = 1, 1000 do
  local idx = redis.call('LPOP', KEYS[2])
  if not idx then
    local done = tonumber(redis.call('HGET', KEYS[7], 'done') or '0')
    local total = tonumber(redis.call('HGET', KEYS[1], 'total') or '0')
    if total > 0 and done >= total then
      redis.call('HSET', KEYS[1], 'status', 'completed', 'phase', 'completed', 'completedAt', ARGV[3], 'nextWakeAt', '', 'waitReason', '')
      redis.call('ZREM', KEYS[6], ARGV[5])
      return {0, 'completed'}
    end
    return {0, 'empty'}
  end

  if redis.call('HEXISTS', KEYS[4], idx) == 0 then
    redis.call('ZADD', KEYS[3], tonumber(ARGV[2]), idx)
    local url = redis.call('HGET', KEYS[5], idx) or ''
    if status == 'queued' or status == 'waiting' then
      redis.call('HSET', KEYS[1], 'status', 'running', 'phase', 'analyzing', 'nextWakeAt', '', 'waitReason', '')
      local started = redis.call('HGET', KEYS[1], 'startedAt')
      if not started or started == '' then
        redis.call('HSET', KEYS[1], 'startedAt', ARGV[3])
      end
    end
    redis.call('HSET', KEYS[1], 'heartbeatAt', ARGV[3])
    local ttl = tonumber(ARGV[4])
    redis.call('EXPIRE', KEYS[1], ttl)
    redis.call('EXPIRE', KEYS[2], ttl)
    redis.call('EXPIRE', KEYS[3], ttl)
    redis.call('EXPIRE', KEYS[5], ttl)
    return {1, idx, url}
  end
end
return {0, 'empty'}
`;

export const REAP_EXPIRED_SCRIPT = `
local expired = redis.call('ZRANGEBYSCORE', KEYS[1], '-inf', tonumber(ARGV[1]))
local count = 0
for i = 1, #expired do
  local idx = expired[i]
  redis.call('ZREM', KEYS[1], idx)
  if redis.call('HEXISTS', KEYS[3], idx) == 0 then
    redis.call('RPUSH', KEYS[2], idx)
    count = count + 1
  end
end
if count > 0 then
  redis.call('EXPIRE', KEYS[2], tonumber(ARGV[2]))
end
return count
`;

export const PROMOTE_DUE_SCRIPT = `
local wtype = redis.call('TYPE', KEYS[1]).ok
if wtype ~= 'zset' then return 0 end
local due = redis.call('ZRANGEBYSCORE', KEYS[1], '-inf', tonumber(ARGV[1]))
local count = 0
for i = 1, #due do
  local idx = due[i]
  redis.call('ZREM', KEYS[1], idx)
  if redis.call('HEXISTS', KEYS[3], idx) == 0 and not redis.call('ZSCORE', KEYS[4], idx) then
    redis.call('RPUSH', KEYS[2], idx)
    count = count + 1
  end
end
if count > 0 then
  redis.call('EXPIRE', KEYS[2], tonumber(ARGV[2]))
  if redis.call('ZCARD', KEYS[1]) == 0 then
    redis.call('HSET', KEYS[5], 'nextWakeAt', '', 'waitReason', '')
  end
end
return count
`;

export const DEFER_ITEM_SCRIPT = `
redis.call('ZREM', KEYS[1], ARGV[1])
redis.call('ZADD', KEYS[2], tonumber(ARGV[2]), ARGV[1])
local attempt = tonumber(redis.call('HGET', KEYS[3], ARGV[1]) or '0')
if tonumber(ARGV[3]) == 1 then
  attempt = tonumber(redis.call('HINCRBY', KEYS[3], ARGV[1], 1))
end
redis.call('HSET', KEYS[4], 'heartbeatAt', ARGV[4])
if ARGV[6] ~= '' then
  redis.call('LPUSH', KEYS[5], ARGV[6])
  redis.call('LTRIM', KEYS[5], 0, 199)
end
local ttl = tonumber(ARGV[5])
redis.call('EXPIRE', KEYS[2], ttl)
redis.call('EXPIRE', KEYS[3], ttl)
redis.call('EXPIRE', KEYS[4], ttl)
redis.call('EXPIRE', KEYS[5], ttl)
return attempt
`;

export const REQUEUE_ITEM_SCRIPT = `
redis.call('ZREM', KEYS[1], ARGV[1])
if redis.call('HEXISTS', KEYS[3], ARGV[1]) == 0 then
  redis.call('LPUSH', KEYS[2], ARGV[1])
end
redis.call('HSET', KEYS[4], 'heartbeatAt', ARGV[2])
local ttl = tonumber(ARGV[3])
redis.call('EXPIRE', KEYS[2], ttl)
redis.call('EXPIRE', KEYS[4], ttl)
return 1
`;

export const RELEASE_LEASE_SCRIPT = `
if redis.call('GET', KEYS[1]) == ARGV[1] then
  return redis.call('DEL', KEYS[1])
end
return 0
`;

/* ---------------------------------------------------------- worker lease */

export async function acquireWorkerLease(
  ttlMs = WORKER_LEASE_MS,
  nowMs = Date.now(),
): Promise<string | null> {
  const token = `${randomBytes(8).toString("hex")}:${Math.trunc(nowMs)}`;
  const res = await getRedis().set(workerLeaseKey(), token, {
    nx: true,
    px: Math.max(10_000, ttlMs),
  });
  return res === "OK" ? token : null;
}

export async function releaseWorkerLease(token: string): Promise<void> {
  await getRedis().eval(RELEASE_LEASE_SCRIPT, [workerLeaseKey()], [token]);
}

export async function workerLeaseInfo(
  nowMs = Date.now(),
): Promise<{ held: boolean; ageSeconds: number | null }> {
  const raw = await getRedis().get(workerLeaseKey());
  if (typeof raw !== "string" || !raw) return { held: false, ageSeconds: null };
  const parts = raw.split(":");
  const ts = Number(parts[1]);
  const ageSeconds = Number.isFinite(ts) ? Math.max(0, Math.round((nowMs - ts) / 1000)) : null;
  return { held: true, ageSeconds };
}

/* ----------------------------------------------------------- queue ops */

export type ClaimResult =
  | { claimed: true; index: number; url: string }
  | { claimed: false; reason: string };

export async function claimNext(
  jobId: string,
  config: JobConfig,
  nowMs = Date.now(),
  leaseMs = ITEM_LEASE_MS,
): Promise<ClaimResult> {
  const nowIso = new Date(nowMs).toISOString();
  const leaseUntil = nowMs + leaseMs;
  const raw = await getRedis().eval(
    CLAIM_NEXT_SCRIPT,
    [
      metaKey(jobId),
      queueKey(jobId),
      inFlightKey(jobId),
      resultsKey(jobId),
      urlsKey(jobId),
      activeJobsKey(),
      countersKey(jobId),
    ],
    [nowMs, leaseUntil, nowIso, config.ttlSeconds, jobId],
  );
  if (!Array.isArray(raw) || raw[0] !== 1) {
    const reason = Array.isArray(raw) && raw[1] ? String(raw[1]) : "empty";
    return { claimed: false, reason };
  }
  const index = Number(raw[1]);
  const url = String(raw[2] ?? "");
  if (!Number.isInteger(index) || !url) return { claimed: false, reason: "empty" };
  return { claimed: true, index, url };
}

export async function reapExpired(
  jobId: string,
  ttlSeconds: number,
  nowMs = Date.now(),
): Promise<number> {
  const res = await getRedis().eval(
    REAP_EXPIRED_SCRIPT,
    [inFlightKey(jobId), queueKey(jobId), resultsKey(jobId)],
    [nowMs, ttlSeconds],
  );
  const n = Number(res);
  return Number.isFinite(n) ? Math.max(0, Math.trunc(n)) : 0;
}

export async function promoteDue(
  jobId: string,
  ttlSeconds: number,
  nowMs = Date.now(),
): Promise<number> {
  const res = await getRedis().eval(
    PROMOTE_DUE_SCRIPT,
    [waitingKey(jobId), queueKey(jobId), resultsKey(jobId), inFlightKey(jobId), metaKey(jobId)],
    [nowMs, ttlSeconds],
  );
  const n = Number(res);
  return Number.isFinite(n) ? Math.max(0, Math.trunc(n)) : 0;
}

export async function deferItem(
  jobId: string,
  index: number,
  dueAtMs: number,
  config: JobConfig,
  opts: { bumpAttempt?: boolean; nowMs?: number; log?: Record<string, unknown> } = {},
): Promise<number> {
  const nowMs = opts.nowMs ?? Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const logJson = opts.log ? JSON.stringify({ at: nowIso, index, ...opts.log }) : "";
  const res = await getRedis().eval(
    DEFER_ITEM_SCRIPT,
    [inFlightKey(jobId), waitingKey(jobId), attemptsKey(jobId), metaKey(jobId), logKey(jobId)],
    [String(index), Math.round(dueAtMs), opts.bumpAttempt === false ? 0 : 1, nowIso, config.ttlSeconds, logJson],
  );
  const n = Number(res);
  return Number.isFinite(n) ? Math.max(0, Math.trunc(n)) : 0;
}

export async function requeueItemToReady(
  jobId: string,
  index: number,
  ttlSeconds: number,
  nowMs = Date.now(),
): Promise<void> {
  await getRedis().eval(
    REQUEUE_ITEM_SCRIPT,
    [inFlightKey(jobId), queueKey(jobId), resultsKey(jobId), metaKey(jobId)],
    [String(index), new Date(nowMs).toISOString(), ttlSeconds],
  );
}

export async function appendJobLog(
  jobId: string,
  event: Record<string, unknown>,
  ttlSeconds: number,
  nowMs = Date.now(),
): Promise<void> {
  if (await isDeleted(jobId)) return;
  const redis = getRedis();
  const entry = JSON.stringify({ at: new Date(nowMs).toISOString(), ...event });
  const p = redis.pipeline();
  p.lpush(logKey(jobId), entry);
  p.ltrim(logKey(jobId), 0, 199);
  p.expire(logKey(jobId), ttlSeconds);
  await p.exec();
}

export async function touchJobHeartbeat(
  jobId: string,
  ttlSeconds: number,
  opts: { incrementChunk?: boolean; nowMs?: number } = {},
): Promise<void> {
  if (await isDeleted(jobId)) return;
  const redis = getRedis();
  const nowIso = new Date(opts.nowMs ?? Date.now()).toISOString();
  const p = redis.pipeline();
  p.hset(metaKey(jobId), { heartbeatAt: nowIso });
  if (opts.incrementChunk) p.hincrby(metaKey(jobId), "chunkSeq", 1);
  p.expire(metaKey(jobId), ttlSeconds);
  await p.exec();
}

/* ----------------------------------------------------- lifecycle states */

export async function markJobWaiting(
  jobId: string,
  waitReason: WaitReason,
  nextWakeAtMs: number,
  config: JobConfig,
  nowMs = Date.now(),
): Promise<void> {
  if (await isDeleted(jobId)) return;
  const redis = getRedis();
  const wakeIso = new Date(nextWakeAtMs).toISOString();
  const nowIso = new Date(nowMs).toISOString();
  const p = redis.pipeline();
  p.hset(metaKey(jobId), {
    status: "waiting",
    phase: `waiting_${waitReason}`,
    waitReason,
    nextWakeAt: wakeIso,
    pauseReason: "",
    pausedAt: "",
    resumeAt: "",
    heartbeatAt: nowIso,
  });
  p.expire(metaKey(jobId), config.ttlSeconds);
  await p.exec();
  await appendJobLog(jobId, { type: "waiting", reason: waitReason, nextWakeAt: wakeIso }, config.ttlSeconds, nowMs);
}

export async function pauseJob(
  jobId: string,
  reason: PauseReason,
  resumeAtMs: number | null,
  config: JobConfig,
  opts: { nowMs?: number; detail?: string } = {},
): Promise<JobMeta | null> {
  const meta = await readMeta(jobId);
  if (!meta) return null;
  if (meta.status === "completed" || meta.status === "cancelled" || meta.status === "failed") {
    return meta;
  }

  const nowMs = opts.nowMs ?? Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const resumeIso = resumeAtMs !== null && Number.isFinite(resumeAtMs) ? new Date(resumeAtMs).toISOString() : "";
  const redis = getRedis();

  const p = redis.pipeline();
  p.hset(metaKey(jobId), {
    status: "paused",
    phase: `paused_${reason}`,
    pauseReason: reason,
    pausedAt: nowIso,
    resumeAt: resumeIso,
    waitReason: "",
    nextWakeAt: "",
    heartbeatAt: nowIso,
  });
  p.expire(metaKey(jobId), config.ttlSeconds);
  await p.exec();
  await appendJobLog(
    jobId,
    { type: "paused", reason, resumeAt: resumeIso || null, detail: opts.detail ?? null },
    config.ttlSeconds,
    nowMs,
  );
  return readMeta(jobId);
}

export async function resumeJob(
  jobId: string,
  config: JobConfig,
  opts: { nowMs?: number; auto?: boolean } = {},
): Promise<{ resumed: boolean; meta: JobMeta | null; previousReason: PauseReason | null }> {
  const meta = await readMeta(jobId);
  if (!meta) return { resumed: false, meta: null, previousReason: null };
  if (meta.status === "completed" || meta.status === "cancelled" || meta.status === "failed") {
    return { resumed: false, meta, previousReason: meta.pauseReason };
  }

  const previousReason = meta.pauseReason;
  const nowMs = opts.nowMs ?? Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const createdMs = Date.parse(meta.createdAt);
  const redis = getRedis();

  await reapExpired(jobId, config.ttlSeconds, nowMs);
  await promoteDue(jobId, config.ttlSeconds, nowMs);

  const p = redis.pipeline();
  p.hset(metaKey(jobId), {
    status: "queued",
    phase: "queued",
    pauseReason: "",
    pausedAt: "",
    resumeAt: "",
    waitReason: "",
    nextWakeAt: "",
    heartbeatAt: nowIso,
  });
  p.zadd(activeJobsKey(), { score: Number.isFinite(createdMs) ? createdMs : nowMs, member: jobId });
  p.expire(metaKey(jobId), config.ttlSeconds);
  await p.exec();

  await appendJobLog(
    jobId,
    { type: opts.auto ? "auto_resumed" : "resumed", previousReason },
    config.ttlSeconds,
    nowMs,
  );
  return { resumed: true, meta: await readMeta(jobId), previousReason };
}

export async function cancelJob(
  jobId: string,
  config: JobConfig,
  nowMs = Date.now(),
): Promise<JobMeta | null> {
  const meta = await readMeta(jobId);
  if (!meta) return null;
  if (meta.status === "completed" || meta.status === "cancelled") return meta;

  const nowIso = new Date(nowMs).toISOString();
  const redis = getRedis();
  const p = redis.pipeline();
  p.hset(metaKey(jobId), {
    status: "cancelled",
    phase: "cancelled",
    completedAt: nowIso,
    pauseReason: "",
    pausedAt: "",
    resumeAt: "",
    waitReason: "",
    nextWakeAt: "",
    heartbeatAt: nowIso,
  });
  p.del(queueKey(jobId), inFlightKey(jobId), waitingKey(jobId), attemptsKey(jobId));
  p.zrem(activeJobsKey(), jobId);
  p.expire(metaKey(jobId), config.ttlSeconds);
  await p.exec();
  await appendJobLog(jobId, { type: "cancelled" }, config.ttlSeconds, nowMs);
  return readMeta(jobId);
}

export async function completeJobIfDone(
  jobId: string,
  config: JobConfig,
  nowMs = Date.now(),
): Promise<boolean> {
  const meta = await readMeta(jobId);
  if (!meta || meta.status === "cancelled") return false;
  const counters = await readCounters(jobId);
  if (meta.total <= 0 || counters.done < meta.total) return false;
  const nowIso = new Date(nowMs).toISOString();
  const redis = getRedis();
  const p = redis.pipeline();
  p.hset(metaKey(jobId), {
    status: "completed",
    phase: "completed",
    completedAt: meta.completedAt ?? nowIso,
    nextWakeAt: "",
    waitReason: "",
    pauseReason: "",
    pausedAt: "",
    resumeAt: "",
  });
  p.zrem(activeJobsKey(), jobId);
  p.expire(metaKey(jobId), config.ttlSeconds);
  await p.exec();
  return true;
}

/* ------------------------------------------------------- active set & wakes */

export async function listActiveJobIds(): Promise<string[]> {
  const raw = await getRedis().zrange(activeJobsKey(), 0, -1);
  return raw.map((entry) => String(entry)).filter(Boolean);
}

/** Finds the oldest active job with ready work in `:q` (reaping/promoting first). */
export async function pickReadyActiveJob(
  config: JobConfig,
  preferredJobId?: string,
  nowMs = Date.now(),
): Promise<JobMeta | null> {
  const redis = getRedis();
  const ids = await listActiveJobIds();
  const ordered = preferredJobId && ids.includes(preferredJobId)
    ? [preferredJobId, ...ids.filter((id) => id !== preferredJobId)]
    : ids;

  for (const id of ordered) {
    const meta = await readMeta(id);
    if (!meta) {
      await redis.zrem(activeJobsKey(), id);
      continue;
    }
    if (meta.status === "completed" || meta.status === "cancelled" || meta.status === "failed") {
      await redis.zrem(activeJobsKey(), id);
      continue;
    }
    if (meta.status === "paused") {
      if (meta.resumeAt && Date.parse(meta.resumeAt) <= nowMs) {
        await resumeJob(id, config, { nowMs, auto: true });
      } else {
        continue;
      }
    }

    if (meta.status === "waiting") {
      const wakeMs = meta.nextWakeAt ? Date.parse(meta.nextWakeAt) : Number.NaN;
      if (Number.isFinite(wakeMs) && wakeMs > nowMs) {
        continue;
      }
    }

    await reapExpired(id, config.ttlSeconds, nowMs);
    await promoteDue(id, config.ttlSeconds, nowMs);

    const ready = await redis.llen(queueKey(id));
    if (ready > 0) return readMeta(id);
    await completeJobIfDone(id, config, nowMs);
  }
  return null;
}

/**
 * Inspects active jobs after a chunk ends to compute the single next QStash
 * action (immediate chunk, single delayed wake <= 7 days, or nothing).
 */
export async function planNextSchedule(
  config: JobConfig,
  nowMs = Date.now(),
): Promise<
  | { kind: "chunk"; jobId?: string }
  | { kind: "wake"; jobId: string; wakeAtMs: number; delaySeconds: number }
  | { kind: "none" }
> {
  const redis = getRedis();
  const ids = await listActiveJobIds();
  let earliestWake: { jobId: string; wakeAtMs: number } | null = null;

  for (const id of ids) {
    const meta = await readMeta(id);
    if (!meta) {
      await redis.zrem(activeJobsKey(), id);
      continue;
    }
    if (meta.status === "completed" || meta.status === "cancelled" || meta.status === "failed") {
      await redis.zrem(activeJobsKey(), id);
      continue;
    }

    await reapExpired(id, config.ttlSeconds, nowMs);
    await promoteDue(id, config.ttlSeconds, nowMs);
    if (await completeJobIfDone(id, config, nowMs)) continue;

    if (meta.status === "paused") {
      if (meta.resumeAt) {
        const resumeMs = Date.parse(meta.resumeAt);
        if (Number.isFinite(resumeMs)) {
          if (resumeMs <= nowMs) {
            await resumeJob(id, config, { nowMs, auto: true });
            return { kind: "chunk", jobId: id };
          }
          if (!earliestWake || resumeMs < earliestWake.wakeAtMs) {
            earliestWake = { jobId: id, wakeAtMs: resumeMs };
          }
        }
      }
      continue;
    }

    if (meta.status === "waiting") {
      const wakeMs = meta.nextWakeAt ? Date.parse(meta.nextWakeAt) : Number.NaN;
      if (Number.isFinite(wakeMs) && wakeMs > nowMs) {
        if (!earliestWake || wakeMs < earliestWake.wakeAtMs) {
          earliestWake = { jobId: id, wakeAtMs: wakeMs };
        }
        continue;
      }
    }

    const ready = await redis.llen(queueKey(id));
    if (ready > 0) {
      return { kind: "chunk", jobId: id };
    }

    // Check waiting zset for earliest due timestamp.
    const nextWaitRaw = await redis.zrange(waitingKey(id), 0, 0, { withScores: true });
    let dueMs: number | null = null;
    if (nextWaitRaw.length >= 2) {
      const score = Number(nextWaitRaw[1]);
      if (Number.isFinite(score)) dueMs = score;
    } else if (meta.nextWakeAt) {
      const parsed = Date.parse(meta.nextWakeAt);
      if (Number.isFinite(parsed)) dueMs = parsed;
    }

    if (dueMs !== null) {
      if (dueMs <= nowMs) return { kind: "chunk", jobId: id };
      if (!earliestWake || dueMs < earliestWake.wakeAtMs) {
        earliestWake = { jobId: id, wakeAtMs: dueMs };
      }
    }
  }

  if (!earliestWake) return { kind: "none" };
  const delaySeconds = Math.max(10, Math.ceil((earliestWake.wakeAtMs - nowMs) / 1000));
  // Guardrail #10: QStash max delay is 7 days; let the 30-min watchdog handle longer waits.
  if (delaySeconds > MAX_QSTASH_DELAY_SECONDS) return { kind: "none" };
  return { kind: "wake", jobId: earliestWake.jobId, wakeAtMs: earliestWake.wakeAtMs, delaySeconds };
}

/* ----------------------------------------------------- watchdog & lazy kick */

export interface WatchdogReport {
  checked: number;
  resumed: number;
  reaped: number;
  promoted: number;
  completed: number;
  kicked: boolean;
}

export async function runWatchdog(
  config: JobConfig,
  opts: {
    nowMs?: number;
    onAutoResume?: (jobId: string, reason: PauseReason | null) => Promise<void>;
    kick?: () => Promise<void>;
  } = {},
): Promise<WatchdogReport> {
  const nowMs = opts.nowMs ?? Date.now();
  const redis = getRedis();
  const ids = await listActiveJobIds();
  const report: WatchdogReport = {
    checked: ids.length,
    resumed: 0,
    reaped: 0,
    promoted: 0,
    completed: 0,
    kicked: false,
  };
  if (ids.length === 0) return report;

  let needsKick = false;

  for (const id of ids) {
    const meta = await readMeta(id);
    if (!meta) {
      await redis.zrem(activeJobsKey(), id);
      continue;
    }
    if (meta.status === "completed" || meta.status === "cancelled" || meta.status === "failed") {
      await redis.zrem(activeJobsKey(), id);
      continue;
    }

    report.reaped += await reapExpired(id, config.ttlSeconds, nowMs);
    report.promoted += await promoteDue(id, config.ttlSeconds, nowMs);

    if (await completeJobIfDone(id, config, nowMs)) {
      report.completed += 1;
      continue;
    }

    if (meta.status === "paused") {
      if (meta.resumeAt && Date.parse(meta.resumeAt) <= nowMs) {
        const res = await resumeJob(id, config, { nowMs, auto: true });
        if (res.resumed) {
          report.resumed += 1;
          await opts.onAutoResume?.(id, res.previousReason);
          needsKick = true;
        }
      }
      continue;
    }

    const ready = await redis.llen(queueKey(id));
    const beatMs = Date.parse(meta.heartbeatAt ?? meta.lastProgressAt ?? meta.createdAt);
    const stale = !Number.isFinite(beatMs) || nowMs - beatMs >= STALE_HEARTBEAT_MS;

    if (meta.status === "waiting") {
      const wakeMs = meta.nextWakeAt ? Date.parse(meta.nextWakeAt) : Number.NaN;
      if (Number.isFinite(wakeMs)) {
        if (wakeMs <= nowMs) needsKick = true;
      } else if (ready > 0) {
        needsKick = true;
      }
      continue;
    }

    if (ready > 0 && stale) {
      needsKick = true;
    } else if (ready > 0 && meta.status === "queued" && nowMs - Date.parse(meta.createdAt) >= 60_000) {
      needsKick = true;
    }
  }

  if (needsKick) {
    const lease = await workerLeaseInfo(nowMs);
    if (!lease.held) {
      if (opts.kick) {
        await opts.kick();
      } else if (!config.inline) {
        await publishChunk(config);
      }
      report.kicked = true;
    }
  }

  return report;
}

/**
 * Lazy resume on `GET /v1/jobs/:id`: fast no-op on healthy jobs (0 extra Redis calls);
 * when a job looks stalled or past its wake/resume time, acquires a 60 s Redis
 * lock before kicking one chunk.
 */
export async function maybeKickJob(
  view: JobView,
  config: JobConfig,
  opts: {
    nowMs?: number;
    onAutoResume?: (jobId: string, reason: PauseReason | null) => Promise<void>;
    kick?: () => Promise<void>;
  } = {},
): Promise<boolean> {
  if (config.engine !== "queue" || config.inline) return false;
  if (view.status === "completed" || view.status === "cancelled" || view.status === "failed") {
    return false;
  }

  const nowMs = opts.nowMs ?? Date.now();
  let shouldCheck = false;

  if (view.status === "paused") {
    const resumeMs = view.resumeAt ? Date.parse(view.resumeAt) : Number.NaN;
    shouldCheck = Number.isFinite(resumeMs) && resumeMs <= nowMs;
  } else if (view.status === "waiting") {
    const wakeMs = view.next_retry_at ? Date.parse(view.next_retry_at) : Number.NaN;
    shouldCheck = Number.isFinite(wakeMs) && wakeMs + 30_000 <= nowMs;
  } else {
    const beatMs = Date.parse(view.heartbeatAt ?? view.lastProgressAt ?? view.createdAt);
    const staleBeat = Number.isFinite(beatMs) && nowMs - beatMs >= STALE_HEARTBEAT_MS;
    const staleQueued =
      view.status === "queued" &&
      view.chunkSeq === 0 &&
      Number.isFinite(Date.parse(view.createdAt)) &&
      nowMs - Date.parse(view.createdAt) >= 60_000;
    shouldCheck = staleBeat || staleQueued;
  }

  if (!shouldCheck) return false;

  const redis = getRedis();
  const lock = await redis.set(kickLockKey(view.id), "1", { nx: true, px: KICK_LOCK_MS });
  if (lock !== "OK") return false;

  const lease = await workerLeaseInfo(nowMs);
  if (lease.held) return false;

  if (view.status === "paused" && view.resumeAt && Date.parse(view.resumeAt) <= nowMs) {
    const res = await resumeJob(view.id, config, { nowMs, auto: true });
    if (res.resumed) await opts.onAutoResume?.(view.id, res.previousReason);
  }
  await reapExpired(view.id, config.ttlSeconds, nowMs);
  await promoteDue(view.id, config.ttlSeconds, nowMs);

  const ready = await redis.llen(queueKey(view.id));
  if (ready <= 0) return false;

  if (opts.kick) {
    await opts.kick();
  } else {
    await publishChunk(config, { jobId: view.id });
  }
  return true;
}

/* ---------------------------------------------------- health / ops summary */

export interface QueueHealthSummary {
  active: number;
  queued: number;
  running: number;
  waiting: number;
  paused: number;
  queue_depth: number;
  waiting_items: number;
  in_flight: number;
  worker_lease_held: boolean;
  worker_lease_age_s: number | null;
  paused_jobs: { id: string; pauseReason: PauseReason | null; resumeAt: string | null }[];
}

export async function queueHealth(nowMs = Date.now()): Promise<QueueHealthSummary> {
  const redis = getRedis();
  const [ids, lease] = await Promise.all([listActiveJobIds(), workerLeaseInfo(nowMs)]);
  const summary: QueueHealthSummary = {
    active: ids.length,
    queued: 0,
    running: 0,
    waiting: 0,
    paused: 0,
    queue_depth: 0,
    waiting_items: 0,
    in_flight: 0,
    worker_lease_held: lease.held,
    worker_lease_age_s: lease.ageSeconds,
    paused_jobs: [],
  };

  for (const id of ids.slice(0, 20)) {
    const [meta, ready, waitCount, flightCount] = await Promise.all([
      readMeta(id),
      redis.llen(queueKey(id)),
      redis.zcard(waitingKey(id)).catch(() => 0),
      redis.zcard(inFlightKey(id)).catch(() => 0),
    ]);
    if (!meta) continue;
    summary.queue_depth += Number(ready) || 0;
    summary.waiting_items += Number(waitCount) || 0;
    summary.in_flight += Number(flightCount) || 0;
    if (meta.status === "queued") summary.queued += 1;
    else if (meta.status === "running") summary.running += 1;
    else if (meta.status === "waiting") summary.waiting += 1;
    else if (meta.status === "paused") {
      summary.paused += 1;
      summary.paused_jobs.push({
        id: meta.id,
        pauseReason: meta.pauseReason,
        resumeAt: meta.resumeAt,
      });
    }
  }
  return summary;
}
