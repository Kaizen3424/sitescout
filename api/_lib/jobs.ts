/**
 * Durable analysis jobs.
 *
 * A job holds 1-1,000 URLs in Upstash Redis across split keys so progress
 * polls stay under 10 KB, results paginate cleanly, and downloads stream in
 * batches of 200:
 *
 *   ss:job:<id>        hash   version, createdAt, firstUrl, total, fresh, status, ...
 *   ss:job:<id>:u      hash   "<index>" -> normalized URL
 *   ss:job:<id>:q      list   ready indices
 *   ss:job:<id>:p      zset   "<index>" -> lease expiry ms (in-flight)
 *   ss:job:<id>:w      zset   "<index>" -> due timestamp ms (waiting)
 *   ss:job:<id>:r      hash   "<index>" -> full report JSON
 *   ss:job:<id>:s      hash   "<index>" -> compact JobSummary JSON
 *   ss:job:<id>:c      hash   done, failed, and one counter per verdict
 *   ss:job:<id>:a      hash   "<index>" -> deferral attempts
 *   ss:job:<id>:log    list   last 200 JSON event entries
 *   ss:jobs:active     zset   jobId -> createdAt ms (no TTL; cleaned on finish)
 *   ss:worker:lease    string global chunk lease (SET NX PX 290s)
 */
import { createHash, randomBytes } from "node:crypto";
import { createGzip } from "node:zlib";
import { Client, Receiver } from "@upstash/qstash";
import { ConfigError } from "./errors.js";
import {
  buildLocationFacets,
  hasActiveFilters,
  matchesFilters,
  type FilterParams,
  type LocationFacets,
} from "./filters.js";
import { inferLocationFromMetadata, normalizeLocationHint } from "./location.js";
import { getRedis, redisCredentials, toRecord } from "./redis.js";
import { VERDICT_ORDER } from "./report.js";
import type { LocationHint, LocationSource, Report, Verdict } from "./types.js";

export type JobEngine = "legacy" | "queue";

export type JobStatus =
  | "queued"
  | "running"
  | "waiting"
  | "paused"
  | "completed"
  | "cancelled"
  | "failed";

export type PauseReason =
  | "firecrawl_credits"
  | "firecrawl_keys"
  | "gemini_keys"
  | "user";

export type WaitReason = "gemini_daily" | "gemini_minute" | "firecrawl_rate";

export interface JobConfig {
  engine: JobEngine;
  maxUrls: number;
  ttlSeconds: number;
  /** Public origin QStash calls back to, without a trailing slash. */
  origin: string;
  concurrency: number;
  chunkConcurrency: number;
  chunkDeadlineMs: number;
  jobsPerHourPerIp: number;
  dailyUrlBudget: number;
  /** Development only: analyse in the request instead of via QStash. */
  inline: boolean;
  qstash: { baseUrl: string; token: string };
  signing: { current: string; next: string };
}

export interface JobMeta {
  id: string;
  version: number;
  createdAt: string;
  firstUrl: string;
  total: number;
  fresh: boolean;
  status: JobStatus;
  phase: string;
  dispatches: number;
  chunkSeq: number;
  startedAt: string | null;
  /** When the last report arrived; used to spot a job that really is stuck. */
  lastProgressAt: string | null;
  heartbeatAt: string | null;
  completedAt: string | null;
  nextWakeAt: string | null;
  pauseReason: PauseReason | null;
  pausedAt: string | null;
  resumeAt: string | null;
  waitReason: WaitReason | null;
  error: string | null;
  hasHints?: boolean;
}

export interface JobCounters {
  done: number;
  failed: number;
  totals: Record<string, number>;
}

export interface JobSummary {
  index: number;
  input_url: string;
  final_url: string;
  verdict: Verdict;
  need_score: number | null;
  design_quality: number | null;
  visual: number | null;
  navigation: number | null;
  credibility: number | null;
  business_name: string;
  business_title: string;
  category: string | null;
  design_era: string | null;
  platform: string | null;
  reason: string;
  contactable: boolean;
  analyzed_at: string;
  elapsed_s: number | null;
  city?: string | null;
  region?: string | null;
  postal_code?: string | null;
  country?: string | null;
  location_source?: LocationSource;
}

export interface JobView extends JobMeta {
  done: number;
  failed: number;
  totals: Record<string, number>;
  elapsed_s: number;
  /** URLs waiting for quota or rate-limit cooldown. */
  waiting: number;
  /** Items currently leased by a chunk worker. */
  in_flight: number;
  /** Items ready in the queue. */
  ready: number;
  /** When the soonest waiting URL / wake tries again, as an ISO timestamp. */
  next_retry_at: string | null;
  /** Human-readable explanation of the current state / wait / pause reason. */
  statusMessage: string;
  /** True only when the job looks stuck in legacy mode; never while running normally. */
  canRetry: boolean;
  canPause: boolean;
  canResume: boolean;
  canCancel: boolean;
  /** How long the reports stay readable, in days. */
  ttlDays: number;
  engine: JobEngine;
}

export interface JobResultsPage {
  total: number;
  offset: number;
  limit: number;
  next_offset: number | null;
  results: JobSummary[];
  facets?: LocationFacets;
}

const MAX_DISPATCHES = 5;
const JOB_ID = /^[A-Za-z0-9_-]{20,32}$/;
/** A batch that made no progress for this long may be re-dispatched by hand in legacy mode. */
const STUCK_AFTER_MS = 15 * 60_000;
/** A legacy quota retry that is still missing this long after its due time was lost. */
const WAITING_STALE_MS = 30 * 60_000;
/** A legacy claim lives longer than the longest possible run (Vercel kills at 300 s). */
const CLAIM_TTL_SECONDS = 420;
const DOWNLOAD_BATCH = 200;
const VALID_VERDICTS = new Set<string>(VERDICT_ORDER);

/* ------------------------------------------------------------------ config */

function env(name: string): string {
  return (process.env[name] ?? "").trim();
}

function envInt(name: string, fallback: number): number {
  const raw = env(name);
  if (!raw) return fallback;
  const value = Number(raw);
  return Number.isFinite(value) ? Math.trunc(value) : fallback;
}

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(value, max));
}

function readEngine(): JobEngine {
  const raw = env("SITESCOUT_JOB_ENGINE").toLowerCase();
  return raw === "legacy" ? "legacy" : "queue";
}

/**
 * The absolute URL QStash must call. Production prefers the stable project
 * domain; previews must use their own deployment URL or the callback would hit
 * production instead.
 */
function publicOrigin(): string {
  const explicit = env("SITESCOUT_PUBLIC_ORIGIN").replace(/\/+$/, "");
  if (explicit) return explicit;
  const production = env("VERCEL_PROJECT_PRODUCTION_URL");
  const current = env("VERCEL_URL");
  const host =
    env("VERCEL_ENV") === "production" ? production || current : current || production;
  if (!host) {
    throw new ConfigError(
      "Cannot work out the public URL for background callbacks. Set " +
        "SITESCOUT_PUBLIC_ORIGIN (for example https://sitescout-dusky.vercel.app).",
    );
  }
  return `https://${host.replace(/\/+$/, "")}`;
}

let cached: JobConfig | null = null;

export function loadJobConfig(): JobConfig {
  if (cached) return cached;
  const missing: string[] = [];
  const token = env("QSTASH_TOKEN");
  const baseUrl = env("QSTASH_URL") || "https://qstash.upstash.io";
  const current = env("QSTASH_CURRENT_SIGNING_KEY");
  const next = env("QSTASH_NEXT_SIGNING_KEY");
  if (!token) missing.push("QSTASH_TOKEN");
  if (!current) missing.push("QSTASH_CURRENT_SIGNING_KEY");
  if (!next) missing.push("QSTASH_NEXT_SIGNING_KEY");
  // Fail early with the same style of message as the rest of the API.
  redisCredentials();
  if (missing.length > 0) {
    throw new ConfigError(
      `Missing environment variables for background jobs: ${missing.join(", ")}. ` +
        "Locally put them in .env.local; in production add them in the Vercel dashboard " +
        "under Settings > Environment Variables.",
    );
  }

  const rawDaily = envInt("SITESCOUT_DAILY_URL_BUDGET", 0);
  cached = {
    engine: readEngine(),
    maxUrls: clamp(envInt("SITESCOUT_MAX_JOB_URLS", 1000), 1, 1000),
    ttlSeconds: clamp(envInt("SITESCOUT_JOB_TTL_DAYS", 30), 1, 365) * 86_400,
    origin: publicOrigin(),
    concurrency: clamp(envInt("SITESCOUT_JOB_CONCURRENCY", 5), 1, 10),
    chunkConcurrency: clamp(envInt("SITESCOUT_CHUNK_CONCURRENCY", 4), 1, 8),
    chunkDeadlineMs: clamp(envInt("SITESCOUT_CHUNK_DEADLINE_MS", 240_000), 60_000, 250_000),
    jobsPerHourPerIp: clamp(envInt("SITESCOUT_JOBS_PER_HOUR", 8), 1, 100),
    dailyUrlBudget: rawDaily <= 0 ? 0 : clamp(rawDaily, 1, 50_000),
    inline: env("SITESCOUT_JOBS_INLINE") === "1",
    qstash: { baseUrl, token },
    signing: { current, next },
  };
  return cached;
}

export function resetJobConfig(): void {
  cached = null;
}

/** Reads public runtime limits without requiring QStash/Redis credentials. */
export function publicJobLimits(): {
  engine: JobEngine;
  maxUrls: number;
  dailyUrlBudget: number;
  chunkConcurrency: number;
  ttlDays: number;
} {
  const rawDaily = envInt("SITESCOUT_DAILY_URL_BUDGET", 0);
  return {
    engine: readEngine(),
    maxUrls: clamp(envInt("SITESCOUT_MAX_JOB_URLS", 1000), 1, 1000),
    dailyUrlBudget: rawDaily <= 0 ? 0 : clamp(rawDaily, 1, 50_000),
    chunkConcurrency: clamp(envInt("SITESCOUT_CHUNK_CONCURRENCY", 4), 1, 8),
    ttlDays: clamp(envInt("SITESCOUT_JOB_TTL_DAYS", 30), 1, 365),
  };
}

/* ------------------------------------------------------------------- keys */

export const metaKey = (id: string): string => `ss:job:${id}`;
export const urlsKey = (id: string): string => `ss:job:${id}:u`;
export const queueKey = (id: string): string => `ss:job:${id}:q`;
export const inFlightKey = (id: string): string => `ss:job:${id}:p`;
export const waitingKey = (id: string): string => `ss:job:${id}:w`;
export const resultsKey = (id: string): string => `ss:job:${id}:r`;
export const summariesKey = (id: string): string => `ss:job:${id}:s`;
export const countersKey = (id: string): string => `ss:job:${id}:c`;
export const attemptsKey = (id: string): string => `ss:job:${id}:a`;
export const logKey = (id: string): string => `ss:job:${id}:log`;
export const hintsKey = (id: string): string => `ss:job:${id}:m`;
export const kickLockKey = (id: string): string => `ss:job:${id}:kick`;
export const deletedKey = (id: string): string => `ss:job:${id}:deleted`;
export const activeJobsKey = (): string => "ss:jobs:active";
export const workerLeaseKey = (): string => "ss:worker:lease";
const claimKey = (id: string, index: number): string => `ss:job:${id}:claim:${index}`;

export function isValidJobId(id: string): boolean {
  return JOB_ID.test(id);
}

function newJobId(): string {
  // 16 random bytes: 22 URL-safe characters, not guessable from another id.
  return randomBytes(16).toString("base64url");
}

function asStringArray(raw: unknown): (string | null)[] {
  if (!Array.isArray(raw)) return [];
  return raw.map((entry) => {
    if (entry === null || entry === undefined) return null;
    return typeof entry === "string" ? entry : String(entry);
  });
}

function nonEmpty(value: string | undefined): string | null {
  return value && value.trim() !== "" ? value.trim() : null;
}

/* --------------------------------------------------------------- summaries */

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function asNum(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function gradeValue(record: Record<string, unknown>, key: string): number | null {
  return asNum(asRecord(asRecord(record.scores)?.[key])?.["score_0_to_10"]);
}

export function summarizeReport(index: number, report: Report): JobSummary {
  const rec = report as unknown as Record<string, unknown>;
  const business = asRecord(rec["business"]);
  const category = asRecord(rec["category"]);
  const era = asRecord(rec["design_era"]);
  const signals = asRecord(rec["signals"]);
  const contact = asRecord(rec["contact"]) ?? asRecord(signals?.["contact"]);
  const emails = Array.isArray(contact?.["emails"]) ? contact!["emails"] : [];
  const phones = Array.isArray(contact?.["phones"]) ? contact!["phones"] : [];
  const contactable = Boolean(
    emails.length > 0 ||
      phones.length > 0 ||
      contact?.["whatsapp"] ||
      contact?.["contact_page"] ||
      contact?.["has_form"] === true ||
      contact?.["best"],
  );
  const reasons = Array.isArray(rec["reasons"]) ? rec["reasons"] : [];
  const firstReason = reasons.find((r): r is string => typeof r === "string" && r.trim() !== "");

  const inputUrl = typeof report.input_url === "string" ? report.input_url : "";
  const finalUrl =
    typeof rec["final_url"] === "string" && rec["final_url"]
      ? rec["final_url"]
      : inputUrl;
  const businessName = typeof business?.["name"] === "string" ? business["name"].slice(0, 100) : "";
  const businessTitle = typeof business?.["title"] === "string" ? business["title"].slice(0, 120) : "";

  const rawLoc = asRecord(rec["location"]) ?? asRecord(signals?.["location"]);
  const rawLocSource = typeof rawLoc?.["source"] === "string" ? (rawLoc["source"] as LocationSource) : null;
  const phoneStrings = phones.filter((p): p is string => typeof p === "string");
  const resolvedLoc =
    rawLoc && (rawLoc["city"] || rawLoc["region"] || rawLoc["postal_code"] || rawLocSource === "manual" || rawLocSource === "csv")
      ? {
          city: typeof rawLoc["city"] === "string" ? rawLoc["city"] : null,
          region: typeof rawLoc["region"] === "string" ? rawLoc["region"] : null,
          postal_code: typeof rawLoc["postal_code"] === "string" ? rawLoc["postal_code"] : null,
          country: typeof rawLoc["country"] === "string" ? rawLoc["country"] : null,
          source: rawLocSource,
        }
      : inferLocationFromMetadata({
          inputUrl,
          finalUrl,
          businessName,
          businessTitle,
          phones: phoneStrings,
        });

  return {
    index,
    input_url: inputUrl,
    final_url: finalUrl,
    verdict: VALID_VERDICTS.has(String(report.verdict)) ? report.verdict : "UNSCORED",
    need_score: asNum(rec["need_score"]),
    design_quality: asNum(rec["design_quality"]),
    visual: gradeValue(rec, "visual"),
    navigation: gradeValue(rec, "navigation"),
    credibility: gradeValue(rec, "credibility"),
    business_name: businessName,
    business_title: businessTitle,
    category: typeof category?.["name"] === "string" ? category["name"] : null,
    design_era: typeof era?.["name"] === "string" ? era["name"] : null,
    platform: typeof signals?.["platform"] === "string" ? signals["platform"] : null,
    reason: (firstReason ?? "").trim().slice(0, 220),
    contactable,
    analyzed_at: typeof report.analyzed_at === "string" ? report.analyzed_at : "",
    elapsed_s: asNum(rec["elapsed_s"]),
    ...(resolvedLoc.city ? { city: resolvedLoc.city } : {}),
    ...(resolvedLoc.region ? { region: resolvedLoc.region } : {}),
    ...(resolvedLoc.postal_code ? { postal_code: resolvedLoc.postal_code } : {}),
    ...(resolvedLoc.country ? { country: resolvedLoc.country } : {}),
    location_source: resolvedLoc.source,
  };
}

/* --------------------------------------------------------------- job meta */

function asMeta(id: string, raw: Record<string, string>): JobMeta {
  let firstUrl = nonEmpty(raw.firstUrl) ?? "";
  if (!firstUrl && raw.urls) {
    try {
      const parsed: unknown = JSON.parse(raw.urls);
      if (Array.isArray(parsed) && typeof parsed[0] === "string") firstUrl = parsed[0];
    } catch {
      firstUrl = "";
    }
  }
  const statusRaw = raw.status ?? "queued";
  const status: JobStatus =
    statusRaw === "queued" ||
    statusRaw === "running" ||
    statusRaw === "waiting" ||
    statusRaw === "paused" ||
    statusRaw === "completed" ||
    statusRaw === "cancelled" ||
    statusRaw === "failed"
      ? statusRaw
      : "queued";

  const pauseReasonRaw = nonEmpty(raw.pauseReason);
  const pauseReason: PauseReason | null =
    pauseReasonRaw === "firecrawl_credits" ||
    pauseReasonRaw === "firecrawl_keys" ||
    pauseReasonRaw === "gemini_keys" ||
    pauseReasonRaw === "user"
      ? pauseReasonRaw
      : null;

  const waitReasonRaw = nonEmpty(raw.waitReason);
  const waitReason: WaitReason | null =
    waitReasonRaw === "gemini_daily" ||
    waitReasonRaw === "gemini_minute" ||
    waitReasonRaw === "firecrawl_rate"
      ? waitReasonRaw
      : null;

  return {
    id,
    version: Number(raw.version ?? 1) || 1,
    createdAt: raw.createdAt ?? new Date().toISOString(),
    firstUrl,
    total: Number(raw.total ?? 0),
    fresh: raw.fresh === "1",
    status,
    phase: nonEmpty(raw.phase) ?? status,
    dispatches: Number(raw.dispatches ?? 0),
    chunkSeq: Number(raw.chunkSeq ?? 0),
    startedAt: nonEmpty(raw.startedAt),
    lastProgressAt: nonEmpty(raw.lastProgressAt) ?? nonEmpty(raw.createdAt),
    heartbeatAt: nonEmpty(raw.heartbeatAt) ?? nonEmpty(raw.lastProgressAt) ?? nonEmpty(raw.createdAt),
    completedAt: nonEmpty(raw.completedAt),
    nextWakeAt: nonEmpty(raw.nextWakeAt),
    pauseReason,
    pausedAt: nonEmpty(raw.pausedAt),
    resumeAt: nonEmpty(raw.resumeAt),
    waitReason,
    error: nonEmpty(raw.error),
    hasHints: raw.hasHints === "1",
  };
}

/**
 * Migrates an older v1 job (which stored `urls` inside `ss:job:<id>`, had no
 * `:u`/`:s`/`:c`, and used a hash for `:w`) into split v2 keys on first read.
 */
async function migrateLegacyJob(
  id: string,
  raw: Record<string, string>,
  ttlSeconds = 30 * 86_400,
): Promise<void> {
  const redis = getRedis();
  let urls: string[] = [];
  if (raw.urls) {
    try {
      const parsed: unknown = JSON.parse(raw.urls);
      if (Array.isArray(parsed)) urls = parsed.filter((u): u is string => typeof u === "string");
    } catch {
      urls = [];
    }
  }
  const firstUrl = nonEmpty(raw.firstUrl) ?? urls[0] ?? "";
  const total = Number(raw.total ?? urls.length) || urls.length;

  const p = redis.pipeline();
  if (urls.length > 0) {
    const urlFields: Record<string, string> = {};
    urls.forEach((url, index) => {
      urlFields[String(index)] = url;
    });
    p.hset(urlsKey(id), urlFields);
    p.expire(urlsKey(id), ttlSeconds);
  }

  // Backfill :s and :c from existing :r if counters don't exist yet.
  const rawReports = toRecord(await redis.hgetall(resultsKey(id)));
  const doneIndices = new Set<number>();
  const summaryFields: Record<string, string> = {};
  const counts: Record<string, number> = { done: 0, failed: 0 };
  for (const [key, value] of Object.entries(rawReports)) {
    const index = Number(key);
    if (!Number.isInteger(index)) continue;
    try {
      const report = JSON.parse(value) as Report;
      doneIndices.add(index);
      summaryFields[String(index)] = JSON.stringify(summarizeReport(index, report));
      counts.done = (counts.done ?? 0) + 1;
      const v = VALID_VERDICTS.has(String(report.verdict)) ? report.verdict : "UNSCORED";
      counts[v] = (counts[v] ?? 0) + 1;
      if (v === "UNSCORED") counts.failed = (counts.failed ?? 0) + 1;
    } catch {
      // ignore corrupt report
    }
  }
  if (Object.keys(summaryFields).length > 0) {
    p.hset(summariesKey(id), summaryFields);
    p.expire(summariesKey(id), ttlSeconds);
  }
  p.hset(countersKey(id), counts);
  p.expire(countersKey(id), ttlSeconds);

  // Convert legacy hash :w into zset :w so future ZCARD/ZREM/ZRANGE succeed.
  const wType = await redis.type(waitingKey(id));
  const waitingIndices = new Set<number>();
  if (wType === "hash") {
    const legacyWaiting = toRecord(await redis.hgetall(waitingKey(id)));
    p.del(waitingKey(id));
    for (const [idxStr, dueStr] of Object.entries(legacyWaiting)) {
      const idx = Number(idxStr);
      const due = Number(dueStr);
      if (Number.isInteger(idx) && Number.isFinite(due) && !doneIndices.has(idx)) {
        waitingIndices.add(idx);
        p.zadd(waitingKey(id), { score: due, member: String(idx) });
      }
    }
    if (waitingIndices.size > 0) p.expire(waitingKey(id), ttlSeconds);
  }

  // Ensure :q exists for remaining unfinished items if not already completed.
  const qLen = await redis.llen(queueKey(id));
  const status = raw.status ?? "queued";
  if (qLen === 0 && status !== "completed" && status !== "cancelled" && status !== "failed") {
    const pending: string[] = [];
    for (let i = 0; i < total; i += 1) {
      if (!doneIndices.has(i) && !waitingIndices.has(i)) pending.push(String(i));
    }
    if (pending.length > 0) {
      p.rpush(queueKey(id), ...pending);
      p.expire(queueKey(id), ttlSeconds);
    }
  }

  p.hset(metaKey(id), {
    version: "2",
    firstUrl,
    phase: nonEmpty(raw.phase) ?? status,
    chunkSeq: raw.chunkSeq ?? "0",
  });
  if (raw.urls !== undefined) p.hdel(metaKey(id), "urls");
  p.expire(metaKey(id), ttlSeconds);
  await p.exec();
}

export async function readMeta(id: string): Promise<JobMeta | null> {
  const raw = toRecord(await getRedis().hgetall(metaKey(id)));
  if (Object.keys(raw).length === 0) return null;
  if (raw.urls !== undefined || raw.version !== "2") {
    await migrateLegacyJob(id, raw);
    const updated = toRecord(await getRedis().hgetall(metaKey(id)));
    if (Object.keys(updated).length === 0) return null;
    return asMeta(id, updated);
  }
  return asMeta(id, raw);
}

/** How long the `:deleted` marker outlives the keys it protects. */
const DELETED_MARKER_SECONDS = 5 * 60;

/**
 * Permanently removes a batch after it has been stopped.
 *
 * The short-lived `:deleted` marker stops a chunk that is already running from
 * recreating the metadata with a heartbeat after the delete. The marker expires
 * on its own; every real key is gone immediately. Lists keep their own copies,
 * so importing a batch into a list is unaffected.
 */
export async function purgeJob(id: string): Promise<void> {
  const redis = getRedis();
  await redis.set(deletedKey(id), "1", { ex: DELETED_MARKER_SECONDS });
  const p = redis.pipeline();
  p.del(
    metaKey(id),
    urlsKey(id),
    queueKey(id),
    inFlightKey(id),
    waitingKey(id),
    resultsKey(id),
    summariesKey(id),
    countersKey(id),
    attemptsKey(id),
    logKey(id),
    hintsKey(id),
    kickLockKey(id),
  );
  p.zrem(activeJobsKey(), id);
  await p.exec();
}

/** Reads a single URL from `:u` without loading the entire batch. */
export async function readJobUrl(id: string, index: number): Promise<string | null> {
  const redis = getRedis();
  const value = await redis.hget(urlsKey(id), String(index));
  if (typeof value === "string" && value.trim() !== "") return value;
  // Fallback for an un-migrated v1 job.
  const meta = await readMeta(id);
  if (!meta) return null;
  const after = await redis.hget(urlsKey(id), String(index));
  return typeof after === "string" && after.trim() !== "" ? after : null;
}

/** Creates a v2 job in one Redis pipeline (`meta`, `:u`, `:q`, `:c`, `ss:jobs:active`). */
export async function createJob(
  urls: string[],
  fresh: boolean,
  config: JobConfig,
): Promise<JobMeta> {
  const redis = getRedis();
  const id = newJobId();
  const nowMs = Date.now();
  const createdAt = new Date(nowMs).toISOString();
  const firstUrl = urls[0] ?? "";

  const urlFields: Record<string, string> = {};
  const indices: string[] = [];
  for (let i = 0; i < urls.length; i += 1) {
    const key = String(i);
    urlFields[key] = urls[i]!;
    indices.push(key);
  }

  const p = redis.pipeline();
  p.hset(metaKey(id), {
    version: "2",
    createdAt,
    firstUrl,
    total: urls.length,
    fresh: fresh ? "1" : "0",
    status: "queued",
    phase: "queued",
    dispatches: 0,
    chunkSeq: 0,
    lastProgressAt: createdAt,
    heartbeatAt: createdAt,
  });
  if (urls.length > 0) {
    p.hset(urlsKey(id), urlFields);
    p.rpush(queueKey(id), ...indices);
  }
  p.hset(countersKey(id), { done: 0, failed: 0 });
  p.zadd(activeJobsKey(), { score: nowMs, member: id });
  p.expire(metaKey(id), config.ttlSeconds);
  p.expire(urlsKey(id), config.ttlSeconds);
  p.expire(queueKey(id), config.ttlSeconds);
  p.expire(countersKey(id), config.ttlSeconds);
  await p.exec();

  return {
    id,
    version: 2,
    createdAt,
    firstUrl,
    total: urls.length,
    fresh,
    status: "queued",
    phase: "queued",
    dispatches: 0,
    chunkSeq: 0,
    startedAt: null,
    lastProgressAt: createdAt,
    heartbeatAt: createdAt,
    completedAt: null,
    nextWakeAt: null,
    pauseReason: null,
    pausedAt: null,
    resumeAt: null,
    waitReason: null,
    error: null,
  };
}

/* ---------------------------------------------------------------- reports */

export async function hasReport(id: string, index: number): Promise<boolean> {
  return (await getRedis().hexists(resultsKey(id), String(index))) === 1;
}

/** Number of URLs that already have a stored report (from `:c`, falling back to `:r`). */
export async function resultCount(id: string): Promise<number> {
  const redis = getRedis();
  const c = await redis.hget(countersKey(id), "done");
  if (c !== null && c !== undefined) {
    const n = Number(c);
    if (Number.isFinite(n)) return Math.max(0, Math.trunc(n));
  }
  return redis.hlen(resultsKey(id));
}

export async function readCounters(id: string): Promise<JobCounters> {
  const raw = toRecord(await getRedis().hgetall(countersKey(id)));
  const totals: Record<string, number> = {};
  for (const verdict of VERDICT_ORDER) {
    const count = Number(raw[verdict] ?? 0);
    if (Number.isFinite(count) && count > 0) totals[verdict] = Math.trunc(count);
  }
  const doneRaw = Number(raw.done);
  const done = Number.isFinite(doneRaw)
    ? Math.max(0, Math.trunc(doneRaw))
    : Object.values(totals).reduce((sum, n) => sum + n, 0);
  const failedRaw = Number(raw.failed ?? 0);
  const failed = Number.isFinite(failedRaw) ? Math.max(0, Math.trunc(failedRaw)) : 0;
  return { done, failed, totals };
}

/**
 * Atomic, idempotent report save in one Redis Lua round trip.
 *
 * Updates `:r`, `:s`, `:c`, `lastProgressAt`, `heartbeatAt`, clears `:p`, `:w`,
 * `:a`, refreshes TTLs, and marks the job `completed` (removing it from
 * `ss:jobs:active`) when the last report lands.
 */
export const SAVE_REPORT_SCRIPT = `
local status = redis.call('HGET', KEYS[1], 'status')
if not status then
  return {0, 0, 0, 0}
end
if status == 'cancelled' then
  local done = tonumber(redis.call('HGET', KEYS[4], 'done') or '0')
  local total = tonumber(redis.call('HGET', KEYS[1], 'total') or '0')
  return {0, done, total, 0}
end

local idx = ARGV[1]
if redis.call('HEXISTS', KEYS[2], idx) == 1 then
  redis.call('ZREM', KEYS[5], idx)
  local wtype = redis.call('TYPE', KEYS[6]).ok
  if wtype == 'zset' then
    redis.call('ZREM', KEYS[6], idx)
  elseif wtype == 'hash' then
    redis.call('HDEL', KEYS[6], idx)
  end
  redis.call('HDEL', KEYS[7], idx)
  local done = tonumber(redis.call('HGET', KEYS[4], 'done') or '0')
  local total = tonumber(redis.call('HGET', KEYS[1], 'total') or '0')
  local complete = (total > 0 and done >= total) and 1 or 0
  return {0, done, total, complete}
end

redis.call('HSET', KEYS[2], idx, ARGV[2])
redis.call('HSET', KEYS[3], idx, ARGV[3])
local done = tonumber(redis.call('HINCRBY', KEYS[4], 'done', 1))
redis.call('HINCRBY', KEYS[4], ARGV[4], 1)
if tonumber(ARGV[5]) == 1 then
  redis.call('HINCRBY', KEYS[4], 'failed', 1)
end

redis.call('ZREM', KEYS[5], idx)
local wtype = redis.call('TYPE', KEYS[6]).ok
if wtype == 'zset' then
  redis.call('ZREM', KEYS[6], idx)
elseif wtype == 'hash' then
  redis.call('HDEL', KEYS[6], idx)
end
redis.call('HDEL', KEYS[7], idx)

redis.call('HSET', KEYS[1], 'lastProgressAt', ARGV[6], 'heartbeatAt', ARGV[6])
if ARGV[9] ~= '' then
  redis.call('LPUSH', KEYS[11], ARGV[9])
  redis.call('LTRIM', KEYS[11], 0, 199)
end

local total = tonumber(redis.call('HGET', KEYS[1], 'total') or '0')
local complete = 0
if total > 0 and done >= total then
  complete = 1
  redis.call('HSET', KEYS[1], 'status', 'completed', 'phase', 'completed', 'completedAt', ARGV[6], 'nextWakeAt', '', 'waitReason', '', 'pauseReason', '', 'pausedAt', '', 'resumeAt', '')
  redis.call('ZREM', KEYS[8], ARGV[8])
end

local ttl = tonumber(ARGV[7])
for i = 1, 11 do
  if i ~= 8 then
    redis.call('EXPIRE', KEYS[i], ttl)
  end
end

return {1, done, total, complete}
`;

export async function saveReport(
  id: string,
  index: number,
  report: Report,
  config: JobConfig,
  logEvent?: Record<string, unknown> | null,
): Promise<{ done: number; total: number; complete: boolean; saved: boolean }> {
  const redis = getRedis();
  const verdict = VALID_VERDICTS.has(String(report.verdict)) ? report.verdict : "UNSCORED";
  const summary = summarizeReport(index, report);
  const isFailed = verdict === "UNSCORED" ? 1 : 0;
  const nowIso = new Date().toISOString();
  const logJson = logEvent ? JSON.stringify({ at: nowIso, ...logEvent }) : "";

  const res = await redis.eval(
    SAVE_REPORT_SCRIPT,
    [
      metaKey(id),
      resultsKey(id),
      summariesKey(id),
      countersKey(id),
      inFlightKey(id),
      waitingKey(id),
      attemptsKey(id),
      activeJobsKey(),
      queueKey(id),
      urlsKey(id),
      logKey(id),
    ],
    [
      String(index),
      JSON.stringify(report),
      JSON.stringify(summary),
      verdict,
      isFailed,
      nowIso,
      config.ttlSeconds,
      id,
      logJson,
    ],
  );
  const row = Array.isArray(res) ? res.map((v) => Number(v)) : [0, 0, 0, 0];
  return {
    saved: row[0] === 1,
    done: Number.isFinite(row[1]) ? row[1]! : 0,
    total: Number.isFinite(row[2]) ? row[2]! : 0,
    complete: row[3] === 1,
  };
}

/* ------------------------------------------------- claims, attempts, waiting */

/**
 * Legacy per-URL claim (used when SITESCOUT_JOB_ENGINE=legacy).
 */
export async function claimItem(id: string, index: number): Promise<boolean> {
  const result = await getRedis().set(claimKey(id, index), String(Date.now()), {
    nx: true,
    px: CLAIM_TTL_SECONDS * 1000,
  });
  return result === "OK";
}

export async function releaseClaim(id: string, index: number): Promise<void> {
  await getRedis().del(claimKey(id, index));
}

/** Counts one more quota deferral and returns the new total. */
export async function bumpAttempt(id: string, index: number, ttlSeconds: number): Promise<number> {
  const redis = getRedis();
  const value = await redis.hincrby(attemptsKey(id), String(index), 1);
  await redis.expire(attemptsKey(id), ttlSeconds);
  return Number(value);
}

export async function clearAttempts(id: string, index: number): Promise<void> {
  await getRedis().hdel(attemptsKey(id), String(index));
}

/** Marks a URL as waiting in `:w` zset until `dueAt` (a Date.now() timestamp). */
export async function markWaiting(
  id: string,
  index: number,
  dueAt: number,
  ttlSeconds: number,
): Promise<void> {
  const redis = getRedis();
  const wType = await redis.type(waitingKey(id));
  if (wType === "hash") {
    await migrateLegacyJob(id, toRecord(await redis.hgetall(metaKey(id))), ttlSeconds);
  }
  await redis.zadd(waitingKey(id), { score: Math.round(dueAt), member: String(index) });
  await redis.expire(waitingKey(id), ttlSeconds);
}

export async function clearWaiting(id: string, index: number): Promise<void> {
  const redis = getRedis();
  const wType = await redis.type(waitingKey(id));
  if (wType === "hash") {
    await redis.hdel(waitingKey(id), String(index));
    return;
  }
  await redis.zrem(waitingKey(id), String(index));
}

/**
 * `<index>` -> due timestamp in ms, for every URL waiting on quota/rate limits.
 */
export async function readWaiting(
  id: string,
  opts: { includePastDue?: boolean } = {},
): Promise<Record<string, number>> {
  const redis = getRedis();
  const wType = await redis.type(waitingKey(id));
  const out: Record<string, number> = {};
  const cutoff = opts.includePastDue ? Number.NEGATIVE_INFINITY : Date.now() - WAITING_STALE_MS;

  if (wType === "hash") {
    const raw = toRecord(await redis.hgetall(waitingKey(id)));
    for (const [index, value] of Object.entries(raw)) {
      const due = Number(value);
      if (!Number.isFinite(due) || due < cutoff) continue;
      out[index] = due;
    }
    return out;
  }

  const raw = await redis.zrange(waitingKey(id), 0, -1, { withScores: true });
  for (let i = 0; i + 1 < raw.length; i += 2) {
    const index = String(raw[i]);
    const due = Number(raw[i + 1]);
    if (!Number.isFinite(due) || due < cutoff) continue;
    out[index] = due;
  }
  return out;
}

export interface JobEntry {
  index: number;
  report: Report;
}

/**
 * Reads stored reports in chunks of 200 via `HMGET` (never `HGETALL :r`).
 */
export async function readJobResultsRange(
  id: string,
  offset: number,
  limit: number,
): Promise<JobEntry[]> {
  const redis = getRedis();
  const start = Math.max(0, Math.trunc(offset));
  const end = start + Math.max(0, Math.trunc(limit));
  const entries: JobEntry[] = [];
  for (let pos = start; pos < end; pos += DOWNLOAD_BATCH) {
    const batchEnd = Math.min(end, pos + DOWNLOAD_BATCH);
    const fields: string[] = [];
    for (let i = pos; i < batchEnd; i += 1) fields.push(String(i));
    if (fields.length === 0) break;
    const rawValues = asStringArray(await redis.hmget(resultsKey(id), ...fields));
    rawValues.forEach((raw, idxOffset) => {
      if (!raw) return;
      try {
        entries.push({ index: pos + idxOffset, report: JSON.parse(raw) as Report });
      } catch {
        // Ignore corrupt entry.
      }
    });
  }
  return entries;
}

/**
 * All stored reports in index order, read in 200-item `HMGET` batches.
 */
export async function readJobEntries(id: string): Promise<JobEntry[]> {
  const meta = await readMeta(id);
  if (!meta) return [];
  if (meta.total > 0) return readJobResultsRange(id, 0, meta.total);

  // Defensive fallback if total was 0 or unset.
  const keys = (await getRedis().hkeys(resultsKey(id)))
    .map((k) => Number(k))
    .filter((n) => Number.isInteger(n) && n >= 0)
    .sort((a, b) => a - b);
  if (keys.length === 0) return [];
  const entries: JobEntry[] = [];
  for (let pos = 0; pos < keys.length; pos += DOWNLOAD_BATCH) {
    const slice = keys.slice(pos, pos + DOWNLOAD_BATCH);
    const rawValues = asStringArray(
      await getRedis().hmget(resultsKey(id), ...slice.map((n) => String(n))),
    );
    rawValues.forEach((raw, i) => {
      if (!raw) return;
      try {
        entries.push({ index: slice[i]!, report: JSON.parse(raw) as Report });
      } catch {
        // Ignore corrupt entry.
      }
    });
  }
  return entries;
}

/**
 * Builds a gzipped JSON array of reports by reading `HMGET` in batches of 200.
 */
export async function buildGzippedReportJson(
  id: string,
  total: number,
  offset = 0,
  limit = total,
): Promise<Buffer> {
  const redis = getRedis();
  const start = clamp(Math.trunc(offset), 0, Math.max(0, total));
  const count = clamp(Math.trunc(limit), 0, Math.max(0, total - start));
  const end = start + count;

  const gzip = createGzip({ level: 6 });
  const chunks: Buffer[] = [];
  const done = new Promise<Buffer>((resolve, reject) => {
    gzip.on("data", (chunk: Buffer) => chunks.push(chunk));
    gzip.on("end", () => resolve(Buffer.concat(chunks)));
    gzip.on("error", reject);
  });

  const write = async (text: string): Promise<void> => {
    if (!gzip.write(text)) {
      await new Promise<void>((resolve) => gzip.once("drain", resolve));
    }
  };

  await write("[");
  let first = true;
  for (let pos = start; pos < end; pos += DOWNLOAD_BATCH) {
    const batchEnd = Math.min(end, pos + DOWNLOAD_BATCH);
    const fields: string[] = [];
    for (let i = pos; i < batchEnd; i += 1) fields.push(String(i));
    if (fields.length === 0) break;
    const raws = asStringArray(await redis.hmget(resultsKey(id), ...fields));
    for (const raw of raws) {
      if (!raw) continue;
      const trimmed = raw.trim();
      if (!trimmed.startsWith("{")) continue;
      await write(first ? trimmed : `,${trimmed}`);
      first = false;
    }
  }
  await write("]");
  gzip.end();
  return done;
}

export async function saveJobLocationHints(
  id: string,
  hintsByIndex: Record<string, LocationHint>,
  ttlSeconds: number,
): Promise<void> {
  const entries = Object.entries(hintsByIndex);
  if (entries.length === 0) return;
  const redis = getRedis();
  const fields: Record<string, string> = {};
  for (const [idx, hint] of entries) {
    const clean = normalizeLocationHint(hint);
    if (clean) fields[idx] = JSON.stringify(clean);
  }
  if (Object.keys(fields).length === 0) return;
  const p = redis.pipeline();
  p.hset(hintsKey(id), fields);
  p.hset(metaKey(id), { hasHints: "1" });
  p.expire(hintsKey(id), ttlSeconds);
  p.expire(metaKey(id), ttlSeconds);
  await p.exec();
}

export async function readJobLocationHint(
  id: string,
  index: number,
): Promise<LocationHint | null> {
  const raw = await getRedis().hget(hintsKey(id), String(index));
  if (typeof raw !== "string" || !raw) return null;
  try {
    return normalizeLocationHint(JSON.parse(raw));
  } catch {
    return null;
  }
}

/**
 * Enriches a legacy JobSummary (created before location fields existed) in
 * memory using URL, business name, and title. Zero Redis writes.
 */
function enrichSummaryLocation(item: JobSummary): JobSummary {
  if (item.location_source !== undefined) return item;
  const inferred = inferLocationFromMetadata({
    inputUrl: item.input_url,
    finalUrl: item.final_url,
    businessName: item.business_name,
    businessTitle: item.business_title,
  });
  return {
    ...item,
    city: inferred.city,
    region: inferred.region,
    postal_code: inferred.postal_code,
    country: inferred.country,
    location_source: inferred.source,
  };
}

/**
 * Paginated compact summaries (`GET /v1/jobs/:id/results?offset&limit&verdict&region&city&scoreMetric&minScore&maxScore&scoreMaxOp&q&facets`).
 */
export async function readJobResultsPage(
  id: string,
  opts: {
    offset?: number;
    limit?: number;
    verdict?: string | null;
    filters?: FilterParams | null;
    includeFacets?: boolean;
  } = {},
): Promise<JobResultsPage> {
  const redis = getRedis();
  const offset = Math.max(0, Math.trunc(opts.offset ?? 0));
  const limit = clamp(Math.trunc(opts.limit ?? 50), 1, 100);
  const effectiveFilters: FilterParams = {
    ...(opts.filters ?? {}),
    ...(opts.verdict && VALID_VERDICTS.has(opts.verdict)
      ? { verdict: opts.verdict as Verdict }
      : {}),
  };
  const filtering = hasActiveFilters(effectiveFilters);
  const wantFacets = opts.includeFacets === true;

  const keys = (await redis.hkeys(summariesKey(id)))
    .map((k) => Number(k))
    .filter((n) => Number.isInteger(n) && n >= 0)
    .sort((a, b) => a - b);

  if (keys.length === 0) {
    return {
      total: 0,
      offset,
      limit,
      next_offset: null,
      results: [],
      ...(wantFacets ? { facets: buildLocationFacets([]) } : {}),
    };
  }

  if (!filtering && !wantFacets) {
    const slice = keys.slice(offset, offset + limit);
    if (slice.length === 0) {
      return { total: keys.length, offset, limit, next_offset: null, results: [] };
    }
    const raws = asStringArray(
      await redis.hmget(summariesKey(id), ...slice.map((n) => String(n))),
    );
    const results: JobSummary[] = [];
    for (const raw of raws) {
      if (!raw) continue;
      try {
        results.push(enrichSummaryLocation(JSON.parse(raw) as JobSummary));
      } catch {
        // Ignore corrupt summary.
      }
    }
    const next_offset = offset + slice.length < keys.length ? offset + slice.length : null;
    return { total: keys.length, offset, limit, next_offset, results };
  }

  // Server-side filter and/or batch-wide facet scan across compact summaries (200-item HMGET batches).
  const allItems: JobSummary[] = [];
  for (let pos = 0; pos < keys.length; pos += DOWNLOAD_BATCH) {
    const slice = keys.slice(pos, pos + DOWNLOAD_BATCH);
    const raws = asStringArray(
      await redis.hmget(summariesKey(id), ...slice.map((n) => String(n))),
    );
    for (const raw of raws) {
      if (!raw) continue;
      try {
        allItems.push(enrichSummaryLocation(JSON.parse(raw) as JobSummary));
      } catch {
        // Ignore corrupt summary.
      }
    }
  }
  const facets = wantFacets ? buildLocationFacets(allItems) : undefined;
  const matched = filtering
    ? allItems.filter((item) => matchesFilters(item, effectiveFilters))
    : allItems;
  const page = matched.slice(offset, offset + limit);
  const next_offset = offset + page.length < matched.length ? offset + page.length : null;
  return {
    total: matched.length,
    offset,
    limit,
    next_offset,
    results: page,
    ...(facets ? { facets } : {}),
  };
}

/** Reads a single full report (`GET /v1/jobs/:id/results/:index`). */
export async function readJobResultItem(id: string, index: number): Promise<Report | null> {
  if (!Number.isInteger(index) || index < 0) return null;
  const raw = await getRedis().hget(resultsKey(id), String(index));
  if (typeof raw !== "string" || !raw) return null;
  try {
    return JSON.parse(raw) as Report;
  } catch {
    return null;
  }
}

export function statusMessageFor(
  meta: JobMeta,
  done: number,
  waiting: number,
  nextRetryAt: string | null,
): string {
  if (meta.status === "completed") return "All websites analysed.";
  if (meta.status === "cancelled") return `Cancelled (${done} of ${meta.total} completed).`;
  if (meta.status === "failed") return meta.error ?? "Batch failed.";
  if (meta.status === "paused") {
    switch (meta.pauseReason) {
      case "firecrawl_credits":
        return meta.resumeAt
          ? `Paused: all Firecrawl keys are out of credits. Auto-resumes at ${meta.resumeAt}.`
          : "Paused: all Firecrawl keys are out of credits. Top up or add keys, then press Resume.";
      case "firecrawl_keys":
        return "Paused: all Firecrawl API keys were rejected (401/403). Update FIRECRAWL_API_KEYS, then press Resume.";
      case "gemini_keys":
        return "Paused: all Gemini API keys were rejected (401/403/404). Update GEMINI_API_KEYS, then press Resume.";
      default:
        return "Paused by user. Press Resume to continue from where it stopped.";
    }
  }
  if (meta.status === "waiting" || waiting > 0) {
    const when = nextRetryAt ?? meta.nextWakeAt;
    const suffix = when ? ` until ${when}` : "";
    if (meta.waitReason === "gemini_daily") {
      return `Waiting for Gemini daily quota reset${suffix} (midnight Pacific).`;
    }
    if (meta.waitReason === "firecrawl_rate") {
      return `Waiting for Firecrawl rate-limit cooldown${suffix}.`;
    }
    return `Waiting for Gemini per-minute quota${suffix}.`;
  }
  if (meta.status === "running") {
    return `Analysing (${done} of ${meta.total} done).`;
  }
  return "Queued in the background.";
}

/**
 * Light progress view (`GET /v1/jobs/:id`): metadata + counters only (< 10 KB).
 * Never reads `:r`, `:s`, or `:u`.
 */
export async function readJob(id: string, config: JobConfig): Promise<JobView | null> {
  const redis = getRedis();
  const meta = await readMeta(id);
  if (!meta) return null;

  const isQueue = config.engine === "queue";
  const [counters, waitingMap, inFlightCount, readyCount] = await Promise.all([
    readCounters(id),
    readWaiting(id, { includePastDue: isQueue }),
    isQueue ? redis.zcard(inFlightKey(id)) : Promise.resolve(0),
    isQueue ? redis.llen(queueKey(id)) : Promise.resolve(0),
  ]);

  const done = counters.done;
  const waitingValues = Object.values(waitingMap)
    .filter((due) => Number.isFinite(due))
    .sort((a, b) => a - b);
  const waitingCount = waitingValues.length;

  let status: JobStatus = meta.status;
  if (meta.total > 0 && done >= meta.total && status !== "cancelled") {
    status = "completed";
  } else if (!isQueue) {
    if (status !== "failed" && status !== "cancelled" && status !== "paused") {
      status = meta.dispatches > 0 ? "running" : "queued";
    }
  }

  const started = Date.parse(meta.createdAt);
  const ended = meta.completedAt ? Date.parse(meta.completedAt) : Date.now();
  const elapsed_s = Number.isFinite(started)
    ? Math.max(0, Math.round(((Number.isFinite(ended) ? ended : Date.now()) - started) / 100) / 10)
    : 0;

  const nextRetryFromWaiting =
    waitingValues.length > 0 ? new Date(waitingValues[0]!).toISOString() : null;
  const next_retry_at = nextRetryFromWaiting ?? meta.nextWakeAt;

  const lastProgress = Date.parse(meta.lastProgressAt ?? meta.createdAt);
  const idleMs = Number.isFinite(lastProgress) ? Date.now() - lastProgress : 0;
  const stuck = idleMs > STUCK_AFTER_MS && waitingCount === 0;

  const canRetry =
    !isQueue &&
    status !== "completed" &&
    status !== "cancelled" &&
    done < meta.total &&
    stuck &&
    meta.dispatches < MAX_DISPATCHES;

  const activeLifecycle =
    status === "queued" || status === "running" || status === "waiting";

  const effectiveMeta: JobMeta = { ...meta, status };

  return {
    ...effectiveMeta,
    done,
    failed: counters.failed,
    totals: counters.totals,
    elapsed_s,
    waiting: waitingCount,
    in_flight: Number(inFlightCount) || 0,
    ready: Number(readyCount) || 0,
    next_retry_at,
    statusMessage: statusMessageFor(effectiveMeta, done, waitingCount, next_retry_at),
    canRetry,
    canPause: isQueue && activeLifecycle,
    canResume: isQueue && status === "paused",
    canCancel:
      isQueue && status !== "completed" && status !== "cancelled" && status !== "failed",
    ttlDays: Math.round(config.ttlSeconds / 86_400),
    engine: config.engine,
  };
}

/* ----------------------------------------------------------------- quota */

function hashIp(ip: string): string {
  return createHash("sha256").update(ip || "unknown").digest("hex").slice(0, 16);
}

export interface QuotaVerdict {
  ok: boolean;
  message?: string;
  retryAfterSeconds?: number;
}

export function todayUrlKey(now = Date.now()): string {
  return `ss:rate:urls:${new Date(now).toISOString().slice(0, 10)}`;
}

export async function readTodayUrlUsage(now = Date.now()): Promise<number> {
  const raw = await getRedis().get(todayUrlKey(now));
  const n = Number(raw ?? 0);
  return Number.isFinite(n) ? Math.max(0, Math.trunc(n)) : 0;
}

/**
 * Abuse guard for the public form: per-IP batches/hour + optional global daily ceiling.
 * When `dailyUrlBudget === 0` (the v2 default), daily URLs are still counted for
 * `/health` without blocking 1,000-URL runs.
 */
export async function consumeQuota(
  ip: string,
  urlCount: number,
  config: JobConfig,
): Promise<QuotaVerdict> {
  const redis = getRedis();
  const now = Date.now();
  const hour = Math.floor(now / 3_600_000);
  const ipKey = `ss:rate:job:${hashIp(ip)}:${hour}`;
  const dayKey = todayUrlKey(now);

  const batches = await redis.incr(ipKey);
  if (batches === 1) await redis.expire(ipKey, 3_600);
  if (batches > config.jobsPerHourPerIp) {
    return {
      ok: false,
      message:
        `Too many batches from this connection (limit ${config.jobsPerHourPerIp} per hour). ` +
        "Try again later.",
      retryAfterSeconds: 600,
    };
  }

  const urls = await redis.incrby(dayKey, urlCount);
  if (urls === urlCount) await redis.expire(dayKey, 2 * 86_400);
  if (config.dailyUrlBudget > 0 && urls > config.dailyUrlBudget) {
    await redis.decrby(dayKey, urlCount);
    return {
      ok: false,
      message:
        `The daily budget of ${config.dailyUrlBudget} websites is used up. ` +
        "It resets at midnight UTC.",
      retryAfterSeconds: 3_600,
    };
  }
  return { ok: true };
}

/* ---------------------------------------------------------------- QStash */

let qstash: Client | null = null;

export function qstashClient(config: JobConfig): Client {
  qstash ??= new Client({
    baseUrl: config.qstash.baseUrl,
    token: config.qstash.token,
    enableTelemetry: false,
  });
  return qstash;
}

export function resetQstash(): void {
  qstash = null;
}

/** Publishes ONE QStash message to `/v1/jobs/run` to execute or wake a chunk. */
export async function publishChunk(
  config: JobConfig,
  opts: { jobId?: string; delaySeconds?: number; deduplicationId?: string } = {},
): Promise<void> {
  const destination = `${config.origin}/v1/jobs/run`;
  const body = opts.jobId ? { mode: "chunk", jobId: opts.jobId } : { mode: "chunk" };
  const payload: Parameters<Client["publishJSON"]>[0] = {
    url: destination,
    body,
    method: "POST",
    headers: { "content-type": "application/json" },
    retries: 2,
    timeout: "300s",
    ...(opts.delaySeconds && opts.delaySeconds > 0
      ? { delay: Math.max(10, Math.round(opts.delaySeconds)) }
      : {}),
    ...(opts.deduplicationId ? { deduplicationId: opts.deduplicationId } : {}),
  };
  await qstashClient(config).publishJSON(payload);
}

/**
 * Legacy mode: queues one message per URL that has no report yet.
 */
export async function dispatchJob(id: string, config: JobConfig): Promise<number> {
  const redis = getRedis();
  const meta = await readMeta(id);
  if (!meta) return 0;
  if (meta.dispatches >= MAX_DISPATCHES) return 0;

  const stored = new Set(await redis.hkeys(resultsKey(id)));
  const waiting = await readWaiting(id);
  const pending: number[] = [];
  for (let index = 0; index < meta.total; index += 1) {
    if (stored.has(String(index))) continue;
    if (waiting[String(index)] !== undefined) continue;
    pending.push(index);
  }

  if (pending.length > 0) {
    const destination = `${config.origin}/v1/jobs/run`;
    const messages = pending.map((index) => ({
      url: destination,
      body: { jobId: id, index },
      method: "POST" as const,
      headers: { "content-type": "application/json" },
      retries: 2,
      timeout: "280s" as const,
      flowControl: { key: "sitescout-jobs", parallelism: config.concurrency },
    }));
    // QStash batchJSON accepts at most 100 messages per call.
    for (let pos = 0; pos < messages.length; pos += 100) {
      await qstashClient(config).batchJSON(messages.slice(pos, pos + 100));
    }
  }

  await redis.hset(metaKey(id), {
    dispatches: meta.dispatches + 1,
    ...(pending.length > 0 ? { status: "running", phase: "analyzing" } : {}),
  });
  await redis.expire(metaKey(id), config.ttlSeconds);
  return pending.length;
}

/**
 * The deduplication id of a legacy retry message (colon-free for QStash).
 */
export function requeueDedupeId(id: string, index: number, attempt: number): string {
  return `${id}-${index}-${attempt}`;
}

/** Legacy mode: puts one URL back in the queue after a delay. */
export async function requeueItem(
  id: string,
  index: number,
  delaySeconds: number,
  attempt: number,
  config: JobConfig,
): Promise<void> {
  await qstashClient(config).publishJSON({
    url: `${config.origin}/v1/jobs/run`,
    body: { jobId: id, index },
    method: "POST",
    headers: { "content-type": "application/json" },
    retries: 2,
    timeout: "280s",
    flowControl: { key: "sitescout-jobs", parallelism: config.concurrency },
    delay: Math.max(10, Math.round(delaySeconds)),
    deduplicationId: requeueDedupeId(id, index, attempt),
  });
}

/** True only for a genuine, unexpired QStash signature against `${origin}${path}`. */
export async function verifyCallback(
  rawBody: string,
  signature: string | null,
  config: JobConfig,
  path = "/v1/jobs/run",
): Promise<boolean> {
  if (!signature) return false;
  const receiver = new Receiver({
    currentSigningKey: config.signing.current,
    nextSigningKey: config.signing.next,
  });
  try {
    await receiver.verify({
      signature,
      body: rawBody,
      // QStash signs the exact destination URL. Building it from the configured
      // origin avoids proxy differences in request.url.
      url: `${config.origin}${path}`,
    });
    return true;
  } catch (err) {
    console.warn(`qstash signature rejected: ${err instanceof Error ? err.message : String(err)}`);
    return false;
  }
}
