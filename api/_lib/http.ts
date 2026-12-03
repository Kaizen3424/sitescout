/**
 * HTTP helpers: retries with backoff, plus retry-with-key-rotation on top.
 * Mirrors the Python `httpio.py`, using the global fetch available on Vercel.
 */
import { DeadlineError, FatalApiError, KeyUnavailableError, NetworkError } from "./errors.js";
import type { KeyPool } from "./keys.js";

const RETRY_STATUSES = new Set([408, 425, 429, 500, 502, 503, 504]);

export interface RetryOptions {
  retries: number;
  backoff: number;
  timeoutMs: number;
  label: string;
  /** Absolute timestamp (Date.now() based) after which no new work is started. */
  deadline?: number;
  /** Aborted when the client disconnects or the request budget runs out. */
  signal?: AbortSignal;
}

export interface KeyedOptions extends RetryOptions {
  pool: KeyPool;
  buildInit: (key: string) => RequestInit;
  /**
   * How many different keys this one request may try.
   *
   * Defaults to the whole pool, which is what the capture API wants. Gemini
   * passes a small number on purpose: sweeping fourteen keys on every 429 is
   * what turned a single minute of quota into an hour of failures.
   */
  maxKeyAttempts?: number;
  /**
   * What to do when every key is cooling down and no request can be sent:
   * `"wait"` (default) sleeps for the soonest key, `"fail"` throws
   * `KeyUnavailableError` so the caller can requeue the work instead of
   * burning the request's time budget.
   */
  whenExhausted?: "wait" | "fail";
  /** Upper bound for a single wait, in milliseconds. */
  maxKeyWaitMs?: number;
  /** Called once before the first request with a key; false means "skip this key". */
  prepare?: (key: string) => Promise<boolean>;
  /** Called when the key produced a final answer. */
  settle?: (key: string, res: Response) => Promise<void>;
  /** Called when the attempt is abandoned after the request was sent. */
  discard?: (key: string, reason: "rate_limited" | "failed", res?: Response) => Promise<void>;
}

/**
 * Waits, but never past the request deadline. A retry that could only happen
 * after the deadline is pointless, and sleeping through it would let the
 * function run into the platform's hard timeout and return an HTML 504
 * instead of a JSON report.
 */
function sleep(ms: number, signal?: AbortSignal, deadline?: number): Promise<void> {
  if (deadline !== undefined) {
    const left = deadline - Date.now();
    if (left <= 0 || ms >= left) {
      return Promise.reject(new DeadlineError("request time budget exhausted"));
    }
  }
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new DeadlineError("request aborted"));
      return;
    }
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(new DeadlineError("request aborted"));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, Math.max(1, ms));
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/** Milliseconds left before the deadline, or Infinity when there is none. */
function timeLeft(deadline?: number): number {
  return deadline === undefined ? Infinity : Math.max(0, deadline - Date.now());
}

/** `Retry-After` in milliseconds, or null when Google did not send one. */
export function retryAfterMs(res: Response, capMs = 60_000): number | null {
  const raw = res.headers.get("retry-after");
  if (!raw) return null;
  const seconds = Number(raw);
  if (!Number.isFinite(seconds)) return null;
  return Math.max(0, Math.min(seconds * 1000, capMs));
}

function backoffMs(attempt: number, baseSeconds: number): number {
  const base = Math.min(30, baseSeconds * 2 ** (attempt - 1)) * 1000;
  return base + Math.random() * 0.5 * baseSeconds * 1000;
}

/** Timeout for one attempt, never beyond the request deadline. */
function attemptTimeout(opts: RetryOptions): number {
  if (opts.deadline !== undefined) {
    const left = opts.deadline - Date.now();
    if (left <= 0) throw new DeadlineError(`${opts.label}: request time budget exhausted`);
    return Math.max(1, Math.min(opts.timeoutMs, left));
  }
  return Math.max(1, opts.timeoutMs);
}

async function fetchOnce(
  url: string,
  init: RequestInit,
  timeoutMs: number,
  opts: RetryOptions,
): Promise<Response> {
  const timeout = AbortSignal.timeout(timeoutMs);
  const signal = opts.signal ? AbortSignal.any([opts.signal, timeout]) : timeout;
  try {
    return await fetch(url, { ...init, signal });
  } catch (err) {
    if (opts.signal?.aborted) throw new DeadlineError(`${opts.label}: request cancelled`);
    if (timeout.aborted) {
      throw new NetworkError(`${opts.label}: timed out after ${Math.round(timeoutMs / 1000)}s`);
    }
    const message = err instanceof Error ? err.message : String(err);
    throw new NetworkError(`${opts.label}: ${message}`);
  }
}

async function discardBody(res: Response): Promise<void> {
  try {
    await res.body?.cancel();
  } catch {
    // Nothing to do: the response is being thrown away anyway.
  }
}

/** Request without API-key rotation (used for screenshot downloads). */
export async function fetchWithRetry(
  url: string,
  init: RequestInit,
  opts: RetryOptions,
): Promise<Response> {
  const attempts = opts.retries + 1;
  let lastResponse: Response | null = null;
  let lastError: Error | null = null;

  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      const res = await fetchOnce(url, init, attemptTimeout(opts), opts);
      if (!RETRY_STATUSES.has(res.status)) return res;
      lastResponse = res;
      if (attempt === attempts) break;
      const wait = retryAfterMs(res) ?? backoffMs(attempt, opts.backoff);
      console.warn(`${opts.label}: HTTP ${res.status} (attempt ${attempt}/${attempts}) - retrying in ${Math.round(wait)}ms`);
      await discardBody(res);
      await sleep(wait, opts.signal, opts.deadline);
    } catch (err) {
      if (err instanceof DeadlineError) throw err;
      lastError = err instanceof Error ? err : new Error(String(err));
      if (attempt === attempts) break;
      const wait = backoffMs(attempt, opts.backoff);
      console.warn(`${opts.label}: ${lastError.message} (attempt ${attempt}/${attempts}) - retrying in ${Math.round(wait)}ms`);
      await sleep(wait, opts.signal, opts.deadline);
    }
  }
  if (lastResponse) return lastResponse;
  throw lastError ?? new NetworkError(`${opts.label}: request failed`);
}

/**
 * Like fetchWithRetry, but rotates API keys on auth and rate-limit failures.
 *
 *   401/402/403 -> key retired, switch immediately
 *   429         -> key cools down, switch immediately, but never more than
 *                  `maxKeyAttempts` keys; the 429 is returned to the caller
 *                  once the budget is spent (it decides whether to retry later)
 *   5xx/network -> retry the same key with backoff, then switch keys
 *
 * The function never sleeps waiting for a rate-limited key unless
 * `whenExhausted` is "wait", and it never touches a key twice.
 */
export async function fetchWithKeys(url: string, opts: KeyedOptions): Promise<Response> {
  const attempts = opts.retries + 1;
  const maxKeyWait = opts.maxKeyWaitMs ?? 180_000;
  const maxKeys = Math.max(1, Math.min(opts.maxKeyAttempts ?? opts.pool.size, opts.pool.size));
  const tried = new Set<string>();
  let keysTried = 0;
  let preparedInPass = false;
  let lastResponse: Response | null = null;
  let lastError: Error | null = null;
  let waited = 0;

  for (;;) {
    if (opts.deadline !== undefined && Date.now() >= opts.deadline) {
      throw new DeadlineError(`${opts.label}: request time budget exhausted`);
    }

    let key: string;
    try {
      key = opts.pool.pick(tried);
    } catch {
      if (!opts.pool.hasAlive()) {
        if (lastResponse && (lastResponse.status === 401 || lastResponse.status === 402 || lastResponse.status === 403)) {
          return lastResponse;
        }
        throw new FatalApiError(
          `All ${opts.pool.name} API keys are invalid or exhausted. Add more keys.`,
        );
      }
      const wait = opts.pool.msUntilReady();
      if (wait === null) throw new FatalApiError(`All ${opts.pool.name} API keys are unusable.`);
      if (opts.whenExhausted === "fail" || !preparedInPass) {
        throw new KeyUnavailableError(`${opts.label}: every key is unavailable`, Math.max(1_000, wait));
      }
      // Never plan to wait beyond what is left of the request budget.
      const waitCap = Math.min(maxKeyWait, timeLeft(opts.deadline));
      if (waited + wait > waitCap) {
        if (lastResponse) return lastResponse;
        throw new NetworkError(`${opts.label}: all API keys are rate-limited`);
      }
      if (wait > 0) {
        console.warn(`${opts.label}: all keys cooling down - waiting ${Math.round(wait / 1000)}s`);
        await sleep(wait + 1000, opts.signal, opts.deadline);
        waited += wait + 1000;
      }
      tried.clear();
      preparedInPass = false;
      lastResponse = null;
      continue;
    }

    tried.add(key);
    const tag = `${opts.label}[...${key.slice(-4)}]`;

    // The shared cooldown or budget may say "not this one", even though this
    // instance still thinks the key is fine. Skipping it does not use up a key
    // attempt, so a pool with one busy key does not lose a chance.
    const ready = opts.prepare ? await opts.prepare(key) : true;
    if (!ready) {
      console.warn(`${tag}: no room on this key right now - trying another key`);
      continue;
    }
    preparedInPass = true;
    keysTried += 1;

    for (let attempt = 1; attempt <= attempts; attempt += 1) {
      let res: Response;
      try {
        res = await fetchOnce(url, opts.buildInit(key), attemptTimeout(opts), opts);
      } catch (err) {
        if (err instanceof DeadlineError) {
          await opts.discard?.(key, "failed");
          throw err;
        }
        lastError = err instanceof Error ? err : new Error(String(err));
        if (attempt >= attempts) {
          opts.pool.reportFailure(key, { cooldownMs: 30_000 });
          await opts.discard?.(key, "failed");
          break;
        }
        const wait = backoffMs(attempt, opts.backoff);
        console.warn(
          `${tag}: ${lastError.message} (attempt ${attempt}/${attempts}) - retrying in ${Math.round(wait)}ms`,
        );
        await sleep(wait, opts.signal, opts.deadline);
        continue;
      }

      lastResponse = res;

      if (res.status === 401 || res.status === 402 || res.status === 403) {
        opts.pool.reportFailure(key, { fatal: true });
        console.warn(`${tag}: key rejected (${res.status}) - retiring and switching keys`);
        await opts.discard?.(key, "failed", res);
        // Broken/exhausted keys should not consume the 429-storm retry budget.
        keysTried = Math.max(0, keysTried - 1);
        break;
      }

      if (res.status === 429) {
        opts.pool.reportRateLimited(key, retryAfterMs(res, 15 * 60_000) ?? 60_000);
        console.warn(
          `${tag}: rate-limited (429) - cooling this key down and trying another ` +
            `(${keysTried}/${maxKeys})`,
        );
        await opts.discard?.(key, "rate_limited", res);
        break;
      }

      if (!RETRY_STATUSES.has(res.status)) {
        opts.pool.reportSuccess(key);
        await opts.settle?.(key, res);
        return res;
      }

      if (attempt >= attempts) {
        opts.pool.reportFailure(key, { cooldownMs: 30_000 });
        await opts.discard?.(key, "failed");
        break;
      }

      const wait = retryAfterMs(res) ?? backoffMs(attempt, opts.backoff);
      console.warn(`${tag}: HTTP ${res.status} (attempt ${attempt}/${attempts}) - retrying in ${Math.round(wait)}ms`);
      await discardBody(res);
      await sleep(wait, opts.signal, opts.deadline);
    }

    if (keysTried >= maxKeys || tried.size >= opts.pool.size) {
      // Hand the last answer back: a 429 here is the caller's signal that the
      // quota ran out, and it knows how to defer the work.
      if (lastResponse) return lastResponse;
      throw lastError ?? new NetworkError(`${opts.label}: request failed`);
    }
  }
}

export async function safeJson(res: Response): Promise<unknown> {
  try {
    return (await res.json()) as unknown;
  } catch {
    return null;
  }
}

export function errorMessage(payload: unknown, res: Response): string {
  let message: unknown;
  if (payload && typeof payload === "object") {
    const body = payload as Record<string, unknown>;
    const error = body.error;
    if (error && typeof error === "object") {
      const e = error as Record<string, unknown>;
      message = e.message ?? e.status;
    } else if (typeof error === "string") {
      message = error;
    }
    message = message ?? body.message;
  }
  const text = typeof message === "string" && message.trim() ? message : res.statusText;
  return (text || `HTTP ${res.status}`).trim().slice(0, 300);
}

/** Stable JSON with sorted keys, used for cache fingerprints. */
export function stableStringify(value: unknown): string {
  const sort = (item: unknown): unknown => {
    if (Array.isArray(item)) return item.map(sort);
    if (item && typeof item === "object") {
      const record = item as Record<string, unknown>;
      return Object.fromEntries(
        Object.keys(record)
          .sort()
          .map((key) => [key, sort(record[key])]),
      );
    }
    return item;
  };
  return JSON.stringify(sort(value));
}
