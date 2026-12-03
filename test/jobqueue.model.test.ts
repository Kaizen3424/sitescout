/**
 * Unit tests for the v2 durable queue engine: claimNext, reapExpired,
 * promoteDue, pauseJob/resumeJob/cancelJob, in-flight save after pause,
 * waiting wake delays, runWatchdog, and maybeKickJob.
 */
import assert from "node:assert/strict";
import test from "node:test";

import {
  acquireWorkerLease,
  cancelJob,
  claimNext,
  deferItem,
  markJobWaiting,
  maybeKickJob,
  pauseJob,
  planNextSchedule,
  promoteDue,
  reapExpired,
  releaseWorkerLease,
  resumeJob,
  runWatchdog,
  STALE_HEARTBEAT_MS,
} from "../api/_lib/jobqueue.js";
import {
  createJob,
  inFlightKey,
  metaKey,
  queueKey,
  readCounters,
  readJob,
  readMeta,
  saveReport,
  waitingKey,
  type JobConfig,
} from "../api/_lib/jobs.js";
import { setRedisForTest } from "../api/_lib/redis.js";
import { baseReport } from "../api/_lib/report.js";
import type { Report } from "../api/_lib/types.js";
import { FakeRedis } from "./helpers/fake-redis.js";

const CONFIG: JobConfig = {
  engine: "queue",
  maxUrls: 1000,
  ttlSeconds: 30 * 86_400,
  origin: "https://example.test",
  concurrency: 5,
  chunkConcurrency: 4,
  chunkDeadlineMs: 240_000,
  jobsPerHourPerIp: 8,
  dailyUrlBudget: 0,
  inline: false,
  qstash: { baseUrl: "https://qstash.upstash.io", token: "test-token" },
  signing: { current: "sig1", next: "sig2" },
};

function makeReport(url: string, verdict = "REACH_OUT"): Report {
  return {
    ...baseReport(url),
    final_url: `${url}/`,
    verdict,
    need_score: verdict === "REACH_OUT" ? 0.82 : 0.15,
    design_quality: verdict === "REACH_OUT" ? 0.18 : 0.85,
    reasons: [`Verdict for ${url}`],
    business: { name: "Test Co", title: "Test Home" },
    scores: {
      visual: { score_0_to_10: 2.5, confidence: 0.9, grade: "dated", label: "Dated" },
      navigation: { score_0_to_10: 5.0, confidence: 0.8, grade: "workable", label: "Workable" },
      credibility: { score_0_to_10: 4.0, confidence: 0.8, grade: "weak", label: "Weak" },
    },
    category: { name: "restaurant_food", confidence: 0.9 },
    design_era: { name: "2012_2017", confidence: 0.8 },
    signals: { platform: "WordPress" },
    contact: { emails: ["hi@test.example"], phones: [] },
  } as unknown as Report;
}

test("claimNext claims in order, skips completed indices, reapExpired & promoteDue recover items", async (t) => {
  const db = new FakeRedis();
  setRedisForTest(db.asRedis());
  t.after(() => setRedisForTest(null));

  const urls = ["https://a.example", "https://b.example", "https://c.example"];
  const meta = await createJob(urls, false, CONFIG);
  const now = 1_700_000_000_000;

  // Pre-complete index 0 before claiming -> claimNext should skip 0 and return 1.
  await saveReport(meta.id, 0, makeReport(urls[0]!), CONFIG);

  const first = await claimNext(meta.id, CONFIG, now, 30_000);
  assert.deepEqual(first, { claimed: true, index: 1, url: "https://b.example" });

  const afterFirst = await readMeta(meta.id);
  assert.equal(afterFirst?.status, "running");

  // Reaping at now + 10s (before 30s lease expiry) leaves index 1 in-flight.
  assert.equal(await reapExpired(meta.id, CONFIG.ttlSeconds, now + 10_000), 0);
  assert.equal(await db.zcard(inFlightKey(meta.id)), 1);

  // Claim index 2 and defer it into :w for now + 45s.
  const second = await claimNext(meta.id, CONFIG, now + 10_000, 30_000);
  assert.deepEqual(second, { claimed: true, index: 2, url: "https://c.example" });
  await deferItem(meta.id, 2, now + 45_000, CONFIG, { nowMs: now + 10_000 });
  assert.equal(await db.zcard(waitingKey(meta.id)), 1);

  // At now + 35s: index 1 lease expired (reaped back to :q), index 2 not due yet.
  assert.equal(await reapExpired(meta.id, CONFIG.ttlSeconds, now + 35_000), 1);
  assert.equal(await promoteDue(meta.id, CONFIG.ttlSeconds, now + 35_000), 0);
  assert.equal(await db.llen(queueKey(meta.id)), 1);

  // At now + 46s: index 2 becomes due and promotes back to :q.
  assert.equal(await promoteDue(meta.id, CONFIG.ttlSeconds, now + 46_000), 1);
  assert.equal(await db.llen(queueKey(meta.id)), 2);

  // Saving index 1 directly, next claim skips 1 and yields index 2.
  await saveReport(meta.id, 1, makeReport(urls[1]!, "PASS"), CONFIG);
  const nextClaim = await claimNext(meta.id, CONFIG, now + 47_000);
  assert.deepEqual(nextClaim, { claimed: true, index: 2, url: "https://c.example" });
});

test("pauseJob blocks new claims while in-flight report saves cleanly, resumeJob resumes, cancelJob drops queues", async (t) => {
  const db = new FakeRedis();
  setRedisForTest(db.asRedis());
  t.after(() => setRedisForTest(null));

  const urls = ["https://a.example", "https://b.example", "https://c.example"];
  const meta = await createJob(urls, false, CONFIG);
  const now = 1_700_000_000_000;

  const claim0 = await claimNext(meta.id, CONFIG, now, 60_000);
  assert.equal(claim0.claimed, true);

  // Pause by user while index 0 is in flight.
  const paused = await pauseJob(meta.id, "user", null, CONFIG, { nowMs: now + 1_000 });
  assert.equal(paused?.status, "paused");
  assert.equal(paused?.pauseReason, "user");

  // New claims must refuse while paused.
  const blocked = await claimNext(meta.id, CONFIG, now + 2_000);
  assert.deepEqual(blocked, { claimed: false, reason: "paused" });

  // In-flight item 0 finishes and calls saveReport while job is paused -> saved, stays paused!
  const saved0 = await saveReport(meta.id, 0, makeReport(urls[0]!), CONFIG);
  assert.equal(saved0.saved, true);
  assert.equal(saved0.done, 1);
  const stillPaused = await readMeta(meta.id);
  assert.equal(stillPaused?.status, "paused");

  // Resume returns status to queued and next claim yields index 1.
  const resumed = await resumeJob(meta.id, CONFIG, { nowMs: now + 3_000 });
  assert.equal(resumed.resumed, true);
  assert.equal(resumed.meta?.status, "queued");

  const claim1 = await claimNext(meta.id, CONFIG, now + 4_000);
  assert.deepEqual(claim1, { claimed: true, index: 1, url: "https://b.example" });

  // Save index 1, then cancelJob: deletes queue/inFlight/waiting/attempts, keeps completed reports.
  await saveReport(meta.id, 1, makeReport(urls[1]!), CONFIG);
  const cancelled = await cancelJob(meta.id, CONFIG, now + 5_000);
  assert.equal(cancelled?.status, "cancelled");
  assert.equal(await db.llen(queueKey(meta.id)), 0);
  assert.equal(await db.zcard(inFlightKey(meta.id)), 0);
  const counters = await readCounters(meta.id);
  assert.equal(counters.done, 2);

  const blockedAfterCancel = await claimNext(meta.id, CONFIG, now + 6_000);
  assert.deepEqual(blockedAfterCancel, { claimed: false, reason: "cancelled" });
});

test("waiting status respects nextWakeAt in planNextSchedule and runWatchdog", async (t) => {
  const db = new FakeRedis();
  setRedisForTest(db.asRedis());
  t.after(() => setRedisForTest(null));

  const now = 1_700_000_000_000;
  const meta = await createJob(["https://a.example", "https://b.example"], false, CONFIG);
  await markJobWaiting(meta.id, "gemini_minute", now + 45_000, CONFIG, now);

  const beforeWakePlan = await planNextSchedule(CONFIG, now + 10_000);
  assert.equal(beforeWakePlan.kind, "wake");
  if (beforeWakePlan.kind === "wake") {
    assert.equal(beforeWakePlan.jobId, meta.id);
    assert.equal(beforeWakePlan.delaySeconds, 35);
  }

  let kicks = 0;
  const beforeWakeWatchdog = await runWatchdog(CONFIG, {
    nowMs: now + 10_000,
    kick: async () => {
      kicks += 1;
    },
  });
  assert.equal(beforeWakeWatchdog.kicked, false);
  assert.equal(kicks, 0);

  const afterWakePlan = await planNextSchedule(CONFIG, now + 46_000);
  assert.deepEqual(afterWakePlan, { kind: "chunk", jobId: meta.id });

  const afterWakeWatchdog = await runWatchdog(CONFIG, {
    nowMs: now + 46_000,
    kick: async () => {
      kicks += 1;
    },
  });
  assert.equal(afterWakeWatchdog.kicked, true);
  assert.equal(kicks, 1);
});

test("runWatchdog stays idle on empty active set, auto-resumes due pause, and respects active worker lease", async (t) => {
  const db = new FakeRedis();
  setRedisForTest(db.asRedis());
  t.after(() => setRedisForTest(null));

  const now = 1_700_000_000_000;
  let kicks = 0;

  // Empty active set -> 0 work, no kicks.
  const emptyReport = await runWatchdog(CONFIG, {
    nowMs: now,
    kick: async () => {
      kicks += 1;
    },
  });
  assert.equal(emptyReport.checked, 0);
  assert.equal(emptyReport.kicked, false);
  assert.equal(kicks, 0);

  // Create a paused job with resumeAt at now + 60s.
  const meta = await createJob(["https://a.example", "https://b.example"], false, CONFIG);
  await pauseJob(meta.id, "firecrawl_credits", now + 60_000, CONFIG, { nowMs: now });

  // Before resumeAt -> does not resume or kick.
  const beforeReport = await runWatchdog(CONFIG, {
    nowMs: now + 30_000,
    kick: async () => {
      kicks += 1;
    },
  });
  assert.equal(beforeReport.resumed, 0);
  assert.equal(beforeReport.kicked, false);
  assert.equal(kicks, 0);

  // Past resumeAt, BUT worker lease is held -> resumes job without double-kicking.
  const leaseToken = await acquireWorkerLease(290_000, now + 65_000);
  assert.ok(leaseToken);
  let autoResumedCount = 0;
  const whileLeaseHeld = await runWatchdog(CONFIG, {
    nowMs: now + 65_000,
    onAutoResume: async () => {
      autoResumedCount += 1;
    },
    kick: async () => {
      kicks += 1;
    },
  });
  assert.equal(whileLeaseHeld.resumed, 1);
  assert.equal(autoResumedCount, 1);
  assert.equal(whileLeaseHeld.kicked, false);
  assert.equal(kicks, 0);

  // Make job stale while running & release lease -> watchdog kicks once.
  await releaseWorkerLease(leaseToken!);
  await db.hset(metaKey(meta.id), {
    status: "running",
    heartbeatAt: new Date(now - STALE_HEARTBEAT_MS - 1_000).toISOString(),
  });
  const staleReport = await runWatchdog(CONFIG, {
    nowMs: now + 70_000,
    kick: async () => {
      kicks += 1;
    },
  });
  assert.equal(staleReport.kicked, true);
  assert.equal(kicks, 1);
});

test("maybeKickJob does 0 extra Redis calls when healthy and debounces stale kicks for 60s", async (t) => {
  const db = new FakeRedis();
  setRedisForTest(db.asRedis());
  t.after(() => setRedisForTest(null));

  const meta = await createJob(["https://a.example", "https://b.example"], false, CONFIG);
  const now = Date.now();
  await db.hset(metaKey(meta.id), {
    status: "running",
    phase: "analyzing",
    heartbeatAt: new Date(now).toISOString(),
  });

  const healthyView = await readJob(meta.id, CONFIG);
  assert.ok(healthyView);

  const beforeCommands = db.commandCount;
  let kicks = 0;
  const didHealthyKick = await maybeKickJob(healthyView!, CONFIG, {
    nowMs: now + 10_000,
    kick: async () => {
      kicks += 1;
    },
  });
  assert.equal(didHealthyKick, false);
  assert.equal(kicks, 0);
  assert.equal(db.commandCount, beforeCommands, "healthy job must cost zero extra Redis calls");

  // Make the view stale (> 6 min heartbeat) -> first call acquires 60s lock and kicks.
  const staleView = {
    ...healthyView!,
    heartbeatAt: new Date(now - STALE_HEARTBEAT_MS - 5_000).toISOString(),
  };
  const kickedFirst = await maybeKickJob(staleView, CONFIG, {
    nowMs: now,
    kick: async () => {
      kicks += 1;
    },
  });
  assert.equal(kickedFirst, true);
  assert.equal(kicks, 1);

  // Immediate second poll within 60s lock window does not re-kick.
  const kickedSecond = await maybeKickJob(staleView, CONFIG, {
    nowMs: now + 5_000,
    kick: async () => {
      kicks += 1;
    },
  });
  assert.equal(kickedSecond, false);
  assert.equal(kicks, 1);
});
