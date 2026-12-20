/**
 * Job execution workers:
 *   - `processJobItem`: legacy per-URL invocation (when SITESCOUT_JOB_ENGINE=legacy)
 *   - `runChunk`: v2 chunk worker (240s deadline, 4 concurrent URLs, 1 QStash
 *     message per chunk or delayed wake, preflight Firecrawl credits & Gemini
 *     project budgets, and clean pause/wait transitions instead of UNSCORED).
 */
import { FatalApiError, FirecrawlCreditsError, FirecrawlRateLimitError, QuotaDeferredError } from "./errors.js";
import {
  bumpAttempt,
  claimItem,
  hasReport,
  loadJobConfig,
  markWaiting,
  publishChunk,
  readJobLocationHint,
  readJobUrl,
  readMeta,
  releaseClaim,
  requeueItem,
  resultCount,
  saveReport,
  type JobConfig,
  type JobMeta,
  type PauseReason,
  type WaitReason,
} from "./jobs.js";
import {
  WORKER_LEASE_MS,
  acquireWorkerLease,
  claimNext,
  deferItem,
  listActiveJobIds,
  markJobWaiting,
  pauseJob,
  pickReadyActiveJob,
  planNextSchedule,
  promoteDue,
  reapExpired,
  releaseWorkerLease,
  requeueItemToReady,
  touchJobHeartbeat,
} from "./jobqueue.js";
import type { AnalyzeDeps } from "./pipeline.js";
import { analyzeUrl, failedReport } from "./pipeline.js";
import { millisecondsUntilPacificMidnight } from "./quota.js";
import type { Report } from "./types.js";

export interface JobItemResult {
  done: number;
  total: number;
  complete: boolean;
  /** True when there was nothing to do (job gone, index already finished). */
  skipped: boolean;
  /** Set when the URL went back in the queue to wait for Gemini quota. */
  deferred?: { retryInSeconds: number; attempt: number; reason: string };
}

export interface ChunkRunResult {
  skipped: boolean;
  reason?: string;
  processed: number;
  saved: number;
  deferred: number;
  requeued: number;
  stopReason?: string | null;
  nextSchedule?: { kind: "chunk" | "wake" | "none"; jobId?: string; delaySeconds?: number };
}

/** Waits get longer with every attempt, but never longer than a quarter hour. */
const MAX_MINUTE_DELAY_MS = 15 * 60_000;
const MIN_REMAINING_FOR_NEW_ITEM_MS = 60_000;
const MAX_ITEM_DEADLINE_MS = 90_000;

function nextDelayMs(err: QuotaDeferredError, attempt: number, baseMs: number): number {
  if (err.scope === "day") {
    return Math.min(23 * 3_600_000, millisecondsUntilPacificMidnight());
  }
  const backoff = baseMs * 2 ** Math.max(0, attempt - 1);
  return Math.max(15_000, Math.min(MAX_MINUTE_DELAY_MS, Math.max(err.retryAfterMs, backoff)));
}

/* ------------------------------------------------------------------ legacy */

export async function processJobItem(
  jobId: string,
  index: number,
  deps: AnalyzeDeps,
): Promise<JobItemResult> {
  const config = loadJobConfig();
  const meta = await readMeta(jobId);

  if (!meta) {
    return { done: 0, total: 0, complete: true, skipped: true };
  }
  if (!Number.isInteger(index) || index < 0 || index >= meta.total) {
    return { done: 0, total: meta.total, complete: false, skipped: true };
  }
  if (await hasReport(jobId, index)) {
    const done = await resultCount(jobId);
    return { done, total: meta.total, complete: done >= meta.total, skipped: true };
  }

  const url = await readJobUrl(jobId, index);
  if (!url) return { done: 0, total: meta.total, complete: false, skipped: true };

  if (!(await claimItem(jobId, index))) {
    console.info(`job ${jobId} item ${index} is already being analysed - skipping this delivery`);
    const done = await resultCount(jobId);
    return { done, total: meta.total, complete: done >= meta.total, skipped: true };
  }

  try {
    const deadline = Date.now() + deps.settings.requestDeadlineMs;
    const locationHint = meta.hasHints ? await readJobLocationHint(jobId, index) : null;
    let report: Report;
    try {
      report = await analyzeUrl(url, deps, { fresh: meta.fresh, deadline, locationHint });
    } catch (err) {
      if (err instanceof QuotaDeferredError) {
        return await deferLegacy(jobId, index, url, err, deps, meta, config);
      }
      report = failedReport(url, err, locationHint);
      console.warn(`job ${jobId} item ${index} failed: ${err instanceof Error ? err.message : String(err)}`);
    }

    return { ...(await saveReport(jobId, index, report, config)), skipped: false };
  } finally {
    await releaseClaim(jobId, index).catch(() => undefined);
  }
}

async function deferLegacy(
  jobId: string,
  index: number,
  url: string,
  err: QuotaDeferredError,
  deps: AnalyzeDeps,
  meta: JobMeta,
  config: JobConfig,
): Promise<JobItemResult> {
  const attempt = await bumpAttempt(jobId, index, config.ttlSeconds);
  const maxAttempts =
    err.scope === "day" ? Math.min(2, deps.settings.quotaMaxAttempts) : deps.settings.quotaMaxAttempts;

  if (attempt > maxAttempts) {
    const scope = err.scope === "day" ? "daily" : "per-minute";
    const report = failedReport(
      url,
      new QuotaDeferredError(
        `Gemini stayed out of ${scope} quota after ${attempt} attempts (${err.message}). ` +
          (err.scope === "day"
            ? "The daily limit resets at midnight Pacific; run this URL again afterwards."
            : "Try again in a few minutes, or add more Gemini keys from separate projects."),
        { retryAfterMs: err.retryAfterMs, scope: err.scope },
      ),
    );
    console.warn(`job ${jobId} item ${index}: giving up after ${attempt} quota deferrals`);
    return { ...(await saveReport(jobId, index, report, config)), skipped: false };
  }

  const delayMs = nextDelayMs(err, attempt, deps.settings.quotaRetryBaseMs);
  await markWaiting(jobId, index, Date.now() + delayMs, config.ttlSeconds);
  await requeueItem(jobId, index, delayMs / 1000, attempt, config);

  const done = await resultCount(jobId);
  console.warn(
    `job ${jobId} item ${index}: waiting ${Math.round(delayMs / 1000)}s for Gemini quota ` +
      `(attempt ${attempt}/${maxAttempts})`,
  );
  return {
    done,
    total: meta.total,
    complete: false,
    skipped: false,
    deferred: { retryInSeconds: Math.round(delayMs / 1000), attempt, reason: err.message },
  };
}

/* --------------------------------------------------------------- v2 chunk */

type GlobalStop =
  | { kind: "paused"; reason: PauseReason; resumeAtMs: number | null; detail?: string }
  | { kind: "waiting"; reason: WaitReason; wakeAtMs: number };

async function preflightResources(
  deps: AnalyzeDeps,
  nowMs: number,
): Promise<GlobalStop | null> {
  if (deps.credits) {
    const fc = await deps.credits.preflight(false).catch(() => null);
    if (fc) {
      if (fc.allInvalid) {
        return {
          kind: "paused",
          reason: "firecrawl_keys",
          resumeAtMs: null,
          detail: "All Firecrawl API keys were rejected (401/403).",
        };
      }
      if (fc.allExhausted) {
        return {
          kind: "paused",
          reason: "firecrawl_credits",
          resumeAtMs: fc.earliestResumeAt,
          detail: "All Firecrawl keys have 0 remaining credits.",
        };
      }
      if (fc.allCooling) {
        return {
          kind: "waiting",
          reason: "firecrawl_rate",
          wakeAtMs: fc.soonestReadyAt ? Math.max(nowMs + 15_000, fc.soonestReadyAt) : nowMs + 60_000,
        };
      }
    }
  }

  const gq = await deps.quota.preflight(deps.gemini.keys).catch(() => ({ status: "ok" as const }));
  if (gq.status === "keys_invalid") {
    return {
      kind: "paused",
      reason: "gemini_keys",
      resumeAtMs: null,
      detail: "All Gemini API keys were rejected (401/403).",
    };
  }
  if (gq.status === "minute") {
    return {
      kind: "waiting",
      reason: "gemini_minute",
      wakeAtMs: Math.max(nowMs + 15_000, gq.resumeAtMs),
    };
  }
  if (gq.status === "daily") {
    return {
      kind: "waiting",
      reason: "gemini_daily",
      wakeAtMs: Math.max(nowMs + 60_000, gq.resumeAtMs),
    };
  }

  return null;
}

export interface RunChunkOptions {
  preferredJobId?: string;
  config?: JobConfig;
  nowFn?: () => number;
  analyze?: typeof analyzeUrl;
  scheduleNext?: (plan: { kind: "chunk" | "wake" | "none"; jobId?: string; wakeAtMs?: number; delaySeconds?: number }) => Promise<void>;
}

/**
 * Processes active jobs in 4-way concurrency inside a ~240 s chunk under a
 * single global Redis lease, then schedules at most ONE QStash continuation.
 */
export async function runChunk(
  deps: AnalyzeDeps,
  opts: RunChunkOptions = {},
): Promise<ChunkRunResult> {
  const config = opts.config ?? loadJobConfig();
  const nowFn = opts.nowFn ?? (() => Date.now());
  const analyze = opts.analyze ?? analyzeUrl;

  const leaseToken = await acquireWorkerLease(WORKER_LEASE_MS, nowFn());
  if (!leaseToken) {
    return {
      skipped: true,
      reason: "lease_held",
      processed: 0,
      saved: 0,
      deferred: 0,
      requeued: 0,
    };
  }

  const chunkStart = nowFn();
  const chunkDeadline = chunkStart + config.chunkDeadlineMs;
  const metaCache = new Map<string, JobMeta>();
  const touchedJobs = new Set<string>();
  let processed = 0;
  let saved = 0;
  let deferred = 0;
  let requeued = 0;
  let globalStop: GlobalStop | null = null;
  let currentJobId: string | null = null;
  let pickPromise: Promise<JobMeta | null> | null = null;

  const selectJob = async (): Promise<JobMeta | null> => {
    if (currentJobId) {
      const cached = metaCache.get(currentJobId);
      if (cached) return cached;
    }
    if (!pickPromise) {
      pickPromise = pickReadyActiveJob(config, opts.preferredJobId, nowFn())
        .then(async (picked) => {
          if (picked) {
            currentJobId = picked.id;
            metaCache.set(picked.id, picked);
            if (!touchedJobs.has(picked.id)) {
              touchedJobs.add(picked.id);
              await touchJobHeartbeat(picked.id, config.ttlSeconds, {
                incrementChunk: true,
                nowMs: nowFn(),
              });
            }
          } else {
            currentJobId = null;
          }
          return picked;
        })
        .finally(() => {
          pickPromise = null;
        });
    }
    return pickPromise;
  };

  try {
    globalStop = await preflightResources(deps, nowFn());

    if (!globalStop) {
      const workers = Array.from({ length: config.chunkConcurrency }, async () => {
        while (!globalStop && chunkDeadline - nowFn() >= MIN_REMAINING_FOR_NEW_ITEM_MS) {
          const jobMeta = await selectJob();
          if (!jobMeta) break;

          const claim = await claimNext(jobMeta.id, config, nowFn());
          if (!claim.claimed) {
            // Current job is empty, paused, cancelled or completed: rotate to next active job.
            if (currentJobId === jobMeta.id) {
              currentJobId = null;
              metaCache.delete(jobMeta.id);
            }
            continue;
          }

          processed += 1;
          const itemDeadline = Math.min(chunkDeadline - 5_000, nowFn() + MAX_ITEM_DEADLINE_MS);
          const locationHint = jobMeta.hasHints
            ? await readJobLocationHint(jobMeta.id, claim.index).catch(() => null)
            : null;

          try {
            const report = await analyze(claim.url, deps, {
              fresh: jobMeta.fresh,
              deadline: itemDeadline,
              whenExhausted: "fail",
              locationHint,
            });
            const res = await saveReport(jobMeta.id, claim.index, report, config);
            if (res.saved) saved += 1;
          } catch (err) {
            if (err instanceof FirecrawlCreditsError) {
              await requeueItemToReady(jobMeta.id, claim.index, config.ttlSeconds, nowFn());
              requeued += 1;
              globalStop = {
                kind: "paused",
                reason: "firecrawl_credits",
                resumeAtMs: err.resumeAtMs,
                detail: err.message,
              };
              await pauseJob(jobMeta.id, "firecrawl_credits", err.resumeAtMs, config, {
                nowMs: nowFn(),
                detail: err.message,
              });
              break;
            }

            if (err instanceof FirecrawlRateLimitError) {
              const dueMs = nowFn() + Math.max(15_000, Math.min(MAX_MINUTE_DELAY_MS, err.retryAfterMs));
              await deferItem(jobMeta.id, claim.index, dueMs, config, {
                nowMs: nowFn(),
                log: { type: "deferred", reason: "firecrawl_rate", retryAt: new Date(dueMs).toISOString() },
              });
              deferred += 1;
              const check = await preflightResources(deps, nowFn());
              if (check) globalStop = check;
              continue;
            }

            if (err instanceof QuotaDeferredError) {
              const delayMs =
                err.scope === "day"
                  ? Math.min(23 * 3_600_000, Math.max(60_000, err.retryAfterMs))
                  : Math.max(15_000, Math.min(MAX_MINUTE_DELAY_MS, err.retryAfterMs));
              const dueMs = nowFn() + delayMs;
              await deferItem(jobMeta.id, claim.index, dueMs, config, {
                nowMs: nowFn(),
                log: {
                  type: "deferred",
                  reason: err.scope === "day" ? "gemini_daily" : "gemini_minute",
                  retryAt: new Date(dueMs).toISOString(),
                },
              });
              deferred += 1;
              const check = await preflightResources(deps, nowFn());
              if (check) globalStop = check;
              continue;
            }

            if (err instanceof FatalApiError) {
              await requeueItemToReady(jobMeta.id, claim.index, config.ttlSeconds, nowFn());
              requeued += 1;
              const isGemini = err.message.toLowerCase().includes("gemini");
              const reason: PauseReason = isGemini ? "gemini_keys" : "firecrawl_keys";
              globalStop = { kind: "paused", reason, resumeAtMs: null, detail: err.message };
              await pauseJob(jobMeta.id, reason, null, config, {
                nowMs: nowFn(),
                detail: err.message,
              });
              break;
            }

            // Per-site failure (or single huge page timeout): record failedReport and keep moving.
            const report = failedReport(claim.url, err, locationHint);
            const res = await saveReport(jobMeta.id, claim.index, report, config);
            if (res.saved) saved += 1;
          }
        }
      });

      await Promise.all(workers);
    }

    // Apply preflight pause/waiting state to active jobs if work couldn't proceed.
    if (globalStop) {
      const targetIds = touchedJobs.size > 0 ? [...touchedJobs] : await listActiveJobIds();
      for (const id of targetIds) {
        const meta = await readMeta(id);
        if (!meta || meta.status === "completed" || meta.status === "cancelled" || meta.status === "failed") {
          continue;
        }
        if (globalStop.kind === "paused") {
          if (meta.status !== "paused") {
            await pauseJob(id, globalStop.reason, globalStop.resumeAtMs, config, {
              nowMs: nowFn(),
              detail: globalStop.detail,
            });
          }
        } else {
          await markJobWaiting(id, globalStop.reason, globalStop.wakeAtMs, config, nowFn());
        }
      }
    }

    for (const id of touchedJobs) {
      await reapExpired(id, config.ttlSeconds, nowFn());
      await promoteDue(id, config.ttlSeconds, nowFn());
    }

    const plan = await planNextSchedule(config, nowFn());
    if (opts.scheduleNext) {
      await opts.scheduleNext(plan);
    } else if (!config.inline) {
      if (plan.kind === "chunk") {
        await publishChunk(config, { jobId: plan.jobId });
      } else if (plan.kind === "wake") {
        const dedupeId = `wake-${plan.jobId}-${Math.floor(plan.wakeAtMs / 10_000)}`;
        await publishChunk(config, {
          jobId: plan.jobId,
          delaySeconds: plan.delaySeconds,
          deduplicationId: dedupeId,
        });
      }
    }

    return {
      skipped: false,
      processed,
      saved,
      deferred,
      requeued,
      stopReason: globalStop ? (globalStop.kind === "paused" ? globalStop.reason : globalStop.reason) : null,
      nextSchedule:
        plan.kind === "wake"
          ? { kind: "wake", jobId: plan.jobId, delaySeconds: plan.delaySeconds }
          : plan.kind === "chunk"
            ? { kind: "chunk", jobId: plan.jobId }
            : { kind: "none" },
    };
  } finally {
    await releaseWorkerLease(leaseToken).catch(() => undefined);
  }
}
