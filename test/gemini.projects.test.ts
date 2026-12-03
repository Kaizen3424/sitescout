/**
 * Tests for Gemini project grouping, 1-Lua pair reservation, 30s clustered-429
 * auto-detection & `/health` suggestion, midnight Pacific daily cooldowns,
 * and 401/403 key-only invalidation.
 */
import assert from "node:assert/strict";
import test from "node:test";

import api from "../api/index.js";
import { resetJobConfig } from "../api/_lib/jobs.js";
import { resetListSettings, resetListStore } from "../api/_lib/lists.js";
import {
  keyHash,
  millisecondsUntilPacificMidnight,
  QuotaGuard,
  RedisQuotaBook,
  type QuotaLimits,
} from "../api/_lib/quota.js";
import { setRedisForTest } from "../api/_lib/redis.js";
import { getRuntime, resetRuntime } from "../api/_lib/runtime.js";
import { FakeRedis } from "./helpers/fake-redis.js";

const BASE_LIMITS: QuotaLimits = {
  tokensPerKey: 45_000,
  requestsPerKey: 180,
  tokensTotal: 45_000,
  requestsTotal: 180,
};

test("per-key default project scales global budget per key and keeps keys independent", async (t) => {
  const db = new FakeRedis();
  const keys = ["AIza-def-1", "AIza-def-2", "AIza-def-3", "AIza-def-4"];
  const now = Date.now();
  const book = new RedisQuotaBook(db.asRedis(), BASE_LIMITS, "ss:test:gp:def");
  const guard = new QuotaGuard(book, {
    keys,
    scaleGlobalByProjects: true,
    nowFn: () => now,
  });

  t.after(() => setRedisForTest(null));

  // Exhaust key 0's minute cooldown -> key 1 remains available!
  await guard.noteRateLimited(keys[0]!, { retryAfterMs: 30_000, scope: "minute" });
  assert.equal(await guard.available(keys[0]!), false);
  assert.equal(await guard.available(keys[1]!), true);
  assert.equal((await guard.preflight(keys)).status, "ok");

  const rep = await guard.report(keys);
  assert.equal(rep.projects.length, 4);
  assert.equal(rep.tokensPerMinute, 4 * 45_000);
  assert.equal(rep.requestsPerMinute, 4 * 180);
  assert.ok(rep.projects.every((p) => p.source === "default"));
  assert.equal(rep.suggestedProjects, null);
});

test("explicit SITESCOUT_GEMINI_PROJECTS='0,0,1,2' groups keys 0+1 and scales global by 3 distinct projects", async () => {
  const db = new FakeRedis();
  const keys = ["AIza-exp-0a", "AIza-exp-0b", "AIza-exp-1", "AIza-exp-2"];
  const now = Date.now();
  const book = new RedisQuotaBook(db.asRedis(), BASE_LIMITS, "ss:test:gp:exp");
  const guard = new QuotaGuard(book, {
    keys,
    explicitProjectsRaw: "0,0,1,2",
    scaleGlobalByProjects: true,
    nowFn: () => now,
  });

  // Hitting a rate limit on key 0 ALSO cools down teammate key 1 (same project p_0), NOT key 2.
  await guard.noteRateLimited(keys[0]!, { retryAfterMs: 25_000, scope: "minute" });
  assert.equal(await guard.available(keys[0]!), false);
  assert.equal(await guard.available(keys[1]!), false);
  assert.equal(await guard.available(keys[2]!), true);

  const rep = await guard.report(keys);
  assert.equal(rep.projects.length, 3);
  assert.equal(rep.tokensPerMinute, 3 * 45_000);
  assert.equal(rep.requestsPerMinute, 3 * 180);
  assert.equal(rep.projects[0]?.id, "p_0");
  assert.equal(rep.projects[0]?.source, "explicit");
  assert.deepEqual(rep.projects[0]?.keys, [keyHash(keys[0]!), keyHash(keys[1]!)]);
  assert.equal(rep.suggestedProjects, null);
});

test("clustered 429s within 30s auto-detect suspected shared project and surface suggested_gemini_projects on /health", async (t) => {
  const savedEnv = { ...process.env };
  const originalFetch = globalThis.fetch;
  const db = new FakeRedis();
  setRedisForTest(db.asRedis());
  resetRuntime();
  resetJobConfig();
  resetListSettings();
  resetListStore();

  t.after(() => {
    setRedisForTest(null);
    resetRuntime();
    resetJobConfig();
    resetListSettings();
    resetListStore();
    globalThis.fetch = originalFetch;
    process.env = savedEnv;
  });

  const keys = ["AIza-clus-a", "AIza-clus-b", "AIza-clus-c"];
  process.env.FIRECRAWL_API_KEYS = "fc-clus-1";
  process.env.GEMINI_API_KEYS = keys.join(",");
  process.env.SITESCOUT_API_TOKEN = "tok";
  delete process.env.SITESCOUT_GEMINI_PROJECTS;

  globalThis.fetch = async (input) => {
    const u = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    if (u.includes("credit-usage")) {
      return new Response(
        JSON.stringify({
          success: true,
          data: { remainingCredits: 500, planCredits: 500, billingPeriodStart: "2026-11-01T00:00:00Z" },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    return new Response("{}", { status: 404 });
  };

  // Use the runtime's QuotaGuard backed by FakeRedis so `/health` reads the exact cluster state.
  const runtime = getRuntime();
  await runtime.quota.noteRateLimited(keys[0]!, { retryAfterMs: 20_000, scope: "minute" });
  await runtime.quota.noteRateLimited(keys[1]!, { retryAfterMs: 20_000, scope: "minute" });

  // Suspected group now merges keys[0] and keys[1], while keys[2] stays separate!
  assert.equal(await runtime.quota.available(keys[0]!), false);
  assert.equal(await runtime.quota.available(keys[1]!), false);
  assert.equal(await runtime.quota.available(keys[2]!), true);

  const res = await api.fetch(new Request("https://sitescout.test/health"));
  assert.equal(res.status, 200);
  const body = (await res.json()) as {
    quota: {
      suggested_gemini_projects: string | null;
      projects: { source: string; keys: string[] }[];
    };
  };
  assert.equal(body.quota.suggested_gemini_projects, "0,0,1");
  assert.ok(body.quota.projects.some((p) => p.source === "suspected_shared" && p.keys.length === 2));
});

test("midnight Pacific daily cooldown persists per project and preflight reports daily reset", async () => {
  const db = new FakeRedis();
  const keys = ["AIza-day-1", "AIza-day-2"];
  const fixedSample = Date.UTC(2026, 10, 15, 19, 30, 0); // 11:30 AM PST (UTC-8)
  const fixedMsLeft = millisecondsUntilPacificMidnight(fixedSample);
  // Expect ~12.5 hours (+5 min jitter buffer) in ms
  assert.ok(fixedMsLeft >= 12 * 3_600_000 && fixedMsLeft <= 13 * 3_600_000, `unexpected msLeft=${fixedMsLeft}`);

  const now = Date.now();
  const msLeft = millisecondsUntilPacificMidnight(now);
  const book = new RedisQuotaBook(db.asRedis(), BASE_LIMITS, "ss:test:gp:day");
  const guard = new QuotaGuard(book, {
    keys,
    explicitProjectsRaw: "0,1",
    nowFn: () => now,
  });

  // Mark only project 0 daily-exhausted -> project 1 keeps preflight "ok".
  await guard.noteRateLimited(keys[0]!, {
    retryAfterMs: msLeft,
    scope: "day",
    dimensions: { model: "gemini-2.5-flash", quotaMetric: "generate_content_free_tier_requests" },
  });
  assert.equal(await guard.available(keys[0]!), false);
  assert.equal(await guard.available(keys[1]!), true);
  assert.equal((await guard.preflight(keys)).status, "ok");

  // Also exhaust project 1 daily -> preflight reports status: "daily" with resumeAtMs > now.
  await guard.noteRateLimited(keys[1]!, { retryAfterMs: msLeft, scope: "day" });
  const pf = await guard.preflight(keys);
  assert.equal(pf.status, "daily");
  if (pf.status === "daily") {
    assert.ok(pf.resumeAtMs >= now + msLeft - 5_000);
  }
});

test("401/403 retires only the bad key without cooling project or sibling key", async () => {
  const db = new FakeRedis();
  const keys = ["AIza-bad", "AIza-good"];
  const book = new RedisQuotaBook(db.asRedis(), BASE_LIMITS, "ss:test:gp:inv");
  const guard = new QuotaGuard(book, {
    keys,
    explicitProjectsRaw: "0,0", // same project!
  });

  await guard.noteKeyInvalid(keys[0]!);
  assert.equal(await guard.available(keys[0]!), false);
  assert.equal(await guard.available(keys[1]!), true, "sibling in same project must stay usable");
  assert.equal((await guard.preflight(keys)).status, "ok");

  // If ALL keys are dead -> preflight returns keys_invalid.
  await guard.noteKeyInvalid(keys[1]!);
  assert.equal((await guard.preflight(keys)).status, "keys_invalid");
});

test("acquire performs exactly 1 Lua eval reservation per call (project + global paired)", async () => {
  const db = new FakeRedis();
  const redis = db.asRedis();
  let evalCount = 0;
  const wrappedRedis = new Proxy(redis, {
    get(target, prop, receiver) {
      if (prop === "eval") {
        return async (script: string, keys: string[], args: unknown[]) => {
          evalCount += 1;
          return target.eval(script, keys, args);
        };
      }
      const value = Reflect.get(target, prop, receiver);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });

  const keys = ["AIza-lua-1", "AIza-lua-2"];
  const book = new RedisQuotaBook(wrappedRedis, BASE_LIMITS, "ss:test:gp:lua");
  const guard = new QuotaGuard(book, {
    keys,
    explicitProjectsRaw: "0,1",
    scaleGlobalByProjects: true,
  });

  // Prime any cold read; measure pure acquire eval calls.
  evalCount = 0;
  const attempt = await guard.acquire(keys[0]!, 1_000);
  assert.equal(attempt.ok, true);
  assert.equal(evalCount, 1, "reservePair must use exactly one Lua eval for project + global");

  if (attempt.ok) {
    evalCount = 0;
    await guard.settle(attempt.grant, { promptTokenCount: 650 }, 1_000);
    assert.equal(evalCount, 1, "commitPair must use exactly one Lua eval");
  }
});
