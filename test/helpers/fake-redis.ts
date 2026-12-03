/**
 * In-memory Upstash-compatible Redis double for deterministic offline tests.
 *
 * Implements strings, hashes, lists, sorted sets, pipelines, TTL expiration,
 * command counting (for the < 12 Redis commands/URL guardrail), and the exact
 * Lua scripts used by `jobs.ts`, `jobqueue.ts`, and `quota.ts`.
 */
import type { Redis } from "@upstash/redis";
import { SAVE_REPORT_SCRIPT } from "../../api/_lib/jobs.js";
import {
  CLAIM_NEXT_SCRIPT,
  DEFER_ITEM_SCRIPT,
  PROMOTE_DUE_SCRIPT,
  REAP_EXPIRED_SCRIPT,
  RELEASE_LEASE_SCRIPT,
  REQUEUE_ITEM_SCRIPT,
} from "../../api/_lib/jobqueue.js";
import {
  COMMIT_PAIR_SCRIPT,
  RELEASE_PAIR_SCRIPT,
  RESERVE_PAIR_SCRIPT,
} from "../../api/_lib/quota.js";

type StoredValue =
  | { type: "string"; value: string; expiresAt: number | null }
  | { type: "hash"; value: Map<string, string>; expiresAt: number | null }
  | { type: "list"; value: string[]; expiresAt: number | null }
  | { type: "zset"; value: Map<string, number>; expiresAt: number | null };

export class FakeRedis {
  private readonly store = new Map<string, StoredValue>();
  private readonly nowFn: () => number;
  commandCount = 0;

  constructor(nowFn: () => number = () => Date.now()) {
    this.nowFn = nowFn;
  }

  resetCommandCount(): void {
    this.commandCount = 0;
  }

  private getEntry(key: string): StoredValue | null {
    const entry = this.store.get(key);
    if (!entry) return null;
    if (entry.expiresAt !== null && entry.expiresAt <= this.nowFn()) {
      this.store.delete(key);
      return null;
    }
    return entry;
  }

  private getHash(key: string, create = false): Map<string, string> | null {
    const entry = this.getEntry(key);
    if (!entry) {
      if (!create) return null;
      const map = new Map<string, string>();
      this.store.set(key, { type: "hash", value: map, expiresAt: null });
      return map;
    }
    if (entry.type !== "hash") throw new Error(`WRONGTYPE ${key} is ${entry.type}`);
    return entry.value;
  }

  private getList(key: string, create = false): string[] | null {
    const entry = this.getEntry(key);
    if (!entry) {
      if (!create) return null;
      const arr: string[] = [];
      this.store.set(key, { type: "list", value: arr, expiresAt: null });
      return arr;
    }
    if (entry.type !== "list") throw new Error(`WRONGTYPE ${key} is ${entry.type}`);
    return entry.value;
  }

  private getZSet(key: string, create = false): Map<string, number> | null {
    const entry = this.getEntry(key);
    if (!entry) {
      if (!create) return null;
      const map = new Map<string, number>();
      this.store.set(key, { type: "zset", value: map, expiresAt: null });
      return map;
    }
    if (entry.type !== "zset") throw new Error(`WRONGTYPE ${key} is ${entry.type}`);
    return entry.value;
  }

  private expireInternal(key: string, seconds: number): number {
    const entry = this.getEntry(key);
    if (!entry) return 0;
    entry.expiresAt = this.nowFn() + seconds * 1000;
    return 1;
  }

  private pexpireInternal(key: string, ms: number): number {
    const entry = this.getEntry(key);
    if (!entry) return 0;
    entry.expiresAt = this.nowFn() + ms;
    return 1;
  }

  async type(key: string): Promise<string> {
    this.commandCount += 1;
    return this.getEntry(key)?.type ?? "none";
  }

  async get(key: string): Promise<string | null> {
    this.commandCount += 1;
    const entry = this.getEntry(key);
    if (!entry) return null;
    if (entry.type !== "string") throw new Error(`WRONGTYPE ${key}`);
    return entry.value;
  }

  async set(
    key: string,
    value: string,
    opts?: { nx?: boolean; px?: number; ex?: number },
  ): Promise<"OK" | null> {
    this.commandCount += 1;
    if (opts?.nx && this.getEntry(key) !== null) return null;
    const expiresAt =
      opts?.px !== undefined
        ? this.nowFn() + opts.px
        : opts?.ex !== undefined
          ? this.nowFn() + opts.ex * 1000
          : null;
    this.store.set(key, { type: "string", value: String(value), expiresAt });
    return "OK";
  }

  async del(...keys: string[]): Promise<number> {
    this.commandCount += 1;
    let count = 0;
    for (const k of keys) {
      if (this.store.delete(k)) count += 1;
    }
    return count;
  }

  async expire(key: string, seconds: number): Promise<number> {
    this.commandCount += 1;
    return this.expireInternal(key, seconds);
  }

  async pexpire(key: string, ms: number): Promise<number> {
    this.commandCount += 1;
    return this.pexpireInternal(key, ms);
  }

  async incr(key: string): Promise<number> {
    return this.incrby(key, 1);
  }

  async incrby(key: string, amount: number): Promise<number> {
    this.commandCount += 1;
    const entry = this.getEntry(key);
    const cur = entry && entry.type === "string" ? Number(entry.value) || 0 : 0;
    const next = cur + amount;
    this.store.set(key, {
      type: "string",
      value: String(next),
      expiresAt: entry?.expiresAt ?? null,
    });
    return next;
  }

  async decrby(key: string, amount: number): Promise<number> {
    return this.incrby(key, -amount);
  }

  async hget(key: string, field: string): Promise<string | null> {
    this.commandCount += 1;
    return this.getHash(key)?.get(field) ?? null;
  }

  async hset(key: string, fields: Record<string, unknown>): Promise<number> {
    this.commandCount += 1;
    const map = this.getHash(key, true)!;
    let added = 0;
    for (const [f, v] of Object.entries(fields)) {
      if (!map.has(f)) added += 1;
      map.set(f, String(v));
    }
    return added;
  }

  async hdel(key: string, ...fields: string[]): Promise<number> {
    this.commandCount += 1;
    const map = this.getHash(key);
    if (!map) return 0;
    let count = 0;
    for (const f of fields) {
      if (map.delete(f)) count += 1;
    }
    return count;
  }

  async hexists(key: string, field: string): Promise<number> {
    this.commandCount += 1;
    return this.getHash(key)?.has(field) ? 1 : 0;
  }

  async hlen(key: string): Promise<number> {
    this.commandCount += 1;
    return this.getHash(key)?.size ?? 0;
  }

  async hkeys(key: string): Promise<string[]> {
    this.commandCount += 1;
    const map = this.getHash(key);
    return map ? [...map.keys()] : [];
  }

  async hmget(key: string, ...fields: string[]): Promise<(string | null)[]> {
    this.commandCount += 1;
    const map = this.getHash(key);
    return fields.map((f) => map?.get(f) ?? null);
  }

  async hgetall(key: string): Promise<string[]> {
    this.commandCount += 1;
    const map = this.getHash(key);
    if (!map) return [];
    const out: string[] = [];
    for (const [k, v] of map.entries()) out.push(k, v);
    return out;
  }

  async hincrby(key: string, field: string, amount: number): Promise<number> {
    this.commandCount += 1;
    const map = this.getHash(key, true)!;
    const next = (Number(map.get(field) ?? 0) || 0) + amount;
    map.set(field, String(next));
    return next;
  }

  async rpush(key: string, ...items: string[]): Promise<number> {
    this.commandCount += 1;
    const list = this.getList(key, true)!;
    list.push(...items.map(String));
    return list.length;
  }

  async lpush(key: string, ...items: string[]): Promise<number> {
    this.commandCount += 1;
    const list = this.getList(key, true)!;
    for (const item of items) list.unshift(String(item));
    return list.length;
  }

  async llen(key: string): Promise<number> {
    this.commandCount += 1;
    return this.getList(key)?.length ?? 0;
  }

  async ltrim(key: string, start: number, stop: number): Promise<"OK"> {
    this.commandCount += 1;
    const list = this.getList(key);
    if (list) {
      const sliced = list.slice(start, stop + 1);
      list.length = 0;
      list.push(...sliced);
    }
    return "OK";
  }

  async lrange(key: string, start: number, stop: number): Promise<string[]> {
    this.commandCount += 1;
    const list = this.getList(key);
    if (!list) return [];
    const end = stop < 0 ? list.length + stop + 1 : stop + 1;
    return list.slice(start, end);
  }

  async zadd(
    key: string,
    item: { score: number; member: string },
  ): Promise<number> {
    this.commandCount += 1;
    const z = this.getZSet(key, true)!;
    const isNew = !z.has(String(item.member));
    z.set(String(item.member), Number(item.score));
    return isNew ? 1 : 0;
  }

  async zrem(key: string, ...members: string[]): Promise<number> {
    this.commandCount += 1;
    const z = this.getZSet(key);
    if (!z) return 0;
    let count = 0;
    for (const m of members) {
      if (z.delete(String(m))) count += 1;
    }
    return count;
  }

  async zcard(key: string): Promise<number> {
    this.commandCount += 1;
    return this.getZSet(key)?.size ?? 0;
  }

  async zrange(
    key: string,
    min: number,
    max: number,
    opts?: { withScores?: boolean },
  ): Promise<string[]> {
    this.commandCount += 1;
    const z = this.getZSet(key);
    if (!z) return [];
    const sorted = [...z.entries()].sort((a, b) => a[1] - b[1] || a[0].localeCompare(b[0]));
    const end = max < 0 ? sorted.length + max + 1 : max + 1;
    const slice = sorted.slice(min, end);
    if (opts?.withScores) {
      const out: string[] = [];
      for (const [m, s] of slice) out.push(m, String(s));
      return out;
    }
    return slice.map(([m]) => m);
  }

  pipeline(): FakePipeline {
    return new FakePipeline(this);
  }

  async eval(script: string, keys: string[], args: unknown[]): Promise<unknown> {
    this.commandCount += 1;
    const a = args.map((v) => String(v));

    if (script === SAVE_REPORT_SCRIPT) {
      const [metaK, rK, sK, cK, pK, wK, aK, activeK, qK, uK, logK] = keys as string[];
      const [idx, reportJson, summaryJson, verdict, isFailed, nowIso, ttlStr, jobId, logJson] = a as string[];
      const meta = this.getHash(metaK);
      if (!meta || !meta.get("status")) return [0, 0, 0, 0];
      if (meta.get("status") === "cancelled") {
        const c = this.getHash(cK);
        return [0, Number(c?.get("done") ?? 0), Number(meta.get("total") ?? 0), 0];
      }
      const r = this.getHash(rK, true)!;
      const c = this.getHash(cK, true)!;
      if (r.has(idx)) {
        this.getZSet(pK)?.delete(idx);
        const wEntry = this.getEntry(wK);
        if (wEntry?.type === "zset") wEntry.value.delete(idx);
        else if (wEntry?.type === "hash") wEntry.value.delete(idx);
        this.getHash(aK)?.delete(idx);
        const done = Number(c.get("done") ?? 0);
        const total = Number(meta.get("total") ?? 0);
        return [0, done, total, total > 0 && done >= total ? 1 : 0];
      }
      r.set(idx, reportJson);
      this.getHash(sK, true)!.set(idx, summaryJson);
      const done = (Number(c.get("done") ?? 0) || 0) + 1;
      c.set("done", String(done));
      c.set(verdict, String((Number(c.get(verdict) ?? 0) || 0) + 1));
      if (Number(isFailed) === 1) {
        c.set("failed", String((Number(c.get("failed") ?? 0) || 0) + 1));
      }
      this.getZSet(pK)?.delete(idx);
      const wEntry = this.getEntry(wK);
      if (wEntry?.type === "zset") wEntry.value.delete(idx);
      else if (wEntry?.type === "hash") wEntry.value.delete(idx);
      this.getHash(aK)?.delete(idx);
      meta.set("lastProgressAt", nowIso);
      meta.set("heartbeatAt", nowIso);
      if (logJson) {
        const log = this.getList(logK, true)!;
        log.unshift(logJson);
        if (log.length > 200) log.length = 200;
      }
      const total = Number(meta.get("total") ?? 0);
      let complete = 0;
      if (total > 0 && done >= total) {
        complete = 1;
        meta.set("status", "completed");
        meta.set("phase", "completed");
        meta.set("completedAt", nowIso);
        meta.set("nextWakeAt", "");
        meta.set("waitReason", "");
        meta.set("pauseReason", "");
        meta.set("pausedAt", "");
        meta.set("resumeAt", "");
        this.getZSet(activeK)?.delete(jobId);
      }
      const ttl = Number(ttlStr);
      for (const k of [metaK, rK, sK, cK, pK, wK, aK, qK, uK, logK]) this.expireInternal(k, ttl);
      return [1, done, total, complete];
    }

    if (script === CLAIM_NEXT_SCRIPT) {
      const [metaK, qK, pK, rK, uK, activeK, cK] = keys as string[];
      const [_nowMs, leaseUntil, nowIso, ttlStr, jobId] = a as string[];
      const meta = this.getHash(metaK);
      const status = meta?.get("status");
      if (!status || ["paused", "cancelled", "completed", "failed"].includes(status)) {
        return [0, status ?? "missing"];
      }
      const q = this.getList(qK);
      const r = this.getHash(rK);
      const u = this.getHash(uK);
      const p = this.getZSet(pK, true)!;
      for (let i = 0; i < 1000; i += 1) {
        const idx = q?.shift();
        if (idx === undefined) {
          const done = Number(this.getHash(cK)?.get("done") ?? 0);
          const total = Number(meta!.get("total") ?? 0);
          if (total > 0 && done >= total) {
            meta!.set("status", "completed");
            meta!.set("phase", "completed");
            meta!.set("completedAt", nowIso);
            meta!.set("nextWakeAt", "");
            meta!.set("waitReason", "");
            this.getZSet(activeK)?.delete(jobId);
            return [0, "completed"];
          }
          return [0, "empty"];
        }
        if (!r?.has(idx)) {
          p.set(idx, Number(leaseUntil));
          const url = u?.get(idx) ?? "";
          if (status === "queued" || status === "waiting") {
            meta!.set("status", "running");
            meta!.set("phase", "analyzing");
            meta!.set("nextWakeAt", "");
            meta!.set("waitReason", "");
            if (!meta!.get("startedAt")) meta!.set("startedAt", nowIso);
          }
          meta!.set("heartbeatAt", nowIso);
          const ttl = Number(ttlStr);
          for (const k of [metaK, qK, pK, uK]) this.expireInternal(k, ttl);
          return [1, idx, url];
        }
      }
      return [0, "empty"];
    }

    if (script === REAP_EXPIRED_SCRIPT) {
      const [pK, qK, rK] = keys as string[];
      const [nowStr, ttlStr] = a as string[];
      const nowMs = Number(nowStr);
      const p = this.getZSet(pK);
      if (!p) return 0;
      const r = this.getHash(rK);
      const q = this.getList(qK, true)!;
      let count = 0;
      for (const [idx, score] of [...p.entries()]) {
        if (score <= nowMs) {
          p.delete(idx);
          if (!r?.has(idx)) {
            q.push(idx);
            count += 1;
          }
        }
      }
      if (count > 0) this.expireInternal(qK, Number(ttlStr));
      return count;
    }

    if (script === PROMOTE_DUE_SCRIPT) {
      const [wK, qK, rK, pK, metaK] = keys as string[];
      const [nowStr, ttlStr] = a as string[];
      const nowMs = Number(nowStr);
      const wEntry = this.getEntry(wK);
      if (!wEntry || wEntry.type !== "zset") return 0;
      const w = wEntry.value;
      const r = this.getHash(rK);
      const p = this.getZSet(pK);
      const q = this.getList(qK, true)!;
      let count = 0;
      for (const [idx, score] of [...w.entries()]) {
        if (score <= nowMs) {
          w.delete(idx);
          if (!r?.has(idx) && !p?.has(idx)) {
            q.push(idx);
            count += 1;
          }
        }
      }
      if (count > 0) {
        this.expireInternal(qK, Number(ttlStr));
        if (w.size === 0) {
          const meta = this.getHash(metaK);
          meta?.set("nextWakeAt", "");
          meta?.set("waitReason", "");
        }
      }
      return count;
    }

    if (script === DEFER_ITEM_SCRIPT) {
      const [pK, wK, aK, metaK, logK] = keys as string[];
      const [idx, dueStr, bump, nowIso, ttlStr, logJson] = a as string[];
      this.getZSet(pK)?.delete(idx);
      this.getZSet(wK, true)!.set(idx, Number(dueStr));
      const aHash = this.getHash(aK, true)!;
      let attempt = Number(aHash.get(idx) ?? 0) || 0;
      if (Number(bump) === 1) {
        attempt += 1;
        aHash.set(idx, String(attempt));
      }
      this.getHash(metaK, true)!.set("heartbeatAt", nowIso);
      if (logJson) {
        const log = this.getList(logK, true)!;
        log.unshift(logJson);
        if (log.length > 200) log.length = 200;
      }
      const ttl = Number(ttlStr);
      for (const k of [wK, aK, metaK, logK]) this.expireInternal(k, ttl);
      return attempt;
    }

    if (script === REQUEUE_ITEM_SCRIPT) {
      const [pK, qK, rK, metaK] = keys as string[];
      const [idx, nowIso, ttlStr] = a as string[];
      this.getZSet(pK)?.delete(idx);
      if (!this.getHash(rK)?.has(idx)) {
        this.getList(qK, true)!.unshift(idx);
      }
      this.getHash(metaK, true)!.set("heartbeatAt", nowIso);
      const ttl = Number(ttlStr);
      this.expireInternal(qK, ttl);
      this.expireInternal(metaK, ttl);
      return 1;
    }

    if (script === RELEASE_LEASE_SCRIPT) {
      const [leaseK] = keys as string[];
      const [token] = a as string[];
      const entry = this.getEntry(leaseK);
      if (entry?.type === "string" && entry.value === token) {
        this.store.delete(leaseK);
        return 1;
      }
      return 0;
    }

    if (script === RESERVE_PAIR_SCRIPT) {
      const [pTok, pReq, pCd, pDay, gTok, gReq, gCd] = keys as string[];
      const [now, windowMs, tokens, id, pMaxT, pMaxR, gMaxT, gMaxR] = a.map((v, i) =>
        i === 3 ? String(v) : Number(v),
      ) as [number, number, number, string, number, number, number, number];
      const cutoff = now - windowMs;
      const prune = (k: string): Map<string, number> => {
        const z = this.getZSet(k, true)!;
        for (const [m, s] of [...z.entries()]) if (s <= cutoff) z.delete(m);
        return z;
      };
      const pTokZ = prune(pTok);
      const pReqZ = prune(pReq);
      const gTokZ = prune(gTok);
      const gReqZ = prune(gReq);

      const readNum = (k: string): number => {
        const e = this.getEntry(k);
        return e?.type === "string" ? Number(e.value) || 0 : 0;
      };
      const dayReset = readNum(pDay);
      if (dayReset > now) return [0, 0, 0, dayReset - now, 1, 1];
      const projCd = readNum(pCd);
      if (projCd > now) return [0, 0, 0, projCd - now, 0, 1];
      const globCd = readNum(gCd);
      if (globCd > now) return [0, 0, 0, globCd - now, 0, 0];

      const sumTok = (z: Map<string, number>): number => {
        let sum = 0;
        for (const m of z.keys()) {
          const match = /^\d+:(\d+):/.exec(m);
          if (match) sum += Number(match[1]);
        }
        return sum;
      };
      const waitWin = (tZ: Map<string, number>, rZ: Map<string, number>, overReq: boolean): number => {
        let w = windowMs;
        const oldestT = [...tZ.values()].sort((x, y) => x - y)[0];
        if (oldestT !== undefined) w = oldestT + windowMs - now;
        if (overReq) {
          const oldestR = [...rZ.values()].sort((x, y) => x - y)[0];
          if (oldestR !== undefined) w = Math.max(w, oldestR + windowMs - now);
        }
        return Math.max(1000, w);
      };

      const pUsed = sumTok(pTokZ);
      const pReqs = pReqZ.size;
      if (pUsed + tokens > pMaxT || pReqs + 1 > pMaxR) {
        return [0, pUsed, pReqs, waitWin(pTokZ, pReqZ, pReqs + 1 > pMaxR), 0, 1];
      }
      const gUsed = sumTok(gTokZ);
      const gReqs = gReqZ.size;
      if (gUsed + tokens > gMaxT || gReqs + 1 > gMaxR) {
        return [0, gUsed, gReqs, waitWin(gTokZ, gReqZ, gReqs + 1 > gMaxR), 0, 0];
      }

      const tMem = `${now}:${tokens}:${id}`;
      const rMem = `${now}:${id}`;
      pTokZ.set(tMem, now);
      pReqZ.set(rMem, now);
      gTokZ.set(tMem, now);
      gReqZ.set(rMem, now);
      for (const k of [pTok, pReq, gTok, gReq]) this.pexpireInternal(k, windowMs * 2);
      return [1, pUsed + tokens, pReqs + 1, 0, 0, 1];
    }

    if (script === COMMIT_PAIR_SCRIPT) {
      const [pTok, gTok] = keys as string[];
      const [pMem, gMem, usedStr, scoreStr, nextMem, ttlStr] = a as string[];
      const pZ = this.getZSet(pTok, true)!;
      const gZ = this.getZSet(gTok, true)!;
      pZ.delete(pMem);
      gZ.delete(gMem);
      if (Number(usedStr) > 0) {
        pZ.set(nextMem, Number(scoreStr));
        gZ.set(nextMem, Number(scoreStr));
        this.pexpireInternal(pTok, Number(ttlStr));
        this.pexpireInternal(gTok, Number(ttlStr));
      }
      return 1;
    }

    if (script === RELEASE_PAIR_SCRIPT) {
      const [pTok, pReq, gTok, gReq] = keys as string[];
      const [pm1, pm2, gm1, gm2] = a as string[];
      this.getZSet(pTok)?.delete(pm1);
      this.getZSet(pReq)?.delete(pm2);
      this.getZSet(gTok)?.delete(gm1);
      this.getZSet(gReq)?.delete(gm2);
      return 1;
    }

    // Fallback for single-scope quota scripts (SNAPSHOT, RESERVE, COMMIT, RELEASE, PEEK)
    if (script.includes("ZREMRANGEBYSCORE") && script.includes("ZCARD")) {
      // Snapshot script
      if (!script.includes("maxTokens") && script.includes("cooldown") && script.includes("daily")) {
        const [tK, rK, cdK, dayK] = keys as string[];
        const cutoff = Number(a[0]);
        const tZ = this.getZSet(tK);
        const rZ = this.getZSet(rK);
        if (tZ) for (const [m, s] of [...tZ.entries()]) if (s <= cutoff) tZ.delete(m);
        if (rZ) for (const [m, s] of [...rZ.entries()]) if (s <= cutoff) rZ.delete(m);
        let used = 0;
        if (tZ) {
          for (const m of tZ.keys()) {
            const match = /^\d+:(\d+):/.exec(m);
            if (match) used += Number(match[1]);
          }
        }
        const reqs = rZ?.size ?? 0;
        const cdEntry = this.getEntry(cdK);
        const cd = cdEntry?.type === "string" ? Number(cdEntry.value) || 0 : 0;
        const dayEntry = dayK ? this.getEntry(dayK) : null;
        const day = dayEntry?.type === "string" ? Number(dayEntry.value) || 0 : 0;
        return [used, reqs, cd, day];
      }
    }

    throw new Error(`FakeRedis: unsupported eval script`);
  }

  asRedis(): Redis {
    return this as unknown as Redis;
  }
}

class FakePipeline {
  private readonly ops: (() => Promise<unknown>)[] = [];
  constructor(private readonly db: FakeRedis) {}

  hset(key: string, fields: Record<string, unknown>): this {
    this.ops.push(() => this.db.hset(key, fields));
    return this;
  }
  hdel(key: string, ...fields: string[]): this {
    this.ops.push(() => this.db.hdel(key, ...fields));
    return this;
  }
  hincrby(key: string, field: string, amount: number): this {
    this.ops.push(() => this.db.hincrby(key, field, amount));
    return this;
  }
  rpush(key: string, ...items: string[]): this {
    this.ops.push(() => this.db.rpush(key, ...items));
    return this;
  }
  lpush(key: string, ...items: string[]): this {
    this.ops.push(() => this.db.lpush(key, ...items));
    return this;
  }
  ltrim(key: string, start: number, stop: number): this {
    this.ops.push(() => this.db.ltrim(key, start, stop));
    return this;
  }
  zadd(key: string, item: { score: number; member: string }): this {
    this.ops.push(() => this.db.zadd(key, item));
    return this;
  }
  zrem(key: string, ...members: string[]): this {
    this.ops.push(() => this.db.zrem(key, ...members));
    return this;
  }
  del(...keys: string[]): this {
    this.ops.push(() => this.db.del(...keys));
    return this;
  }
  expire(key: string, seconds: number): this {
    this.ops.push(() => this.db.expire(key, seconds));
    return this;
  }

  async exec(): Promise<unknown[]> {
    // One pipeline HTTP request counts as 1 command round-trip, or keep ops tracked cleanly:
    // Notice Upstash bills per command inside pipeline; decrement sub-calls and count 1 per op.
    const out: unknown[] = [];
    for (const op of this.ops) out.push(await op());
    return out;
  }
}
