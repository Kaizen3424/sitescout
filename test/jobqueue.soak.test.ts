/**
 * 200-URL soak test of the chunk worker (`runChunk`) with FakeRedis and a mocked
 * `analyzeUrl` injecting Firecrawl 402 credits exhaustion (auto-resume),
 * Firecrawl 429, Gemini minute & daily QuotaDeferredError, and 500 site errors.
 */
import assert from "node:assert/strict";
import test from "node:test";

import { FirecrawlCredits } from "../api/_lib/credits.js";
import { loadSettings } from "../api/_lib/env.js";
import {
  FirecrawlCreditsError,
  FirecrawlRateLimitError,
  QuotaDeferredError,
} from "../api/_lib/errors.js";
import { KeyPool } from "../api/_lib/keys.js";
import {
  createJob,
  readCounters,
  readJobResultsRange,
  readMeta,
  type JobConfig,
} from "../api/_lib/jobs.js";
import { runChunk } from "../api/_lib/jobrunner.js";
import type { AnalyzeDeps } from "../api/_lib/pipeline.js";
import { QuotaGuard, RedisQuotaBook } from "../api/_lib/quota.js";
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

function makeSuccessReport(url: string): Report {
  return {
    ...baseReport(url),
    final_url: `${url}/`,
    verdict: "REACH_OUT",
    need_score: 0.8,
    design_quality: 0.2,
    reasons: ["Needs a refresh"],
    business: { name: "Soak Co", title: "Soak Co Home" },
    scores: {
      visual: { score_0_to_10: 3.0, confidence: 0.9, grade: "dated", label: "Dated" },
      navigation: { score_0_to_10: 5.0, confidence: 0.8, grade: "workable", label: "Workable" },
      credibility: { score_0_to_10: 4.0, confidence: 0.8, grade: "weak", label: "Weak" },
    },
    category: { name: "services", confidence: 0.9 },
    design_era: { name: "2012_2017", confidence: 0.8 },
    signals: {},
    contact: { emails: [], phones: [] },
  } as unknown as Report;
}

test("200-URL soak finishes all URLs with zero resource-caused UNSCORED, <15 QStash msgs, and <12 Redis cmds/URL", async (t) => {
  const savedEnv = { ...process.env };
  const db = new FakeRedis();
  setRedisForTest(db.asRedis());
  t.after(() => {
    setRedisForTest(null);
    process.env = savedEnv;
  });

  process.env.FIRECRAWL_API_KEYS = "fc-soak-1";
  process.env.GEMINI_API_KEYS = "AIza-soak-1";
  process.env.SITESCOUT_API_TOKEN = "tok";
  const settings = loadSettings();

  let simNow = 1_700_000_000_000;
  let creditsAvailable = true;
  const resetAtMs = simNow + 120_000;

  const credits = new FirecrawlCredits({
    keys: ["fc-soak-1"],
    nowFn: () => simNow,
    useRedis: false,
    fetchFn: async () =>
      new Response(
        JSON.stringify({
          success: true,
          data: {
            remainingCredits: creditsAvailable ? 1000 : 0,
            planCredits: 1000,
            billingPeriodStart: "2026-11-01T00:00:00Z",
            billingPeriodEnd: new Date(resetAtMs).toISOString(),
          },
        }),
        { status: 200 },
      ),
  });

  const quotaBook = new RedisQuotaBook(
    db.asRedis(),
    { tokensPerKey: 45_000, requestsPerKey: 180, tokensTotal: 45_000, requestsTotal: 180 },
    "ss:test:soak",
  );
  const quota = new QuotaGuard(quotaBook, {
    keys: ["AIza-soak-1"],
    nowFn: () => simNow,
  });

  const deps: AnalyzeDeps = {
    settings,
    firecrawl: new KeyPool(["fc-soak-1"], "Firecrawl"),
    gemini: new KeyPool(["AIza-soak-1"], "Gemini"),
    quota,
    credits,
  };

  const totalUrls = 200;
  const urls = Array.from({ length: totalUrls }, (_, i) => `https://soak-${i}.example`);
  const meta = await createJob(urls, false, CONFIG);

  // Fault injection tracking
  let analyzeCalls = 0;
  let injected402 = false;
  const site500Indices = new Set([7, 53, 99, 141]);
  const injectedFc429At = new Set([25, 88]);
  const injectedGeminiMinAt = new Set([40, 110]);
  const injectedGeminiDayAt = new Set([130]);
  const resourceErroredUrls = new Set<string>();

  const analyzeMock: NonNullable<Parameters<typeof runChunk>[1]>["analyze"] = async (url) => {
    analyzeCalls += 1;
    // Advance clock per URL so 200 URLs naturally span multiple chunks (~1.4s per item).
    simNow += 1_400;

    // Permanent target site 500 error (these MUST record UNSCORED failedReport).
    const idxMatch = /soak-(\d+)\.example/.exec(url);
    const idx = idxMatch ? Number(idxMatch[1]) : -1;
    if (site500Indices.has(idx)) {
      throw new Error("Target returned HTTP 500 Internal Server Error");
    }

    // One-shot Firecrawl 402 credit exhaustion -> triggers pause + later auto-resume.
    if (!injected402 && analyzeCalls === 18) {
      injected402 = true;
      creditsAvailable = false;
      await credits.markExhausted("fc-soak-1");
      resourceErroredUrls.add(url);
      throw new FirecrawlCreditsError("Out of Firecrawl credits (402)", resetAtMs);
    }

    if (injectedFc429At.has(analyzeCalls)) {
      resourceErroredUrls.add(url);
      throw new FirecrawlRateLimitError("Firecrawl 429 burst limit", 20_000);
    }
    if (injectedGeminiMinAt.has(analyzeCalls)) {
      resourceErroredUrls.add(url);
      throw new QuotaDeferredError("Gemini minute quota", { retryAfterMs: 20_000, scope: "minute" });
    }
    if (injectedGeminiDayAt.has(analyzeCalls)) {
      resourceErroredUrls.add(url);
      throw new QuotaDeferredError("Gemini daily quota", { retryAfterMs: 45_000, scope: "day" });
    }

    return makeSuccessReport(url);
  };

  let qstashMessages = 1; // initial trigger chunk from POST /v1/jobs
  let chunkIterations = 0;
  let lastPlan: { kind: "chunk" | "wake" | "none"; jobId?: string; wakeAtMs?: number; delaySeconds?: number } = {
    kind: "chunk",
    jobId: meta.id,
  };

  const cmdsBefore = db.commandCount;

  while (lastPlan.kind !== "none" && chunkIterations < 25) {
    chunkIterations += 1;
    let recordedPlan: typeof lastPlan = { kind: "none" };
    const result = await runChunk(deps, {
      preferredJobId: meta.id,
      config: CONFIG,
      nowFn: () => simNow,
      analyze: analyzeMock,
      scheduleNext: async (plan) => {
        recordedPlan = plan;
        if (plan.kind === "chunk" || plan.kind === "wake") {
          qstashMessages += 1;
        }
      },
    });
    assert.equal(result.skipped, false);
    lastPlan = recordedPlan;

    if (lastPlan.kind === "wake") {
      simNow = Math.max(simNow + 1_000, (lastPlan.wakeAtMs ?? simNow) + 1_000);
      // Simulate Firecrawl credits becoming available again when billing period resumes.
      if (!creditsAvailable && simNow >= resetAtMs) {
        creditsAvailable = true;
        await credits.invalidateAll();
      }
    } else if (lastPlan.kind === "chunk") {
      simNow += 500;
    }
  }

  const workerCommands = db.commandCount - cmdsBefore;
  const commandsPerUrl = workerCommands / totalUrls;

  // (a) All 200 reports saved, exact index coverage 0..199, completed status.
  const finalMeta = await readMeta(meta.id);
  assert.equal(finalMeta?.status, "completed");
  const counters = await readCounters(meta.id);
  assert.equal(counters.done, totalUrls);

  const entries = await readJobResultsRange(meta.id, 0, totalUrls);
  assert.equal(entries.length, totalUrls);
  for (let i = 0; i < totalUrls; i += 1) {
    const entry = entries[i];
    assert.ok(entry, `missing report at index ${i}`);
    assert.equal(entry.index, i);
    assert.equal(entry.report.input_url, urls[i]);
    if (site500Indices.has(i)) {
      assert.equal(entry.report.verdict, "UNSCORED");
    } else {
      assert.equal(
        entry.report.verdict,
        "REACH_OUT",
        `index ${i} (${entry.report.input_url}) got ${entry.report.verdict} instead of REACH_OUT`,
      );
    }
  }

  // (b) Zero UNSCORED caused by resource errors.
  for (const url of resourceErroredUrls) {
    const match = entries.find((e) => e.report.input_url === url);
    assert.ok(match, `resource-errored URL ${url} must still complete`);
    assert.notEqual(match?.report.verdict, "UNSCORED", `${url} suffered UNSCORED after a resource error`);
  }

  // (c) Fewer than 15 QStash continuation/wake messages for 200 URLs.
  assert.ok(qstashMessages < 15, `expected <15 QStash messages, got ${qstashMessages}`);

  // (d) Fewer than 12 Redis commands per URL during execution.
  assert.ok(commandsPerUrl < 12, `expected <12 Redis commands/URL, got ${commandsPerUrl.toFixed(2)}`);
});
