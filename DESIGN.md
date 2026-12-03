---
name: SiteScout
description: Field-Survey Accession Ledger for high-volume website redesign prospecting and outreach triage.
colors:
  vermilion-ink: "#a93b22"
  kiln-vermilion: "#8c2e19"
  terracotta-wash: "#fcf1ee"
  terracotta-rule: "#e5b7ab"
  botanical-emerald: "#186340"
  emerald-wash: "#e7f4ec"
  emerald-rule: "#b4d8c3"
  ochre-amber: "#7d5207"
  ochre-wash: "#fbf2dd"
  ochre-rule: "#e5cd98"
  crimson-rust: "#962b1b"
  crimson-wash: "#fcece9"
  crimson-rule: "#e6bdb5"
  moss-slate: "#49574f"
  moss-wash: "#edf0ec"
  moss-rule: "#cdd4cc"
  specimen-paper: "#ffffff"
  chalk-tint: "#f8f9f7"
  sage-chalk-ground: "#f3f5f1"
  lichen-mist: "#eaede7"
  specimen-rule: "#dce1d7"
  pressed-sage: "#c5cdc0"
  muted-lichen: "#94a096"
  slate-pine: "#55635a"
  deep-moss: "#34443b"
  forest-ink: "#1f2e25"
  deep-pine-ink: "#13221a"
typography:
  headline:
    fontFamily: '"Public Sans", system-ui, -apple-system, "Segoe UI", Roboto, sans-serif'
    fontSize: "1.875rem"
    fontWeight: 700
    lineHeight: 1.2
    letterSpacing: "-0.025em"
  title:
    fontFamily: '"Public Sans", system-ui, -apple-system, "Segoe UI", Roboto, sans-serif'
    fontSize: "1.125rem"
    fontWeight: 700
    lineHeight: 1.25
    letterSpacing: "-0.015em"
  body:
    fontFamily: '"Public Sans", system-ui, -apple-system, "Segoe UI", Roboto, sans-serif'
    fontSize: "0.9375rem"
    fontWeight: 400
    lineHeight: 1.5
    letterSpacing: "normal"
  label:
    fontFamily: '"Public Sans", system-ui, -apple-system, "Segoe UI", Roboto, sans-serif'
    fontSize: "0.75rem"
    fontWeight: 700
    lineHeight: 1.15
    letterSpacing: "0.055em"
  mono:
    fontFamily: '"JetBrains Mono", ui-monospace, "Cascadia Mono", "SF Mono", Consolas, monospace'
    fontSize: "0.875rem"
    fontWeight: 600
    lineHeight: 1.5
    letterSpacing: "normal"
rounded:
  badge: "4px"
  sm: "6px"
  md: "8px"
  lg: "10px"
  pill: "999px"
spacing:
  xs: "0.35rem"
  sm: "0.55rem"
  md: "0.85rem"
  lg: "1.15rem"
  xl: "1.65rem"
  2xl: "2.5rem"
components:
  button-primary:
    backgroundColor: "{colors.vermilion-ink}"
    textColor: "{colors.specimen-paper}"
    rounded: "{rounded.sm}"
    padding: "0 0.85rem"
    height: "40px"
  button-primary-hover:
    backgroundColor: "{colors.kiln-vermilion}"
    textColor: "{colors.specimen-paper}"
  button-secondary:
    backgroundColor: "{colors.specimen-paper}"
    textColor: "{colors.deep-pine-ink}"
    rounded: "{rounded.sm}"
    padding: "0 0.85rem"
    height: "40px"
  button-secondary-hover:
    backgroundColor: "{colors.sage-chalk-ground}"
    textColor: "{colors.deep-pine-ink}"
  button-quiet:
    backgroundColor: "transparent"
    textColor: "{colors.deep-moss}"
    rounded: "{rounded.sm}"
    padding: "0 0.85rem"
    height: "40px"
  button-danger-outline:
    backgroundColor: "{colors.specimen-paper}"
    textColor: "{colors.crimson-rust}"
    rounded: "{rounded.sm}"
    padding: "0 0.85rem"
    height: "40px"
  verdict-tab:
    backgroundColor: "{colors.specimen-paper}"
    textColor: "{colors.deep-moss}"
    rounded: "{rounded.pill}"
    padding: "0.2rem 0.7rem"
    height: "36px"
  verdict-tab-active:
    backgroundColor: "{colors.deep-pine-ink}"
    textColor: "{colors.specimen-paper}"
  verdict-badge-good:
    backgroundColor: "{colors.emerald-wash}"
    textColor: "{colors.botanical-emerald}"
    typography: "{typography.label}"
    rounded: "{rounded.badge}"
    padding: "0.22rem 0.55rem"
  verdict-badge-warn:
    backgroundColor: "{colors.ochre-wash}"
    textColor: "{colors.ochre-amber}"
    typography: "{typography.label}"
    rounded: "{rounded.badge}"
    padding: "0.22rem 0.55rem"
  verdict-badge-bad:
    backgroundColor: "{colors.crimson-wash}"
    textColor: "{colors.crimson-rust}"
    typography: "{typography.label}"
    rounded: "{rounded.badge}"
    padding: "0.22rem 0.55rem"
  input-field:
    backgroundColor: "{colors.specimen-paper}"
    textColor: "{colors.deep-pine-ink}"
    rounded: "{rounded.sm}"
    padding: "0 0.75rem"
    height: "40px"
  surface-card:
    backgroundColor: "{colors.specimen-paper}"
    textColor: "{colors.deep-pine-ink}"
    rounded: "{rounded.lg}"
    padding: "1.65rem"
  topbar-nav:
    backgroundColor: "{colors.specimen-paper}"
    textColor: "{colors.deep-pine-ink}"
    height: "56px"
  control-strip:
    backgroundColor: "{colors.specimen-paper}"
    textColor: "{colors.deep-pine-ink}"
    rounded: "{rounded.lg}"
  ledger-row:
    backgroundColor: "{colors.specimen-paper}"
    textColor: "{colors.deep-pine-ink}"
    padding: "0.78rem 1rem"
  ledger-row-selected:
    backgroundColor: "{colors.terracotta-wash}"
    textColor: "{colors.deep-pine-ink}"
  pitch-band:
    backgroundColor: "{colors.terracotta-wash}"
    textColor: "{colors.deep-pine-ink}"
    padding: "0.9rem 1.1rem"
---

# Design System: SiteScout

## Overview

**Creative North Star: "Field-Survey Accession Ledger"**

SiteScout treats every scanned business website as a cataloged field-survey specimen rather than a generic SaaS table row. Built for daytime prospecting at a desk and rapid batch checks on mobile, the interface rests on calm sage-chalk paper stock (`#f3f5f1`) paired with crisp white specimen sheets (`#ffffff`) divided by razor-thin `1px` sage hairlines (`#dce1d7`). Deep pine ink (`#13221a`) anchors headings, domain hosts, and tabular telemetry so hundreds of rows can be scanned without eye fatigue.

Visual energy is deliberately rationed for triage speed and outreach execution. One saturated vermilion register (`#a93b22`) marks primary actions, active navigation rules, inspected row indicators, and the editable pitch band inside the sticky inspection dossier, while three calibrated semantic ink triplets distinguish `Reach out`, `Maybe`, and `Site down` verdicts at a glance. The system explicitly rejects dark monitoring-console palettes, stacked ambient drop shadows, nested cards, thick colored side-border callouts, duplicate status banners, and horizontally clipped tables.

**Key Characteristics:**
- **Stepped daylight ledger:** Eleven calibrated chalk-to-pine neutral tones separate canvas, recessed filter wells, track fills, hairline dividers, and ink hierarchy with zero ad-hoc grays.
- **Unclipped master-detail inspection:** Scannable specimen rows stay unclipped across viewports and pair with a sticky right-hand dossier on desktop (`>=1080px`) or a full-height slide-over drawer below `1080px`.
- **Single-strip batch telemetry:** Progress, quota cooldown state, verdict filter tabs, search, and sorting share one sticky control strip rather than scattering duplicate alert bars.
- **Triage-first typographic discipline:** Self-hosted `Public Sans` pairs with `JetBrains Mono` locked to `tabular-nums` so domain strings, need scores, and design grades align vertically across rows.

## Colors

A restrained daylight neutral ramp grounded in botanical sage and pine ink, punctuated by one vermilion action accent and four high-contrast semantic triage triplets.

### Primary
- **Vermilion Ink** (`#a93b22`): Primary action buttons, active navigation bottom bar, filled inspected dots, active progress fill, bullet markers, inline links, focus outlines, and text caret.
- **Kiln Vermilion** (`#8c2e19`): Hover state for primary buttons and links, selection text ink, and high-contrast heading/button ink inside terracotta pitch bands.
- **Terracotta Wash** (`#fcf1ee`): Active row selection fill, full-bleed draft outreach pitch band background, file drag-drop target tint, focus halo tint, and text selection highlight.
- **Terracotta Rule** (`#e5b7ab`): `1px` top and bottom border framing the dossier pitch band, pitch copy button stroke, bulk selection bar border, and hovered list directory cards.

### Secondary
- **Botanical Emerald Triplet** (`#186340` ink / `#e7f4ec` wash / `#b4d8c3` rule): `Reach out` and `Won` status badges, completed progress bar fill, positive technical check chips, and passing (`>=7/10`) visual score meters.
- **Ochre Amber Triplet** (`#7d5207` ink / `#fbf2dd` wash / `#e5cd98` rule): `Maybe`, `Contacted`, `Follow up`, and `Running` / `Cooldown` status states, warning alert boxes, full-bleed dossier caveat bands, and mid-range (`4.0–6.9/10`) score meters.
- **Crimson Rust Triplet** (`#962b1b` ink / `#fcece9` wash / `#e6bdb5` rule): `Site down`, `Paused`, and `Failed` states, destructive outline/solid buttons, re-check flags, failing technical checks, form validation warnings, and low (`<4/10`) score meters.
- **Moss Slate Triplet** (`#49574f` ink / `#edf0ec` wash / `#cdd4cc` rule): Neutral fallback register for `Skip`, `Unscored`, `Queued`, `New`, and `No` status stamps when no positive, caution, or failure signal applies.

### Neutral
- **Specimen Paper** (`#ffffff`): Elevated ledger sheet background, masthead, form surface, dossier pane, modal interior, secondary buttons, and default resting inputs.
- **Chalk Tint** (`#f8f9f7`): Recessed filter toolbar well, ledger table header row, contact and tag chips, modal footer action strip, and subtle row hover state.
- **Sage-Chalk Ground** (`#f3f5f1`): Root page canvas and secondary button hover tint, calibrated to cut white glare during prolonged desk sessions.
- **Lichen Mist** (`#eaede7`): Unfilled progress and design-grade meter tracks and quiet button hover wash.
- **Specimen Rule** (`#dce1d7`): Universal `1px` structural hairline separating masthead, page headers, ledger rows, dossier sections, and 2-column metric grids.
- **Pressed Sage** (`#c5cdc0`): Form input borders, secondary button borders, empty-state dashed border, and custom scrollbar thumb.
- **Muted Lichen** (`#94a096`): Hovered secondary borders and active scrollbar thumb.
- **Slate Pine** (`#55635a`): Tracked uppercase section headings, secondary row reasons, timestamps, metadata subtitles, and placeholder text.
- **Deep Moss** (`#34443b`): Lead descriptions, business names, quiet button ink, and verdict reasoning lists.
- **Forest Ink** (`#1f2e25`): Primary grade labels, stepper button ink, tag chip text, and progress percentage labels.
- **Deep Pine Ink** (`#13221a`): Display headings, brand wordmark, domain titles, active neutral filter tabs, table cell values, and backdrop overlay scrims (`rgba(19, 34, 26, 0.36–0.45)`).

### Named Rules
**The Stepped Ramp Rule.** Every neutral surface, border, and ink tone comes strictly from the 11-step chalk-to-pine ramp (`#ffffff` to `#13221a`); never introduce off-ramp cool slates or pure `#000000` black.

**The Semantic Ink Triplet Rule.** Status stamps, alerts, and technical checks always pair a dark WCAG AA foreground ink with its matched light wash and `1px` border (`good`, `warn`, `bad`, or `plain`); never place raw saturated text directly on an untinted rule or mismatched tint.

**The One-Accent Action Rule.** Reserve Vermilion Ink (`#a93b22`) strictly for primary conversion actions, active navigation/inspection cues, and the outreach pitch band so urgent leads and primary controls never compete with decorative chrome.

## Typography

**Display Font:** Public Sans (self-hosted Latin variable WOFF2, weights `400–700`, fallback `system-ui, -apple-system, "Segoe UI", Roboto, sans-serif`)
**Body Font:** Public Sans (self-hosted Latin variable WOFF2, weights `400–700`, fallback `system-ui, -apple-system, "Segoe UI", Roboto, sans-serif`)
**Label/Mono Font:** JetBrains Mono (self-hosted Latin variable WOFF2, weights `400–600`, fallback `ui-monospace, "Cascadia Mono", "SF Mono", Consolas, monospace`) for hosts, URLs, scores, counts, and timestamps; Public Sans uppercase tracked `700` for structural labels.

**Character:** Workhorse humanist grotesk paired with crisp technical monospace under global `tabular-nums`, balancing rapid editorial legibility in outreach copy with column-aligned numeric precision across 1,000-row batches.

### Hierarchy
- **Headline** (`700`, `1.5rem` mobile / `1.875rem` at `>=720px`, `line-height: 1.2`, `letter-spacing: -0.025em`): Page titles across Home, Batch Workbench, Lists Directory, and List Workbench, set with `text-wrap: balance`.
- **Title** (`700`, `1.125rem` panel headings / `1rem` dossier domain host, `line-height: 1.25`, `letter-spacing: -0.015em`): Secondary panel headers, list directory card titles (`1.0625rem`), and pinned inspector domain headers.
- **Body** (`400`, `0.9375rem` base / `0.875rem` dense dossier prose, `line-height: 1.5–1.55`): Lead copy constrained to `65ch` max measure, pitch drafts, reasoning bullets, and alert copy.
- **Label** (`700`, `0.7rem–0.75rem`, `letter-spacing: 0.04em–0.06em`, `uppercase`): Form headings, table column headers, dossier section titles, definition-list keys, and verdict/status/outreach stamps.
- **Mono** (`600` / `400`, `0.75rem–0.875rem`, `font-variant-numeric: tabular-nums`): Batch URL textarea, domain hostnames, `need` / `vis` scores, telemetry pills, page counters, and run-history dates.

### Named Rules
**The Tabular Ledger Rule.** Numeric alignment is mandatory across all rows, score meters, telemetry pills, and percentages via `font-variant-numeric: tabular-nums` on both `Public Sans` and `JetBrains Mono`.

**The Functional Mono Rule.** Apply `JetBrains Mono` solely to URLs, domains, numeric scores, telemetry counts, and timestamps—never as decorative eyebrow labels or body prose.

## Layout

All four routed surfaces share a centered `1380px` container shell with `0.9rem` horizontal padding on phones widening to `1.75rem` at `720px`, anchored beneath a full-width `56px` sticky white navigation masthead and above a compact single-row footer (`1.25rem` top / `1.75rem` bottom padding).

- **Batches Home:** Single-column stack on narrow screens shifting at `980px` into a two-column split (`1.55fr` URL composer panel alongside a `minmax(300px, 1fr)` recent-batches rail, `1.5rem` gap).
- **Batch & List Workbenches:** A compact page header aligns the title and status metadata opposite a grouped action toolbar with a quarantined danger slot (`border-left: 1px solid` on desktop, full-width `border-top` below `720px`). Below sits a sticky unified control strip (`top: 56px` at `>=960px`), followed by the master-detail workbench (`1fr` default, expanding at `>=1080px` when a dossier is open to `minmax(0, 1.32fr) minmax(380px, 460px)` with `1.25rem` gap).
- **Lists Directory:** Auto-filling responsive card grid (`repeat(auto-fill, minmax(min(100%, 290px), 1fr))`, `0.9rem` gap) with zero fixed column widths.
- **Touch & Drawer Breakpoints:** Below `1080px`, the inspection dossier transforms into a fixed full-height right drawer (`min(520px, 100vw)`) while background landmarks become `inert` behind a `rgba(19, 34, 26, 0.36)` backdrop. At `<=1024px`, all buttons, filter tabs, row controls, chips, selects, and inputs enforce a `44px` minimum height (`44px` minimum width on icon buttons).

### Named Rules
**The Zero-Clip Responsive Rule.** Never rely on horizontal scrollbars to hide wide table columns; collapse desktop 4-column specimen rows into clean vertical stacks below `720px` and move the split inspector into an `inert`-guarded slide-over drawer below `1080px`.

## Elevation & Depth

This system uses **flat-by-default tonal and hairline layering** rather than shadow-lifted cards. Ground (`#f3f5f1`), specimen sheets (`#ffffff`), and recessed control wells (`#f8f9f7`) establish clear spatial planes exclusively through luminance steps and `1px solid #dce1d7` rules, leaving resting panels, list cards, ledger rows, and desktop split dossiers completely unshadowed.

### Shadow Vocabulary
- **Overlay Elevation** (`box-shadow: 0 2px 6px rgba(19, 34, 26, 0.06), 0 18px 40px -16px rgba(19, 34, 26, 0.22)`): Applied exclusively to true floating overlays—the `<1080px` slide-over inspection drawer and centered modal dialogs—above a pine-tinted backdrop scrim (`rgba(19, 34, 26, 0.36–0.45)`).
- **Focus Halo** (`box-shadow: 0 0 0 3px #fcf1ee` paired with `border-color: #a93b22`): Used on focused text inputs, textareas, search fields, and selects; interactive buttons and rows use a crisp `2px solid #a93b22` outline with `2px` offset (`-2px` inset on ledger rows).

### Named Rules
**The Flat-By-Default Rule.** Resting cards, panels, ledger tables, and desktop split panes carry zero `box-shadow`; depth on the page comes strictly from tonal paper shifts (`#f3f5f1` -> `#ffffff` -> `#f8f9f7`) and `1px` rules.

## Shapes

Rectilinear ledger geometry with restrained corner softening that scales directly with container size: `4px` on compact status/verdict stamps and focus rings, `6px` on buttons, inputs, chips, and recent-batch items, `8px` on textareas, alert boxes, bulk bars, and directory cards, and `10px` on top-level workspace sheets, ledger frames, control strips, dossier panes, empty states, and modal dialogs. Pill radius (`999px`) is reserved strictly for clickable verdict filter tabs, list count pills, `6px`-tall progress/grade tracks, and custom scrollbar thumbs.

Inside the inspection dossier, emphasis bands such as the outreach pitch strip and caveat warnings bleed edge-to-edge across the container (`margin-inline: -1.1rem`, `-0.9rem` on `<460px`) bounded by `1px` top/bottom hairlines rather than nested boxes. Structured key-value metadata sits inside a flat 2-column grid formed by `gap: 1px` over a `#dce1d7` background so every cell is ruled without double borders. Native browser surfaces—`::selection`, `caret-color`, thin scrollbars, and `color-scheme: light`—all inherit the pine-and-vermilion palette.

### Named Rules
**The Zero-Nested-Cards Rule.** Inside an elevated paper sheet or dossier, separate regions using `1px` top borders, edge-to-edge tinted bands, or `1px` gap-ruled grids—never wrap child cards inside parent cards or add thick colored side borders.

## Components

Tactile, crisp, hairline-bounded controls designed for rapid keyboard and pointer triage without visual flourish.

### Buttons
- **Shape:** Subtle corner radius (`6px`) with `1px solid` hairline strokes and `40px` desktop height (`34px` compact variant; `44px` minimum across `<=1024px`). All icon-paired buttons use `20x20` inline SVGs (`stroke-width: 1.75`, `round` caps/joins) scaled to `16px`.
- **Primary:** Vermilion Ink (`#a93b22`) fill with pure white (`#ffffff`) label (`0.875rem`, weight `600`, `0 0.85rem` padding), shifting to Kiln Vermilion (`#8c2e19`) on hover.
- **Hover / Focus:** `150ms cubic-bezier(0.22, 1, 0.36, 1)` transitions on fill, border, color, and a subtle `translateY(1px)` press feedback on `:active`; `2px` vermilion focus-visible ring. Disabled buttons drop to `0.5` opacity.
- **Secondary / Quiet / Danger:** Secondary pairs Specimen Paper (`#ffffff`) with a `#c5cdc0` border and `#13221a` ink (`#f3f5f1` on hover); Quiet sits transparent with `#34443b` ink (`#eaede7` wash on hover); Danger Outline pairs `#ffffff` with `#e6bdb5` border and `#962b1b` ink (`#fcece9` hover); Icon buttons (`36x36px` desktop, `44x44px` touch) stay transparent until `#f3f5f1` hover.

### Chips & Status Badges
- **Style:** Verdict badges, outreach pills, and batch status pills use a compact `4px` stamp radius, uppercase `0.72rem` bold tracking (`0.04em`), and semantic ink/wash/border triplets. Batch status pills lead with a `6px` status dot that pulses gently (`1.5s` when running, `2.4s` during cooldown). Technical check chips and dossier tag chips use `6px` radius on `#f8f9f7` (or `#e7f4ec`/`#fcece9` for pass/fail checks).
- **State:** Verdict filter tabs switch to pill geometry (`999px` radius, `36px` desktop height) with `#ffffff` background at rest and filled semantic fills when `aria-pressed="true"` (`#13221a` for All/Skip/Unscored, `#186340` for Reach out, `#7d5207` for Maybe, `#962b1b` for Site down / Needs re-check), carrying a right-side monospace count.

### Cards / Containers
- **Corner Style:** `10px` radius for primary workspace panels, ledger tables, and empty states (`1px dashed #c5cdc0`); `8px` radius for list directory cards.
- **Background:** Crisp Specimen Paper (`#ffffff`) over Sage-Chalk Ground (`#f3f5f1`), with `#f8f9f7` tinting ledger column headers and row hover states.
- **Shadow Strategy:** Completely flat on canvas; list directory cards shift their `1px` border from `#dce1d7` to `#e5b7ab` on hover.
- **Border:** Continuous `1px solid #dce1d7` outer frame and row dividers.
- **Internal Padding:** `1.15rem` mobile / `1.65rem` desktop for primary surfaces; `0.78rem 1rem` for ledger rows; `1.15rem 1.2rem` for list directory cards.

### Ledger Specimen Rows
A dense, scannable row grammar combining triage state, inspection memory, and instant keyboard navigation (`J`/`K` and `ArrowUp`/`ArrowDown`).
- **Desktop Grid:** 4 columns (`102px` verdict stamp, `minmax(0, 1fr)` domain + business name + 2-line clamped reason, right-aligned `need` and `vis` monospace scores, `128px` Inspect + External Link actions), collapsing into an unclipped vertical card-row layout below `720px`.
- **Inspected & Selected States:** Each batch row begins with an `8px` inspected circle (`1.5px` hollow `#55635a` ring before inspection, solid `#a93b22` fill once viewed). Selecting a row tints the entire row `#fcf1ee` and flips its `Inspect` button to solid vermilion (`#a93b22` fill, white text).

### Inputs / Fields
- **Style:** `40px` single-line inputs/selects (`6px` radius) and resizable multiline URL/notes textareas (`8px` radius, `220px` min-height on batch URL input) using `#ffffff` fill and `1px solid #c5cdc0` stroke. Search inputs embed a `16px` magnifying-glass SVG at `0.7rem` left offset with `2.2rem` left text clearance.
- **Focus:** Suppresses default outline in favor of `#a93b22` border and a `3px` `#fcf1ee` outer ring (`150ms` transition). Dragging a `.txt`/`.csv` file over the composer shifts the URL input to `#fcf1ee` background and `#a93b22` border.
- **Error / Disabled:** Inline validation warnings use `#962b1b` bold text or `#fcece9` alert banners; oversized batch count pills shift to `#fcece9` fill with `#e6bdb5` border and `#962b1b` text.

### Navigation
- **Masthead & Links:** Full-width sticky `56px` white bar bounded by a `1px solid #dce1d7` bottom rule. Pairs the `24x24` circular pine/vermilion crosshair brand mark and `SiteScout` wordmark with primary `Batches` and `Lists` nav links (`56px` full-height hit area, `0.9rem` weight `600`, active link marked by a crisp `2px` `#a93b22` bottom bar aligned to the masthead rule). A muted tagline hides below `700px`. Sub-views include a subtle chevron back link (`All lists`) and 3-control page bar (`Previous`, mono page summary, `Next`).

### Unified Control Strip
Combines live server-execution telemetry and interactive result filtering inside one sticky `#ffffff` / `1px solid #dce1d7` frame (`top: 56px` at `>=960px`) so no duplicate cooldown banners stack on screen.
- **Progress Band:** `6px` pill track (`#eaede7` well, `#a93b22` active scale-X transform transitioning over `450ms ease-out`, shifting to `#186340` when completed or `#7d5207` on cooldown) paired with tabular mono percentage, single-line ETA/cooldown summary, and inline `Resume batch` / `Retry missing` controls. The whole top band tints `#fbf2dd` during cooldowns and `#fcece9` when paused or failed.
- **Filter Strip:** Separated by a `1px solid #dce1d7` top rule on a `#f8f9f7` background, placing wrapping verdict filter pills on the left and search + sort + `Load all` controls on the right (inline row at `>=1120px`).

### Inspection Dossier & Slide-Over Drawer
Persistent specimen inspection sheet (`>=1080px` sticky right pane, max height bound dynamically below the sticky control strip) that transitions smoothly (`220ms cubic-bezier(0.22, 1, 0.36, 1)`) into a `min(520px, 100vw)` fixed right drawer below `1080px`.
- **Sticky Dossier Header:** Houses `Prev`/`Next` (`K`/`J`) stepping buttons, monospace position readout (`1 / 50`), `Visit site` external button, close `Icon` button, domain title (`1rem` mono bold), verdict stamp, and business name.
- **Body Anatomy:** Ordered from immediate outreach value downward—full-bleed terracotta pitch band with one-click `Copy pitch` feedback (`Copied` for `1.5s`), interactive contact chips (`mailto:`, `tel:`, WhatsApp, external contact/social links), `Why this verdict` bulleted list, `1px` hairline 2-column metric grid, tone-coded `6px` design grade bars (`Visual appeal`, `Navigation`, `Professional look`), talking-point and pass/fail technical check chips, full-bleed ochre caveat list, and in permanent lists, an inline outreach status/tags/notes editor above a chronological run-history ledger.

### Modals & Alerts
Centered native `<dialog>` containers (`min(35rem, calc(100vw - 1.5rem))`, `10px` radius, `1px solid #c5cdc0`, `--shadow-elevated`) over a `rgba(19, 34, 26, 0.45)` backdrop, structured into white header, scrollable body (`max-height: min(86vh, 46rem)`), and `#f8f9f7` action footer. Bulk list operations surface an inline `#e5b7ab`-bordered white bar above the ledger for batch status updates and confirmed removal.

## Do's and Don'ts

### Do:
- **Do** build every neutral surface, divider, and ink tone exclusively from the 11-step chalk-to-pine ramp (`#ffffff` through `#13221a`) with `1px solid #dce1d7` rules.
- **Do** keep `font-variant-numeric: tabular-nums` active across all ledger rows, telemetry counts, percentages, and score bars so columns align cleanly.
- **Do** render every UI icon as an inline `20x20` SVG (`stroke-width="1.75"`, `stroke-linecap="round"`, `stroke-linejoin="round"`) inheriting `currentColor`.
- **Do** keep desktop rows unclipped and switch the inspection dossier cleanly between a sticky split pane (`>=1080px`) and an `inert`-guarded slide-over drawer (`<1080px`).
- **Do** enforce `min-height: 44px` on all interactive controls, tabs, selects, and links at tablet and mobile widths (`<=1024px`).
- **Do** preserve user focus inside sticky dossier navigation controls and live regions during 10-second polling updates by updating only changed rows and restoring navigation button focus.

### Don't:
- **Don't** add drop shadows to resting cards, ledger tables, or split inspector panes; reserve `--shadow-elevated` strictly for the mobile slide-over drawer and modal dialogs.
- **Don't** place nested cards inside cards or use `>1px` colored left/right border callouts; use `1px` top rules, edge-to-edge tinted bands, or `1px` gap-ruled grids instead.
- **Don't** insert decorative eyebrows, kickers, or numeric step prefixes above page or panel headings.
- **Don't** duplicate batch progress or cooldown alerts across multiple banners; consolidate all execution state and verdict filtering into the single sticky control strip.
- **Don't** add login screens, session chrome, auto-imports into permanent lists, or third-party CSS/JS build dependencies that break the zero-build plain-HTML/CSS/ES-module architecture.
