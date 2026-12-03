# SiteScout 1,000-URL — task checklist

Plan: `C:\Users\am\.opencode\plan\sitescout-1000-url-plan.md`

## Phase 0 — Prerequisites

- [ ] 0.1 Rotate the Firecrawl key pasted in chat; add the new key to `.env.local` and Vercel Production/Preview; confirm `/health` shows one more key.
- [ ] 0.2 No action: default each key separate; clustered 429s flag a suspected shared project. Optional override: `0,0,1,2`.

## Phase 1 — Read path and limits

- [ ] 1.1 Config + `GET /v1/config`: 1,000 max, daily budget 0 (unlimited), page reads the limit.
- [ ] 1.2 Split storage: `:u` URLs, `:s` summaries, `:c` counters; pipeline/Lua writes; lazy migration for old jobs.
- [ ] 1.3 Light `GET /v1/jobs/:id`; paginated `GET /v1/jobs/:id/results`; `GET /v1/jobs/:id/results/:index`.
- [ ] 1.4 Gzipped, chunked `report.json` (200 reports per `HMGET`).
- [ ] 1.5 UI: 1,000 input, file drop, credit estimate, light 10 s poll, 50-row table, filters, detail view.
- [ ] 1.6 Chunked list import: `offset`/`limit`, 200 per call, `nextOffset`, per-chunk lock.

### Checkpoint 1

- [ ] `npm test` and `npx tsc --noEmit` pass.
- [ ] 50-URL jobs unchanged.
- [ ] 1,000 synthetic reports readable, paginated, downloadable under 4.5 MB.
- [ ] Owner review before enabling 1,000 in production.

## Phase 2 — Queue engine

- [ ] 2.1 `jobqueue.ts`: keys, statuses, atomic claim Lua, idempotent save Lua, lease reaper, active set; `SITESCOUT_JOB_ENGINE` flag.
- [ ] 2.2 Chunk worker: 240 s deadline, 4 concurrent, self-chain one message; `legacy` path kept.
- [ ] 2.3 Watchdog `/v1/jobs/watch` every 30 min; reaper; lazy resume on GET with a 60 s lock.
- [ ] 2.4 Pause / resume / cancel endpoints and UI.

### Checkpoint 2

- [ ] 200-URL mock soak with random failures: exactly one report per index.
- [ ] QStash messages < 15 for 200 URLs.
- [ ] Pause/resume/cancel end to end.
- [ ] Owner review before switching production to `queue`.

## Phase 3 — Firecrawl credits and Gemini projects

- [ ] 3.1 Firecrawl `credit-usage` client, 10 min cache, team grouping, dead-until-period-end, 429 cooldown, preflight sum.
- [ ] 3.2 Gemini clustered-429 project detection, per-project budgets, project cooldown, daily reset, one Lua per reservation.
- [ ] 3.3 Resource pause/wait reasons, `resumeAt`, `nextWakeAt`, auto-resume, UI banner.

### Checkpoint 3

- [ ] 200-URL soak with random 402/429/500 completes or pauses cleanly.
- [ ] No `UNSCORED` for resource problems.
- [ ] `/health` shows credits and project budgets without secrets.
- [ ] Owner review before the first real 1,000-URL run.

## Phase 4 — Operations and docs

- [ ] 4.1 `/health`: active/running/waiting/paused, queue depth, lease age, Firecrawl credits, Gemini projects, daily usage.
- [ ] 4.2 Update `api/README.md`, `AGENTS.md`, page copy: 1,000 limit, queue model, QStash schedule, credit pause, project map.
- [ ] 4.3 UI polish: credit estimate (no gate), load-all summaries, download progress, recent-batch status, pause banner, mobile.

### Checkpoint 4

- [ ] `/health` complete.
- [ ] Docs match code.
- [ ] 1,000-row UI usable on desktop and phone.
- [ ] Owner review before canary.

## Phase 5 — Canary and rollout

- [ ] 5.1 100-URL production canary: exactly 100 reports, < 10 QStash messages, no unexpected `UNSCORED`.
- [ ] 5.2 1,000-URL production run: reports or clean pause, download, list import, watchdog, free-tier budgets.
- [ ] 5.3 After two stable weeks: remove legacy path, tune concurrency/watchdog, final docs.

## Definition of done

- [ ] 1,000 accepted, 1,001 rejected clearly.
- [ ] Survives closed tab, timeout, deploy, crash.
- [ ] Exactly one report per URL.
- [ ] Firecrawl pause + resume time visible.
- [ ] Gemini daily wait visible and automatic.
- [ ] Progress < 10 KB; paginated results; gzipped download.
- [ ] < 100 QStash messages/day and < 12 Redis commands/URL for 1,000 URLs.
- [ ] 1,000-row page usable on desktop and phone.
- [ ] Lists import in chunks.
- [ ] CLI and report format unchanged.
- [ ] Docs and `/health` accurate.
