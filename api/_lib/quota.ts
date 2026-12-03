/**
 * Shared quota coordination for Gemini Cloud projects.
 *
 * Google's rate limits apply per Cloud project, not per individual key. By
 * default each key starts as its own project; if two or more keys receive 429s
 * within 30 seconds of each other, they are grouped into a suspected shared
 * project and share one rolling budget. Owners can also configure
 * `SITESCOUT_GEMINI_PROJECTS` explicitly (e.g. `0,0,1,2`).
 *
 * Reservations check and commit against BOTH the project budget (rolling
 * minute + daily limit) and the global budget in a single atomic Redis Lua
 * script (`RESERVE_PAIR_SCRIPT`).
 */
import { createHash, randomBytes } from "node:crypto";

/** One minute: the window Google's per-minute limits use. */
export const WINDOW_MS = 60_000;
/** Two or more keys hitting 429 within this window are treated as one suspected project. */
export const CLUSTER_429_WINDOW_MS = 30_000;
const SEVEN_DAYS_S = 7 * 86_400;

export interface QuotaLimits {
  /** Input tokens per minute for one Cloud project. */
  tokensPerKey: number;
  /** Requests per minute for one Cloud project. */
  requestsPerKey: number;
  /** Input tokens per minute across all projects together. */
  tokensTotal: number;
  /** Requests per minute across all projects together. */
  requestsTotal: number;
}

/** Identifies a key without ever writing the key itself to Redis. */
export function keyHash(key: string): string {
  return createHash("sha256").update(key).digest("hex").slice(0, 16);
}

export interface Reservation {
  /** False when the window or cooldown is active; caller must defer or try another project. */
  allowed: boolean;
  /** How long until room opens again (ms). */
  waitMs: number;
  /** Which limit refused ("minute" or "day"). */
  limitScope?: "minute" | "day";
  /** Tokens already spent inside the window (after this reservation). */
  tokensUsed: number;
  /** Requests already made inside the window (after this reservation). */
  requestsUsed: number;
  /** Identifier of the reservation, needed to commit or release it. */
  id: string;
  /** The scope this reservation was taken from ("global" or a project id). */
  scopeKey: string;
  /** Which budget this reservation was taken from. */
  scope: "global" | "key";
  /** Tokens booked by this reservation. */
  tokens: number;
  /** Timestamp used as the sorted-set score. */
  score: number;
  /** Members written to Redis, kept so the reservation can be settled. */
  tokenMember: string;
  requestMember: string;
}

export interface PairReservationResult {
  allowed: boolean;
  waitMs: number;
  refusedBy: "project" | "global" | null;
  limitScope: "minute" | "day";
  project: Reservation;
  global: Reservation;
}

export interface QuotaSnapshot {
  scope: "global" | "key";
  tokensUsed: number;
  requestsUsed: number;
  cooldownUntil: number;
  dailyResetAt: number;
}

export interface QuotaAvailability {
  allowed: boolean;
  waitMs: number;
  tokensUsed: number;
  requestsUsed: number;
}

export interface QuotaDimensions {
  model?: string | null;
  location?: string | null;
  quotaId?: string | null;
  quotaMetric?: string | null;
  updatedAt?: string;
}

/**
 * The budget book. Everything above this interface works the same whether the
 * counters live in Redis (production) or in memory (tests, local dev).
 */
export interface QuotaBook {
  readonly limits: QuotaLimits;
  /** Books room for one single scope. */
  reserve(scope: string, tokens: number): Promise<Reservation>;
  /** Books room for BOTH a project scope and global scope in one atomic step. */
  reservePair(
    projectScope: string,
    tokens: number,
    globalLimits?: { tokens: number; requests: number },
  ): Promise<PairReservationResult>;
  /** Gives one scope's reservation back. */
  release(reservation: Reservation): Promise<void>;
  /** Gives both project + global reservations back in one step. */
  releasePair(project: Reservation, global: Reservation): Promise<void>;
  /** Keeps the request counted but corrects the token amount for one scope. */
  commit(reservation: Reservation, usedTokens: number): Promise<void>;
  /** Corrects token amounts for both project + global in one step. */
  commitPair(project: Reservation, global: Reservation, usedTokens: number): Promise<void>;
  /** Checks whether room is available without booking anything. */
  peek(scope: string, tokens: number): Promise<QuotaAvailability>;
  /** Blocks a scope until `until` (a Date.now() timestamp). */
  setCooldown(scope: string, until: number, ttlMs?: number): Promise<void>;
  /** Milliseconds until the scope is usable again; 0 when it is free. */
  cooldownRemaining(scope: string): Promise<number>;
  /** Blocks a project scope until daily reset (`until` ms). */
  setDailyCooldown(scope: string, until: number): Promise<void>;
  /** Milliseconds until daily reset; 0 when free. */
  dailyCooldownRemaining(scope: string): Promise<number>;
  /** Records a 429 for `kHash`; merges into suspected shared group when clustered within `windowMs`. */
  record429AndDetectCluster(
    kHash: string,
    nowMs?: number,
    windowMs?: number,
  ): Promise<string | null>;
  /** Reads suspected shared-project mappings (`keyHash -> suspectGroupId`). */
  getSuspectedGroups(): Promise<Record<string, string>>;
  /** Marks a key hash permanently retired (401/403) without cooling its project. */
  markKeyDead(kHash: string): Promise<void>;
  /** True if the key hash is marked dead in shared state. */
  isKeyDead(kHash: string): Promise<boolean>;
  /** Clears dead/cooldown/suspect entries (used when owner presses Resume). */
  clearDeadKeys(keyHashes: string[]): Promise<void>;
  /** Records last-seen Google `quotaDimensions` diagnostics for a project. */
  recordDimensions(scope: string, dims: QuotaDimensions): Promise<void>;
  /** Reads recorded `quotaDimensions` for a project. */
  getDimensions(scope: string): Promise<QuotaDimensions | null>;
  /** What the window looks like right now, for `/health`. */
  snapshot(scope: string): Promise<QuotaSnapshot>;
  /** Removes every counter of a scope. Used by the tests. */
  reset(scope: string): Promise<void>;
}

/** The scope that covers every project together. */
export const GLOBAL_SCOPE = "global";

export function scopeOf(scope: string): "global" | "key" {
  return scope === GLOBAL_SCOPE ? "global" : "key";
}

/* --------------------------------------------------------------- Redis book */

/** The subset of Redis this module needs; keeps the tests independent. */
export interface QuotaRedis {
  eval(script: string, keys: string[], args: unknown[]): Promise<unknown>;
  get(key: string): Promise<unknown>;
  set(key: string, value: string, options?: { px?: number; ex?: number }): Promise<unknown>;
  del(...keys: string[]): Promise<unknown>;
  hget?(key: string, field: string): Promise<unknown>;
  hset?(key: string, fields: Record<string, string>): Promise<unknown>;
  hgetall?(key: string): Promise<unknown>;
  expire?(key: string, seconds: number): Promise<unknown>;
}

function toRecordLocal(flat: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  if (Array.isArray(flat)) {
    for (let i = 0; i + 1 < flat.length; i += 2) {
      out[String(flat[i])] = String(flat[i + 1]);
    }
    return out;
  }
  if (flat && typeof flat === "object") {
    for (const [key, value] of Object.entries(flat as Record<string, unknown>)) {
      out[key] = value === null || value === undefined ? "" : String(value);
    }
  }
  return out;
}

/** Single-scope reserve script (kept for direct QuotaBook tests). */
const RESERVE_SCRIPT = `
local now = tonumber(ARGV[1])
local window = tonumber(ARGV[2])
local tokens = tonumber(ARGV[3])
local id = ARGV[4]
local maxTokens = tonumber(ARGV[5])
local maxRequests = tonumber(ARGV[6])
local cutoff = now - window

redis.call('ZREMRANGEBYSCORE', KEYS[1], '-inf', cutoff)
redis.call('ZREMRANGEBYSCORE', KEYS[2], '-inf', cutoff)

local used = 0
local members = redis.call('ZRANGEBYSCORE', KEYS[1], cutoff, '+inf')
for i = 1, #members do
  local amount = string.match(members[i], '^%d+:(%d+):')
  if amount then used = used + tonumber(amount) end
end
local requests = redis.call('ZCARD', KEYS[2])

local cooldown = tonumber(redis.call('GET', KEYS[3]) or '0')
if cooldown > now then
  return {0, used, requests, cooldown - now}
end

if used + tokens > maxTokens or requests + 1 > maxRequests then
  local wait = window
  local oldest = redis.call('ZRANGE', KEYS[1], 0, 0, 'WITHSCORES')
  if oldest[2] then
    wait = (tonumber(oldest[2]) + window) - now
  end
  if requests + 1 > maxRequests then
    local oldestRequest = redis.call('ZRANGE', KEYS[2], 0, 0, 'WITHSCORES')
    if oldestRequest[2] then
      local requestWait = (tonumber(oldestRequest[2]) + window) - now
      if requestWait > wait then wait = requestWait end
    end
  end
  if wait < 1000 then wait = 1000 end
  return {0, used, requests, wait}
end

redis.call('ZADD', KEYS[1], now, now .. ':' .. tokens .. ':' .. id)
redis.call('ZADD', KEYS[2], now, now .. ':' .. id)
redis.call('PEXPIRE', KEYS[1], window * 2)
redis.call('PEXPIRE', KEYS[2], window * 2)
return {1, used + tokens, requests + 1, 0}
`;

/**
 * Reserves project + global budgets in ONE Lua call.
 *
 * KEYS: [projTok, projReq, projCd, projDay, globalTok, globalReq, globalCd]
 * ARGV: [now, windowMs, tokens, id, projMaxTok, projMaxReq, globalMaxTok, globalMaxReq]
 * Returns: {allowed(1|0), used, reqs, waitMs, isDay(1|0), isProj(1|0)}
 */
export const RESERVE_PAIR_SCRIPT = `
local now = tonumber(ARGV[1])
local window = tonumber(ARGV[2])
local tokens = tonumber(ARGV[3])
local id = ARGV[4]
local projMaxTok = tonumber(ARGV[5])
local projMaxReq = tonumber(ARGV[6])
local globMaxTok = tonumber(ARGV[7])
local globMaxReq = tonumber(ARGV[8])
local cutoff = now - window

redis.call('ZREMRANGEBYSCORE', KEYS[1], '-inf', cutoff)
redis.call('ZREMRANGEBYSCORE', KEYS[2], '-inf', cutoff)
redis.call('ZREMRANGEBYSCORE', KEYS[5], '-inf', cutoff)
redis.call('ZREMRANGEBYSCORE', KEYS[6], '-inf', cutoff)

local dayReset = tonumber(redis.call('GET', KEYS[4]) or '0')
if dayReset > now then
  return {0, 0, 0, dayReset - now, 1, 1}
end

local projCd = tonumber(redis.call('GET', KEYS[3]) or '0')
if projCd > now then
  return {0, 0, 0, projCd - now, 0, 1}
end

local globCd = tonumber(redis.call('GET', KEYS[7]) or '0')
if globCd > now then
  return {0, 0, 0, globCd - now, 0, 0}
end

local function sumTokens(zkey)
  local used = 0
  local members = redis.call('ZRANGEBYSCORE', zkey, cutoff, '+inf')
  for i = 1, #members do
    local amount = string.match(members[i], '^%d+:(%d+):')
    if amount then used = used + tonumber(amount) end
  end
  return used
end

local function waitWindow(tokKey, reqKey, overReq)
  local wait = window
  local oldest = redis.call('ZRANGE', tokKey, 0, 0, 'WITHSCORES')
  if oldest[2] then
    wait = (tonumber(oldest[2]) + window) - now
  end
  if overReq then
    local oldestReq = redis.call('ZRANGE', reqKey, 0, 0, 'WITHSCORES')
    if oldestReq[2] then
      local reqWait = (tonumber(oldestReq[2]) + window) - now
      if reqWait > wait then wait = reqWait end
    end
  end
  if wait < 1000 then wait = 1000 end
  return wait
end

local projUsed = sumTokens(KEYS[1])
local projReq = redis.call('ZCARD', KEYS[2])
if projUsed + tokens > projMaxTok or projReq + 1 > projMaxReq then
  return {0, projUsed, projReq, waitWindow(KEYS[1], KEYS[2], projReq + 1 > projMaxReq), 0, 1}
end

local globUsed = sumTokens(KEYS[5])
local globReq = redis.call('ZCARD', KEYS[6])
if globUsed + tokens > globMaxTok or globReq + 1 > globMaxReq then
  return {0, globUsed, globReq, waitWindow(KEYS[5], KEYS[6], globReq + 1 > globMaxReq), 0, 0}
end

local tokMember = now .. ':' .. tokens .. ':' .. id
local reqMember = now .. ':' .. id
redis.call('ZADD', KEYS[1], now, tokMember)
redis.call('ZADD', KEYS[2], now, reqMember)
redis.call('ZADD', KEYS[5], now, tokMember)
redis.call('ZADD', KEYS[6], now, reqMember)
redis.call('PEXPIRE', KEYS[1], window * 2)
redis.call('PEXPIRE', KEYS[2], window * 2)
redis.call('PEXPIRE', KEYS[5], window * 2)
redis.call('PEXPIRE', KEYS[6], window * 2)
return {1, projUsed + tokens, projReq + 1, 0, 0, 1}
`;

const PEEK_SCRIPT = `
local now = tonumber(ARGV[1])
local window = tonumber(ARGV[2])
local cutoff = now - window

redis.call('ZREMRANGEBYSCORE', KEYS[1], '-inf', cutoff)
redis.call('ZREMRANGEBYSCORE', KEYS[2], '-inf', cutoff)

local used = 0
local members = redis.call('ZRANGEBYSCORE', KEYS[1], cutoff, '+inf')
for i = 1, #members do
  local amount = string.match(members[i], '^%d+:(%d+):')
  if amount then used = used + tonumber(amount) end
end
local requests = redis.call('ZCARD', KEYS[2])

local cooldown = tonumber(redis.call('GET', KEYS[3]) or '0')
if cooldown > now then
  return {0, used, requests, cooldown - now}
end
return {1, used, requests, 0}
`;

const RELEASE_SCRIPT = `
redis.call('ZREM', KEYS[1], ARGV[1])
redis.call('ZREM', KEYS[2], ARGV[2])
return 1
`;

export const RELEASE_PAIR_SCRIPT = `
redis.call('ZREM', KEYS[1], ARGV[1])
redis.call('ZREM', KEYS[2], ARGV[2])
redis.call('ZREM', KEYS[3], ARGV[3])
redis.call('ZREM', KEYS[4], ARGV[4])
return 1
`;

const COMMIT_SCRIPT = `
redis.call('ZREM', KEYS[1], ARGV[1])
if tonumber(ARGV[2]) > 0 then
  redis.call('ZADD', KEYS[1], ARGV[3], ARGV[4])
  redis.call('PEXPIRE', KEYS[1], tonumber(ARGV[5]))
end
return 1
`;

export const COMMIT_PAIR_SCRIPT = `
redis.call('ZREM', KEYS[1], ARGV[1])
redis.call('ZREM', KEYS[2], ARGV[2])
if tonumber(ARGV[3]) > 0 then
  redis.call('ZADD', KEYS[1], ARGV[4], ARGV[5])
  redis.call('ZADD', KEYS[2], ARGV[4], ARGV[5])
  redis.call('PEXPIRE', KEYS[1], tonumber(ARGV[6]))
  redis.call('PEXPIRE', KEYS[2], tonumber(ARGV[6]))
end
return 1
`;

const SNAPSHOT_SCRIPT = `
local cutoff = tonumber(ARGV[1])
redis.call('ZREMRANGEBYSCORE', KEYS[1], '-inf', cutoff)
redis.call('ZREMRANGEBYSCORE', KEYS[2], '-inf', cutoff)

local used = 0
local members = redis.call('ZRANGEBYSCORE', KEYS[1], cutoff, '+inf')
for i = 1, #members do
  local amount = string.match(members[i], '^%d+:(%d+):')
  if amount then used = used + tonumber(amount) end
end
local requests = redis.call('ZCARD', KEYS[2])
local cooldown = tonumber(redis.call('GET', KEYS[3]) or '0')
local daily = 0
if KEYS[4] and KEYS[4] ~= '' then
  daily = tonumber(redis.call('GET', KEYS[4]) or '0')
end
return {used, requests, cooldown, daily}
`;

export class RedisQuotaBook implements QuotaBook {
  private readonly redis: QuotaRedis;
  readonly limits: QuotaLimits;
  private readonly prefix: string;
  private readonly windowMs: number;

  constructor(redis: QuotaRedis, limits: QuotaLimits, prefix = "ss:quota", windowMs = WINDOW_MS) {
    this.redis = redis;
    this.limits = limits;
    this.prefix = prefix;
    this.windowMs = windowMs;
  }

  private tokenKey(scope: string): string {
    return scope === GLOBAL_SCOPE
      ? `${this.prefix}:global:tok`
      : `${this.prefix}:proj:${scope}:tok`;
  }

  private requestKey(scope: string): string {
    return scope === GLOBAL_SCOPE
      ? `${this.prefix}:global:req`
      : `${this.prefix}:proj:${scope}:req`;
  }

  private cooldownKey(scope: string): string {
    return scope === GLOBAL_SCOPE
      ? `${this.prefix}:global:cd`
      : `${this.prefix}:proj:${scope}:cd`;
  }

  private dailyKey(scope: string): string {
    return `${this.prefix}:proj:${scope}:day`;
  }

  private events429Key(): string {
    return `${this.prefix}:429s`;
  }

  private suspectKey(): string {
    return `${this.prefix}:suspect`;
  }

  private dimsKey(): string {
    return `${this.prefix}:dims`;
  }

  private keyDeadKey(kHash: string): string {
    return `${this.prefix}:keydead:${kHash}`;
  }

  private limitsFor(scope: string): { tokens: number; requests: number } {
    if (scope === GLOBAL_SCOPE) {
      return { tokens: this.limits.tokensTotal, requests: this.limits.requestsTotal };
    }
    return { tokens: this.limits.tokensPerKey, requests: this.limits.requestsPerKey };
  }

  private makeReservation(
    scope: string,
    tokens: number,
    now: number,
    id: string,
    row: number[],
  ): Reservation {
    return {
      allowed: row[0] === 1,
      waitMs: Number.isFinite(row[3]) ? Math.max(0, row[3]) : this.windowMs,
      limitScope: row[4] === 1 ? "day" : "minute",
      tokensUsed: Number.isFinite(row[1]) ? row[1] : 0,
      requestsUsed: Number.isFinite(row[2]) ? row[2] : 0,
      id,
      scopeKey: scope,
      scope: scopeOf(scope),
      tokens,
      score: now,
      tokenMember: `${now}:${tokens}:${id}`,
      requestMember: `${now}:${id}`,
    };
  }

  private row(result: unknown): number[] {
    return Array.isArray(result) ? result.map((value) => Number(value)) : [];
  }

  async reserve(scope: string, tokens: number): Promise<Reservation> {
    const now = Date.now();
    const id = randomBytes(6).toString("hex");
    const limits = this.limitsFor(scope);
    const result = await this.redis.eval(
      RESERVE_SCRIPT,
      [this.tokenKey(scope), this.requestKey(scope), this.cooldownKey(scope)],
      [now, this.windowMs, tokens, id, limits.tokens, limits.requests],
    );
    return this.makeReservation(scope, tokens, now, id, this.row(result));
  }

  async reservePair(
    projectScope: string,
    tokens: number,
    globalLimits?: { tokens: number; requests: number },
  ): Promise<PairReservationResult> {
    const now = Date.now();
    const id = randomBytes(6).toString("hex");
    const projLim = this.limitsFor(projectScope);
    const globLim = globalLimits ?? this.limitsFor(GLOBAL_SCOPE);

    const result = await this.redis.eval(
      RESERVE_PAIR_SCRIPT,
      [
        this.tokenKey(projectScope),
        this.requestKey(projectScope),
        this.cooldownKey(projectScope),
        this.dailyKey(projectScope),
        this.tokenKey(GLOBAL_SCOPE),
        this.requestKey(GLOBAL_SCOPE),
        this.cooldownKey(GLOBAL_SCOPE),
      ],
      [now, this.windowMs, tokens, id, projLim.tokens, projLim.requests, globLim.tokens, globLim.requests],
    );
    const row = this.row(result);
    const allowed = row[0] === 1;
    const waitMs = Number.isFinite(row[3]) ? Math.max(0, row[3]!) : this.windowMs;
    const limitScope: "minute" | "day" = row[4] === 1 ? "day" : "minute";
    const isProj = row[5] !== 0;

    const projRes = this.makeReservation(projectScope, tokens, now, id, [
      allowed ? 1 : 0,
      row[1] ?? 0,
      row[2] ?? 0,
      waitMs,
      row[4] ?? 0,
    ]);
    const globRes = this.makeReservation(GLOBAL_SCOPE, tokens, now, id, [
      allowed ? 1 : 0,
      row[1] ?? 0,
      row[2] ?? 0,
      waitMs,
      row[4] ?? 0,
    ]);

    return {
      allowed,
      waitMs,
      refusedBy: allowed ? null : isProj ? "project" : "global",
      limitScope,
      project: projRes,
      global: globRes,
    };
  }

  async release(reservation: Reservation): Promise<void> {
    await this.redis.eval(
      RELEASE_SCRIPT,
      [this.tokenKey(reservation.scopeKey), this.requestKey(reservation.scopeKey)],
      [reservation.tokenMember, reservation.requestMember],
    );
  }

  async releasePair(project: Reservation, global: Reservation): Promise<void> {
    await this.redis.eval(
      RELEASE_PAIR_SCRIPT,
      [
        this.tokenKey(project.scopeKey),
        this.requestKey(project.scopeKey),
        this.tokenKey(global.scopeKey),
        this.requestKey(global.scopeKey),
      ],
      [project.tokenMember, project.requestMember, global.tokenMember, global.requestMember],
    );
  }

  async commit(reservation: Reservation, usedTokens: number): Promise<void> {
    const used = Math.max(0, Math.round(usedTokens));
    await this.redis.eval(
      COMMIT_SCRIPT,
      [this.tokenKey(reservation.scopeKey)],
      [
        reservation.tokenMember,
        used,
        reservation.score,
        `${reservation.score}:${used}:${reservation.id}`,
        this.windowMs * 2,
      ],
    );
  }

  async commitPair(project: Reservation, global: Reservation, usedTokens: number): Promise<void> {
    const used = Math.max(0, Math.round(usedTokens));
    await this.redis.eval(
      COMMIT_PAIR_SCRIPT,
      [this.tokenKey(project.scopeKey), this.tokenKey(global.scopeKey)],
      [
        project.tokenMember,
        global.tokenMember,
        used,
        project.score,
        `${project.score}:${used}:${project.id}`,
        this.windowMs * 2,
      ],
    );
  }

  async peek(scope: string, tokens: number): Promise<QuotaAvailability> {
    const result = await this.redis.eval(
      PEEK_SCRIPT,
      [this.tokenKey(scope), this.requestKey(scope), this.cooldownKey(scope)],
      [Date.now(), this.windowMs],
    );
    const row = this.row(result);
    const cooling = row[0] === 0 && Number.isFinite(row[3]) && row[3] > 0;
    const limits = this.limitsFor(scope);
    const used = Number.isFinite(row[1]) ? row[1] : 0;
    const requests = Number.isFinite(row[2]) ? row[2] : 0;
    const full = used + tokens > limits.tokens || requests + 1 > limits.requests;
    return {
      allowed: !cooling && !full,
      waitMs: cooling ? Math.max(0, row[3] ?? 0) : full ? this.windowMs : 0,
      tokensUsed: used,
      requestsUsed: requests,
    };
  }

  async setCooldown(scope: string, until: number, ttlMs?: number): Promise<void> {
    const ttl = Math.max(1_000, ttlMs ?? Math.max(1_000, until - Date.now()));
    await this.redis.set(this.cooldownKey(scope), String(Math.round(until)), { px: ttl });
  }

  async cooldownRemaining(scope: string): Promise<number> {
    const raw = await this.redis.get(this.cooldownKey(scope));
    if (raw === null || raw === undefined) return 0;
    const until = Number(String(raw));
    if (!Number.isFinite(until)) return 0;
    return Math.max(0, until - Date.now());
  }

  async setDailyCooldown(scope: string, until: number): Promise<void> {
    const ttl = Math.max(60_000, Math.round(until - Date.now()) + 60_000);
    await this.redis.set(this.dailyKey(scope), String(Math.round(until)), { px: ttl });
  }

  async dailyCooldownRemaining(scope: string): Promise<number> {
    const raw = await this.redis.get(this.dailyKey(scope));
    if (raw === null || raw === undefined) return 0;
    const until = Number(String(raw));
    if (!Number.isFinite(until)) return 0;
    return Math.max(0, until - Date.now());
  }

  async record429AndDetectCluster(
    kHash: string,
    nowMs = Date.now(),
    windowMs = CLUSTER_429_WINDOW_MS,
  ): Promise<string | null> {
    if (!this.redis.hset || !this.redis.hgetall) return null;
    const [raw429s, rawSuspect] = await Promise.all([
      this.redis.hgetall(this.events429Key()),
      this.redis.hgetall(this.suspectKey()),
    ]);
    const events = toRecordLocal(raw429s);
    const suspect = toRecordLocal(rawSuspect);

    await this.redis.hset(this.events429Key(), { [kHash]: String(Math.round(nowMs)) });
    await this.redis.expire?.(this.events429Key(), 86_400);

    const clustered = new Set<string>([kHash]);
    for (const [other, tsStr] of Object.entries(events)) {
      if (other === kHash) continue;
      const ts = Number(tsStr);
      if (Number.isFinite(ts) && Math.abs(nowMs - ts) <= windowMs) {
        clustered.add(other);
      }
    }

    if (clustered.size < 2) {
      return suspect[kHash] ?? null;
    }

    // Merge all existing suspected group members connected to any clustered key.
    const existingGroupIds = new Set<string>();
    for (const member of clustered) {
      if (suspect[member]) existingGroupIds.add(suspect[member]!);
    }
    for (const [member, group] of Object.entries(suspect)) {
      if (existingGroupIds.has(group)) clustered.add(member);
    }

    const sorted = [...clustered].sort();
    const groupId = `suspect_${sorted[0]!}`;
    const patch: Record<string, string> = {};
    for (const member of sorted) patch[member] = groupId;
    await this.redis.hset(this.suspectKey(), patch);
    await this.redis.expire?.(this.suspectKey(), SEVEN_DAYS_S);
    return groupId;
  }

  async getSuspectedGroups(): Promise<Record<string, string>> {
    if (!this.redis.hgetall) return {};
    return toRecordLocal(await this.redis.hgetall(this.suspectKey()));
  }

  async markKeyDead(kHash: string): Promise<void> {
    await this.redis.set(this.keyDeadKey(kHash), "1", { px: SEVEN_DAYS_S * 1000 });
  }

  async isKeyDead(kHash: string): Promise<boolean> {
    const val = await this.redis.get(this.keyDeadKey(kHash));
    return val !== null && val !== undefined && String(val) !== "";
  }

  async clearDeadKeys(keyHashes: string[]): Promise<void> {
    const keys = keyHashes.map((h) => this.keyDeadKey(h));
    if (keys.length > 0) await this.redis.del(...keys);
  }

  async recordDimensions(scope: string, dims: QuotaDimensions): Promise<void> {
    if (!this.redis.hset) return;
    await this.redis.hset(this.dimsKey(), {
      [scope]: JSON.stringify({ ...dims, updatedAt: new Date().toISOString() }),
    });
    await this.redis.expire?.(this.dimsKey(), SEVEN_DAYS_S);
  }

  async getDimensions(scope: string): Promise<QuotaDimensions | null> {
    if (!this.redis.hget) return null;
    const raw = await this.redis.hget(this.dimsKey(), scope);
    if (typeof raw !== "string" || !raw) return null;
    try {
      return JSON.parse(raw) as QuotaDimensions;
    } catch {
      return null;
    }
  }

  async snapshot(scope: string): Promise<QuotaSnapshot> {
    const keys = [this.tokenKey(scope), this.requestKey(scope), this.cooldownKey(scope)];
    if (scope !== GLOBAL_SCOPE) keys.push(this.dailyKey(scope));
    const result = await this.redis.eval(SNAPSHOT_SCRIPT, keys, [Date.now() - this.windowMs]);
    const row = this.row(result);
    return {
      scope: scopeOf(scope),
      tokensUsed: Number.isFinite(row[0]) ? row[0]! : 0,
      requestsUsed: Number.isFinite(row[1]) ? row[1]! : 0,
      cooldownUntil: Number.isFinite(row[2]) ? row[2]! : 0,
      dailyResetAt: Number.isFinite(row[3]) ? row[3]! : 0,
    };
  }

  async reset(scope: string): Promise<void> {
    const keys = [this.tokenKey(scope), this.requestKey(scope), this.cooldownKey(scope)];
    if (scope !== GLOBAL_SCOPE) keys.push(this.dailyKey(scope));
    await this.redis.del(...keys);
  }
}

/* -------------------------------------------------------------- memory book */

interface MemoryEntry {
  id: string;
  score: number;
  tokens: number;
}

export class MemoryQuotaBook implements QuotaBook {
  readonly limits: QuotaLimits;
  private readonly windowMs: number;
  private readonly nowFn: () => number;
  private readonly entries = new Map<string, MemoryEntry[]>();
  private readonly requests = new Map<string, { id: string; score: number }[]>();
  private readonly cooldowns = new Map<string, number>();
  private readonly dailyCooldowns = new Map<string, number>();
  private readonly events429 = new Map<string, number>();
  private readonly suspected = new Map<string, string>();
  private readonly deadKeys = new Set<string>();
  private readonly dimensions = new Map<string, QuotaDimensions>();

  constructor(limits: QuotaLimits, windowMs = WINDOW_MS, nowFn = () => Date.now()) {
    this.limits = limits;
    this.windowMs = windowMs;
    this.nowFn = nowFn;
  }

  private limitsFor(scope: string): { tokens: number; requests: number } {
    if (scope === GLOBAL_SCOPE) {
      return { tokens: this.limits.tokensTotal, requests: this.limits.requestsTotal };
    }
    return { tokens: this.limits.tokensPerKey, requests: this.limits.requestsPerKey };
  }

  private prune(scope: string): void {
    const cutoff = this.nowFn() - this.windowMs;
    this.entries.set(
      scope,
      (this.entries.get(scope) ?? []).filter((entry) => entry.score > cutoff),
    );
    this.requests.set(
      scope,
      (this.requests.get(scope) ?? []).filter((entry) => entry.score > cutoff),
    );
  }

  async reserve(scope: string, tokens: number): Promise<Reservation> {
    const now = this.nowFn();
    const id = randomBytes(6).toString("hex");
    this.prune(scope);
    const entries = this.entries.get(scope) ?? [];
    const requests = this.requests.get(scope) ?? [];
    const used = entries.reduce((sum, entry) => sum + entry.tokens, 0);
    const limits = this.limitsFor(scope);
    const cooldown = this.cooldowns.get(scope) ?? 0;

    const reservation: Reservation = {
      allowed: false,
      waitMs: this.windowMs,
      limitScope: "minute",
      tokensUsed: used,
      requestsUsed: requests.length,
      id,
      scopeKey: scope,
      scope: scopeOf(scope),
      tokens,
      score: now,
      tokenMember: `${now}:${tokens}:${id}`,
      requestMember: `${now}:${id}`,
    };

    if (cooldown > now) {
      reservation.waitMs = cooldown - now;
      return reservation;
    }
    if (used + tokens > limits.tokens || requests.length + 1 > limits.requests) {
      const oldest = entries[0]?.score ?? now;
      const oldestRequest = requests[0]?.score ?? now;
      reservation.waitMs = Math.max(
        1_000,
        oldest + this.windowMs - now,
        oldestRequest + this.windowMs - now,
      );
      return reservation;
    }

    entries.push({ id, score: now, tokens });
    this.entries.set(scope, entries);
    requests.push({ id, score: now });
    this.requests.set(scope, requests);
    reservation.allowed = true;
    reservation.waitMs = 0;
    reservation.tokensUsed = used + tokens;
    reservation.requestsUsed = requests.length;
    return reservation;
  }

  async reservePair(
    projectScope: string,
    tokens: number,
    globalLimits?: { tokens: number; requests: number },
  ): Promise<PairReservationResult> {
    const now = this.nowFn();
    const id = randomBytes(6).toString("hex");
    this.prune(projectScope);
    this.prune(GLOBAL_SCOPE);

    const projLim = this.limitsFor(projectScope);
    const globLim = globalLimits ?? this.limitsFor(GLOBAL_SCOPE);

    const makeRes = (
      scope: string,
      allowed: boolean,
      used: number,
      reqs: number,
      waitMs: number,
      limitScope: "minute" | "day" = "minute",
    ): Reservation => ({
      allowed,
      waitMs,
      limitScope,
      tokensUsed: used,
      requestsUsed: reqs,
      id,
      scopeKey: scope,
      scope: scopeOf(scope),
      tokens,
      score: now,
      tokenMember: `${now}:${tokens}:${id}`,
      requestMember: `${now}:${id}`,
    });

    const dayReset = this.dailyCooldowns.get(projectScope) ?? 0;
    if (dayReset > now) {
      const wait = dayReset - now;
      return {
        allowed: false,
        waitMs: wait,
        refusedBy: "project",
        limitScope: "day",
        project: makeRes(projectScope, false, 0, 0, wait, "day"),
        global: makeRes(GLOBAL_SCOPE, false, 0, 0, wait, "day"),
      };
    }

    const projCd = this.cooldowns.get(projectScope) ?? 0;
    if (projCd > now) {
      const wait = projCd - now;
      return {
        allowed: false,
        waitMs: wait,
        refusedBy: "project",
        limitScope: "minute",
        project: makeRes(projectScope, false, 0, 0, wait),
        global: makeRes(GLOBAL_SCOPE, false, 0, 0, wait),
      };
    }

    const globCd = this.cooldowns.get(GLOBAL_SCOPE) ?? 0;
    if (globCd > now) {
      const wait = globCd - now;
      return {
        allowed: false,
        waitMs: wait,
        refusedBy: "global",
        limitScope: "minute",
        project: makeRes(projectScope, false, 0, 0, wait),
        global: makeRes(GLOBAL_SCOPE, false, 0, 0, wait),
      };
    }

    const pEntries = this.entries.get(projectScope) ?? [];
    const pReqs = this.requests.get(projectScope) ?? [];
    const pUsed = pEntries.reduce((sum, e) => sum + e.tokens, 0);
    if (pUsed + tokens > projLim.tokens || pReqs.length + 1 > projLim.requests) {
      const wait = Math.max(
        1_000,
        (pEntries[0]?.score ?? now) + this.windowMs - now,
        (pReqs[0]?.score ?? now) + this.windowMs - now,
      );
      return {
        allowed: false,
        waitMs: wait,
        refusedBy: "project",
        limitScope: "minute",
        project: makeRes(projectScope, false, pUsed, pReqs.length, wait),
        global: makeRes(GLOBAL_SCOPE, false, pUsed, pReqs.length, wait),
      };
    }

    const gEntries = this.entries.get(GLOBAL_SCOPE) ?? [];
    const gReqs = this.requests.get(GLOBAL_SCOPE) ?? [];
    const gUsed = gEntries.reduce((sum, e) => sum + e.tokens, 0);
    if (gUsed + tokens > globLim.tokens || gReqs.length + 1 > globLim.requests) {
      const wait = Math.max(
        1_000,
        (gEntries[0]?.score ?? now) + this.windowMs - now,
        (gReqs[0]?.score ?? now) + this.windowMs - now,
      );
      return {
        allowed: false,
        waitMs: wait,
        refusedBy: "global",
        limitScope: "minute",
        project: makeRes(projectScope, false, gUsed, gReqs.length, wait),
        global: makeRes(GLOBAL_SCOPE, false, gUsed, gReqs.length, wait),
      };
    }

    pEntries.push({ id, score: now, tokens });
    pReqs.push({ id, score: now });
    gEntries.push({ id, score: now, tokens });
    gReqs.push({ id, score: now });
    this.entries.set(projectScope, pEntries);
    this.requests.set(projectScope, pReqs);
    this.entries.set(GLOBAL_SCOPE, gEntries);
    this.requests.set(GLOBAL_SCOPE, gReqs);

    return {
      allowed: true,
      waitMs: 0,
      refusedBy: null,
      limitScope: "minute",
      project: makeRes(projectScope, true, pUsed + tokens, pReqs.length, 0),
      global: makeRes(GLOBAL_SCOPE, true, gUsed + tokens, gReqs.length, 0),
    };
  }

  async release(reservation: Reservation): Promise<void> {
    this.entries.set(
      reservation.scopeKey,
      (this.entries.get(reservation.scopeKey) ?? []).filter((entry) => entry.id !== reservation.id),
    );
    this.requests.set(
      reservation.scopeKey,
      (this.requests.get(reservation.scopeKey) ?? []).filter((entry) => entry.id !== reservation.id),
    );
  }

  async releasePair(project: Reservation, global: Reservation): Promise<void> {
    await this.release(project);
    await this.release(global);
  }

  async commit(reservation: Reservation, usedTokens: number): Promise<void> {
    const used = Math.max(0, Math.round(usedTokens));
    const entries = this.entries.get(reservation.scopeKey) ?? [];
    const index = entries.findIndex((entry) => entry.id === reservation.id);
    if (index >= 0) entries[index] = { ...entries[index]!, tokens: used };
    this.entries.set(reservation.scopeKey, entries);
  }

  async commitPair(project: Reservation, global: Reservation, usedTokens: number): Promise<void> {
    await this.commit(project, usedTokens);
    await this.commit(global, usedTokens);
  }

  async peek(scope: string, tokens: number): Promise<QuotaAvailability> {
    this.prune(scope);
    const entries = this.entries.get(scope) ?? [];
    const requests = this.requests.get(scope) ?? [];
    const used = entries.reduce((sum, entry) => sum + entry.tokens, 0);
    const limits = this.limitsFor(scope);
    const remaining = (this.cooldowns.get(scope) ?? 0) - this.nowFn();
    const cooling = remaining > 0;
    const full = used + tokens > limits.tokens || requests.length + 1 > limits.requests;
    return {
      allowed: !cooling && !full,
      waitMs: cooling ? remaining : full ? this.windowMs : 0,
      tokensUsed: used,
      requestsUsed: requests.length,
    };
  }

  async setCooldown(scope: string, until: number): Promise<void> {
    this.cooldowns.set(scope, until);
  }

  async cooldownRemaining(scope: string): Promise<number> {
    return Math.max(0, (this.cooldowns.get(scope) ?? 0) - this.nowFn());
  }

  async setDailyCooldown(scope: string, until: number): Promise<void> {
    this.dailyCooldowns.set(scope, until);
  }

  async dailyCooldownRemaining(scope: string): Promise<number> {
    return Math.max(0, (this.dailyCooldowns.get(scope) ?? 0) - this.nowFn());
  }

  async record429AndDetectCluster(
    kHash: string,
    nowMs = this.nowFn(),
    windowMs = CLUSTER_429_WINDOW_MS,
  ): Promise<string | null> {
    this.events429.set(kHash, nowMs);
    const clustered = new Set<string>([kHash]);
    for (const [other, ts] of this.events429.entries()) {
      if (other !== kHash && Math.abs(nowMs - ts) <= windowMs) clustered.add(other);
    }
    if (clustered.size < 2) return this.suspected.get(kHash) ?? null;

    const existingGroups = new Set<string>();
    for (const m of clustered) {
      const g = this.suspected.get(m);
      if (g) existingGroups.add(g);
    }
    for (const [m, g] of this.suspected.entries()) {
      if (existingGroups.has(g)) clustered.add(m);
    }

    const sorted = [...clustered].sort();
    const groupId = `suspect_${sorted[0]!}`;
    for (const m of sorted) this.suspected.set(m, groupId);
    return groupId;
  }

  async getSuspectedGroups(): Promise<Record<string, string>> {
    return Object.fromEntries(this.suspected.entries());
  }

  async markKeyDead(kHash: string): Promise<void> {
    this.deadKeys.add(kHash);
  }

  async isKeyDead(kHash: string): Promise<boolean> {
    return this.deadKeys.has(kHash);
  }

  async clearDeadKeys(keyHashes: string[]): Promise<void> {
    for (const h of keyHashes) this.deadKeys.delete(h);
  }

  async recordDimensions(scope: string, dims: QuotaDimensions): Promise<void> {
    this.dimensions.set(scope, { ...dims, updatedAt: new Date(this.nowFn()).toISOString() });
  }

  async getDimensions(scope: string): Promise<QuotaDimensions | null> {
    return this.dimensions.get(scope) ?? null;
  }

  async snapshot(scope: string): Promise<QuotaSnapshot> {
    this.prune(scope);
    const entries = this.entries.get(scope) ?? [];
    return {
      scope: scopeOf(scope),
      tokensUsed: entries.reduce((sum, entry) => sum + entry.tokens, 0),
      requestsUsed: (this.requests.get(scope) ?? []).length,
      cooldownUntil: this.cooldowns.get(scope) ?? 0,
      dailyResetAt: this.dailyCooldowns.get(scope) ?? 0,
    };
  }

  async reset(scope: string): Promise<void> {
    this.entries.delete(scope);
    this.requests.delete(scope);
    this.cooldowns.delete(scope);
    this.dailyCooldowns.delete(scope);
    this.dimensions.delete(scope);
  }
}

/* ------------------------------------------------------------ token estimates */

export const IMAGE_TOKENS: Record<string, number> = {
  low: 300,
  medium: 560,
  high: 1150,
  ultra_high: 2300,
};

export function estimateInputTokens(options: {
  textChars: number;
  resolution: string;
  imageCount?: number;
  observed?: number | null;
}): number {
  const image = IMAGE_TOKENS[options.resolution] ?? IMAGE_TOKENS.high!;
  const text = Math.ceil(options.textChars / 3);
  const raw = text + image * Math.max(1, options.imageCount ?? 1);
  const observed = Number(options.observed ?? 0);
  return Math.max(raw, Number.isFinite(observed) ? observed : 0);
}

export function usageInputTokens(usage: unknown): number | null {
  if (!usage || typeof usage !== "object") return null;
  const record = usage as Record<string, unknown>;
  for (const field of ["total_input_tokens", "input_tokens", "prompt_token_count"]) {
    const value = Number(record[field]);
    if (Number.isFinite(value) && value > 0) return value;
  }
  return null;
}

/** Milliseconds until the next midnight in California (America/Los_Angeles). */
export function millisecondsUntilPacificMidnight(from = Date.now()): number {
  const formatter = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/Los_Angeles",
    hour12: false,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });
  const parts = Object.fromEntries(
    formatter.formatToParts(new Date(from)).map((part) => [part.type, part.value]),
  );
  const second = Number(parts.second ?? "0") % 60;
  const minute = Number(parts.minute ?? "0");
  const hour = Number(parts.hour ?? "0") % 24;
  const day = Number(parts.day ?? "1");
  const month = Number(parts.month ?? "1");
  const year = Number(parts.year ?? "1970");
  const local = Date.UTC(year, month - 1, day, hour, minute, second);
  const offset = local - Math.floor(from / 1000) * 1000;
  const nextMidnightLocal = Date.UTC(year, month - 1, day + 1, 0, 0, 0);
  return Math.max(60_000, nextMidnightLocal - offset - from);
}

/* ------------------------------------------------------------------ the guard */

export interface QuotaGrant {
  key: Reservation;
  global: Reservation;
}

export type QuotaAttempt =
  | { ok: true; grant: QuotaGrant }
  | { ok: false; waitMs: number; scope: "minute" | "day"; scopeKey: string };

export type ProjectSource = "explicit" | "default" | "suspected_shared";

export interface ProjectGroup {
  id: string;
  source: ProjectSource;
  keyHashes: string[];
}

export interface ProjectHealthEntry {
  id: string;
  source: ProjectSource;
  keys: string[];
  tokensUsed: number;
  requestsUsed: number;
  tokensLimit: number;
  requestsLimit: number;
  cooldownMs: number;
  dailyResetAt: string | null;
  dimensions: QuotaDimensions | null;
}

export interface QuotaGuardOptions {
  keys?: string[];
  explicitProjectsRaw?: string;
  tokensTotalExplicit?: number | null;
  requestsTotalExplicit?: number | null;
  scaleGlobalByProjects?: boolean;
  nowFn?: () => number;
}

export class QuotaGuard {
  private readonly book: QuotaBook;
  private readonly keys: string[];
  private readonly explicitLabels: string[] | null;
  private readonly tokensTotalExplicit: number | null;
  private readonly requestsTotalExplicit: number | null;
  private readonly scaleGlobalByProjects: boolean;
  private readonly nowFn: () => number;
  /** Learned cost per project id, so the next estimate is not too low. */
  private readonly observed = new Map<string, number>();

  constructor(book: QuotaBook, opts: QuotaGuardOptions = {}) {
    this.book = book;
    this.keys = opts.keys ? [...new Set(opts.keys.map((k) => k.trim()).filter(Boolean))] : [];
    const rawMap = (opts.explicitProjectsRaw ?? "").trim();
    this.explicitLabels = rawMap ? rawMap.split(/[,;\s]+/).map((p) => p.trim()).filter(Boolean) : null;
    this.tokensTotalExplicit = opts.tokensTotalExplicit ?? null;
    this.requestsTotalExplicit = opts.requestsTotalExplicit ?? null;
    this.scaleGlobalByProjects = opts.scaleGlobalByProjects ?? false;
    this.nowFn = opts.nowFn ?? (() => Date.now());
  }

  get budget(): QuotaBook {
    return this.book;
  }

  private async resolveProjects(keys: string[]): Promise<{
    keyToProject: Map<string, string>;
    groups: ProjectGroup[];
  }> {
    const targetKeys = keys.length > 0 ? keys : this.keys;
    const keyToProject = new Map<string, string>();
    const groupMap = new Map<string, ProjectGroup>();

    if (this.explicitLabels && this.explicitLabels.length > 0) {
      targetKeys.forEach((key, index) => {
        const h = keyHash(key);
        const label = this.explicitLabels![index] ?? String(index);
        const projId = `p_${label}`;
        keyToProject.set(h, projId);
        const existing = groupMap.get(projId);
        if (existing) existing.keyHashes.push(h);
        else groupMap.set(projId, { id: projId, source: "explicit", keyHashes: [h] });
      });
      return { keyToProject, groups: [...groupMap.values()] };
    }

    const suspected = await this.book.getSuspectedGroups();
    // Only treat a suspect group as shared if >= 2 configured keys belong to it.
    const countsBySuspect = new Map<string, number>();
    for (const key of targetKeys) {
      const h = keyHash(key);
      const s = suspected[h];
      if (s) countsBySuspect.set(s, (countsBySuspect.get(s) ?? 0) + 1);
    }

    for (const key of targetKeys) {
      const h = keyHash(key);
      const s = suspected[h];
      const shared = s && (countsBySuspect.get(s) ?? 0) >= 2;
      const projId = shared ? s : h;
      const source: ProjectSource = shared ? "suspected_shared" : "default";
      keyToProject.set(h, projId);
      const existing = groupMap.get(projId);
      if (existing) existing.keyHashes.push(h);
      else groupMap.set(projId, { id: projId, source, keyHashes: [h] });
    }
    return { keyToProject, groups: [...groupMap.values()] };
  }

  private async projectIdForKey(key: string): Promise<string> {
    const h = keyHash(key);
    const { keyToProject } = await this.resolveProjects(this.keys.length > 0 ? this.keys : [key]);
    return keyToProject.get(h) ?? h;
  }

  private async globalLimitsFor(groups: ProjectGroup[]): Promise<{ tokens: number; requests: number }> {
    if (!this.scaleGlobalByProjects) {
      return {
        tokens: this.book.limits.tokensTotal,
        requests: this.book.limits.requestsTotal,
      };
    }
    const count = Math.max(1, groups.length);
    return {
      tokens: this.tokensTotalExplicit ?? count * this.book.limits.tokensPerKey,
      requests: this.requestsTotalExplicit ?? count * this.book.limits.requestsPerKey,
    };
  }

  /**
   * Books room on both the key's Cloud project and the global budget in ONE Lua call.
   */
  async acquire(key: string, tokens: number): Promise<QuotaAttempt> {
    const h = keyHash(key);
    if (await this.book.isKeyDead(h)) {
      return { ok: false, waitMs: 60_000, scope: "minute", scopeKey: h };
    }
    const keysList = this.keys.length > 0 ? this.keys : [key];
    const { keyToProject, groups } = await this.resolveProjects(keysList);
    const projId = keyToProject.get(h) ?? h;
    const globLim = await this.globalLimitsFor(groups);

    const res = await this.book.reservePair(projId, tokens, globLim);
    if (!res.allowed) {
      const refusedKey = res.refusedBy === "global" ? GLOBAL_SCOPE : projId;
      return { ok: false, waitMs: res.waitMs, scope: res.limitScope, scopeKey: refusedKey };
    }
    return { ok: true, grant: { key: res.project, global: res.global } };
  }

  /** The request never left: give both reservations back in one call. */
  async abandon(grant: QuotaGrant): Promise<void> {
    await this.book.releasePair(grant.key, grant.global);
  }

  /** The call worked: keep exactly what the model says it charged. */
  async settle(grant: QuotaGrant, usage: unknown, estimated: number): Promise<number> {
    const used = usageInputTokens(usage) ?? estimated;
    this.observed.set(grant.key.scopeKey, used);
    await this.book.commitPair(grant.key, grant.global, used);
    return used;
  }

  learnedTokens(key: string): number | null {
    // Check both direct key hash and any suspected/configured project id.
    const h = keyHash(key);
    const direct = this.observed.get(h);
    if (direct !== undefined) return direct;
    return null;
  }

  /**
   * Records a Gemini `429`. Detects clustered 429s across keys within 30s,
   * cools down the whole project, and records daily resets until midnight Pacific.
   */
  async noteRateLimited(
    key: string,
    opts: {
      retryAfterMs: number;
      scope: "minute" | "day";
      dimensions?: QuotaDimensions | null;
    },
  ): Promise<void> {
    const h = keyHash(key);
    const now = this.nowFn();
    if (!this.explicitLabels) {
      await this.book.record429AndDetectCluster(h, now, CLUSTER_429_WINDOW_MS);
    }
    const projId = await this.projectIdForKey(key);

    if (opts.dimensions) {
      await this.book.recordDimensions(projId, opts.dimensions);
    }

    if (opts.scope === "day") {
      const waitMs = Math.max(60_000, opts.retryAfterMs);
      await this.book.setDailyCooldown(projId, now + waitMs);
      return;
    }

    const waitMs = Math.max(1_000, opts.retryAfterMs);
    await this.book.setCooldown(projId, now + waitMs, waitMs + 5_000);
  }

  /** Retires an invalid key (401/403) without cooling down its project. */
  async noteKeyInvalid(key: string): Promise<void> {
    await this.book.markKeyDead(keyHash(key));
  }

  /** Clears persisted dead-key flags (e.g. after owner rotates keys and presses Resume). */
  async clearInvalidKeys(keys = this.keys): Promise<void> {
    await this.book.clearDeadKeys(keys.map((k) => keyHash(k)));
  }

  /** True when the key is alive and its project is not cooling or daily-exhausted. */
  async available(key: string): Promise<boolean> {
    const h = keyHash(key);
    if (await this.book.isKeyDead(h)) return false;
    const projId = await this.projectIdForKey(key);
    const [cd, day] = await Promise.all([
      this.book.cooldownRemaining(projId),
      this.book.dailyCooldownRemaining(projId),
    ]);
    return cd === 0 && day === 0;
  }

  /** Checks whether every Gemini project/key is currently blocked or invalid. */
  async preflight(keys = this.keys): Promise<
    | { status: "ok" }
    | { status: "keys_invalid" }
    | { status: "daily"; resumeAtMs: number }
    | { status: "minute"; resumeAtMs: number }
  > {
    const target = keys.length > 0 ? keys : this.keys;
    if (target.length === 0) return { status: "keys_invalid" };

    const deadChecks = await Promise.all(target.map((k) => this.book.isKeyDead(keyHash(k))));
    const aliveKeys = target.filter((_k, idx) => !deadChecks[idx]);
    if (aliveKeys.length === 0) return { status: "keys_invalid" };

    const { keyToProject } = await this.resolveProjects(target);
    const aliveProjects = [...new Set(aliveKeys.map((k) => keyToProject.get(keyHash(k)) ?? keyHash(k)))];
    const now = this.nowFn();

    let anyReady = false;
    const dayResets: number[] = [];
    const minuteResets: number[] = [];

    const snapshots = await Promise.all(aliveProjects.map((p) => this.book.snapshot(p)));
    for (const snap of snapshots) {
      const dayBlocked = snap.dailyResetAt > now;
      const minBlocked = snap.cooldownUntil > now;
      if (!dayBlocked && !minBlocked) {
        anyReady = true;
      } else {
        if (dayBlocked) dayResets.push(snap.dailyResetAt);
        if (minBlocked) minuteResets.push(snap.cooldownUntil);
      }
    }

    if (anyReady) return { status: "ok" };
    if (minuteResets.length > 0) {
      return { status: "minute", resumeAtMs: Math.min(...minuteResets) };
    }
    if (dayResets.length > 0) {
      return { status: "daily", resumeAtMs: Math.min(...dayResets) };
    }
    return { status: "ok" };
  }

  /** Everything `/health` needs to show, without leaking key material. */
  async report(keys: string[]): Promise<{
    global: QuotaSnapshot;
    tokensPerMinute: number;
    requestsPerMinute: number;
    keys: { hash: string; project: string; tokensUsed: number; requestsUsed: number; cooldownMs: number; dailyResetAt: number; dead: boolean }[];
    projects: ProjectHealthEntry[];
    suggestedProjects: string | null;
  }> {
    const target = keys.length > 0 ? keys : this.keys;
    const { keyToProject, groups } = await this.resolveProjects(target);
    const globLim = await this.globalLimitsFor(groups);
    const now = this.nowFn();

    const [globalSnap, projSnaps, dimsList, deadList] = await Promise.all([
      this.book.snapshot(GLOBAL_SCOPE),
      Promise.all(groups.map((g) => this.book.snapshot(g.id))),
      Promise.all(groups.map((g) => this.book.getDimensions(g.id))),
      Promise.all(target.map((k) => this.book.isKeyDead(keyHash(k)))),
    ]);

    const projById = new Map<string, ProjectHealthEntry>();
    groups.forEach((g, idx) => {
      const snap = projSnaps[idx]!;
      projById.set(g.id, {
        id: g.id,
        source: g.source,
        keys: g.keyHashes,
        tokensUsed: snap.tokensUsed,
        requestsUsed: snap.requestsUsed,
        tokensLimit: this.book.limits.tokensPerKey,
        requestsLimit: this.book.limits.requestsPerKey,
        cooldownMs: Math.max(0, snap.cooldownUntil - now),
        dailyResetAt: snap.dailyResetAt > now ? new Date(snap.dailyResetAt).toISOString() : null,
        dimensions: dimsList[idx] ?? null,
      });
    });

    const perKey = target.map((key, idx) => {
      const h = keyHash(key);
      const projId = keyToProject.get(h) ?? h;
      const proj = projById.get(projId);
      return {
        hash: h,
        project: projId,
        tokensUsed: proj?.tokensUsed ?? 0,
        requestsUsed: proj?.requestsUsed ?? 0,
        cooldownMs: proj?.cooldownMs ?? 0,
        dailyResetAt: proj ? (proj.dailyResetAt ? Date.parse(proj.dailyResetAt) : 0) : 0,
        dead: deadList[idx] ?? false,
      };
    });

    let suggestedProjects: string | null = null;
    if (!this.explicitLabels && groups.some((g) => g.source === "suspected_shared")) {
      const indexMap = new Map<string, number>();
      let nextIdx = 0;
      const parts = target.map((key) => {
        const projId = keyToProject.get(keyHash(key)) ?? keyHash(key);
        if (!indexMap.has(projId)) {
          indexMap.set(projId, nextIdx);
          nextIdx += 1;
        }
        return String(indexMap.get(projId)!);
      });
      suggestedProjects = parts.join(",");
    }

    return {
      global: globalSnap,
      tokensPerMinute: globLim.tokens,
      requestsPerMinute: globLim.requests,
      keys: perKey,
      projects: [...projById.values()],
      suggestedProjects,
    };
  }
}
