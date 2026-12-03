/**
 * HTTP read path, 1,000-URL limit, /v1/config, paginated results, single
 * report lookup, chunked list import, and /health using the real `api.fetch`.
 */
import assert from "node:assert/strict";
import test from "node:test";

import api from "../api/index.js";
import { createJob, readMeta, resetJobConfig, saveReport, type JobConfig } from "../api/_lib/jobs.js";
import { touchJobHeartbeat } from "../api/_lib/jobqueue.js";
import { getListStore, resetListSettings, resetListStore } from "../api/_lib/lists.js";
import { setRedisForTest } from "../api/_lib/redis.js";
import { baseReport } from "../api/_lib/report.js";
import { resetRuntime } from "../api/_lib/runtime.js";
import type { Report } from "../api/_lib/types.js";
import { FakeRedis } from "./helpers/fake-redis.js";

const TEST_CONFIG: JobConfig = {
  engine: "queue",
  maxUrls: 1000,
  ttlSeconds: 30 * 86_400,
  origin: "https://sitescout.test",
  concurrency: 5,
  chunkConcurrency: 4,
  chunkDeadlineMs: 240_000,
  jobsPerHourPerIp: 20,
  dailyUrlBudget: 0,
  inline: true,
  qstash: { baseUrl: "https://qstash.upstash.io", token: "test-token" },
  signing: { current: "sig_cur", next: "sig_next" },
};

function makeReport(i: number, verdict: Report["verdict"]): Report {
  return {
    ...baseReport(`https://biz-${i}.example`),
    final_url: `https://biz-${i}.example/`,
    verdict,
    need_score: verdict === "REACH_OUT" ? 0.85 : 0.25,
    design_quality: verdict === "REACH_OUT" ? 0.15 : 0.75,
    reasons: [`Reason ${i}`],
    business: { name: `Biz ${i}`, title: `Biz ${i}` },
    scores: {
      visual: { score_0_to_10: 3.0 },
      navigation: { score_0_to_10: 5.0 },
      credibility: { score_0_to_10: 4.0 },
    },
  } as unknown as Report;
}

async function call(
  pathname: string,
  options: { method?: string; body?: unknown } = {},
): Promise<{ status: number; data: Record<string, unknown> | null; text: string }> {
  const res = await api.fetch(
    new Request(`https://sitescout.test${pathname}`, {
      method: options.method ?? "GET",
      headers: options.body !== undefined ? { "content-type": "application/json" } : {},
      body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
    }),
  );
  const text = await res.text();
  let data: Record<string, unknown> | null = null;
  try {
    data = text ? (JSON.parse(text) as Record<string, unknown>) : null;
  } catch {
    data = null;
  }
  return { status: res.status, data, text };
}

test("1,000-URL create/reject, /v1/config, light poll, paginated results, chunked list import, /health", async (t) => {
  const saved = { ...process.env };
  const db = new FakeRedis();
  setRedisForTest(db.asRedis());

  process.env.FIRECRAWL_API_KEYS = "fc-test-key-secret-1";
  process.env.GEMINI_API_KEYS = "AIza-test-key-secret-1,AIza-test-key-secret-2";
  process.env.SITESCOUT_API_TOKEN = "test-api-token";
  process.env.UPSTASH_REDIS_REST_URL = "https://fake.upstash.io";
  process.env.UPSTASH_REDIS_REST_TOKEN = "fake-token";
  process.env.QSTASH_TOKEN = "qstash-tok";
  process.env.QSTASH_CURRENT_SIGNING_KEY = "sig_cur";
  process.env.QSTASH_NEXT_SIGNING_KEY = "sig_next";
  process.env.SITESCOUT_PUBLIC_ORIGIN = "https://sitescout.test";
  process.env.SITESCOUT_JOBS_INLINE = "1";
  process.env.SITESCOUT_MAX_JOB_URLS = "1000";
  process.env.SITESCOUT_DAILY_URL_BUDGET = "0";
  delete process.env.SITESCOUT_LIST_KEY;
  resetJobConfig();
  resetRuntime();
  resetListSettings();
  resetListStore();

  t.after(() => {
    process.env = saved;
    setRedisForTest(null);
    resetJobConfig();
    resetRuntime();
    resetListSettings();
    resetListStore();
  });

  // 1. GET /v1/config
  const cfg = await call("/v1/config");
  assert.equal(cfg.status, 200);
  assert.equal(cfg.data?.maxUrls, 1000);
  assert.equal(cfg.data?.dailyUrlBudget, 0);
  assert.ok(!cfg.text.includes("fc-test-key"));
  assert.ok(!cfg.text.includes("AIza-test-key"));

  // 2. Reject 1,001 URLs clearly
  const tooMany = Array.from({ length: 1001 }, (_, i) => `https://site-${i}.example`);
  const rejected = await call("/v1/jobs", { method: "POST", body: { urls: tooMany } });
  assert.equal(rejected.status, 400);
  assert.match(String(rejected.data?.error), /1000/);

  // 3. Create 1,000-URL job (disable inline execution for synthetic creation)
  process.env.SITESCOUT_JOBS_INLINE = "1";
  // Create via API with 1,000 URLs while inline runs empty? Wait: mock fetch so inline chunk pauses cleanly or create directly!
  // Let's test POST /v1/jobs acceptance of 1,000 URLs by temporarily mocking global fetch for Firecrawl credit-usage + 402 pause!
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (input) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    if (url.includes("credit-usage")) {
      return new Response(JSON.stringify({ success: true, data: { remainingCredits: 0, planCredits: 500 } }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    return new Response("{}", { status: 402 });
  };
  let jobId = "";
  try {
    const urls1000 = Array.from({ length: 1000 }, (_, i) => `https://biz-${i}.example`);
    const created = await call("/v1/jobs", { method: "POST", body: { urls: urls1000 } });
    assert.equal(created.status, 201);
    const createdJob = created.data?.job as Record<string, unknown>;
    jobId = String(createdJob.id);
    assert.equal(createdJob.total, 1000);
    assert.ok(created.data?.warning, "warns when Firecrawl credits < URL count");
  } finally {
    globalThis.fetch = originalFetch;
  }

  // Populate 1,000 synthetic reports (400 REACH_OUT, 600 SKIP)
  for (let i = 0; i < 1000; i += 1) {
    const v = i % 5 < 2 ? "REACH_OUT" : "SKIP";
    await saveReport(jobId, i, makeReport(i, v), TEST_CONFIG);
  }

  // 4. Light GET /v1/jobs/:id under 10 KB
  const light = await call(`/v1/jobs/${jobId}`);
  assert.equal(light.status, 200);
  assert.ok(Buffer.byteLength(light.text, "utf8") < 10_000);
  const jobView = light.data?.job as Record<string, unknown>;
  assert.equal(jobView.done, 1000);
  assert.equal((jobView.totals as Record<string, number>).REACH_OUT, 400);
  assert.equal((jobView.totals as Record<string, number>).SKIP, 600);
  assert.equal(jobView.results, undefined);

  // 5. Paginated GET /v1/jobs/:id/results
  const page1 = await call(`/v1/jobs/${jobId}/results`);
  assert.equal(page1.status, 200);
  assert.equal((page1.data?.results as unknown[]).length, 50);
  assert.equal(page1.data?.next_offset, 50);
  assert.equal(page1.data?.total, 1000);

  const pageCapped = await call(`/v1/jobs/${jobId}/results?offset=950&limit=500`);
  assert.equal(pageCapped.status, 200);
  assert.equal(pageCapped.data?.limit, 100, "limit capped at 100");
  assert.equal((pageCapped.data?.results as unknown[]).length, 50);
  assert.equal(pageCapped.data?.next_offset, null);

  const reachOut = await call(`/v1/jobs/${jobId}/results?verdict=REACH_OUT&limit=100`);
  assert.equal(reachOut.status, 200);
  assert.equal(reachOut.data?.total, 400);
  assert.equal((reachOut.data?.results as unknown[]).length, 100);
  assert.equal(reachOut.data?.next_offset, 100);

  // 6. Single report fetch
  const one = await call(`/v1/jobs/${jobId}/results/42`);
  assert.equal(one.status, 200);
  assert.equal((one.data?.report as Record<string, unknown>).input_url, "https://biz-42.example");

  const badIdx = await call(`/v1/jobs/${jobId}/results/1000`);
  assert.equal(badIdx.status, 404);

  // 7. Chunked list import (5 calls of 200)
  const listRes = await call("/v1/lists", { method: "POST", body: { name: "1k List" } });
  assert.equal(listRes.status, 201);
  const listId = String((listRes.data?.list as Record<string, unknown>).id);

  let offset: number | null = 0;
  let chunks = 0;
  let totalAdded = 0;
  while (offset !== null) {
    const imp = await call("/v1/lists/import", {
      method: "POST",
      body: { jobId, listIds: [listId], offset, limit: 200 },
    });
    assert.equal(imp.status, 200);
    const resArr = imp.data?.results as Record<string, unknown>[];
    totalAdded += Number(resArr[0]?.added ?? 0);
    offset = (imp.data?.nextOffset as number | null) ?? null;
    chunks += 1;
  }
  assert.equal(chunks, 5);
  assert.equal(totalAdded, 1000);

  // Re-running chunk 0 is idempotent
  const rerun = await call("/v1/lists/import", {
    method: "POST",
    body: { jobId, listIds: [listId], offset: 0, limit: 200 },
  });
  assert.equal(rerun.status, 200);
  assert.equal((rerun.data?.results as Record<string, unknown>[])[0]?.unchanged, 200);

  // 8. /health stays under 50 KB and contains no raw keys
  const h = await call("/health");
  assert.equal(h.status, 200);
  assert.ok(Buffer.byteLength(h.text, "utf8") < 50_000);
  assert.ok(!h.text.includes("fc-test-key"));
  assert.ok(!h.text.includes("AIza-test-key"));
});

test("GET /v1/jobs lists the newest registered batches and skips expired ones", async (t) => {
  const saved = { ...process.env };
  const db = new FakeRedis();
  setRedisForTest(db.asRedis());

  process.env.UPSTASH_REDIS_REST_URL = "https://fake.upstash.io";
  process.env.UPSTASH_REDIS_REST_TOKEN = "fake-token";
  process.env.QSTASH_TOKEN = "qstash-tok";
  process.env.QSTASH_CURRENT_SIGNING_KEY = "sig_cur";
  process.env.QSTASH_NEXT_SIGNING_KEY = "sig_next";
  process.env.SITESCOUT_PUBLIC_ORIGIN = "https://sitescout.test";
  delete process.env.SITESCOUT_LIST_KEY;
  resetJobConfig();
  resetRuntime();
  resetListSettings();
  resetListStore();

  t.after(() => {
    process.env = saved;
    setRedisForTest(null);
    resetJobConfig();
    resetRuntime();
    resetListSettings();
    resetListStore();
  });

  const older = await createJob(["https://older.example"], false, TEST_CONFIG);
  const newer = await createJob(["https://newer.example"], false, TEST_CONFIG);
  const store = getListStore();
  await store.registerJob({
    id: older.id,
    createdAt: "2026-01-01T00:00:00.000Z",
    total: older.total,
    firstUrl: older.firstUrl,
  });
  await store.registerJob({
    id: newer.id,
    createdAt: "2026-01-02T00:00:00.000Z",
    total: newer.total,
    firstUrl: newer.firstUrl,
  });
  // The registry outlives the batch TTL; a missing batch must not be listed.
  await store.registerJob({
    id: "expired-batch-id",
    createdAt: "2020-01-01T00:00:00.000Z",
    total: 1,
    firstUrl: "https://gone.example",
  });

  const listed = await call("/v1/jobs");
  assert.equal(listed.status, 200);
  const jobs = listed.data?.jobs as Array<Record<string, unknown>>;
  assert.deepEqual(
    jobs.map((job) => job.id),
    [newer.id, older.id],
  );
  assert.equal(jobs[0]?.status, "queued");
  assert.equal(jobs[0]?.total, 1);
  assert.equal(jobs[0]?.done, 0);
  assert.equal(jobs[1]?.firstUrl, "https://older.example");
  assert.ok(!listed.text.includes("gone.example"));

  const limited = await call("/v1/jobs?limit=1");
  assert.equal(limited.status, 200);
  assert.equal((limited.data?.jobs as unknown[]).length, 1);

  const bad = await call("/v1/jobs?limit=0");
  assert.equal(bad.status, 400);
});

test("DELETE /v1/jobs/:id deletes the batch, its reports and its picker entry", async (t) => {
  const saved = { ...process.env };
  const db = new FakeRedis();
  setRedisForTest(db.asRedis());

  process.env.UPSTASH_REDIS_REST_URL = "https://fake.upstash.io";
  process.env.UPSTASH_REDIS_REST_TOKEN = "fake-token";
  process.env.QSTASH_TOKEN = "qstash-tok";
  process.env.QSTASH_CURRENT_SIGNING_KEY = "sig_cur";
  process.env.QSTASH_NEXT_SIGNING_KEY = "sig_next";
  process.env.SITESCOUT_PUBLIC_ORIGIN = "https://sitescout.test";
  delete process.env.SITESCOUT_LIST_KEY;
  resetJobConfig();
  resetRuntime();
  resetListSettings();
  resetListStore();

  t.after(() => {
    process.env = saved;
    setRedisForTest(null);
    resetJobConfig();
    resetRuntime();
    resetListSettings();
    resetListStore();
  });

  const job = await createJob(["https://delete-me.example"], false, TEST_CONFIG);
  await saveReport(job.id, 0, makeReport(0, "REACH_OUT"), TEST_CONFIG);
  const store = getListStore();
  await store.registerJob({
    id: job.id,
    createdAt: job.createdAt,
    total: job.total,
    firstUrl: job.firstUrl,
  });

  const removed = await call(`/v1/jobs/${job.id}`, { method: "DELETE" });
  assert.equal(removed.status, 200);
  assert.equal(removed.data?.deleted, job.id);

  const gone = await call(`/v1/jobs/${job.id}`);
  assert.equal(gone.status, 404);
  const report = await call(`/v1/jobs/${job.id}/report.json`);
  assert.equal(report.status, 404);
  const listed = await call("/v1/jobs");
  assert.equal((listed.data?.jobs as unknown[]).length, 0);
  assert.equal((await store.readJobs()).length, 0);

  // A chunk that was already running must not recreate the metadata.
  await touchJobHeartbeat(job.id, TEST_CONFIG.ttlSeconds);
  assert.equal(await readMeta(job.id), null);

  const again = await call(`/v1/jobs/${job.id}`, { method: "DELETE" });
  assert.equal(again.status, 404);
});
