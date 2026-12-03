/**
 * Job storage split, lazy v1->v2 migration, config clamping, and idempotent saves.
 */
import assert from "node:assert/strict";
import test from "node:test";

import {
  consumeQuota,
  createJob,
  metaKey,
  publicJobLimits,
  readCounters,
  readJob,
  readJobUrl,
  readMeta,
  resetJobConfig,
  saveReport,
  summarizeReport,
  waitingKey,
  type JobConfig,
} from "../api/_lib/jobs.js";
import { setRedisForTest } from "../api/_lib/redis.js";
import { baseReport } from "../api/_lib/report.js";
import type { Report } from "../api/_lib/types.js";
import { FakeRedis } from "./helpers/fake-redis.js";

const BASE_CONFIG: JobConfig = {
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

function makeReport(url: string, verdict: Report["verdict"] = "REACH_OUT"): Report {
  return {
    ...baseReport(url),
    final_url: `${url}/`,
    verdict,
    need_score: verdict === "REACH_OUT" ? 0.82 : 0.15,
    design_quality: verdict === "REACH_OUT" ? 0.18 : 0.85,
    reasons: [`Verdict for ${url}`],
    business: { name: "Bakery Test", title: "Bakery Test Home" },
    scores: {
      visual: { score_0_to_10: 2.5, confidence: 0.9, grade: "dated", label: "Dated" },
      navigation: { score_0_to_10: 5.0, confidence: 0.8, grade: "workable", label: "Workable" },
      credibility: { score_0_to_10: 4.0, confidence: 0.8, grade: "weak", label: "Weak" },
    },
    category: { name: "restaurant_food", confidence: 0.9 },
    design_era: { name: "2012_2017", confidence: 0.8 },
    signals: { platform: "WordPress" },
    contact: { emails: ["hi@bakery.test"], phones: [] },
  } as unknown as Report;
}

test("publicJobLimits clamps maxUrls to 1-1000 and allows dailyUrlBudget=0", (t) => {
  const saved = { ...process.env };
  t.after(() => {
    process.env = saved;
    resetJobConfig();
  });

  delete process.env.SITESCOUT_MAX_JOB_URLS;
  delete process.env.SITESCOUT_DAILY_URL_BUDGET;
  let limits = publicJobLimits();
  assert.equal(limits.maxUrls, 1000);
  assert.equal(limits.dailyUrlBudget, 0);

  process.env.SITESCOUT_MAX_JOB_URLS = "5000";
  process.env.SITESCOUT_DAILY_URL_BUDGET = "0";
  limits = publicJobLimits();
  assert.equal(limits.maxUrls, 1000);
  assert.equal(limits.dailyUrlBudget, 0);

  process.env.SITESCOUT_MAX_JOB_URLS = "50";
  process.env.SITESCOUT_DAILY_URL_BUDGET = "250";
  limits = publicJobLimits();
  assert.equal(limits.maxUrls, 50);
  assert.equal(limits.dailyUrlBudget, 250);
});

test("createJob splits URLs out of meta and readMeta performs one HGETALL", async (t) => {
  const db = new FakeRedis();
  setRedisForTest(db.asRedis());
  t.after(() => setRedisForTest(null));

  const urls = Array.from({ length: 1000 }, (_, i) => `https://site-${i}.example`);
  const meta = await createJob(urls, false, BASE_CONFIG);
  assert.equal(meta.total, 1000);
  assert.equal(meta.firstUrl, "https://site-0.example");

  db.resetCommandCount();
  const readBack = await readMeta(meta.id);
  assert.ok(readBack);
  assert.equal(readBack.version, 2);
  assert.equal(readBack.total, 1000);
  assert.equal(db.commandCount, 1, "readMeta does exactly one HGETALL");

  assert.equal(await readJobUrl(meta.id, 999), "https://site-999.example");
});

test("saveReport is idempotent and light readJob stays well under 10 KB for 1000 URLs", async (t) => {
  const db = new FakeRedis();
  setRedisForTest(db.asRedis());
  t.after(() => setRedisForTest(null));

  const urls = Array.from({ length: 1000 }, (_, i) => `https://site-${i}.example`);
  const job = await createJob(urls, false, BASE_CONFIG);

  const first = await saveReport(job.id, 0, makeReport(urls[0]!, "REACH_OUT"), BASE_CONFIG);
  assert.equal(first.saved, true);
  assert.equal(first.done, 1);

  // Duplicate delivery must not overwrite or increment counters.
  const dup = await saveReport(job.id, 0, makeReport(urls[0]!, "SKIP"), BASE_CONFIG);
  assert.equal(dup.saved, false);
  assert.equal(dup.done, 1);

  const counters = await readCounters(job.id);
  assert.equal(counters.done, 1);
  assert.equal(counters.totals.REACH_OUT, 1);
  assert.equal(counters.totals.SKIP, undefined);

  const view = await readJob(job.id, BASE_CONFIG);
  assert.ok(view);
  const bytes = Buffer.byteLength(JSON.stringify(view), "utf8");
  assert.ok(bytes < 10_000, `expected < 10 KB light view, got ${bytes} bytes`);
  assert.equal("results" in view, false);
});

test("legacy v1 job with urls in meta and hash :w migrates lazily on read", async (t) => {
  const db = new FakeRedis();
  setRedisForTest(db.asRedis());
  t.after(() => setRedisForTest(null));

  const id = "LegacyJobId_0123456789";
  await db.hset(metaKey(id), {
    createdAt: "2026-11-01T10:00:00Z",
    urls: JSON.stringify(["https://old-a.example", "https://old-b.example"]),
    total: "2",
    fresh: "0",
    status: "running",
    dispatches: "1",
  });
  await db.hset(`ss:job:${id}:r`, {
    "0": JSON.stringify(makeReport("https://old-a.example", "MAYBE")),
  });
  // Legacy hash :w
  await db.hset(waitingKey(id), { "1": String(Date.now() + 60_000) });

  const meta = await readMeta(id);
  assert.ok(meta);
  assert.equal(meta.version, 2);
  assert.equal(meta.firstUrl, "https://old-a.example");
  assert.equal(await readJobUrl(id, 1), "https://old-b.example");
  assert.equal(await db.type(waitingKey(id)), "zset");

  const view = await readJob(id, BASE_CONFIG);
  assert.equal(view?.done, 1);
  assert.equal(view?.totals.MAYBE, 1);
  assert.equal(view?.waiting, 1);
});

test("summarizeReport produces compact summaries and consumeQuota allows unlimited when dailyUrlBudget=0", async (t) => {
  const db = new FakeRedis();
  setRedisForTest(db.asRedis());
  t.after(() => setRedisForTest(null));

  const s = summarizeReport(42, makeReport("https://a.example", "REACH_OUT"));
  assert.equal(s.index, 42);
  assert.equal(s.verdict, "REACH_OUT");
  assert.equal(s.visual, 2.5);
  assert.equal(s.contactable, true);
  assert.ok(Buffer.byteLength(JSON.stringify(s), "utf8") < 600);

  const q = await consumeQuota("198.51.100.1", 1000, BASE_CONFIG);
  assert.equal(q.ok, true);
});
