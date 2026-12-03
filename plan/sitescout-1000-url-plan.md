# SiteScout — 1,000-URL long-running jobs

Implementation plan. Written 29 November 2026. No code has been changed.

## 1. Overview

SiteScout today analyses at most **50 URLs per batch**, sends **one QStash message per URL**, and returns **every report on every progress poll**. That is fine for 50; it breaks at 1,000 in four places: QStash's 1,000 messages/day, the 4.5 MB response limit, the 300 s Vercel function limit, and a UI that renders one card per report.

This plan turns the batch into a **durable queue in Redis** processed in **~4-minute chunks** on Vercel. QStash becomes the alarm clock that starts the next chunk — not the queue itself. A chunk worker analyses several URLs in parallel, saves each report exactly once, and re-arms the next chunk. A watchdog re-kicks a job if a chunk dies. Firecrawl credits and Gemini project quotas are checked before work is claimed, and the job pauses or waits with a visible reason instead of writing hundreds of `UNSCORED` reports.

The Python CLI, the report field names, the three viewport-sized frames, and the three separate Gemini Decisions calls stay untouched.

## 2. Decisions locked

| Decision | Choice |
|---|---|
| Maximum batch | **1,000 URLs** (`SITESCOUT_MAX_JOB_URLS`, clamped 1–1,000) |
| Public or owner-only | **Public, no restriction.** Personal use; the link is not shared. Keep the existing per-IP batch counter; set the daily URL budget to 0 (unlimited). No bulk key. |
| Hosting | **Vercel Hobby + Upstash Redis + QStash.** No Appwrite migration. |
| Worker shape | One chunk at a time (global lease), **4 concurrent analyses** inside the chunk (configurable 1–8). |
| QStash usage | **One message per chunk or wake**, never per URL. Watchdog every 30 minutes. |
| Queue state | Redis: list of ready indices, sorted set of waiting indices, leases, counters. |
| Firecrawl | 1 credit per URL. Preflight `GET /v2/team/credit-usage`; retire exhausted keys until `billingPeriodEnd`; pause the job when every key is exhausted. |
| Gemini | Quota is **per Cloud project**. Default: each key is its own project. If several keys hit `429` within a short window, the worker treats them as a suspected shared project and tightens their shared budget; `/health` suggests the optional `SITESCOUT_GEMINI_PROJECTS` override. Daily reset at midnight Pacific. |
| Progress | Light `GET /v1/jobs/:id` (no results), paginated `GET /v1/jobs/:id/results`, full report on demand. |
| Download | Gzipped JSON array, read in chunks of 200 reports. |
| Lists import | Chunked, 200 reports per request, page-driven. |
| Compatibility | Feature flag `SITESCOUT_JOB_ENGINE=legacy\|queue`; old jobs readable; CLI untouched. |

## 3. Architecture

```
POST /v1/jobs
  ├─ validate + dedupe up to 1,000 URLs
  ├─ write meta, urls, queue, counters, active zset (one pipeline/Lua)
  └─ publish ONE QStash message to /v1/jobs/run

POST /v1/jobs/run  (QStash-signed)
  ├─ acquire global chunk lease (SET NX PX 290s)
  ├─ loop until now + 240s:
  │    ├─ pick oldest active job with a ready item
  │    ├─ claim item (Lua: LPOP queue + ZADD lease)
  │    ├─ analyzeUrl (deadline ~90s)
  │    ├─ save report + summary + counters (one Lua)
  │    ├─ on quota/rate limit: ZADD waiting with due time (no QStash message)
  │    └─ on fatal resource error: pause job, release claim
  ├─ reaper: move expired leases back to the queue
  ├─ if ready work: publish ONE next-chunk message
  ├─ else if waiting: publish ONE delayed wake at the earliest due time
  └─ release lease

POST /v1/jobs/watch  (QStash schedule, every 30 min)
  ├─ re-kick jobs whose heartbeat is stale
  ├─ requeue expired item leases
  ├─ auto-resume paused jobs whose resumeAt has passed
  └─ drop finished jobs from the active set

GET /v1/jobs/:id           → meta + counters only
GET /v1/jobs/:id/results   → 50 summaries per page
GET /v1/jobs/:id/results/:index → one full report
GET /v1/jobs/:id/report.json    → gzipped array, 200 at a time
```

### 3.1 Redis data model

| Key | Type | Contents |
|---|---|---|
| `ss:job:<id>` | hash | `createdAt`, `total`, `fresh`, `status`, `phase`, `firstUrl`, `startedAt`, `completedAt`, `lastProgressAt`, `heartbeatAt`, `nextWakeAt`, `pauseReason`, `pausedAt`, `resumeAt`, `chunkSeq`, `error`, `version` |
| `ss:job:<id>:u` | hash | `index` → URL (read one at a time) |
| `ss:job:<id>:q` | list | ready indices |
| `ss:job:<id>:p` | zset | `index` → lease expiry (in-flight) |
| `ss:job:<id>:w` | zset | `index` → due timestamp (waiting for quota/rate limit) |
| `ss:job:<id>:r` | hash | `index` → full report JSON |
| `ss:job:<id>:s` | hash | `index` → compact summary JSON (table row) |
| `ss:job:<id>:c` | hash | `done`, `failed`, and one counter per verdict |
| `ss:job:<id>:a` | hash | `index` → deferral attempts |
| `ss:job:<id>:log` | list | last 200 events, `LTRIM` after each write |
| `ss:jobs:active` | zset | `jobId` → createdAt (scheduler work list) |
| `ss:worker:lease` | string | global chunk lease, `SET NX PX 290000` |
| `ss:fc:credit:<hash>` | hash | `remaining`, `plan`, `periodStart`, `periodEnd`, `teamKey`, `checkedAt` |
| `ss:fc:dead:<hash>` | string | exhausted-until timestamp |
| `ss:quota:proj:<n>:tok` | zset | project token reservations in the rolling minute |
| `ss:quota:proj:<n>:req` | zset | project request reservations |
| `ss:quota:proj:<n>:cd` | string | project cooldown end |
| `ss:quota:proj:<n>:day` | string | daily-limit reset timestamp |

Every `ss:job:*` key gets the same 30-day TTL and is refreshed on write. `ss:jobs:active` has no TTL; the watchdog removes finished jobs.

### 3.2 Job states

```
queued → running → completed
   │        │
   │        ├→ waiting  (Gemini minute/day, Firecrawl 429)
   │        │     └→ running (automatic wake)
   │        ├→ paused   (all Firecrawl credits, all keys invalid, user)
   │        │     └→ running (resume or auto-resume at resumeAt)
   │        └→ cancelled (user)
   └→ failed (no usable keys / unrecoverable config)
```

`waiting` is automatic and needs no action. `paused` is visible and carries `pauseReason`; it resumes automatically only when `resumeAt` is set (for example the Firecrawl billing-period end). `failed` is reserved for a configuration problem that no amount of waiting fixes.

### 3.3 Throughput and budget

Per 1,000 URLs:

| Resource | Estimate | Free allowance |
|---|---|---|
| QStash chunk messages | 25–40 (25–40 URLs per chunk) | 1,000/day |
| QStash watchdog | 48/day | included above |
| QStash delayed wakes | 1 per wait period | included above |
| Vercel invocations | ~40 | 1,000,000/month |
| Vercel CPU | ~0.5–1 CPU-hour | 4 CPU-hours/month |
| Redis commands | ~6–12 per URL → 6,000–12,000 | 500,000/month |
| Redis memory | ~5 MB reports + ~0.3 MB summaries | 250 MB |
| Firecrawl credits | 1,000 | 1,000 per key/month |
| Gemini calls | 3,000 | 200 req/min per project |
| Gemini tokens | ~8–10M input | 50k/min per project |

With 3 Firecrawl keys and 3 Gemini projects, 1,000 URLs is roughly **35–60 minutes**. With one Gemini project it is roughly **3 hours** and may pause at midnight Pacific.

## 4. Task list

### Phase 0 — Prerequisites (user actions, no code)

#### Task 0.1 — Rotate and install the Firecrawl key

**Description:** The Firecrawl key pasted into the chat must be treated as exposed. Create a replacement in the Firecrawl dashboard, then add it to the environment. Keys never go into a Git-tracked file.

**Steps for the owner:**
1. Open the Firecrawl dashboard → API Keys → create a new key.
2. Open `.env.local` in the project root. Find `FIRECRAWL_API_KEYS=` and append `,<new-key>` (comma-separated, no spaces).
3. Vercel dashboard → the SiteScout project → Settings → Environment Variables → `FIRECRAWL_API_KEYS` → add the new key to the comma-separated list for **Production** and **Preview**.
4. Redeploy, or run `vercel --prod`.
5. Open `/health` and confirm the Firecrawl key count increased.

**Acceptance criteria:**
- [ ] The old key is revoked in Firecrawl.
- [ ] `.env.local` and Vercel both contain the new key.
- [ ] `git status` shows no secret file.
- [ ] `/health` shows one more Firecrawl key.

**Dependencies:** None.

**Files likely touched:** None (environment only).

**Estimated scope:** XS.

#### Task 0.2 — Gemini project map (optional, no action required)

**Description:** The default is "each key is its own project". No configuration is needed. If several keys hit `429` within a short window, the worker treats them as a suspected shared project and tightens their shared budget; `/health` suggests the optional `SITESCOUT_GEMINI_PROJECTS` override.

**Acceptance criteria:**
- [ ] No action required for the default.
- [ ] If the grouping is later known, it can be set as `0,0,1,2` in `GEMINI_API_KEYS` order.

**Dependencies:** None.

**Files likely touched:** None (decision only).

**Estimated scope:** XS.

### Phase 1 — Read path and limits (works with the current worker)

#### Task 1.1 — Configuration and public limits endpoint

**Description:** Raise the job cap to 1,000 and expose the limits to the page. Add `GET /v1/config` with `maxUrls`, `dailyUrlBudget`, `maxImageBytes`, and the model name. Set the daily URL budget default to 0 (unlimited) so a 1,000-URL job is never blocked by the old 500 cap. Keep `/v1/analyze` at 5 URLs.

**Acceptance criteria:**
- [ ] `SITESCOUT_MAX_JOB_URLS` accepts 1–1,000; values above 1,000 clamp to 1,000.
- [ ] `POST /v1/jobs` accepts 1,000 URLs and rejects 1,001 with a clear message.
- [ ] `SITESCOUT_DAILY_URL_BUDGET=0` (default) disables the daily cap.
- [ ] `/v1/config` returns no secrets.
- [ ] The page reads the limit instead of hardcoding 50.

**Verification:**
- [ ] `npx tsc --noEmit`
- [ ] `npm test`
- [ ] `curl.exe -s http://localhost:3000/v1/config`

**Dependencies:** None.

**Files likely touched:**
- `api/_lib/jobs.ts`
- `api/index.ts`
- `vercel.json`
- `web/app.js`
- `test/jobs.redis.test.ts`

**Estimated scope:** M.

#### Task 1.2 — Split job storage: URLs, summaries, counters

**Description:** Stop storing the URL array inside the meta hash and stop deriving progress from a full results scan. Add `:u` (URLs), `:s` (compact summaries), and `:c` (counters). `createJob` writes them in one pipeline. `saveReport` writes report, summary, counters and progress in one Lua/pipeline. Old jobs with `urls` in meta are migrated lazily on first read.

**Acceptance criteria:**
- [ ] `readMeta` performs one `HGETALL` on the meta hash and does not parse a URL array.
- [ ] `createJob` writes meta, `:u`, `:q`, `:c` and `ss:jobs:active`.
- [ ] `saveReport` updates `:r`, `:s`, `:c`, `lastProgressAt` and clears `:w`/`:a` in one round trip.
- [ ] A 50-URL job created before the change is still readable.
- [ ] Counters match the stored reports after a re-run.

**Verification:**
- [ ] `npm test`
- [ ] `test/jobs.redis.test.ts` with a unique namespace
- [ ] Manual: create a 3-URL job, inspect keys with `redis-cli`/Upstash console

**Dependencies:** Task 1.1.

**Files likely touched:**
- `api/_lib/jobs.ts`
- `api/_lib/jobrunner.ts`
- `test/jobs.redis.test.ts`
- `test/jobs.model.test.ts` (new)

**Estimated scope:** M.

#### Task 1.3 — Light progress and paginated results

**Description:** `GET /v1/jobs/:id` returns only meta and counters. Add `GET /v1/jobs/:id/results?offset&limit&verdict` (compact summaries) and `GET /v1/jobs/:id/results/:index` (one full report). Keep the old `results` field out of the progress response.

**Acceptance criteria:**
- [ ] Progress response is under 10 KB for a 1,000-URL job.
- [ ] Results endpoint returns at most 100 summaries per page, default 50.
- [ ] `verdict` filters server-side.
- [ ] Invalid `index` returns 404.
- [ ] `totals` comes from `:c`, not from parsing reports.

**Verification:**
- [ ] Unit test with 1,000 synthetic summaries
- [ ] `curl.exe` checks for `offset`, `limit`, `next_offset`
- [ ] Response-size assertion in the test

**Dependencies:** Task 1.2.

**Files likely touched:**
- `api/index.ts`
- `api/_lib/jobs.ts`
- `vercel.json`
- `test/jobs.read.test.ts` (new)

**Estimated scope:** M.

#### Task 1.4 — Gzipped, chunked report download

**Description:** Replace `readJob` + `JSON.stringify(view.results)` in `report.json` with `HMGET` in batches of 200 and a gzipped response. Add optional `?offset&limit`. The output stays a plain JSON array with the same field names as the CLI.

**Acceptance criteria:**
- [ ] 1,000 synthetic reports download successfully.
- [ ] Gzipped body is under 4.5 MB.
- [ ] Memory stays bounded (no full `HGETALL`).
- [ ] The parsed array has 1,000 entries in index order.
- [ ] `Content-Disposition` still names the file `sitescout-<id>.json`.

**Verification:**
- [ ] Size and parse test in `test/report.download.test.ts` (new)
- [ ] `curl.exe --compressed` on a local job
- [ ] `npx tsc --noEmit`

**Dependencies:** Task 1.2.

**Files likely touched:**
- `api/index.ts`
- `api/_lib/jobs.ts`
- `test/report.download.test.ts` (new)

**Estimated scope:** S.

#### Task 1.5 — UI: limits, light polling, paginated results

**Description:** Read `/v1/config`; allow pasting or dropping a `.txt`/`.csv`; count unique domains; show a credit estimate and a confirmation above 50 URLs. Poll the light progress endpoint every 10 s (pause when the tab is hidden). Render a summary table, 50 rows per page, with verdict filter and search. Open one full report at a time.

**Acceptance criteria:**
- [ ] 1,000 URLs can be pasted without freezing the page.
- [ ] The progress poll payload is under 10 KB.
- [ ] The table renders 50 rows and pages correctly.
- [ ] The verdict filter and search work on the loaded summaries.
- [ ] Clicking a row loads one full report.
- [ ] The page says "safe to close" while the job runs.
- [ ] `node --check web/app.js` passes.

**Verification:**
- [ ] Manual browser test with a 1,000-row fixture
- [ ] `node --check web/app.js`
- [ ] Mobile viewport check

**Dependencies:** Tasks 1.1, 1.3.

**Files likely touched:**
- `web/app.js`
- `web/index.html`
- `web/styles.css`

**Estimated scope:** L (split into two commits: input/progress, then results table).

#### Task 1.6 — Chunked list import

**Description:** `POST /v1/lists/import` accepts `offset` and `limit` (default 200, max 250), reads reports with `HMGET`, and returns `nextOffset`. The page loops until done. The import lock is held per chunk, not for the whole batch.

**Acceptance criteria:**
- [ ] 1,000 reports import in 5 calls.
- [ ] No `HGETALL` of the results hash.
- [ ] Each call finishes well under 30 s.
- [ ] Re-running from the same offset is idempotent.
- [ ] The lock is released after each chunk.

**Verification:**
- [ ] `test/lists.redis.test.ts` with 1,000 synthetic reports
- [ ] Manual import from a 1,000-URL job
- [ ] `npx tsc --noEmit`

**Dependencies:** Task 1.2.

**Files likely touched:**
- `api/index.ts`
- `api/_lib/lists.ts`
- `web/app.js`
- `test/lists.redis.test.ts`

**Estimated scope:** M.

#### Checkpoint 1 — after Tasks 1.1–1.6

- [ ] `npm test` passes.
- [ ] `npx tsc --noEmit` passes.
- [ ] A 50-URL job behaves exactly as before.
- [ ] A 1,000-row synthetic job is readable, paginated and downloadable.
- [ ] No response exceeds 4.5 MB.
- [ ] Review with the owner before enabling 1,000-URL jobs in production.

### Phase 2 — Queue engine and chunk worker

#### Task 2.1 — Queue module and data model

**Description:** Add `api/_lib/jobqueue.ts` with the keys, statuses, atomic claim, idempotent save, lease reaper, counters and active-set helpers. Add `SITESCOUT_JOB_ENGINE=legacy|queue`; default `legacy` until the phase is complete.

**Acceptance criteria:**
- [ ] `createQueuedJob` writes meta, `:u`, `:q`, `:c`, `ss:jobs:active` in one pipeline.
- [ ] `claimNext` is a single Lua script (LPOP + ZADD lease) and never returns the same index twice.
- [ ] `saveResult` is idempotent: a second save of the same index does not increment counters.
- [ ] `reapExpired` moves expired leases back to `:q` exactly once.
- [ ] `legacy` mode still sends one QStash message per URL.

**Verification:**
- [ ] `test/jobqueue.model.test.ts` (new, fake Redis/clock)
- [ ] `test/jobqueue.redis.test.ts` (new, unique namespace)
- [ ] `npm test`

**Dependencies:** Task 1.2.

**Files likely touched:**
- `api/_lib/jobqueue.ts` (new)
- `api/_lib/jobs.ts`
- `api/_lib/env.ts`
- `test/jobqueue.model.test.ts` (new)
- `test/jobqueue.redis.test.ts` (new)

**Estimated scope:** L (split into model, then Redis).

#### Task 2.2 — Chunk worker

**Description:** Replace the one-URL handler with `runChunk(jobId?)`: acquire the global lease, process ready items with 4 concurrent analyses until the 240 s deadline, save each result, and publish one next-chunk message. Keep the old handler behind `SITESCOUT_JOB_ENGINE=legacy`.

**Acceptance criteria:**
- [ ] A 100-URL mock job completes in ~4 chunks.
- [ ] Exactly one QStash message is published per chunk.
- [ ] No item starts with less than 60 s left in the chunk.
- [ ] A second concurrent delivery returns 200 without doing work.
- [ ] A killed chunk leaves no duplicate report.
- [ ] `POST /v1/jobs` publishes one message, not one per URL, in `queue` mode.

**Verification:**
- [ ] `test/jobqueue.soak.test.ts` (new) with a mocked `analyzeUrl`
- [ ] Assert message count < 15 for 200 URLs
- [ ] Assert every index has exactly one report

**Dependencies:** Task 2.1.

**Files likely touched:**
- `api/_lib/jobrunner.ts`
- `api/_lib/jobqueue.ts`
- `api/index.ts`
- `api/_lib/env.ts`
- `test/jobqueue.soak.test.ts` (new)

**Estimated scope:** L (split into worker loop, then self-chaining).

#### Task 2.3 — Watchdog, reaper and lazy resume

**Description:** Add `POST /v1/jobs/watch`, signed like the worker callback, intended for a QStash schedule every 30 minutes. It re-kicks stale jobs, requeues expired item leases, auto-resumes paused jobs whose `resumeAt` has passed, and drops finished jobs from the active set. Add a lazy kick on `GET /v1/jobs/:id` guarded by a 60 s Redis lock.

**Acceptance criteria:**
- [ ] Killing a chunk mid-run leads to a resumed chunk within 30 minutes.
- [ ] An expired item lease returns to the queue and is processed once.
- [ ] A completed job is removed from `ss:jobs:active`.
- [ ] The lazy kick publishes at most one message per minute per job.
- [ ] The watchdog does nothing when there is no work.

**Verification:**
- [ ] Integration test with a fake clock
- [ ] Manual: kill a local worker, watch the job resume
- [ ] QStash schedule created and verified in the dashboard

**Dependencies:** Task 2.2.

**Files likely touched:**
- `api/index.ts`
- `api/_lib/jobqueue.ts`
- `vercel.json`
- `api/README.md`

**Estimated scope:** M.

#### Task 2.4 — Pause, resume and cancel

**Description:** Add `POST /v1/jobs/:id/pause`, `/resume`, `/cancel`. Pause stops new claims but lets in-flight analyses finish. Resume clears the pause and publishes a chunk. Cancel clears the queue and keeps finished reports until the TTL.

**Acceptance criteria:**
- [ ] Pause takes effect within one chunk.
- [ ] In-flight reports are still saved after pause.
- [ ] Resume continues from the remaining queue, not from zero.
- [ ] Cancel leaves finished reports readable and stops all work.
- [ ] The UI shows the state and the reason.

**Verification:**
- [ ] Unit tests for each transition
- [ ] Manual pause/resume on a 100-URL mock job
- [ ] `node --check web/app.js`

**Dependencies:** Task 2.3.

**Files likely touched:**
- `api/index.ts`
- `api/_lib/jobqueue.ts`
- `web/app.js`
- `web/index.html`
- `test/jobqueue.model.test.ts`

**Estimated scope:** M.

#### Checkpoint 2 — after Tasks 2.1–2.4

- [ ] A 200-URL mock job completes with random failures and quota deferrals.
- [ ] Every index has exactly one report; no item is lost.
- [ ] QStash messages < 15 for 200 URLs.
- [ ] Pause/resume/cancel work end to end.
- [ ] `npm test` and `npx tsc --noEmit` pass.
- [ ] Review with the owner before switching production to `queue`.

### Phase 3 — Firecrawl credits and Gemini projects

#### Task 3.1 — Firecrawl credit client and persistent key state

**Description:** Add `api/_lib/credits.ts` for `GET https://api.firecrawl.dev/v2/team/credit-usage`. Cache per key for 10 minutes. Group keys that return the same `planCredits` + `billingPeriodStart` (same team). On `402`, mark the key dead until `billingPeriodEnd`; on `429`, cool it for `Retry-After`; on `401/403`, retire it. Skip dead keys before claiming work. Preflight at job creation and at chunk start.

**Acceptance criteria:**
- [ ] A `402` on one key switches to the next key without failing the URL.
- [ ] When every key is exhausted, the job becomes `paused` with `pauseReason=firecrawl_credits` and `resumeAt` = earliest period end.
- [ ] A `429` defers the item; it does not become `UNSCORED`.
- [ ] Keys from the same team are counted once in the effective-credit total.
- [ ] Job creation warns when remaining credits are below the URL count.
- [ ] No key value is written to Redis or logs.

**Verification:**
- [ ] `test/firecrawl.credits.test.ts` (new) with mocked fetch
- [ ] `test/jobqueue.soak.test.ts` with random 402/429
- [ ] Manual: one key at zero, confirm pause and resume

**Dependencies:** Task 2.2.

**Files likely touched:**
- `api/_lib/credits.ts` (new)
- `api/_lib/firecrawl.ts`
- `api/_lib/keys.ts`
- `api/_lib/jobqueue.ts`
- `api/index.ts`
- `test/firecrawl.credits.test.ts` (new)

**Estimated scope:** L (split into client, then worker integration).

#### Task 3.2 — Gemini project grouping and persistent quota

**Description:** Default each key to its own project. Record every `429` timestamp per key in Redis; when two or more keys hit `429` within 30 seconds, treat them as a suspected shared project and enforce a shared budget for that group from then on. Parse `quotaDimensions` when present (model/location) for diagnostics, but do not depend on a project id. `SITESCOUT_GEMINI_PROJECTS` remains an optional override. Change `QuotaGuard` to reserve against a **project** scope and the global budget in one Lua script. On a `429`, cool the whole project, not just one key. On a daily limit, cool the project until midnight Pacific. If every project is cooling, set the job to `waiting` with `nextWakeAt`, not `failed`.

**Acceptance criteria:**
- [ ] With no configuration, each key starts as its own project.
- [ ] Two keys that hit `429` within 30 seconds are treated as a suspected shared project, and `/health` shows the group and suggests the override.
- [ ] Two keys mapped to the same project share one budget.
- [ ] Two projects get twice the per-project budget.
- [ ] A daily `429` waits until midnight Pacific and then resumes.
- [ ] A minute `429` cools the project and retries with backoff.
- [ ] An invalid key is retired without cooling the project.
- [ ] `SITESCOUT_GEMINI_TOKENS_PER_MINUTE` defaults to `projects × 45,000`.
- [ ] Quota reservations use one Lua call per request instead of two.

**Verification:**
- [ ] `test/gemini.projects.test.ts` (new) with a fake clock
- [ ] `test/quota.redis.test.ts` updated
- [ ] Manual `/health` shows one row per project, not per key

**Dependencies:** Task 2.2.

**Files likely touched:**
- `api/_lib/env.ts`
- `api/_lib/quota.ts`
- `api/_lib/decisions.ts`
- `api/_lib/runtime.ts`
- `api/_lib/jobqueue.ts`
- `test/gemini.projects.test.ts` (new)
- `test/quota.redis.test.ts`

**Estimated scope:** L (split into mapping/budgets, then Lua optimisation).

#### Task 3.3 — Resource-aware pause, waiting and auto-resume

**Description:** Wire the resource states into the job state machine. Pause reasons: `firecrawl_credits`, `firecrawl_keys`, `gemini_keys`, `user`. Waiting reasons: `gemini_daily`, `gemini_minute`, `firecrawl_rate`. Store `pauseReason`, `resumeAt`, `nextWakeAt`; the watchdog auto-resumes when `resumeAt` passes.

**Acceptance criteria:**
- [ ] Every pause and wait has a human-readable reason in `GET /v1/jobs/:id`.
- [ ] The UI shows a banner with the reason and the next action.
- [ ] A paused job resumes automatically at `resumeAt` or manually.
- [ ] No report is written just because a resource is unavailable.
- [ ] A completed job never gets stuck in `waiting`.

**Verification:**
- [ ] Integration test for each reason
- [ ] Manual run with an exhausted Firecrawl key
- [ ] Manual run with a Gemini daily limit (mocked)

**Dependencies:** Tasks 3.1, 3.2.

**Files likely touched:**
- `api/_lib/jobqueue.ts`
- `api/_lib/jobrunner.ts`
- `api/index.ts`
- `web/app.js`
- `test/jobqueue.model.test.ts`

**Estimated scope:** M.

#### Checkpoint 3 — after Tasks 3.1–3.3

- [ ] A 200-URL soak with random `402`, `429`, `500` completes or pauses cleanly.
- [ ] No `UNSCORED` report is written for a resource problem.
- [ ] Firecrawl credit pause and Gemini daily wait are visible in the UI.
- [ ] `/health` shows credits and project budgets without secrets.
- [ ] Review with the owner before the first real 1,000-URL run.

### Phase 4 — Operations, UI and documentation

#### Task 4.1 — Health and operations view

**Description:** Extend `/health` with active/running/waiting/paused job counts, queue depth, worker lease age, Firecrawl credits per key/team, Gemini budgets per project, and today's URL usage. Keep it secret-free.

**Acceptance criteria:**
- [ ] Response stays under 50 KB.
- [ ] No raw keys, only hashes.
- [ ] It answers when Redis is reachable and degrades gracefully when it is not.
- [ ] The owner can see why a job is paused without opening Redis.

**Verification:**
- [ ] Unit test with a mocked store
- [ ] Manual check in production

**Dependencies:** Tasks 3.1, 3.2.

**Files likely touched:**
- `api/index.ts`
- `api/_lib/jobqueue.ts`
- `api/_lib/credits.ts`

**Estimated scope:** M.

#### Task 4.2 — Documentation

**Description:** Update `api/README.md`, `AGENTS.md`, and the page copy. Replace the 50-URL and one-message-per-URL descriptions with the queue model, the 1,000 limit, the QStash schedule, the credit pause, the Gemini project map, and the new Redis layout.

**Acceptance criteria:**
- [ ] No stale "50 URLs" or "one QStash message per URL" text.
- [ ] Every new env var is documented.
- [ ] The QStash watchdog schedule is documented with exact steps.
- [ ] The Redis layout table matches the code.
- [ ] The CLI section is unchanged.

**Verification:**
- [ ] Review against the code
- [ ] `grep -n "50" api/README.md web/index.html AGENTS.md` leaves only intentional references

**Dependencies:** Tasks 1–3.

**Files likely touched:**
- `api/README.md`
- `AGENTS.md`
- `web/index.html`

**Estimated scope:** S.

#### Task 4.3 — 1,000-URL UI polish

**Description:** Show the credit estimate as information (no confirmation gate), add a "load all summaries" action for search, download progress, recent-batch status, and a pause/wait banner. Keep the page usable on a phone.

**Acceptance criteria:**
- [ ] A 1,000-URL paste shows the estimated credits and time; submitting is not blocked.
- [ ] Search works across all summaries after "load all".
- [ ] The download button shows progress and the final size.
- [ ] Recent batches show progress, not just an ID.
- [ ] The page does not freeze with 1,000 summaries.
- [ ] Keyboard and screen-reader labels are present.

**Verification:**
- [ ] Manual browser test with 1,000 rows
- [ ] `node --check web/app.js`
- [ ] Mobile viewport check

**Dependencies:** Tasks 1.5, 3.3.

**Files likely touched:**
- `web/app.js`
- `web/index.html`
- `web/styles.css`

**Estimated scope:** M.

#### Checkpoint 4 — after Tasks 4.1–4.3

- [ ] `/health` gives a complete operational picture.
- [ ] Docs match the code.
- [ ] The 1,000-URL UI is usable on desktop and phone.
- [ ] Review with the owner before the production canary.

### Phase 5 — Canary and rollout

#### Task 5.1 — 100-URL production canary

**Description:** Deploy with `SITESCOUT_JOB_ENGINE=queue` and run 100 real URLs. Measure QStash messages, Redis commands (approximate from logs/tests), wall time, Firecrawl credits and Gemini project usage.

**Acceptance criteria:**
- [ ] 100 reports, exactly once.
- [ ] Fewer than 10 QStash messages.
- [ ] No unexpected `UNSCORED` reports.
- [ ] The page stays responsive.
- [ ] `/health` matches the run.

**Verification:**
- [ ] Production run
- [ ] `/health` before/after
- [ ] Report download and list import

**Dependencies:** Checkpoint 4.

**Files likely touched:** None (deployment/config).

**Estimated scope:** S.

#### Task 5.2 — 1,000-URL production run

**Description:** Run a full 1,000-URL batch. Verify progress, pause/resume, download, list import, and the watchdog. If Firecrawl credits run out mid-run, confirm the pause and the auto-resume after the period end (or manual resume).

**Acceptance criteria:**
- [ ] 1,000 reports or a clean pause with the exact reason.
- [ ] No lost or duplicate reports.
- [ ] Download works and is under 4.5 MB gzipped.
- [ ] List import completes in chunks.
- [ ] The watchdog does not add unnecessary messages.
- [ ] QStash and Redis stay within the free tiers.

**Verification:**
- [ ] Production run
- [ ] `/health` snapshots
- [ ] Spot-check 20 reports against the CLI output

**Dependencies:** Task 5.1.

**Files likely touched:** None (deployment/config).

**Estimated scope:** M.

#### Task 5.3 — Remove the legacy path and tune

**Description:** After two stable weeks, delete the legacy per-URL dispatch, set `SITESCOUT_JOB_ENGINE=queue` as the only path, remove `MAX_DISPATCHES`, and tune the chunk concurrency and watchdog interval from the measured numbers.

**Acceptance criteria:**
- [ ] No legacy code path remains.
- [ ] All tests pass.
- [ ] The docs describe one engine.
- [ ] The measured QStash/Redis usage is recorded.

**Verification:**
- [ ] `npm test`
- [ ] `npx tsc --noEmit`
- [ ] Production smoke test

**Dependencies:** Task 5.2 plus two stable weeks.

**Files likely touched:**
- `api/_lib/jobs.ts`
- `api/_lib/jobrunner.ts`
- `api/_lib/jobqueue.ts`
- `api/index.ts`
- `api/README.md`
- Tests

**Estimated scope:** M.

## 5. Budget guardrails (QStash and Upstash)

These are design rules, not hopes:

1. **Never one QStash message per URL.** One message per chunk (25–40 URLs) and one per wait period.
2. **Never one QStash message per deferred item.** Waiting items live in `:w`; one delayed wake covers the earliest due time.
3. **Watchdog every 30 minutes, not every minute.** 48 messages/day; it publishes only when a job is stale.
4. **Never `HGETALL` the results hash.** Use `HMGET` with known indices, 50 for a page and 200 for a download.
5. **Use Lua for claim and save.** One round trip instead of 6–8.
6. **Cache job meta for the duration of a chunk.** Do not re-read it per item.
7. **Poll only the light endpoint.** 10 s while visible, stopped when hidden.
8. **One quota Lua per Gemini call.** Reserve project + global atomically; commit once.
9. **Target under 12 Redis commands per URL.** The soak test asserts it.
10. **If the next wake is more than 7 days away, do not publish a QStash delay.** Let the watchdog handle it.

## 6. Risks and mitigations

| Risk | Impact | Mitigation |
|---|---|---|
| Chunk chain breaks after a crash | Job stalls | Watchdog + lazy resume + 290 s lease |
| Duplicate delivery processes a URL twice | Double Gemini/Firecrawl spend | Atomic claim + idempotent save |
| Deploy kills a chunk mid-run | Lost time | Item leases expire; reaper requeues; watchdog resumes |
| All Firecrawl keys exhausted | 1,000 false failures | Preflight, pause, `resumeAt` = billing period end |
| Firecrawl 429 burst | Hundreds of `UNSCORED` | Defer the item, cool the key, retry |
| Gemini keys share one project | Rotation adds nothing | Explicit project map; per-project budgets |
| Gemini daily limit | Job waits hours | `waiting` state, `nextWakeAt`, midnight Pacific |
| 4.5 MB response limit | Download fails at ~1,000 | Gzip + chunked `HMGET` + pagination |
| Vercel 300 s limit | Killed invocation | 240 s chunk deadline, 90 s item deadline |
| QStash 1,000/day | Job stops | Chunking + watchdog budget |
| Upstash 500K commands | Quota exhaustion | Lua/pipeline, light polls, command target |
| Link discovered | Credits burned | Personal use, link not shared; existing per-IP counter; daily budget off by default |
| Old jobs after deploy | Unreadable | Lazy migration of `urls`; 30-day TTL |
| QStash 7-day delay cap | Month-end resume missed | Watchdog daily check, not a long delay |
| Redis 250 MB | Eviction | ~5 MB per 1,000 reports; lists caps unchanged |

## 7. What must not change

- The three 1440×900 frames, never cropped, resized or recompressed.
- Three separate Gemini Decisions calls per site (design / verdict / page).
- The Python CLI's behaviour and its single `report.json`.
- The report field names and verdict values.
- `/v1/analyze` and its bearer token.
- Keys only from the environment; never in code or Git.
- Lists stay public-by-link, and nothing is added to a list automatically.
- The 20 MB inline-image limit check.
- No screenshots stored in Redis.

## 8. Open questions

1. ~~Gemini projects~~ — answered: not sure. Default each key separate; suspected groups are inferred from clustered `429`s, with an optional override.
2. ~~Public 1,000 mode~~ — answered: public, no restriction, personal use. No bulk key.
3. **Firecrawl key count:** the plan works for any number; the preflight discovers the real capacity.
4. **Completion notification:** email/webhook is out of scope for this plan; add later if wanted.
5. **Auto-resume at Firecrawl reset:** assumed yes, via the watchdog. The owner can still press Resume earlier.

## 9. Definition of done

- [ ] `POST /v1/jobs` accepts 1,000 URLs and rejects 1,001 clearly.
- [ ] A 1,000-URL job survives a closed tab, a function timeout, a deploy and a crash.
- [ ] Every URL produces exactly one report; none is lost or duplicated.
- [ ] Firecrawl exhaustion pauses the job with a reason and a resume time.
- [ ] Gemini daily exhaustion shows `waiting` and resumes at midnight Pacific.
- [ ] Progress responses stay under 10 KB; results are paginated; download is gzipped.
- [ ] A 1,000-URL job uses fewer than 100 QStash messages/day and under 12 Redis commands per URL.
- [ ] The page is usable with 1,000 reports on desktop and phone.
- [ ] Lists import 1,000 reports in chunks.
- [ ] The CLI and report format are unchanged.
- [ ] Docs and `/health` match the implementation.
