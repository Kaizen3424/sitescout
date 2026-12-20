/**
 * Filter helpers, server-side batch filtering + facets, CSV location hints,
 * legacy summary inference, and live-list regression checks.
 */
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import test from "node:test";

import api from "../api/index.js";
import {
  UNKNOWN_FILTER,
  buildLocationFacets,
  designScore10Of,
  matchesFilters,
  parseFilterQuery,
} from "../api/_lib/filters.js";
import {
  createJob,
  hintsKey,
  readJobLocationHint,
  readMeta,
  resetJobConfig,
  saveReport,
  summariesKey,
  type JobConfig,
} from "../api/_lib/jobs.js";
import { enrichSummaryLocation, resetListSettings, resetListStore, type SiteSummary } from "../api/_lib/lists.js";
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

function makeLocationReport(
  url: string,
  opts: {
    verdict?: Report["verdict"];
    designQuality: number | null;
    visual: number | null;
    city?: string | null;
    region?: string | null;
    source?: "jsonld" | "csv" | "url" | null;
  },
): Report {
  const verdict = opts.verdict ?? "REACH_OUT";
  return {
    ...baseReport(url),
    final_url: `${url}/`,
    verdict,
    need_score: opts.designQuality === null ? null : Math.round((1 - opts.designQuality) * 1000) / 1000,
    design_quality: opts.designQuality,
    reasons: [`Checked ${url}`],
    business: { name: "Test Biz", title: "Test Biz" },
    scores:
      opts.visual === null
        ? undefined
        : {
            visual: { score_0_to_10: opts.visual },
            navigation: { score_0_to_10: opts.visual },
            credibility: { score_0_to_10: opts.visual },
          },
    location: {
      city: opts.city ?? null,
      region: opts.region ?? null,
      postal_code: null,
      country: opts.city || opts.region ? "NL" : null,
      source: opts.source ?? null,
    },
  } as unknown as Report;
}

test("filters: strict < 5 boundary, metric switching, null exclusion, and __unknown__", () => {
  assert.equal(designScore10Of(0.5), 5.0);
  assert.equal(designScore10Of(0.494), 4.9);
  assert.equal(designScore10Of(0.495), 5.0);
  assert.equal(designScore10Of(null), null);

  const items = [
    { verdict: "REACH_OUT", region: "Overijssel", city: "Zwolle", design_quality: 0.49, visual: 4.5, need_score: 0.51 },
    { verdict: "REACH_OUT", region: "Overijssel", city: "Enschede", design_quality: 0.5, visual: 5.0, need_score: 0.5 },
    { verdict: "MAYBE", region: "Friesland", city: "Leeuwarden", design_quality: 0.35, visual: 3.0, need_score: 0.65 },
    { verdict: "SITE_DOWN", region: "Overijssel", city: null, design_quality: null, visual: null, need_score: null },
    { verdict: "REACH_OUT", region: null, city: null, design_quality: 0.4, visual: 3.8, need_score: 0.6 },
  ];

  // Overijssel + design < 5 -> excludes 5.0 AND SITE_DOWN (null)
  const ovBelow5 = items.filter((i) =>
    matchesFilters(i, { region: "Overijssel", scoreMetric: "design", maxScore: 5, maxOp: "lt" }),
  );
  assert.equal(ovBelow5.length, 1);
  assert.equal(ovBelow5[0]?.city, "Zwolle");

  // Inclusive <= 5 includes Enschede (5.0)
  const ovLte5 = items.filter((i) =>
    matchesFilters(i, { region: "Overijssel", scoreMetric: "design", maxScore: 5, maxOp: "lte" }),
  );
  assert.equal(ovLte5.length, 2);

  // Diacritic-insensitive region matching
  const fryslan = items.filter((i) => matchesFilters(i, { region: "Fryslân" }));
  assert.equal(fryslan.length, 0); // canonical value stored is Friesland
  const fr = items.filter((i) => matchesFilters(i, { region: "friesland" }));
  assert.equal(fr.length, 1);

  // Unknown region
  const unk = items.filter((i) => matchesFilters(i, { region: UNKNOWN_FILTER }));
  assert.equal(unk.length, 1);

  // Facets
  const facets = buildLocationFacets(items);
  assert.equal(facets.regions[0]?.value, "Overijssel");
  assert.equal(facets.regions[0]?.count, 3);
  assert.equal(facets.unknownRegions, 1);
  assert.equal(facets.unknownCities, 2);

  // Validation
  assert.ok(parseFilterQuery(new URLSearchParams("scoreMetric=bad")).error);
  assert.ok(parseFilterQuery(new URLSearchParams("minScore=abc")).error);
  assert.ok(parseFilterQuery(new URLSearchParams("scoreMetric=need&maxScore=5")).error);
  assert.ok(parseFilterQuery(new URLSearchParams("scoreMaxOp=gt")).error);
});

test("GET /v1/jobs/:id/results filters 1,000-URL batch, computes facets, and enriches legacy summaries", async (t) => {
  const saved = { ...process.env };
  const db = new FakeRedis();
  setRedisForTest(db.asRedis());

  process.env.FIRECRAWL_API_KEYS = "fc-test";
  process.env.GEMINI_API_KEYS = "AIza-test";
  process.env.SITESCOUT_API_TOKEN = "tok";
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

  const urls = Array.from({ length: 1000 }, (_, i) => `https://lead-${i}.nl`);
  const job = await createJob(urls, false, TEST_CONFIG);

  for (let i = 0; i < 1000; i += 1) {
    if (i < 30) {
      await saveReport(
        job.id,
        i,
        makeLocationReport(urls[i]!, {
          designQuality: i < 12 ? 0.42 : 0.68,
          visual: i < 12 ? 3.5 : 7.0,
          city: i % 2 === 0 ? "Zwolle" : "Enschede",
          region: "Overijssel",
          source: "jsonld",
        }),
        TEST_CONFIG,
      );
    } else {
      await saveReport(
        job.id,
        i,
        makeLocationReport(urls[i]!, {
          designQuality: 0.4,
          visual: 3.5,
          city: "Amsterdam",
          region: "Noord-Holland",
          source: "jsonld",
        }),
        TEST_CONFIG,
      );
    }
  }

  // Overwrite index 999 with a legacy summary missing location_source.
  await db.hset(summariesKey(job.id), {
    "999": JSON.stringify({
      index: 999,
      input_url: "https://makelaar-deventer.nl",
      final_url: "https://makelaar-deventer.nl/",
      verdict: "REACH_OUT",
      need_score: 0.65,
      design_quality: 0.35,
      visual: 3.0,
      navigation: 4.0,
      credibility: 4.0,
      business_name: "Deventer Makelaar",
      business_title: "Deventer Makelaar",
      category: null,
      design_era: null,
      platform: null,
      reason: "Dated",
      contactable: true,
      analyzed_at: "2026-11-01T00:00:00Z",
      elapsed_s: 1,
    }),
  });

  const res = await api.fetch(
    new Request(
      `https://sitescout.test/v1/jobs/${job.id}/results?region=Overijssel&scoreMetric=design&maxScore=5&scoreMaxOp=lt&facets=1&limit=50`,
    ),
  );
  assert.equal(res.status, 200);
  const body = (await res.json()) as Record<string, unknown>;
  assert.equal(body.total, 13); // 12 Zwolle/Enschede + 1 legacy Deventer!
  const facets = body.facets as { regions: Array<{ value: string; count: number }> };
  const ovFacet = facets.regions.find((r) => r.value === "Overijssel");
  assert.equal(ovFacet?.count, 31);

  const cityRes = await api.fetch(
    new Request(
      `https://sitescout.test/v1/jobs/${job.id}/results?region=Overijssel&city=Deventer`,
    ),
  );
  assert.equal(cityRes.status, 200);
  const cityBody = (await cityRes.json()) as { total: number; results: Array<{ city: string }> };
  assert.equal(cityBody.total, 1);
  assert.equal(cityBody.results[0]?.city, "Deventer");

  const badRes = await api.fetch(
    new Request(`https://sitescout.test/v1/jobs/${job.id}/results?scoreMetric=invalid`),
  );
  assert.equal(badRes.status, 400);
});

test("POST /v1/jobs stores CSV location hints in ss:job:<id>:m and DELETE removes them", async (t) => {
  const saved = { ...process.env };
  const db = new FakeRedis();
  setRedisForTest(db.asRedis());

  process.env.FIRECRAWL_API_KEYS = "fc-test";
  process.env.GEMINI_API_KEYS = "AIza-test";
  process.env.SITESCOUT_API_TOKEN = "tok";
  process.env.UPSTASH_REDIS_REST_URL = "https://fake.upstash.io";
  process.env.UPSTASH_REDIS_REST_TOKEN = "fake-token";
  process.env.QSTASH_TOKEN = "qstash-tok";
  process.env.QSTASH_CURRENT_SIGNING_KEY = "sig_cur";
  process.env.QSTASH_NEXT_SIGNING_KEY = "sig_next";
  process.env.SITESCOUT_PUBLIC_ORIGIN = "https://sitescout.test";
  process.env.SITESCOUT_JOBS_INLINE = "0";
  delete process.env.SITESCOUT_LIST_KEY;
  resetJobConfig();
  resetRuntime();
  resetListSettings();
  resetListStore();

  const origFetch = globalThis.fetch;
  globalThis.fetch = async (input) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    if (url.includes("credit-usage")) {
      return new Response(JSON.stringify({ success: true, data: { remainingCredits: 100, planCredits: 500 } }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    return new Response(JSON.stringify({ messageId: "msg_1" }), { status: 200 });
  };

  t.after(() => {
    globalThis.fetch = origFetch;
    process.env = saved;
    setRedisForTest(null);
    resetJobConfig();
    resetRuntime();
    resetListSettings();
    resetListStore();
  });

  const createRes = await api.fetch(
    new Request("https://sitescout.test/v1/jobs", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        urls: ["https://hint-test.nl"],
        locations: { "https://hint-test.nl": { city: "Zwolle", region: "Overijssel" } },
      }),
    }),
  );
  assert.equal(createRes.status, 201);
  const created = (await createRes.json()) as { job: { id: string } };
  const jobId = created.job.id;

  const meta = await readMeta(jobId);
  assert.equal(meta?.hasHints, true);
  assert.deepEqual(await readJobLocationHint(jobId, 0), { city: "Zwolle", region: "Overijssel" });

  const delRes = await api.fetch(new Request(`https://sitescout.test/v1/jobs/${jobId}`, { method: "DELETE" }));
  assert.equal(delRes.status, 200);
  assert.equal(await db.hget(hintsKey(jobId), "0"), null);
});

const liveListPath =
  "C:\\Users\\am\\.gemini\\antigravity-cli\\brain\\661f33d1-7a7a-4167-a1a8-eed8b7f1c2c5\\scratch\\live-list.json";

test("live-list snapshot replay (GjEHLnDZhNffwbyIpt6W9g)", { skip: !existsSync(liveListPath) }, () => {
  const raw = JSON.parse(readFileSync(liveListPath, "utf8")) as { sites: SiteSummary[] };
  const enriched = raw.sites.map(enrichSummaryLocation);
  const withLocation = enriched.filter((s) => Boolean(s.city || s.region));
  assert.ok(withLocation.length >= 530, `expected >= 530 located sites, got ${withLocation.length}`);

  const designBelow5 = enriched.filter((s) =>
    matchesFilters(s, { scoreMetric: "design", maxScore: 5, maxOp: "lt" }),
  );
  assert.equal(designBelow5.length, 37);

  const benuw = designBelow5.find((s) => s.host === "benuwmakelaar.nl");
  assert.ok(benuw);
  assert.equal(benuw.city, "Amsterdam");
  assert.equal(benuw.region, "Noord-Holland");
  assert.equal(benuw.locationSource, "phone");

  const visualBelow5 = enriched.filter((s) =>
    matchesFilters(s, { scoreMetric: "visual", maxScore: 5, maxOp: "lt" }),
  );
  assert.equal(visualBelow5.length, 75);

  const overijssel = enriched.filter((s) => matchesFilters(s, { region: "Overijssel" }));
  assert.equal(overijssel.length, 0);
});
