/**
 * Gzipped chunked report download (`GET /v1/jobs/:id/report.json`) for 1,000 reports.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { gunzipSync } from "node:zlib";

import api from "../api/index.js";
import { createJob, resetJobConfig, saveReport, type JobConfig } from "../api/_lib/jobs.js";
import { setRedisForTest } from "../api/_lib/redis.js";
import { baseReport } from "../api/_lib/report.js";
import type { Report } from "../api/_lib/types.js";
import { FakeRedis } from "./helpers/fake-redis.js";

const CONFIG: JobConfig = {
  engine: "queue",
  maxUrls: 1000,
  ttlSeconds: 30 * 86_400,
  origin: "https://sitescout.test",
  concurrency: 5,
  chunkConcurrency: 4,
  chunkDeadlineMs: 240_000,
  jobsPerHourPerIp: 20,
  dailyUrlBudget: 0,
  inline: false,
  qstash: { baseUrl: "https://qstash.upstash.io", token: "test-token" },
  signing: { current: "sig_cur", next: "sig_next" },
};

test("report.json downloads 1,000 synthetic reports gzipped under 4.5 MB in index order", async (t) => {
  const saved = { ...process.env };
  const db = new FakeRedis();
  setRedisForTest(db.asRedis());

  process.env.UPSTASH_REDIS_REST_URL = "https://fake.upstash.io";
  process.env.UPSTASH_REDIS_REST_TOKEN = "fake-token";
  process.env.QSTASH_TOKEN = "qstash-tok";
  process.env.QSTASH_CURRENT_SIGNING_KEY = "sig_cur";
  process.env.QSTASH_NEXT_SIGNING_KEY = "sig_next";
  process.env.SITESCOUT_PUBLIC_ORIGIN = "https://sitescout.test";
  resetJobConfig();

  t.after(() => {
    process.env = saved;
    setRedisForTest(null);
    resetJobConfig();
  });

  const urls = Array.from({ length: 1000 }, (_, i) => `https://dl-${i}.example`);
  const job = await createJob(urls, false, CONFIG);

  for (let i = 0; i < 1000; i += 1) {
    const report: Report = {
      ...baseReport(urls[i]!),
      final_url: `${urls[i]!}/`,
      verdict: i % 3 === 0 ? "REACH_OUT" : "SKIP",
      need_score: 0.72,
      design_quality: 0.28,
      reasons: [`Automated design inspection note #${i} with typical descriptive text.`],
      issues: [{ label: "Dated hero typography and cramped layout", phrase: "dated", severity: 0.8 }],
    };
    await saveReport(job.id, i, report, CONFIG);
  }

  const res = await api.fetch(new Request(`https://sitescout.test/v1/jobs/${job.id}/report.json`));
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("content-encoding"), "gzip");
  assert.equal(
    res.headers.get("content-disposition"),
    `attachment; filename="sitescout-${job.id}.json"`,
  );

  const gzBytes = Buffer.from(await res.arrayBuffer());
  assert.ok(gzBytes.byteLength < 4.5 * 1024 * 1024, `gzipped size ${gzBytes.byteLength} < 4.5 MB`);

  const parsed = JSON.parse(gunzipSync(gzBytes).toString("utf8")) as Report[];
  assert.equal(parsed.length, 1000);
  assert.equal(parsed[0]!.input_url, "https://dl-0.example");
  assert.equal(parsed[999]!.input_url, "https://dl-999.example");

  // Optional slice query
  const sliceRes = await api.fetch(
    new Request(`https://sitescout.test/v1/jobs/${job.id}/report.json?offset=100&limit=50`),
  );
  assert.equal(sliceRes.status, 200);
  const sliced = JSON.parse(gunzipSync(Buffer.from(await sliceRes.arrayBuffer())).toString("utf8")) as Report[];
  assert.equal(sliced.length, 50);
  assert.equal(sliced[0]!.input_url, "https://dl-100.example");
  assert.equal(sliced[49]!.input_url, "https://dl-149.example");
});
