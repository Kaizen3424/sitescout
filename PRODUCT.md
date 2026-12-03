# Product

<!-- impeccable:product-schema 1 -->

## Platform

web

## Users

Independent web designers and small studios prospecting local business websites for redesign outreach. Primary triage, pitch drafting, and list management happen on desktop and laptop at a desk, paired with reliable mobile checking, live batch monitoring, and quick lead lookups on a phone.

## Product Purpose

Turn up to 1,000 raw website URLs into prioritized redesign prospects without babysitting a browser tab. Each site is evaluated server-side via three viewport screenshots, HTML/technical checks, and structured design/verdict analysis, then presented for fast triage and optional saving into permanent outreach lists.

## Positioning

A zero-login, durable prospecting workbench built specifically for web redesign outreach: handles 1,000-URL background batches with quota resilience, keeps raw design evidence and ready-to-edit outreach lines together, and separates disposable 30-day batches from permanent outreach lists.

## Operating Context

Four core surfaces live under one client-routed app:
- **Batches Home (`/`)**: Paste URLs or drop a `.txt`/`.csv` file, preview deduplicated count, estimated runtime, and Firecrawl credit cost, and reopen recent batches saved in browser storage.
- **Batch Workbench (`/j/:id`)**: Track live server chunk execution (running, quota cooldown, paused, cancelled, completed), filter by verdict/search/sort across 50-row pages or loaded summaries, inspect scannable rows alongside a desktop split/slide-over inspector and mobile cards/drawer, copy contact details and outreach openers in one click, download `report.json`, and explicitly import reports into permanent lists.
- **Lists Directory (`/lists`)**: Create permanent outreach lists, unlock with `SITESCOUT_LIST_KEY` when management protection is active, or import CLI `report.json` / list backups.
- **Outreach List (`/l/:id`)**: Filter and sort saved domains by need score, visual score, check recency, or outreach status; edit notes, tags, and outreach status (`New`, `Contacted`, `Follow up`, `Won`, `No`); inspect multi-run history and score deltas; bulk update or remove; export CSV and JSON backups.

## Capabilities and Constraints

- Zero build step and no frontend frameworks: plain semantic HTML, modern CSS, and a single ES module (`web/app.js`).
- Preserves existing API endpoints (`/v1/config`, `/v1/jobs`, `/v1/jobs/:id`, `/v1/jobs/:id/results`, `/v1/jobs/:id/results/:index`, `/v1/jobs/:id/pause`, `/v1/jobs/:id/resume`, `/v1/jobs/:id/cancel`, `/v1/jobs/:id/retry`, `/v1/jobs/:id/report.json`, `/v1/lists/*`) and client routes (`/`, `/j/:id`, `/lists`, `/l/:id`).
- No login or user tables; public-by-link batch sharing, explicit-only batch-to-list imports (200-item chunks), and optional header-based management unlock (`x-sitescout-list-key`).
- Must stay completely usable with zero horizontal overflow or clipped actions across desktop (`1440px+`), laptop (`1024–1280px`), tablet (`768px`), and mobile (`360–390px`) with ≥44px touch targets on interactive mobile/tablet controls.

## Accessibility & Inclusion

- WCAG 2.1 AA contrast across light/tinted status surfaces, full keyboard navigation for row selection, drawers, dialogs, and filters, and live-region updates without wiping focused controls or scroll position during 10-second polling.
