/**
 * Integration tests of the v2 queue engine and split storage against a real
 * Upstash Redis instance (real Lua engine execution).
 *
 * Skipped when no credentials are configured. Writes only freshly generated
 * job ids and removes every key in `t.after`. Never touches `ss:worker:lease`.
 */
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";

import { Redis } from "@upstash/redis";

import {
  cancelJob,
  claimNext,
  completeJobIfDone,
  deferItem,
  pauseJob,
  promoteDue,
  reapExpired,
  resumeJob,
} from "../api/_lib/jobqueue.js";
import {
  createJob,
  inFlightKey,
  queueKey,
  readCounters,
  readJob,
  readJobResultsPage,
  readJobResultsRange,
  readMeta,
  saveReport,
  waitingKey,
  type JobConfig,
} from "../api/_lib/jobs.js";
import { baseReport } from "../api/_lib/report.js";
import type { Report } from "../api/_lib/types.js";

function loadLocalEnv(): Record<string, string> {
  const file = path.join(process.cwd(), ".env.local");
  if (!existsSync(file)) return {};
  const values: Record<string, string> = {};
  for (const raw of readFileSync(file, "utf8").split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const split = line.indexOf("=");
    if (split <= 0) continue;
    const name = line.slice(0, split).trim();
    let value = line.slice(split + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    values[name] = value;
  }
  return values;
}

const local = loadLocalEnv();
const url = (process.env.UPSTASH_REDIS_REST_URL ?? local.UPSTASH_REDIS_REST_URL ?? "").trim();
const token = (process.env.UPSTASH_REDIS_REST_TOKEN ?? local.UPSTASH_REDIS_REST_TOKEN ?? "").trim();

if (url && token) {
  process.env.UPSTASH_REDIS_REST_URL = url;
  process.env.UPSTASH_REDIS_REST_TOKEN = token;
}

const skip = url && token ? false : "no Upstash Redis credentials available";
const redis = url && token ? new Redis({ url, token, automaticDeserialization: false }) : null;

const CONFIG: JobConfig = {
  engine: "queue",
  maxUrls: 1000,
  ttlSeconds: 180,
  origin: "http://127.0.0.1:3000",
  concurrency: 5,
  chunkConcurrency: 4,
  chunkDeadlineMs: 240_000,
  jobsPerHourPerIp: 8,
  dailyUrlBudget: 0,
  inline: false,
  qstash: { baseUrl: "https://qstash.upstash.io", token: "test-token" },
  signing: { current: "sig_cur", next: "sig_next" },
};

async function dropJob(id: string): Promise<void> {
  if (!redis) return;
  await redis.del(
    `ss:job:${id}`,
    `ss:job:${id}:u`,
    `ss:job:${id}:q`,
    `ss:job:${id}:p`,
    `ss:job:${id}:r`,
    `ss:job:${id}:s`,
    `ss:job:${id}:c`,
    `ss:job:${id}:a`,
    `ss:job:${id}:w`,
    `ss:job:${id}:log`,
    `ss:job:${id}:kick`,
  );
  await redis.zrem("ss:jobs:active", id);
}

function makeReport(reportUrl: string, verdict: Report["verdict"] = "REACH_OUT"): Report {
  return {
    ...baseReport(reportUrl),
    final_url: `${reportUrl}/`,
    verdict,
    need_score: verdict === "REACH_OUT" ? 0.85 : 0.2,
    design_quality: verdict === "REACH_OUT" ? 0.2 : 0.8,
    reasons: [`Verdict for ${reportUrl}`],
  };
}

test("redis queue: claimNext, reapExpired, deferItem, promoteDue and saveReport run atomically in Upstash Lua", { skip }, async (t) => {
  const urls = ["https://one.example", "https://two.example", "https://three.example"];
  const job = await createJob(urls, false, CONFIG);
  t.after(() => dropJob(job.id));

  const now = Date.now();
  const c0 = await claimNext(job.id, CONFIG, now, 2_000);
  assert.deepEqual(c0, { claimed: true, index: 0, url: "https://one.example" });

  const c1 = await claimNext(job.id, CONFIG, now, 30_000);
  assert.deepEqual(c1, { claimed: true, index: 1, url: "https://two.example" });

  // Defer index 1 until now + 500ms.
  await deferItem(job.id, 1, now + 500, CONFIG, { nowMs: now });
  assert.equal(await redis!.zcard(waitingKey(job.id)), 1);

  // Reap expired lease for index 0 at now + 3s (index 0 back to :q).
  const reaped = await reapExpired(job.id, CONFIG.ttlSeconds, now + 3_000);
  assert.equal(reaped, 1);

  // Promote due deferred item index 1 at now + 3s.
  const promoted = await promoteDue(job.id, CONFIG.ttlSeconds, now + 3_000);
  assert.equal(promoted, 1);
  assert.equal(await redis!.llen(queueKey(job.id)), 3);
  assert.equal(await redis!.zcard(inFlightKey(job.id)), 0);

  // Save all three reports idempotently (including a duplicate save on index 0).
  const s0a = await saveReport(job.id, 0, makeReport(urls[0]!, "REACH_OUT"), CONFIG);
  const s0b = await saveReport(job.id, 0, makeReport(urls[0]!, "REACH_OUT"), CONFIG);
  const s1 = await saveReport(job.id, 1, makeReport(urls[1]!, "SKIP"), CONFIG);
  const s2 = await saveReport(job.id, 2, makeReport(urls[2]!, "UNSCORED"), CONFIG);
  assert.equal(s0a.saved, true);
  assert.equal(s0b.saved, false);
  assert.equal(s1.saved, true);
  assert.equal(s2.complete, true);

  // Verify light readJob, paginated results, and completeJobIfDone.
  await completeJobIfDone(job.id, CONFIG, now + 4_000);
  const view = await readJob(job.id, CONFIG);
  assert.equal(view?.status, "completed");
  assert.equal(view?.done, 3);
  assert.equal(view?.totals.REACH_OUT, 1);
  assert.equal(view?.totals.SKIP, 1);
  assert.equal(view?.totals.UNSCORED, 1);

  const page = await readJobResultsPage(job.id, { offset: 0, limit: 2 });
  assert.equal(page.total, 3);
  assert.equal(page.results.length, 2);

  const range = await readJobResultsRange(job.id, 0, 10);
  assert.equal(range.length, 3);
  assert.equal(range[1]?.report.verdict, "SKIP");
});

test("redis queue: pauseJob, in-flight save, resumeJob, and cancelJob work on real Redis", { skip }, async (t) => {
  const urls = ["https://p1.example", "https://p2.example"];
  const job = await createJob(urls, false, CONFIG);
  t.after(() => dropJob(job.id));

  const c0 = await claimNext(job.id, CONFIG, Date.now(), 30_000);
  assert.equal(c0.claimed, true);

  const paused = await pauseJob(job.id, "user", null, CONFIG);
  assert.equal(paused?.status, "paused");
  assert.deepEqual(await claimNext(job.id, CONFIG, Date.now()), { claimed: false, reason: "paused" });

  // In-flight item 0 saves cleanly while paused.
  await saveReport(job.id, 0, makeReport(urls[0]!), CONFIG);
  assert.equal((await readCounters(job.id)).done, 1);
  assert.equal((await readMeta(job.id))?.status, "paused");

  const res = await resumeJob(job.id, CONFIG);
  assert.equal(res.resumed, true);
  assert.equal(res.meta?.status, "queued");

  const cancelled = await cancelJob(job.id, CONFIG);
  assert.equal(cancelled?.status, "cancelled");
  assert.equal((await readCounters(job.id)).done, 1);
});
