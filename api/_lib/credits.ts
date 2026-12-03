/**
 * Firecrawl credit-usage client and persistent key/team state.
 *
 * Queries `GET https://api.firecrawl.dev/v2/team/credit-usage`, caches the
 * answer per key hash for 10 minutes in Redis, deduplicates keys that belong
 * to the same team (`planCredits + billingPeriodStart`), retires exhausted
 * keys until `billingPeriodEnd`, retires invalid keys (`401/403`), and tracks
 * `429` cooldowns across Vercel invocations.
 *
 * Raw API key values are NEVER written to Redis or returned from snapshots.
 */
import { createHash } from "node:crypto";
import { USER_AGENT } from "./env.js";
import { getRedis, hasRedis, toRecord } from "./redis.js";

const CREDIT_USAGE_URL = "https://api.firecrawl.dev/v2/team/credit-usage";
export const CREDIT_CACHE_TTL_SECONDS = 600;
const DEAD_INVALID_TTL_SECONDS = 7 * 86_400;
const DEAD_NO_PERIOD_TTL_SECONDS = 30 * 86_400;

export interface CreditUsageRecord {
  hash: string;
  teamKey: string;
  remaining: number;
  planCredits: number;
  periodStart: string | null;
  periodEnd: string | null;
  checkedAt: number;
  deadUntil: number | null;
  invalid: boolean;
  exhausted: boolean;
  cooldownUntil: number;
}

export interface TeamCreditSummary {
  teamKey: string;
  remaining: number;
  planCredits: number;
  periodStart: string | null;
  periodEnd: string | null;
  keyHashes: string[];
}

export interface FirecrawlPreflight {
  totalEffectiveCredits: number;
  teams: TeamCreditSummary[];
  keys: CreditUsageRecord[];
  allInvalid: boolean;
  allExhausted: boolean;
  allCooling: boolean;
  earliestResumeAt: number | null;
  soonestReadyAt: number | null;
}

export function firecrawlKeyHash(key: string): string {
  return createHash("sha256").update(key).digest("hex").slice(0, 16);
}

interface ParsedCreditUsage {
  remaining: number;
  planCredits: number;
  periodStart: string | null;
  periodEnd: string | null;
}

function asFiniteNumber(value: unknown): number | null {
  const n = typeof value === "number" ? value : Number(value);
  return Number.isFinite(n) ? n : null;
}

function asIsoOrNull(value: unknown): string | null {
  if (typeof value !== "string" || !value.trim()) return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : value.trim();
}

export function parseCreditUsagePayload(payload: unknown): ParsedCreditUsage | null {
  if (!payload || typeof payload !== "object") return null;
  const root = payload as Record<string, unknown>;
  const data =
    root.data && typeof root.data === "object" && !Array.isArray(root.data)
      ? (root.data as Record<string, unknown>)
      : root;

  const remaining =
    asFiniteNumber(data.remainingCredits) ??
    asFiniteNumber(data.remaining_credits) ??
    asFiniteNumber(data.remaining);
  const planCredits =
    asFiniteNumber(data.planCredits) ??
    asFiniteNumber(data.plan_credits) ??
    asFiniteNumber(data.plan) ??
    0;

  if (remaining === null) return null;

  const periodStart = asIsoOrNull(data.billingPeriodStart ?? data.billing_period_start);
  const periodEnd = asIsoOrNull(data.billingPeriodEnd ?? data.billing_period_end);
  return {
    remaining: Math.max(0, Math.trunc(remaining)),
    planCredits: Math.max(0, Math.trunc(planCredits)),
    periodStart,
    periodEnd,
  };
}

export function teamKeyFor(
  hash: string,
  planCredits: number,
  periodStart: string | null,
): string {
  if (planCredits > 0 && periodStart) return `${planCredits}:${periodStart}`;
  return hash;
}

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

export interface FirecrawlCreditsOptions {
  keys: string[];
  fetchFn?: FetchLike;
  prefix?: string;
  nowFn?: () => number;
  useRedis?: boolean;
}

export class FirecrawlCredits {
  readonly keys: string[];
  private readonly fetchFn: FetchLike;
  private readonly prefix: string;
  private readonly nowFn: () => number;
  private readonly useRedis: boolean;
  private readonly memoryCredit = new Map<string, CreditUsageRecord>();
  private readonly memoryDead = new Map<string, { value: string; expiresAt: number }>();
  private readonly memoryCooldown = new Map<string, number>();

  constructor(opts: FirecrawlCreditsOptions) {
    this.keys = [...new Set(opts.keys.map((k) => k.trim()).filter(Boolean))];
    this.fetchFn = opts.fetchFn ?? ((input, init) => fetch(input, init));
    this.prefix = opts.prefix ?? "ss:fc";
    this.nowFn = opts.nowFn ?? (() => Date.now());
    this.useRedis = opts.useRedis ?? hasRedis();
  }

  private creditKey(hash: string): string {
    return `${this.prefix}:credit:${hash}`;
  }

  private deadKey(hash: string): string {
    return `${this.prefix}:dead:${hash}`;
  }

  private cooldownKey(hash: string): string {
    return `${this.prefix}:cd:${hash}`;
  }

  private async readDead(hash: string): Promise<{ invalid: boolean; exhausted: boolean; until: number | null }> {
    const now = this.nowFn();
    let raw: string | null = null;
    if (this.useRedis) {
      try {
        const val = await getRedis().get(this.deadKey(hash));
        raw = typeof val === "string" && val ? val : null;
      } catch {
        raw = null;
      }
    } else {
      const mem = this.memoryDead.get(hash);
      if (mem && mem.expiresAt > now) raw = mem.value;
      else if (mem) this.memoryDead.delete(hash);
    }

    if (!raw) return { invalid: false, exhausted: false, until: null };
    if (raw === "invalid") return { invalid: true, exhausted: false, until: null };
    if (raw === "exhausted") return { invalid: false, exhausted: true, until: null };
    const ts = Number(raw);
    if (Number.isFinite(ts)) {
      if (ts <= now) return { invalid: false, exhausted: false, until: null };
      return { invalid: false, exhausted: true, until: ts };
    }
    return { invalid: false, exhausted: false, until: null };
  }

  private async writeDead(hash: string, value: string, ttlSeconds: number): Promise<void> {
    const ttl = Math.max(60, Math.round(ttlSeconds));
    if (this.useRedis) {
      try {
        await getRedis().set(this.deadKey(hash), value, { ex: ttl });
      } catch {
        // non-fatal
      }
    } else {
      this.memoryDead.set(hash, { value, expiresAt: this.nowFn() + ttl * 1000 });
    }
  }

  private async readCooldown(hash: string): Promise<number> {
    const now = this.nowFn();
    let until = 0;
    if (this.useRedis) {
      try {
        const raw = await getRedis().get(this.cooldownKey(hash));
        const n = Number(raw);
        if (Number.isFinite(n)) until = n;
      } catch {
        until = 0;
      }
    } else {
      until = this.memoryCooldown.get(hash) ?? 0;
    }
    return until > now ? until : 0;
  }

  private async readCachedCredit(hash: string): Promise<CreditUsageRecord | null> {
    if (this.useRedis) {
      try {
        const raw = toRecord(await getRedis().hgetall(this.creditKey(hash)));
        if (Object.keys(raw).length === 0) return null;
        const checkedAt = Number(raw.checkedAt ?? 0);
        if (!Number.isFinite(checkedAt) || this.nowFn() - checkedAt >= CREDIT_CACHE_TTL_SECONDS * 1000) {
          return null;
        }
        return {
          hash,
          teamKey: raw.teamKey || hash,
          remaining: Math.max(0, Number(raw.remaining ?? 0) || 0),
          planCredits: Math.max(0, Number(raw.plan ?? 0) || 0),
          periodStart: raw.periodStart || null,
          periodEnd: raw.periodEnd || null,
          checkedAt,
          deadUntil: null,
          invalid: false,
          exhausted: false,
          cooldownUntil: 0,
        };
      } catch {
        return null;
      }
    }
    const mem = this.memoryCredit.get(hash);
    if (!mem) return null;
    if (this.nowFn() - mem.checkedAt >= CREDIT_CACHE_TTL_SECONDS * 1000) {
      this.memoryCredit.delete(hash);
      return null;
    }
    return { ...mem };
  }

  private async writeCachedCredit(rec: CreditUsageRecord): Promise<void> {
    if (this.useRedis) {
      try {
        const p = getRedis().pipeline();
        p.hset(this.creditKey(rec.hash), {
          remaining: String(rec.remaining),
          plan: String(rec.planCredits),
          periodStart: rec.periodStart ?? "",
          periodEnd: rec.periodEnd ?? "",
          teamKey: rec.teamKey,
          checkedAt: String(rec.checkedAt),
        });
        p.expire(this.creditKey(rec.hash), CREDIT_CACHE_TTL_SECONDS);
        await p.exec();
      } catch {
        // non-fatal
      }
    } else {
      this.memoryCredit.set(rec.hash, { ...rec });
    }
  }

  /** Queries Firecrawl `/v2/team/credit-usage` for one key and caches the result. */
  async fetchUsageForKey(key: string): Promise<CreditUsageRecord> {
    const hash = firecrawlKeyHash(key);
    const now = this.nowFn();
    const cooldownUntil = await this.readCooldown(hash);
    let res: Response;
    try {
      res = await this.fetchFn(CREDIT_USAGE_URL, {
        method: "GET",
        headers: {
          Authorization: `Bearer ${key}`,
          "User-Agent": USER_AGENT,
        },
        signal: AbortSignal.timeout(10_000),
      });
    } catch {
      // Transient network error: return conservative unknown record without marking dead.
      return {
        hash,
        teamKey: hash,
        remaining: 1,
        planCredits: 0,
        periodStart: null,
        periodEnd: null,
        checkedAt: 0,
        deadUntil: null,
        invalid: false,
        exhausted: false,
        cooldownUntil,
      };
    }

    if (res.status === 401 || res.status === 403) {
      await this.writeDead(hash, "invalid", DEAD_INVALID_TTL_SECONDS);
      return {
        hash,
        teamKey: hash,
        remaining: 0,
        planCredits: 0,
        periodStart: null,
        periodEnd: null,
        checkedAt: now,
        deadUntil: null,
        invalid: true,
        exhausted: false,
        cooldownUntil,
      };
    }

    if (res.status === 402) {
      await this.writeDead(hash, "exhausted", CREDIT_CACHE_TTL_SECONDS);
      return {
        hash,
        teamKey: hash,
        remaining: 0,
        planCredits: 0,
        periodStart: null,
        periodEnd: null,
        checkedAt: now,
        deadUntil: null,
        invalid: false,
        exhausted: true,
        cooldownUntil,
      };
    }

    let payload: unknown = null;
    try {
      payload = await res.json();
    } catch {
      payload = null;
    }

    const parsed = res.ok ? parseCreditUsagePayload(payload) : null;
    if (!parsed) {
      return {
        hash,
        teamKey: hash,
        remaining: 1,
        planCredits: 0,
        periodStart: null,
        periodEnd: null,
        checkedAt: 0,
        deadUntil: null,
        invalid: false,
        exhausted: false,
        cooldownUntil,
      };
    }

    const tKey = teamKeyFor(hash, parsed.planCredits, parsed.periodStart);
    const periodEndMs = parsed.periodEnd ? Date.parse(parsed.periodEnd) : Number.NaN;
    const exhausted = parsed.remaining <= 0;
    const deadUntil = exhausted && Number.isFinite(periodEndMs) && periodEndMs > now ? periodEndMs : null;

    if (exhausted) {
      const ttlSeconds = deadUntil
        ? Math.max(60, Math.min(DEAD_NO_PERIOD_TTL_SECONDS, Math.ceil((deadUntil - now) / 1000) + 60))
        : CREDIT_CACHE_TTL_SECONDS;
      await this.writeDead(hash, deadUntil ? String(deadUntil) : "exhausted", ttlSeconds);
    }

    const rec: CreditUsageRecord = {
      hash,
      teamKey: tKey,
      remaining: parsed.remaining,
      planCredits: parsed.planCredits,
      periodStart: parsed.periodStart,
      periodEnd: parsed.periodEnd,
      checkedAt: now,
      deadUntil,
      invalid: false,
      exhausted,
      cooldownUntil,
    };
    await this.writeCachedCredit(rec);
    return rec;
  }

  /** Reads cached key state or refreshes from `/v2/team/credit-usage` if stale. */
  async getKeyStatus(key: string, forceRefresh = false): Promise<CreditUsageRecord> {
    const hash = firecrawlKeyHash(key);
    const [dead, cooldownUntil] = await Promise.all([
      this.readDead(hash),
      this.readCooldown(hash),
    ]);

    if (dead.invalid) {
      return {
        hash,
        teamKey: hash,
        remaining: 0,
        planCredits: 0,
        periodStart: null,
        periodEnd: null,
        checkedAt: this.nowFn(),
        deadUntil: null,
        invalid: true,
        exhausted: false,
        cooldownUntil,
      };
    }

    const cached = forceRefresh ? null : await this.readCachedCredit(hash);
    if (dead.exhausted) {
      return {
        hash,
        teamKey: cached?.teamKey ?? hash,
        remaining: 0,
        planCredits: cached?.planCredits ?? 0,
        periodStart: cached?.periodStart ?? null,
        periodEnd: cached?.periodEnd ?? (dead.until ? new Date(dead.until).toISOString() : null),
        checkedAt: cached?.checkedAt ?? this.nowFn(),
        deadUntil: dead.until,
        invalid: false,
        exhausted: true,
        cooldownUntil,
      };
    }

    if (cached) {
      return {
        ...cached,
        cooldownUntil,
      };
    }

    return this.fetchUsageForKey(key);
  }

  /** Fast check used in `fetchWithKeys`'s `prepare` hook before spending a scrape call. */
  async isKeyUsable(key: string): Promise<boolean> {
    const hash = firecrawlKeyHash(key);
    const [dead, cooldownUntil] = await Promise.all([
      this.readDead(hash),
      this.readCooldown(hash),
    ]);
    if (dead.invalid || dead.exhausted || cooldownUntil > this.nowFn()) return false;
    const cached = await this.readCachedCredit(hash);
    if (cached && cached.remaining <= 0) return false;
    return true;
  }

  /** Marks a key (and any teammates sharing `teamKey`) out of credits on `402`. */
  async markExhausted(key: string): Promise<number | null> {
    const hash = firecrawlKeyHash(key);
    const now = this.nowFn();
    let cached = await this.readCachedCredit(hash);
    if (!cached) {
      // Best-effort check to learn `billingPeriodEnd` and `teamKey`.
      const fresh = await this.fetchUsageForKey(key);
      if (fresh.checkedAt > 0) cached = fresh;
    }

    const periodEndMs = cached?.periodEnd ? Date.parse(cached.periodEnd) : Number.NaN;
    const deadUntil = Number.isFinite(periodEndMs) && periodEndMs > now ? periodEndMs : null;
    const ttlSeconds = deadUntil
      ? Math.max(60, Math.min(DEAD_NO_PERIOD_TTL_SECONDS, Math.ceil((deadUntil - now) / 1000) + 60))
      : DEAD_NO_PERIOD_TTL_SECONDS;
    const deadValue = deadUntil ? String(deadUntil) : "exhausted";

    const targetHashes = new Set<string>([hash]);
    if (cached?.teamKey) {
      for (const otherKey of this.keys) {
        const otherHash = firecrawlKeyHash(otherKey);
        if (otherHash === hash) continue;
        const otherCached = await this.readCachedCredit(otherHash);
        if (otherCached?.teamKey === cached.teamKey) {
          targetHashes.add(otherHash);
        }
      }
    }

    await Promise.all(
      [...targetHashes].map(async (h) => {
        await this.writeDead(h, deadValue, ttlSeconds);
        const existing = await this.readCachedCredit(h);
        if (existing) {
          await this.writeCachedCredit({ ...existing, remaining: 0, checkedAt: now });
        }
      }),
    );

    return deadUntil;
  }

  /** Marks one key invalid on `401/403` without affecting other keys. */
  async markInvalid(key: string): Promise<void> {
    await this.writeDead(firecrawlKeyHash(key), "invalid", DEAD_INVALID_TTL_SECONDS);
  }

  /** Applies a shared `429` cooldown across instances. */
  async markCooldown(key: string, retryAfterMs = 60_000): Promise<void> {
    const hash = firecrawlKeyHash(key);
    const waitMs = Math.max(1_000, Math.round(retryAfterMs));
    const until = this.nowFn() + waitMs;
    if (this.useRedis) {
      try {
        await getRedis().set(this.cooldownKey(hash), String(until), { px: waitMs + 5_000 });
      } catch {
        // non-fatal
      }
    } else {
      this.memoryCooldown.set(hash, until);
    }
  }

  /** Clears cached dead/cooldown/credit entries across all configured keys (used on manual Resume). */
  async invalidateAll(): Promise<void> {
    const hashes = this.keys.map((k) => firecrawlKeyHash(k));
    if (this.useRedis) {
      try {
        const keysToDel = hashes.flatMap((h) => [
          this.creditKey(h),
          this.deadKey(h),
          this.cooldownKey(h),
        ]);
        if (keysToDel.length > 0) await getRedis().del(...keysToDel);
      } catch {
        // non-fatal
      }
    } else {
      for (const h of hashes) {
        this.memoryCredit.delete(h);
        this.memoryDead.delete(h);
        this.memoryCooldown.delete(h);
      }
    }
  }

  /** Summarises team-deduplicated effective credits and key readiness across the pool. */
  async preflight(forceRefresh = false): Promise<FirecrawlPreflight> {
    const now = this.nowFn();
    const records = await Promise.all(this.keys.map((k) => this.getKeyStatus(k, forceRefresh)));

    const teamsMap = new Map<string, TeamCreditSummary>();
    for (const rec of records) {
      if (rec.invalid) continue;
      const existing = teamsMap.get(rec.teamKey);
      const effectiveRem = rec.exhausted ? 0 : rec.remaining;
      if (!existing) {
        teamsMap.set(rec.teamKey, {
          teamKey: rec.teamKey,
          remaining: effectiveRem,
          planCredits: rec.planCredits,
          periodStart: rec.periodStart,
          periodEnd: rec.periodEnd,
          keyHashes: [rec.hash],
        });
      } else {
        existing.remaining = Math.min(existing.remaining, effectiveRem);
        if (!existing.periodEnd && rec.periodEnd) existing.periodEnd = rec.periodEnd;
        existing.keyHashes.push(rec.hash);
      }
    }

    const teams = [...teamsMap.values()];
    const totalEffectiveCredits = teams.reduce((sum, t) => sum + t.remaining, 0);

    const nonInvalid = records.filter((r) => !r.invalid);
    const usableNow = nonInvalid.filter((r) => !r.exhausted && r.remaining > 0 && r.cooldownUntil <= now);
    const nonExhausted = nonInvalid.filter((r) => !r.exhausted && r.remaining > 0);

    const allInvalid = records.length > 0 && nonInvalid.length === 0;
    const allExhausted = !allInvalid && nonInvalid.length > 0 && nonExhausted.length === 0;
    const allCooling =
      !allInvalid && !allExhausted && nonExhausted.length > 0 && usableNow.length === 0;

    const resumeTimes = nonInvalid
      .map((r) => r.deadUntil)
      .filter((ts): ts is number => ts !== null && Number.isFinite(ts) && ts > now)
      .sort((a, b) => a - b);

    const coolingTimes = nonExhausted
      .map((r) => r.cooldownUntil)
      .filter((ts) => Number.isFinite(ts) && ts > now)
      .sort((a, b) => a - b);

    return {
      totalEffectiveCredits,
      teams,
      keys: records,
      allInvalid,
      allExhausted,
      allCooling,
      earliestResumeAt: resumeTimes[0] ?? null,
      soonestReadyAt: coolingTimes[0] ?? null,
    };
  }
}
