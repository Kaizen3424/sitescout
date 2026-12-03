/**
 * Firecrawl credit-usage preflight, team grouping, 402 exhaustion failover,
 * 429 cooldown deferral, and 401/403 key retirement.
 */
import assert from "node:assert/strict";
import test from "node:test";

import { FirecrawlCredits, parseCreditUsagePayload } from "../api/_lib/credits.js";
import { loadSettings } from "../api/_lib/env.js";
import { FirecrawlCreditsError, FirecrawlRateLimitError } from "../api/_lib/errors.js";
import { captureSite } from "../api/_lib/firecrawl.js";
import { KeyPool } from "../api/_lib/keys.js";

test("parseCreditUsagePayload parses v2 credit-usage response", () => {
  const parsed = parseCreditUsagePayload({
    success: true,
    data: {
      remainingCredits: 420,
      planCredits: 500,
      billingPeriodStart: "2026-11-01T00:00:00Z",
      billingPeriodEnd: "2026-12-01T00:00:00Z",
    },
  });
  assert.deepEqual(parsed, {
    remaining: 420,
    planCredits: 500,
    periodStart: "2026-11-01T00:00:00.000Z",
    periodEnd: "2026-12-01T00:00:00.000Z",
  });
});

test("keys sharing planCredits + billingPeriodStart count once in effective credits and cache for 10 min", async () => {
  let now = 1_000_000;
  let calls = 0;

  const credits = new FirecrawlCredits({
    keys: ["fc-teamA-1", "fc-teamA-2", "fc-teamB-1"],
    nowFn: () => now,
    useRedis: false,
    fetchFn: async (_url, init) => {
      calls += 1;
      const auth = String((init?.headers as Record<string, string>)?.Authorization ?? "");
      if (auth.includes("teamA")) {
        return new Response(
          JSON.stringify({
            success: true,
            data: {
              remainingCredits: 300,
              planCredits: 500,
              billingPeriodStart: "2026-11-01T00:00:00Z",
              billingPeriodEnd: "2026-12-01T00:00:00Z",
            },
          }),
          { status: 200 },
        );
      }
      return new Response(
        JSON.stringify({
          success: true,
          data: {
            remainingCredits: 150,
            planCredits: 500,
            billingPeriodStart: "2026-11-05T00:00:00Z",
            billingPeriodEnd: "2026-12-05T00:00:00Z",
          },
        }),
        { status: 200 },
      );
    },
  });

  const pf1 = await credits.preflight();
  assert.equal(calls, 3);
  assert.equal(pf1.teams.length, 2, "two unique teams");
  assert.equal(pf1.totalEffectiveCredits, 450, "300 + 150 (team A counted once)");

  // Within 10-min cache window: zero HTTP calls.
  now += 5 * 60_000;
  const pf2 = await credits.preflight();
  assert.equal(calls, 3);
  assert.equal(pf2.totalEffectiveCredits, 450);

  // After 10-min cache expires: refreshes.
  now += 6 * 60_000;
  await credits.preflight();
  assert.equal(calls, 6);
});

test("captureSite switches keys on 402 without failing URL, throws FirecrawlCreditsError when all exhausted, and FirecrawlRateLimitError on 429", async (t) => {
  const savedEnv = { ...process.env };
  const originalFetch = globalThis.fetch;
  t.after(() => {
    process.env = savedEnv;
    globalThis.fetch = originalFetch;
  });

  process.env.FIRECRAWL_API_KEYS = "fc-key-1,fc-key-2";
  process.env.GEMINI_API_KEYS = "AIza-1";
  process.env.SITESCOUT_API_TOKEN = "tok";
  process.env.SITESCOUT_HTTP_RETRIES = "0";
  process.env.SITESCOUT_CAPTURE_ATTEMPTS = "1";
  const settings = loadSettings();

  // Case 1: first-picked key returns 402, switches to second key which succeeds!
  const tinyPng = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=",
    "base64",
  );
  const triedKeys: string[] = [];
  let exhaustedKey = "";

  const credits1 = new FirecrawlCredits({
    keys: ["fc-key-1", "fc-key-2"],
    useRedis: false,
    fetchFn: async (_url, init) => {
      const auth = String((init?.headers as Record<string, string>)?.Authorization ?? "");
      const isExhausted = exhaustedKey ? auth.includes(exhaustedKey) : false;
      return new Response(
        JSON.stringify({
          success: true,
          data: {
            remainingCredits: isExhausted ? 0 : 100,
            planCredits: 500,
            billingPeriodStart: isExhausted ? "2026-11-01T00:00:00Z" : "2026-11-02T00:00:00Z",
            billingPeriodEnd: "2099-01-01T00:00:00Z",
          },
        }),
        { status: 200 },
      );
    },
  });

  globalThis.fetch = async (_input, init) => {
    const auth = String((init?.headers as Record<string, string>)?.Authorization ?? "");
    const key = auth.replace(/^Bearer\s+/, "");
    triedKeys.push(key);
    if (triedKeys.length === 1) {
      exhaustedKey = key;
      return new Response(JSON.stringify({ error: "Payment Required" }), { status: 402 });
    }
    return new Response(
      JSON.stringify({
        success: true,
        data: {
          rawHtml: "<html><body>Hi</body></html>",
          metadata: { statusCode: 200, url: "https://ok.example", title: "OK" },
          actions: { screenshots: [`data:image/png;base64,${tinyPng.toString("base64")}`] },
        },
      }),
      { status: 200 },
    );
  };

  const pool1 = new KeyPool(["fc-key-1", "fc-key-2"], "Firecrawl");
  const cap = await captureSite("https://ok.example", settings, pool1, false, {
    deadline: Date.now() + 30_000,
    credits: credits1,
    whenExhausted: "fail",
  });
  assert.equal(cap.finalUrl, "https://ok.example");
  assert.equal(triedKeys.length, 2);
  assert.equal(await credits1.isKeyUsable(triedKeys[0]!), false);
  assert.equal(await credits1.isKeyUsable(triedKeys[1]!), true);

  // Case 2: All keys 402 -> FirecrawlCreditsError with resumeAtMs
  const creditsAll402 = new FirecrawlCredits({
    keys: ["fc-key-1", "fc-key-2"],
    useRedis: false,
    fetchFn: async () =>
      new Response(
        JSON.stringify({
          success: true,
          data: {
            remainingCredits: 0,
            planCredits: 500,
            billingPeriodStart: "2026-11-01T00:00:00Z",
            billingPeriodEnd: "2099-02-01T00:00:00Z",
          },
        }),
        { status: 200 },
      ),
  });
  globalThis.fetch = async () => new Response(JSON.stringify({ error: "No credits" }), { status: 402 });
  const pool2 = new KeyPool(["fc-key-1", "fc-key-2"], "Firecrawl");
  await assert.rejects(
    captureSite("https://ok.example", settings, pool2, false, {
      deadline: Date.now() + 30_000,
      credits: creditsAll402,
      whenExhausted: "fail",
    }),
    (err: unknown) => {
      assert.ok(err instanceof FirecrawlCreditsError);
      assert.ok(err.resumeAtMs !== null);
      return true;
    },
  );

  // Case 3: All keys 429 -> FirecrawlRateLimitError (never CaptureError/UNSCORED)
  const credits429 = new FirecrawlCredits({
    keys: ["fc-key-1"],
    useRedis: false,
    fetchFn: async () =>
      new Response(
        JSON.stringify({
          success: true,
          data: { remainingCredits: 50, planCredits: 500 },
        }),
        { status: 200 },
      ),
  });
  globalThis.fetch = async () =>
    new Response(JSON.stringify({ error: "Rate limited" }), {
      status: 429,
      headers: { "retry-after": "30" },
    });
  const pool3 = new KeyPool(["fc-key-1"], "Firecrawl");
  await assert.rejects(
    captureSite("https://ok.example", settings, pool3, false, {
      deadline: Date.now() + 30_000,
      credits: credits429,
      whenExhausted: "fail",
    }),
    (err: unknown) => err instanceof FirecrawlRateLimitError,
  );
});
