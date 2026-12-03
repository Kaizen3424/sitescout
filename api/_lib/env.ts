/** Settings: everything configurable through environment variables. */
import { ConfigError } from "./errors.js";

export const API_VERSION = "2.0.0";
export const USER_AGENT = "sitescout-api/2.0";

export type ImageResolution = "low" | "medium" | "high" | "ultra_high";

export interface Settings {
  firecrawlKeys: string[];
  geminiKeys: string[];
  apiToken: string;
  decisionModel: string;
  viewportW: number;
  viewportH: number;
  waitForMs: number;
  scrapeTimeoutMs: number;
  captureAttempts: number;
  httpRetries: number;
  backoffBase: number;
  imageResolution: ImageResolution;
  reachOutThreshold: number;
  maybeThreshold: number;
  minConfidence: number;
  decisionCacheTtlHours: number;
  maxUrls: number;
  concurrency: number;
  requestDeadlineMs: number;
  maxImageBytes: number;
  /** How many different Gemini keys one Decisions call may try. */
  maxKeyAttempts: number;
  /** Input tokens per minute that all Gemini keys may spend together. */
  geminiTokensPerMinute: number;
  /** Requests per minute that all Gemini keys may make together. */
  geminiRequestsPerMinute: number;
  /** Explicit global override from SITESCOUT_GEMINI_TOKENS_PER_MINUTE, or null to scale with projects. */
  geminiTokensPerMinuteExplicit: number | null;
  /** Explicit global override from SITESCOUT_GEMINI_REQUESTS_PER_MINUTE, or null to scale with projects. */
  geminiRequestsPerMinuteExplicit: number | null;
  /** Optional comma-separated project map in GEMINI_API_KEYS order (e.g. "0,0,1,2"). */
  geminiProjectsRaw: string;
  /** Input tokens per minute for a single key (one Cloud project). */
  geminiTokensPerKey: number;
  /** Requests per minute for a single key. */
  geminiRequestsPerKey: number;
  /** First waiting time when a URL is put back in the queue. */
  quotaRetryBaseMs: number;
  /** After this many quota deferrals a URL is reported as unscored. */
  quotaMaxAttempts: number;
}

function envNumber(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === "") return fallback;
  const value = Number(raw);
  return Number.isFinite(value) ? value : fallback;
}

function envText(name: string, fallback: string): string {
  const raw = process.env[name];
  return raw === undefined || raw.trim() === "" ? fallback : raw.trim();
}

/** First non-empty env var wins; keys may be separated by commas, semicolons or spaces. */
function readKeys(...names: string[]): string[] {
  for (const name of names) {
    const raw = process.env[name];
    if (!raw || raw.trim() === "") continue;
    const keys = raw
      .trim()
      .split(/[,;\s]+/)
      .map((k) => k.trim())
      .filter(Boolean);
    if (keys.length > 0) return [...new Set(keys)];
  }
  return [];
}

function readResolution(): ImageResolution {
  const raw = envText("SITESCOUT_IMAGE_RESOLUTION", "high").toLowerCase();
  return raw === "low" || raw === "medium" || raw === "high" || raw === "ultra_high" ? raw : "high";
}

function hasEnv(name: string): boolean {
  const raw = process.env[name];
  return raw !== undefined && raw.trim() !== "";
}

/** Counts distinct configured Gemini projects (defaults to one project per key). */
function configuredProjectCount(keys: string[], rawProjects: string): number {
  if (!rawProjects.trim()) return Math.max(1, keys.length);
  const parts = rawProjects
    .trim()
    .split(/[,;\s]+/)
    .map((p) => p.trim())
    .filter(Boolean);
  const labels = new Set<string>();
  keys.forEach((_key, index) => {
    labels.add(parts[index] ?? `key_${index}`);
  });
  return Math.max(1, labels.size);
}

export function loadSettings(): Settings {
  const firecrawlKeys = readKeys("FIRECRAWL_API_KEYS", "FIRECRAWL_API_KEY");
  const geminiKeys = readKeys("GEMINI_API_KEYS", "GEMINI_API_KEY", "GOOGLE_API_KEY");
  const apiToken = envText("SITESCOUT_API_TOKEN", "");

  const missing: string[] = [];
  if (firecrawlKeys.length === 0) missing.push("FIRECRAWL_API_KEYS");
  if (geminiKeys.length === 0) missing.push("GEMINI_API_KEYS");
  if (!apiToken) missing.push("SITESCOUT_API_TOKEN");
  if (missing.length > 0) {
    throw new ConfigError(
      `Missing environment variables: ${missing.join(", ")}. ` +
        "Locally put them in .env.local; in production add them in the Vercel dashboard " +
        "under Settings > Environment Variables.",
    );
  }

  const geminiProjectsRaw = envText("SITESCOUT_GEMINI_PROJECTS", "");
  const geminiTokensPerKey = Math.max(1_000, envNumber("SITESCOUT_GEMINI_TOKENS_PER_KEY", 45_000));
  const geminiRequestsPerKey = Math.max(1, envNumber("SITESCOUT_GEMINI_REQUESTS_PER_KEY", 180));
  const projects = configuredProjectCount(geminiKeys, geminiProjectsRaw);
  const geminiTokensPerMinuteExplicit = hasEnv("SITESCOUT_GEMINI_TOKENS_PER_MINUTE")
    ? Math.max(1_000, envNumber("SITESCOUT_GEMINI_TOKENS_PER_MINUTE", projects * geminiTokensPerKey))
    : null;
  const geminiRequestsPerMinuteExplicit = hasEnv("SITESCOUT_GEMINI_REQUESTS_PER_MINUTE")
    ? Math.max(1, envNumber("SITESCOUT_GEMINI_REQUESTS_PER_MINUTE", projects * geminiRequestsPerKey))
    : null;

  return {
    firecrawlKeys,
    geminiKeys,
    apiToken,
    decisionModel: envText("SITESCOUT_MODEL", "gemini-decision-1"),
    viewportW: envNumber("SITESCOUT_VIEWPORT_W", 1440),
    viewportH: envNumber("SITESCOUT_VIEWPORT_H", 900),
    waitForMs: envNumber("SITESCOUT_WAIT_MS", 2500),
    scrapeTimeoutMs: envNumber("SITESCOUT_SCRAPE_TIMEOUT_MS", 60_000),
    captureAttempts: envNumber("SITESCOUT_CAPTURE_ATTEMPTS", 2),
    httpRetries: envNumber("SITESCOUT_HTTP_RETRIES", 3),
    backoffBase: envNumber("SITESCOUT_BACKOFF_BASE", 1.5),
    imageResolution: readResolution(),
    // Fitted to the owner's own bad/ok/good ratings (calibration/results.json).
    reachOutThreshold: envNumber("SITESCOUT_REACH_OUT_THRESHOLD", 0.2),
    maybeThreshold: envNumber("SITESCOUT_MAYBE_THRESHOLD", 0.1),
    minConfidence: envNumber("SITESCOUT_MIN_CONFIDENCE", 0.55),
    decisionCacheTtlHours: envNumber("SITESCOUT_DECISION_CACHE_TTL_HOURS", 72),
    maxUrls: Math.max(1, Math.min(envNumber("SITESCOUT_MAX_URLS", 5), 10)),
    concurrency: Math.max(1, Math.min(envNumber("SITESCOUT_CONCURRENCY", 3), 5)),
    // Vercel Hobby kills a request at 300 s, so the internal budget stays below
    // that no matter what the environment says.
    requestDeadlineMs: Math.max(
      5_000,
      Math.min(envNumber("SITESCOUT_REQUEST_DEADLINE_MS", 270_000), 280_000),
    ),
    // Google's inline limit is 20 MB; stay just below it instead of shrinking anything.
    maxImageBytes: envNumber("SITESCOUT_MAX_IMAGE_BYTES", 18 * 1024 * 1024),
    // Three keys per call is plenty: a 429 that survives three well-spaced
    // attempts means the project itself is out of quota, not that key four
    // will save us.
    maxKeyAttempts: Math.max(1, Math.min(envNumber("SITESCOUT_MAX_KEY_ATTEMPTS", 3), 14)),
    // The free tier of the decision model allows 50,000 input tokens and 200
    // requests per minute per Cloud project. Global budget defaults to
    // projects * per-project budget unless overridden explicitly.
    geminiTokensPerMinute: geminiTokensPerMinuteExplicit ?? projects * geminiTokensPerKey,
    geminiRequestsPerMinute: geminiRequestsPerMinuteExplicit ?? projects * geminiRequestsPerKey,
    geminiTokensPerMinuteExplicit,
    geminiRequestsPerMinuteExplicit,
    geminiProjectsRaw,
    geminiTokensPerKey,
    geminiRequestsPerKey,
    quotaRetryBaseMs: Math.max(15_000, envNumber("SITESCOUT_QUOTA_RETRY_BASE_MS", 120_000)),
    quotaMaxAttempts: Math.max(1, Math.min(envNumber("SITESCOUT_QUOTA_MAX_ATTEMPTS", 5), 12)),
  };
}
