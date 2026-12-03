# SiteScout API

TypeScript HTTP API around the same pipeline as the Python CLI, plus the public
batch interface in [`web/`](../web). Runs as one Vercel Function. Personal,
open-source, non-commercial project, so it fits Vercel's free Hobby plan.

**Deployed at:** <https://sitescout-dusky.vercel.app> — `main` auto-deploys.
The batch interface is the site root; the JSON index moved to `/v1` because `/`
now serves a page.

## Two ways to analyse

| Endpoint | Wait for the answer? | Limit | Auth |
|----------|----------------------|-------|------|
| `POST /v1/analyze` | Yes, inside the request | 5 URLs | Bearer token |
| `POST /v1/jobs` | No, it runs in the background | 1,000 URLs | None (rate-limited) |

The web page uses only `/v1/jobs`, so a batch survives a closed tab, a closed
browser or a phone that lost its connection.

## Endpoints

### `GET /v1`

No auth. Name, version and a list of the endpoints below. `/` serves the web
interface instead of JSON.

### `POST /v1/analyze`

Header: `Authorization: Bearer <SITESCOUT_API_TOKEN>`

```json
{ "urls": ["arngren.net", "funda.nl"], "fresh": false }
```

`urls` accepts 1–5 entries (a single `"url": "..."` also works). `fresh: true`
ignores cached Gemini answers. The response contains one report per URL, using
the same field names as the CLI's `report.json`:

```json
{
  "ok": true,
  "count": 1,
  "results": [
    {
      "input_url": "https://arngren.net",
      "verdict": "REACH_OUT",
      "need_score": 0.79,
      "design_quality": 0.26,
      "need_parts": { "visual": 0.48, "navigation": 0.1, "credibility": 0.16, "signals": 0.05 },
      "image": { "mime": "image/png", "width": 1440, "height": 2587, "bytes": 4066507 },
      "scores": {
        "visual": { "score_0_to_10": 2.0, "confidence": 0.91, "grade": "dated", "label": "Clearly dated" },
        "navigation": { "score_0_to_10": 5.0, "confidence": 0.84, "grade": "workable", "label": "Workable" },
        "credibility": { "score_0_to_10": 2.0, "confidence": 0.88, "grade": "weak", "label": "Weak" }
      },
      "reasons": ["Redesign need 0.79 is above the reach-out threshold (0.20)."],
      "issues": [{ "label": "...", "phrase": "...", "severity": 0.9 }]
    }
  ],
  "totals": { "REACH_OUT": 1 },
  "elapsed_s": 61.2
}
```

The three design grades are **visual appeal**, **navigation** and **professional
look**, combined **60/20/20**. Technical HTML flags add at most **0.10**; they
never reduce a score. `need_parts` shows that arithmetic per report.

A failing URL returns `UNSCORED` or `SITE_DOWN` with a reason; it never fails the
whole batch. Status codes: `400` bad body, `401` bad token, `404` unknown path,
`405` wrong method, `500` missing configuration.

A request that runs out of its time budget still answers with `200` and JSON:
URLs that did not finish carry `deadline_exceeded: true` and a reason. Send them
again in a smaller batch.

### `POST /v1/jobs`

No token. It is the public form, so the door is guarded by counters instead of
a login: a few batches per address per hour and a daily ceiling on URLs (see
[Limits](#limits-and-quotas)).

```json
{ "urls": ["arngren.net", "funda.nl"], "fresh": false }
```

`urls` accepts 1–1,000 entries, deduplicated and normalised (a missing `https://`
is added). `fresh` behaves as it does for `/v1/analyze`.

`201` with the new batch (lightweight metadata, plus an optional non-blocking `creditWarning` if known Firecrawl credits are lower than the batch size):

```json
{
  "ok": true,
  "dispatched": true,
  "creditWarning": null,
  "job": {
    "id": "Rw5c_3o4j3geFU741_nl0A",
    "createdAt": "2026-11-15T09:47:02.186Z",
    "firstUrl": "https://arngren.net",
    "total": 1,
    "fresh": false,
    "status": "queued",
    "phase": "queued",
    "done": 0,
    "totals": {},
    "elapsed_s": 0,
    "waiting": 0,
    "next_retry_at": null,
    "waitReason": null,
    "pauseReason": null,
    "statusMessage": "Waiting to start",
    "canRetry": false,
    "ttlDays": 30
  }
}
```

The id is 22 URL-safe characters from 16 random bytes: unguessable, and the only
key to the batch. Anyone holding the link can read the reports, so treat it as a
private link.

If the batch is saved but QStash cannot be reached, the answer is still `201`
with `"dispatched": false` and a `warning`; `POST /v1/jobs/:id/retry` sends the
missing work later.

Errors: `400` bad body / more than 1,000 URLs / an address that cannot be used,
`429` hourly IP batch limit (`retry_after_s` says when to try again), `500`
missing configuration.

### `GET /v1/config`

No auth. Public batch form limits (`maxUrls`, `dailyUrlBudget`, `engine`, `chunkConcurrency`, `ttlDays`) for the UI.

### `GET /v1/jobs`

No auth. The newest batches, newest first, for the shared rail on the home page.
`?limit=1-50` (default 12). Each entry carries live progress; batches that have
expired are skipped even when the registry still remembers them.

```json
{
  "ok": true,
  "jobs": [
    {
      "id": "Rw5c_3o4j3geFU741_nl0A",
      "createdAt": "2026-11-15T09:47:02.186Z",
      "firstUrl": "https://arngren.net",
      "total": 650,
      "done": 129,
      "failed": 2,
      "status": "running"
    }
  ]
}
```

### `GET /v1/jobs/:id`

No auth. Lightweight batch status, counts, verdict totals, pause/wait state and
rate-limit countdown — always small (no `urls` or full `results` array embedded),
safe to poll at 1,000 URLs. Also runs a 60 s Redis-locked `maybeKickJob` check
when a job appears stalled or past its wake time.

```json
{
  "ok": true,
  "job": {
    "id": "Rw5c_3o4j3geFU741_nl0A",
    "status": "running",
    "phase": "analyzing",
    "firstUrl": "https://arngren.net",
    "total": 1000,
    "done": 240,
    "totals": { "REACH_OUT": 110, "MAYBE": 45, "SKIP": 85 },
    "elapsed_s": 412.6,
    "waiting": 2,
    "next_retry_at": "2026-11-15T10:03:00.000Z",
    "waitReason": "gemini_minute",
    "pauseReason": null,
    "canRetry": false,
    "ttlDays": 30
  }
}
```

`status` is `queued`, `running`, `waiting`, `paused`, `completed`, `cancelled`, or `failed`. `404` once the batch expires after its 30-day TTL.

### `DELETE /v1/jobs/:id`

No auth. Permanently deletes a batch and its reports. A queued, running, waiting or
paused batch is cancelled first. The batch disappears from the shared home-page rail
and its link returns `404`. Reports already copied into a list stay there. This cannot
be undone.

```json
{ "ok": true, "deleted": "Rw5c_3o4j3geFU741_nl0A" }
```

A short-lived `ss:job:<id>:deleted` marker (5 minutes) keeps a chunk that is already
running from recreating the metadata after the delete.

### `GET /v1/jobs/:id/results` and `GET /v1/jobs/:id/results/:index`

No auth. Paginated compact summaries (`?offset=0&limit=50&verdict=...`, sorted by submission index `0..total-1`, omitting heavy raw detail payloads) and on-demand single-report inspection (`GET /v1/jobs/:id/results/:index`).

### `POST /v1/jobs/:id/pause`, `/resume`, and `/cancel`

No auth. Pause the batch (`status: "paused"`, `pauseReason: "user"` — waiting for any already-claimed URL to finish cleanly), resume a paused batch (clearing dead-key flags and cached Firecrawl credits so newly added/rotated keys take effect immediately and kicking a chunk), or cancel remaining queue items while preserving already-completed reports.

### `POST /v1/jobs/:id/retry`

No auth. In queue mode, resumes/reaps/promotes and wakes a stalled batch if the worker lease is free. In legacy mode, queues the URLs that still have no report and returns `409` if still running normally, waiting on quota, or retry budget is exhausted.

### `POST /v1/jobs/watch`

QStash-signed watchdog endpoint (also triggered every 30 minutes via an Upstash QStash schedule). Early-exits in 1 Redis read (`ZRANGE ss:jobs:active`) when no batch is active; otherwise reaps expired in-flight leases, promotes due items, auto-resumes paused jobs whose `resumeAt` has elapsed, and kicks one chunk if idle.

### `GET /v1/jobs/:id/report.json`

No auth. Streams/downloads finished reports as a plain JSON array in index order — matching the CLI's `report.json` — gzip-compressed when accepted by the client (`Content-Encoding: gzip`, `Content-Disposition: attachment; filename="sitescout-<id>.json"`).

### `GET /health`

No token. Returns key counts (never key values), team-deduplicated Firecrawl credits, project-aware Gemini budgets + suspected-shared suggestions, queue depth & active paused jobs, request limits and daily URL usage, or `503` when configuration is incomplete.

```json
{
  "ok": true,
  "version": "2.0.0",
  "model": "gemini-decision-1",
  "redis": true,
  "keys": { "firecrawl": { "total": 5, "alive": 5 }, "gemini": { "total": 14, "alive": 14 } },
  "firecrawl": { "effective_credits": 1450, "teams": 3, "earliest_resume_at": null },
  "quota": {
    "window_s": 60,
    "tokens_per_minute": 180000,
    "requests_per_minute": 720,
    "global": { "tokens_used": 8120, "requests_used": 7, "cooldown_s": 0 },
    "projects": [{ "id": "p_0", "source": "explicit", "keys": ["4f1c9a0d2e6b8c31"], "tokens_used": 1043, "requests_used": 1, "cooldown_s": 0 }],
    "suggested_gemini_projects": null
  },
  "queue": { "active": 0, "queue_depth": 0, "waiting_items": 0, "in_flight": 0, "paused_jobs": [] },
  "rate_limits": { "today_urls": 42, "daily_url_budget": 0 },
  "limits": { "max_urls": 5, "max_job_urls": 1000, "concurrency": 5, "chunk_concurrency": 4, "max_key_attempts": 3, "request_deadline_s": 270 }
}
```

Keys appear only as a 16-character hash, so the endpoint is safe to open in a
browser. If Redis is unreachable, Redis-backed blocks degrade gracefully instead
of failing `/health`.

## Permanent lists

A batch expires after 30 days. A **list** is the part that stays: one row per
domain, the latest full report, a short run history, and the owner's outreach
status, notes and tags. Lists use the same Redis and the same function; they
never touch Firecrawl, Gemini or QStash, so working with them costs no analysis
quota.

Each list has a `visibility`:

| Value | Who can read it |
|-------|-----------------|
| `public` | Anyone with the link; it also appears on `/lists` to visitors. |
| `unlisted` | Anyone with the link, but it is not on `/lists` for visitors. |
| `private` | Only a request with the management key. Needs `SITESCOUT_LIST_KEY`; without that variable it cannot be used. |

Writes always need the management key **when one is configured**. Reads are open
unless the list is private, which answers `404` so it is not discoverable. With
no `SITESCOUT_LIST_KEY`, management is `open`: the link is the secret. That is
the intended mode for a personal, public-by-link deployment.

All list endpoints accept the key in the header:

```
x-sitescout-list-key: <SITESCOUT_LIST_KEY>
```

Every answer says what the caller is allowed to do:

```json
{ "ok": true, "owner": true, "management": "open", "list": { "id": "…", "name": "…", "siteCount": 12 } }
```

`owner: false` responses omit notes, outreach status, tags, contact routes,
batch links and the batch picker. `management` is `open`, `key` or `disabled`
(the last one means the variable is set but shorter than 24 characters).

| Endpoint | What it does |
|----------|--------------|
| `GET /v1/lists` | Every list the caller may see, with `siteCount`. Optional `?jobId=` adds how many of that batch each list already has. |
| `POST /v1/lists` | `{ "name": "…", "description": "…", "visibility": "public" }` → `201`. |
| `GET /v1/lists/:id` | The list, one summary row per site, and (for the owner) the imported batches. |
| `PATCH /v1/lists/:id` | Rename, describe, change visibility. |
| `DELETE /v1/lists/:id` | Delete the list and every site in it. |
| `GET /v1/lists/:id/batches` | The batches the owner can still add, with how many reports each has in this list. |
| `POST /v1/lists/import` | `{ "jobId": "…", "listIds": ["…"], "offset": 0, "limit": 250 }`: copy a batch (in chunks up to 250) into one or more lists. |
| `POST /v1/lists/reports` | `{ "reports": [ … ], "listIds": ["…"] }`: import up to 25 reports per request (a CLI `report.json`). |
| `GET /v1/lists/:id/sites/:key` | One site: `{ summary, report, history }`. `:key` is the host, e.g. `arngren.net`. |
| `PATCH /v1/lists/:id/sites/:key` | `{ "status": "contacted", "notes": "…", "tags": ["…"] }`. |
| `DELETE /v1/lists/:id/sites/:key` | Remove one site. |
| `POST /v1/lists/:id/sites` | `{ "keys": ["…"] }` (max 40): the full details for several sites, used by the JSON backup. |
| `POST /v1/lists/:id/bulk` | `{ "action": "status", "status": "won", "keys": ["…"] }` or `{ "action": "remove", … }` (max 500). |
| `POST /v1/lists/:id/clear` | Remove every site, keep the list. |
| `POST /v1/lists/:id/restore` | `{ "sites": [ … ], "batches": [ … ] }` (max 15 sites): restore a backup chunk. Existing sites are skipped. |
| `GET /v1/lists/:id/export.csv` | CSV (BOM + CRLF, opens cleanly in Excel), owner only. |

Adding a batch is always explicit. `POST /v1/jobs` only records the new batch in
the picker (`ss:list:jobs`); it never adds anything to a list.

What a merge does, in one paragraph: the newest attempt decides the verdict on
the row, except that a failed re-check (`UNSCORED`) keeps the last good score and
raises `attention: true`; only a scored report can replace the profile, and an
older report never overwrites a newer one; every new run is counted and appears
in the history (deduplicated by batch + index, newest first, 15 kept by default);
a site is identified by the host of its final URL without `www.`, so different
paths or schemes collapse into one row while subdomains stay separate.

Batches stay disposable: once the 30-day TTL removes one, its reports in a list
are untouched. The history keeps a short link to the batch, which answers `404`
after that.

## How a batch runs

In queue mode (`SITESCOUT_JOB_ENGINE=queue`, default), batches of up to 1,000 URLs
run as self-continuing chunks instead of one QStash message per URL:

1. `POST /v1/jobs` checks the per-IP hourly batch limit, normalises/deduplicates up
   to 1,000 URLs, writes `ss:job:<id>` (metadata only), `ss:job:<id>:u` (URLs),
   and `ss:job:<id>:q` (index queue), registers the job in `ss:jobs:active` +
   `ss:list:jobs`, and triggers **one** chunk message to `POST /v1/jobs/run`
   (`{ "mode": "chunk", "jobId": "..." }`).
2. `POST /v1/jobs/run` verifies the QStash signature (`${origin}/v1/jobs/run`),
   acquires the single global worker lease (`ss:worker:lease`, 290 s TTL), runs
   preflight checks against Firecrawl credit usage & Gemini project quotas, and
   processes up to 4 URLs concurrently inside a 240 s chunk budget (`claimNext`
   pops an index atomically, records a 120 s lease in `ss:job:<id>:p`, analyses,
   and saves the full report to `:r` plus a compact summary to `:s`).
3. At the end of each chunk, stale leases in `:p` are reaped, due retries in `:w`
   are promoted, the global lease is released, and at most **one** continuation
   chunk (or single delayed wake <= 7 days) is scheduled in QStash.
4. A 30-minute Upstash QStash schedule (`POST /v1/jobs/watch`) plus a
   60 s-locked lazy kick on `GET /v1/jobs/:id` recover stalled chunks,
   auto-resume expired credit/daily waits, and exit in 1 Redis read (`ss:jobs:active`)
   when idle.

Setting `SITESCOUT_JOB_ENGINE=legacy` restores the v1 one-message-per-URL
dispatch for instant rollback.

### When Firecrawl or Gemini hits limits

Resource exhaustion is never written off as `UNSCORED`:

1. **Firecrawl credits (`402`):** Key usage from `/v2/team/credit-usage` is
   cached 10 minutes per key hash and deduplicated by team (`planCredits +
   billingPeriodStart`). A single `402` retires that key/team until
   `billingPeriodEnd` and switches keys; when all keys/teams are exhausted, the
   URL is requeued cleanly and the batch enters `status: "paused"`
   (`pauseReason: "firecrawl_credits"`) with an auto-resume timestamp if
   `billingPeriodEnd` is known.
2. **Firecrawl burst limits (`429`):** Sends `FirecrawlRateLimitError` → item is
   deferred into `:w` and waiting state resumes cleanly.
3. **Gemini Cloud project budgets (`429` / preflight):** By default each key
   runs as its own project; two or more keys returning `429` within 30 s are
   automatically grouped as `suspected_shared` (and surfaced on `/health` as
   `suggested_gemini_projects` for pinning via `SITESCOUT_GEMINI_PROJECTS`, e.g.
   `"0,0,1,2"`). Per-minute waits pause briefly (`gemini_minute`); daily free-tier
   exhaustion waits until midnight Pacific (`gemini_daily`).
4. **Invalid keys (`401/403`):** Retires only that individual key (`firecrawl_keys`
   or `gemini_keys` pause when none remain alive). Updating keys in Vercel and
   pressing **Resume** clears dead-key caches immediately.

Screenshots are not stored in Redis, so a deferred URL re-runs capture on wake;
Gemini Decisions answers remain cached 72 h by HTML hash.

## Redis layout

| Key | Type | Contents |
|-----|------|----------|
| `ss:job:<id>` | hash | Light metadata only (~1 KB): `createdAt`, `firstUrl`, `total`, `fresh`, `status`, `phase`, `waitReason`, `pauseReason`, `resumeAt`, `nextWakeAt`, `heartbeatAt`, `chunkSeq`, `lastProgressAt`, `completedAt`, `error` |
| `ss:job:<id>:u` | hash | field `"<index>"` → normalized input URL |
| `ss:job:<id>:q` | list | Pending URL indices ready to claim |
| `ss:job:<id>:p` | sorted set | Claimed in-flight indices scored by lease expiry timestamp (120 s) |
| `ss:job:<id>:w` | sorted set | Deferred indices scored by wake-up timestamp |
| `ss:job:<id>:r` | hash | field `"<index>"` → JSON full report |
| `ss:job:<id>:s` | hash | field `"<index>"` → compact summary JSON (status, verdict, scores, contact) |
| `ss:job:<id>:c` | hash | `done` count + per-verdict tally counters |
| `ss:job:<id>:a` | hash | field `"<index>"` → quota deferrals so far |
| `ss:job:<id>:log` | list | Recent job lifecycle/deferral events (trimmed to 200) |
| `ss:job:<id>:kick` | string | `SET NX PX 60s` lazy-kick debounce lock |
| `ss:jobs:active` | sorted set | Active job IDs (scored by `createdAt`) |
| `ss:worker:lease` | string | `SET NX PX 290s` global single-worker chunk lease |
| `ss:fc:credit:<hash>` | hash | Cached Firecrawl `/v2/team/credit-usage` (10 min TTL) |
| `ss:fc:dead:<hash>` | string | Retired Firecrawl key (`invalid` or billing reset timestamp) |
| `ss:fc:cd:<hash>` | string | Per-key Firecrawl `429` cooldown timestamp |
| `ss:quota:proj:<id>:tok\|req\|cd\|day` | zset / string | Project-scoped rolling minute budget, cooldown & daily reset |
| `ss:quota:global:tok\|req\|cd` | zset / string | Global rolling minute budget (`projects * perKey` default) |
| `ss:quota:429s` / `ss:quota:suspect` | zset / hash | 30 s clustered-429 detector and suspected shared groups |
| `ss:quota:keydead:<hash>` | string | Retired invalid Gemini key (`401/403`, never cools siblings) |
| `ss:quota:dims:<id>` | string | Last seen Google `quotaDimensions` diagnostics |
| `ss:cache:<hash>` | string | cached Decisions answers (72 h) |
| `ss:rate:job:<ip-hash>:<hour>` | counter | batches per address per hour |
| `ss:rate:urls:<date>` | counter | URLs analysed today (UTC) |
| `ss:list:registry` | hash | field `<listId>` → list name, description, visibility, timestamps |
| `ss:list:jobs` | hash | recent batches for the “Add a batch” picker (200 kept) |
| `ss:list:<id>:summaries` | hash | field `<host>` → one summary row |
| `ss:list:<id>:reports` | hash | field `<host>` → the latest full report |
| `ss:list:<id>:history` | hash | field `<host>` → JSON array of the last runs |
| `ss:list:<id>:batches` | hash | which batch was imported, and how much of it |
| `ss:list:lock` | string | `SET NX PX 30s`, one import at a time |
| `ss:list:rate:<kind>:<ip-hash>:<hour>` | counter | list reads/imports/writes per address |

List data has no TTL; deleting a list removes its four hashes. The caps below
are what keep it inside the free 250 MB.

`<hash>` / `<id>` store 16-character SHA-256 prefixes or configured project
labels — raw API keys and raw IPs are never written to Redis or `/health`.


## Environment variables

| Variable | Required | Default | Purpose |
|----------|----------|---------|---------|
| `FIRECRAWL_API_KEYS` | yes | — | One or more keys, comma-separated. |
| `GEMINI_API_KEYS` | yes | — | One or more keys, comma-separated. |
| `SITESCOUT_API_TOKEN` | `/v1/analyze` | — | Bearer token clients must send. |
| `SITESCOUT_MAX_URLS` | no | `5` | URLs per `/v1/analyze` request (max 10). |
| `SITESCOUT_CONCURRENCY` | no | `3` | URLs analysed in parallel per request. |
| `SITESCOUT_MODEL` | no | `gemini-decision-1` | Decisions model. |
| `SITESCOUT_IMAGE_RESOLUTION` | no | `high` | Gemini's own image setting (`low`/`medium`/`high`/`ultra_high`). |
| `SITESCOUT_REACH_OUT_THRESHOLD` | no | `0.20` | Verdict threshold (fitted to the owner's ratings). |
| `SITESCOUT_MAYBE_THRESHOLD` | no | `0.10` | Verdict threshold (fitted to the owner's ratings). |
| `SITESCOUT_REQUEST_DEADLINE_MS` | no | `270000` | Internal stop before Vercel's 300 s limit. |
| `SITESCOUT_MAX_IMAGE_BYTES` | no | `18874368` | Safety stop below Google's 20 MB inline limit. |
| `UPSTASH_REDIS_REST_URL` | jobs | — | Upstash Redis REST URL (`KV_REST_API_URL` also works). |
| `UPSTASH_REDIS_REST_TOKEN` | jobs | — | Upstash Redis REST token (`KV_REST_API_TOKEN` also works). |
| `QSTASH_TOKEN` | jobs | — | QStash publish token. |
| `QSTASH_URL` | no | `https://qstash.upstash.io` | Set for a non-default region, e.g. `https://qstash-eu-central-1.upstash.io`. |
| `QSTASH_CURRENT_SIGNING_KEY` | jobs | — | Verifies callbacks. |
| `QSTASH_NEXT_SIGNING_KEY` | jobs | — | Verifies callbacks during a key rotation. |
| `SITESCOUT_PUBLIC_ORIGIN` | no | Vercel URL | Public origin QStash calls back to (custom domain, local tunnel). |
| `SITESCOUT_JOB_ENGINE` | no | `queue` | `queue` (chunked 1,000-URL engine) or `legacy` (per-URL rollback). |
| `SITESCOUT_MAX_JOB_URLS` | no | `1000` | URLs per batch (clamped 1–1000). |
| `SITESCOUT_JOB_TTL_DAYS` | no | `30` | How long a batch stays readable. |
| `SITESCOUT_JOB_CONCURRENCY` | no | `5` | Legacy mode QStash parallelism (max 10). |
| `SITESCOUT_CHUNK_CONCURRENCY` | no | `4` | Concurrent URLs inside one queue chunk (max 8). |
| `SITESCOUT_CHUNK_DEADLINE_MS` | no | `240000` | Chunk worker execution window before handing off cleanly. |
| `SITESCOUT_JOBS_PER_HOUR` | no | `8` | Batches per address per hour. |
| `SITESCOUT_DAILY_URL_BUDGET` | no | `0` | Daily global URL ceiling (`0` = unlimited while still counting today's usage). |
| `SITESCOUT_GEMINI_PROJECTS` | no | auto | Comma-separated project index per `GEMINI_API_KEYS` entry (e.g. `0,0,1,2`). Unset = each key its own project with 30 s clustered-429 shared detection. |
| `SITESCOUT_GEMINI_TOKENS_PER_MINUTE` | no | `projects * 45000` | Input tokens per minute across all Gemini projects together. |
| `SITESCOUT_GEMINI_REQUESTS_PER_MINUTE` | no | `projects * 180` | Requests per minute across all Gemini projects together. |
| `SITESCOUT_GEMINI_TOKENS_PER_KEY` | no | `45000` | Input tokens per minute for one Gemini project. |
| `SITESCOUT_GEMINI_REQUESTS_PER_KEY` | no | `180` | Requests per minute for one Gemini project. |
| `SITESCOUT_MAX_KEY_ATTEMPTS` | no | `3` | How many different Gemini keys one call may try (max 14). |
| `SITESCOUT_QUOTA_RETRY_BASE_MS` | no | `120000` | First delay before a quota-blocked URL is retried; doubles per attempt. |
| `SITESCOUT_QUOTA_MAX_ATTEMPTS` | no | `5` | Quota deferrals before a URL is reported as unscored (daily limits: 2). |
| `SITESCOUT_JOBS_INLINE` | no | off | Development only: run the batch inside the request, no QStash. |
| `SITESCOUT_LIST_KEY` | no | — | Management key for list changes. Empty = open (link is the secret); under 24 characters = management disabled. |
| `SITESCOUT_LISTS_MAX` | no | `20` | Maximum number of lists. |
| `SITESCOUT_LIST_MAX_SITES` | no | `2000` | Maximum sites in one list. |
| `SITESCOUT_LISTS_MAX_SITES` | no | `5000` | Maximum site entries across every list. |
| `SITESCOUT_LIST_HISTORY_RUNS` | no | `15` | Runs kept per site (the total is still counted). |
| `SITESCOUT_LIST_READS_PER_HOUR` | no | `600` | List reads per address per hour. |
| `SITESCOUT_LIST_IMPORTS_PER_HOUR` | no | `60` | List imports per address per hour. |
| `SITESCOUT_LIST_WRITES_PER_HOUR` | no | `300` | List edits per address per hour. |

Leave the Gemini per-project budgets alone unless your Google plan is bigger than
the free tier (45,000 TPM / 180 RPM per Cloud project). Set
`SITESCOUT_GEMINI_PROJECTS` (or copy `suggested_gemini_projects` from `/health`)
whenever two keys belong to the same Cloud project.

The frames themselves are **never** cropped, resized or recompressed. The size
in the report describes the first frame (the first screen) from Firecrawl.

## Local development

```powershell
npm install
vercel login
vercel link          # create/link the project
vercel env pull .env.local
vercel dev           # http://localhost:3000
```

Serve the page with the API for a real end-to-end test:

```powershell
$env:SITESCOUT_JOBS_INLINE = "1"     # analyse inside the request, no public callback
vercel dev
```

`SITESCOUT_JOBS_INLINE=1` skips QStash entirely, so no public URL is needed and
the POST returns when the whole batch is done. Keep test batches to one or two
URLs: the request still has Vercel's time budget.

The page itself is static (`web/index.html`, `web/styles.css`, `web/app.js`);
`vercel.json` maps `/`, `/j/:id`, `/lists` and `/l/:id` to it. Lists work
locally without QStash, because they never queue analysis.

If `vercel dev` answers `Missing Upstash Redis configuration` while `.env.local`
does exist, the CLI is not loading that file: set the variables in the shell
before starting it, or run `vercel env pull .env.local` and start again.

Call the token endpoint:

```powershell
curl.exe -X POST http://localhost:3000/v1/analyze `
  -H "Authorization: Bearer $env:SITESCOUT_API_TOKEN" `
  -H "Content-Type: application/json" `
  -d '{"urls":["arngren.net"]}'
```

## Deploy

1. Create a free account at <https://vercel.com>.
2. `npm i -g vercel`, then in the repo root: `vercel login` and `vercel link`.
3. Create the two Upstash resources on their free plan and copy the credentials
   into **Project → Settings → Environment Variables** for **Production** and
   **Preview**:
   - Redis: `UPSTASH_REDIS_REST_URL`, `UPSTASH_REDIS_REST_TOKEN`
   - QStash: `QSTASH_TOKEN`, `QSTASH_CURRENT_SIGNING_KEY`,
     `QSTASH_NEXT_SIGNING_KEY`, and `QSTASH_URL` if the region is not the
     default.
4. Add `FIRECRAWL_API_KEYS`, `GEMINI_API_KEYS` and `SITESCOUT_API_TOKEN` the same
   way. Lists work without further setup; add `SITESCOUT_LIST_KEY` only if you
   want changes protected and private lists available.
5. `vercel --prod`.
6. Optional but recommended: in the Upstash QStash dashboard, create one
   30-minute schedule (`*/30 * * * *`) calling `POST https://<origin>/v1/jobs/watch`
   for stale recovery and automatic credit/midnight resumes.

No Vercel cron job is needed: QStash triggers both chunk continuations and the
watchdog schedule, so Hobby's once-a-day cron limit does not matter.

## Limits and quotas

- Vercel Hobby: 300 s per request, 512 MB–2 GB memory, 1 M invocations/month.
- The internal budget stops at 270 s (configurable, clamped to 280 s) and aborts
  in-flight work, so a slow batch always answers with JSON inside Vercel's 300 s
  limit instead of being killed with an HTML 504.
- QStash free plan: 1,000 messages/day, 10 parallel deliveries, 15 min per
  delivery. In chunk queue mode, one chunk processes multiple URLs in parallel,
  so a 1,000-URL batch typically needs only a handful of QStash messages.
- Upstash Redis free plan: 250 MB, 500K commands/month, persistence on.
- `SITESCOUT_DAILY_URL_BUDGET=0` leaves daily URLs unrestricted by default while
  `SITESCOUT_JOBS_PER_HOUR=8` limits single-IP burst creation.
- Screenshots are never cached: they are far too large for Redis (250 MB total)
  and for the Runtime Cache (2 MB per item). Gemini answers **are** cached in
  Redis for 72 h, keyed by the page's HTML content, so re-running an unchanged
  page spends Firecrawl credits but no Gemini quota.
- Each URL costs 1 Firecrawl credit and 3 Gemini calls (design, verdict, page —
  deliberately separate calls, never merged).
- Hobby is for non-commercial use. Ads, paid access, or client lead-generation
  would require Vercel Pro; Cloudflare Workers Paid is the cheaper paid fallback.
