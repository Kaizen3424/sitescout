/**
 * SiteScout prospecting & outreach workbench.
 *
 * Plain ES module, zero build step. Talks to /v1/* endpoints in api/index.ts.
 * Batches execute server-side via QStash so closing the tab never stops a run.
 */

const DEFAULT_MAX_URLS = 1000;
const PAGE_SIZE = 50;
const POLL_MS = 10_000;
const PAUSED_POLL_MS = 60_000;
const RECENT_LIMIT = 12;
const LIST_KEY_STORAGE = "sitescout.listkey.v1";

const appConfig = {
  maxUrls: DEFAULT_MAX_URLS,
  dailyUrlBudget: 0,
  model: "gemini-decision-1",
  engine: "queue",
  chunkConcurrency: 4,
  ttlDays: 30,
};

const VERDICTS = [
  { key: "REACH_OUT", label: "Reach out", tone: "good" },
  { key: "MAYBE", label: "Maybe", tone: "warn" },
  { key: "SKIP", label: "Skip", tone: "plain" },
  { key: "SITE_DOWN", label: "Site down", tone: "bad" },
  { key: "UNSCORED", label: "Unscored", tone: "plain" },
];

const STATUS_LABELS = {
  queued: "Queued",
  running: "Running",
  waiting: "Cooldown",
  paused: "Paused",
  completed: "Completed",
  cancelled: "Cancelled",
  failed: "Failed",
};

const SCORE_LABELS = {
  visual: "Visual appeal",
  navigation: "Navigation",
  credibility: "Professional look",
};

const UNKNOWN_LOC = "__unknown__";

const LOCATION_SOURCE_LABELS = {
  manual: "manual",
  csv: "from CSV",
  jsonld: "from JSON-LD",
  microdata: "from microdata",
  postcode: "from postcode",
  text: "from footer",
  url: "from URL/title",
  phone: "from phone code",
};

const SCORE_METRIC_SHORT = {
  design: "design",
  visual: "vis",
  navigation: "nav",
  credibility: "cred",
  need: "need",
};

const SCORE_PRESETS_10 = [
  { value: "", label: "Any score" },
  { value: "lt:3", label: "Below 3" },
  { value: "lt:4", label: "Below 4" },
  { value: "lt:5", label: "Below 5" },
  { value: "lt:6", label: "Below 6" },
  { value: "lt:7", label: "Below 7" },
  { value: "gte:7", label: "7 or higher" },
  { value: "custom", label: "Custom range…" },
];

const SCORE_PRESETS_NEED = [
  { value: "", label: "Any need" },
  { value: "gte:0.2", label: "0.20 or higher" },
  { value: "gte:0.4", label: "0.40 or higher" },
  { value: "gte:0.6", label: "0.60 or higher" },
  { value: "gte:0.8", label: "0.80 or higher" },
  { value: "lt:0.2", label: "Below 0.20" },
  { value: "custom", label: "Custom range…" },
];

const SITE_STATUSES = [
  { key: "new", label: "New", tone: "plain" },
  { key: "contacted", label: "Contacted", tone: "warn" },
  { key: "follow_up", label: "Follow up", tone: "warn" },
  { key: "won", label: "Won", tone: "good" },
  { key: "no", label: "No", tone: "plain" },
];

const HUMAN_LABELS = {
  "2022_or_later": "2022 or later",
  "2018_to_2021": "2018–2021",
  "2016_to_2021": "2016–2021",
  "2012_to_2017": "2012–2017",
  before_2012: "Before 2012",
  before_2010: "Before 2010",
  professional_services: "Professional services",
  local_service: "Local service",
  home_services: "Home services",
  food_and_drink: "Food & drink",
  retail_ecommerce: "Retail & e-commerce",
  real_estate: "Real estate",
  health_wellness: "Health & wellness",
  hospitality: "Hospitality",
  wordpress: "WordPress",
  squarespace: "Squarespace",
  shopify: "Shopify",
  wix: "Wix",
  webflow: "Webflow",
  joomla: "Joomla",
  drupal: "Drupal",
  dated_tidy: "Dated (tidy)",
};

const state = {
  jobId: null,
  job: null,
  notice: null,
  offset: 0,
  verdict: "",
  query: "",
  sort: "index-asc",
  region: "",
  city: "",
  scoreMetric: "design",
  scorePreset: "",
  minScore: null,
  maxScore: null,
  maxOp: "lte",
  facets: null,
  facetsDone: -1,
  searchTimer: null,
  mobileFiltersOpen: false,
  csvLocationHints: new Map(),
  pageItems: [],
  pageTotal: 0,
  allSummaries: null,
  loadingAll: false,
  lastDoneFetched: -1,
  visibleRows: [],
  selectedIndex: null,
  renderedDossierKey: null,
  lastLiveKey: "",
  seenIndices: new Set(),
  detailCache: new Map(),
  detailLoading: new Set(),
  detailErrors: new Map(),
  timer: null,
  countdownInterval: null,
  inFlight: false,
  failures: 0,
  countTimer: null,
};

const listState = {
  lists: [],
  owner: true,
  management: "open",
  list: null,
  sites: [],
  batches: [],
  detail: new Map(),
  detailErrors: new Map(),
  pending: new Set(),
  selectedKey: null,
  renderedDossierKey: null,
  visibleSitesCache: [],
  query: "",
  verdict: "all",
  status: "all",
  region: "",
  city: "",
  scoreMetric: "design",
  scorePreset: "",
  minScore: null,
  maxScore: null,
  maxOp: "lte",
  sort: "need-desc",
  mobileFiltersOpen: false,
  selecting: false,
  selected: new Set(),
};

const $ = (id) => document.getElementById(id);
const views = {
  home: $("view-home"),
  job: $("view-job"),
  lists: $("view-lists"),
  list: $("view-list"),
};

/* ------------------------------------------------------------------ icons */

const SVG_NS = "http://www.w3.org/2000/svg";

const ICON_PATHS = {
  external: [
    "M11 4h5v5",
    "M16 4l-7 7",
    "M15 11.5v4a1.5 1.5 0 0 1-1.5 1.5h-8A1.5 1.5 0 0 1 4 15.5v-8A1.5 1.5 0 0 1 5.5 6h4",
  ],
  "chevron-right": ["M7.5 5l5 5-5 5"],
  "chevron-left": ["M12.5 5l-5 5 5 5"],
  close: ["M5 5l10 10", "M15 5L5 15"],
  copy: [
    "M7.5 7.5v-2A1.5 1.5 0 0 1 9 4h6.5A1.5 1.5 0 0 1 17 5.5V12a1.5 1.5 0 0 1-1.5 1.5h-2",
    "M4.5 7.5h6A1.5 1.5 0 0 1 12 9v6a1.5 1.5 0 0 1-1.5 1.5h-6A1.5 1.5 0 0 1 3 15V9a1.5 1.5 0 0 1 1.5-1.5Z",
  ],
  check: ["M4.5 10.5 8 14l7.5-8"],
  cross: ["M6 6l8 8", "M14 6l-8 8"],
};

function svgIcon(name, className = "icon") {
  const svg = document.createElementNS(SVG_NS, "svg");
  svg.setAttribute("class", className);
  svg.setAttribute("viewBox", "0 0 20 20");
  svg.setAttribute("fill", "none");
  svg.setAttribute("stroke", "currentColor");
  svg.setAttribute("stroke-width", "1.75");
  svg.setAttribute("stroke-linecap", "round");
  svg.setAttribute("stroke-linejoin", "round");
  svg.setAttribute("aria-hidden", "true");
  for (const d of ICON_PATHS[name] ?? []) {
    const path = document.createElementNS(SVG_NS, "path");
    path.setAttribute("d", d);
    svg.appendChild(path);
  }
  return svg;
}

/* ------------------------------------------------------------------ utils */

function el(tag, props = {}, children = []) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(props)) {
    if (value === null || value === undefined || value === false) continue;
    if (key === "class") node.className = value;
    else if (key === "text") node.textContent = value;
    else if (key === "dataset") Object.assign(node.dataset, value);
    else if (key.startsWith("on")) node.addEventListener(key.slice(2), value);
    else node.setAttribute(key, value === true ? "" : String(value));
  }
  for (const child of [].concat(children).flat(Infinity)) {
    if (child === null || child === undefined || child === false) continue;
    node.append(child instanceof Node ? child : document.createTextNode(String(child)));
  }
  return node;
}

function clear(node) {
  while (node.firstChild) node.removeChild(node.firstChild);
}

function hostOf(url) {
  try {
    return new URL(url).hostname.replace(/^www\./, "");
  } catch {
    return String(url).replace(/^https?:\/\//i, "").replace(/^www\./, "").split("/")[0] || url;
  }
}

function siteHref(url) {
  const raw = String(url ?? "").trim();
  if (!raw) return "";
  try {
    const parsed = new URL(raw);
    if (parsed.protocol === "http:" || parsed.protocol === "https:") return parsed.href;
  } catch {
    // Try adding https scheme when raw domain has no scheme.
  }
  try {
    return new URL(`https://${raw.replace(/^\/+/, "")}`).href;
  } catch {
    return "";
  }
}

function verdictMeta(verdict) {
  return VERDICTS.find((v) => v.key === verdict) ?? { key: verdict, label: verdict, tone: "plain" };
}

function toneForScore(score10) {
  if (score10 >= 7) return "good";
  if (score10 >= 4) return "warn";
  return "bad";
}

function humanLabel(value) {
  const raw = String(value ?? "").trim();
  if (!raw) return "";
  if (HUMAN_LABELS[raw]) return HUMAN_LABELS[raw];
  const spaced = raw.replace(/[_-]+/g, " ").trim();
  return spaced.charAt(0).toUpperCase() + spaced.slice(1);
}

function formatDate(value, opts) {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "";
  return date.toLocaleString(
    undefined,
    opts ?? { day: "numeric", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit" },
  );
}

function shortDate(value) {
  return formatDate(value, { day: "numeric", month: "short" });
}

function shortTime(value) {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "";
  return date.toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" });
}

function formatDuration(seconds) {
  const s = Math.max(0, Math.round(Number(seconds) || 0));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  const rest = s % 60;
  if (m < 60) return rest ? `${m}m ${rest}s` : `${m}m`;
  const h = Math.floor(m / 60);
  return `${h}h ${m % 60}m`;
}

function countdown(iso) {
  if (!iso) return "";
  const target = Date.parse(iso);
  if (!Number.isFinite(target)) return "";
  const seconds = Math.max(0, Math.round((target - Date.now()) / 1000));
  if (seconds === 0) return "any second";
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes} min`;
  const hours = Math.round(minutes / 60);
  return hours === 1 ? "1 hour" : `${hours} hours`;
}

/** Strips raw ISO timestamps from status sentences and replaces them with clean local clock times. */
function cleanStatusText(rawText) {
  const text = String(rawText ?? "").trim();
  if (!text) return "";
  return text.replace(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z/g, (iso) => {
    const local = shortTime(iso);
    return local || "shortly";
  });
}

function num(value, digits = 2) {
  return typeof value === "number" && Number.isFinite(value) ? value.toFixed(digits) : "—";
}

/* ----------------------------------------------------- filtering & facets */

function foldGeo(value) {
  return String(value ?? "")
    .normalize("NFD")
    .replace(/\p{Diacritic}/gu, "")
    .toLowerCase()
    .replace(/['’`]/g, "'")
    .replace(/\s+/g, " ")
    .trim();
}

function designScore10Of(designQuality) {
  if (typeof designQuality !== "number" || !Number.isFinite(designQuality)) return null;
  return Math.round(designQuality * 100) / 10;
}

function metricValueOf(item, metric = "design") {
  switch (metric) {
    case "design":
      return designScore10Of(item.design_quality ?? item.design);
    case "visual":
      return typeof item.visual === "number" && Number.isFinite(item.visual) ? item.visual : null;
    case "navigation":
      return typeof item.navigation === "number" && Number.isFinite(item.navigation)
        ? item.navigation
        : null;
    case "credibility":
      return typeof item.credibility === "number" && Number.isFinite(item.credibility)
        ? item.credibility
        : null;
    case "need": {
      const value = item.need_score ?? item.need;
      return typeof value === "number" && Number.isFinite(value) ? value : null;
    }
    default:
      return designScore10Of(item.design_quality ?? item.design);
  }
}

function formatLocationShort(item) {
  const city = item?.city ? String(item.city).trim() : "";
  const region = item?.region ? String(item.region).trim() : "";
  if (city && region && foldGeo(city) !== foldGeo(region)) return `${city}, ${region}`;
  return city || region || "";
}

function formatLocationFull(loc) {
  if (!loc) return "";
  const parts = [];
  const city = loc.city ? String(loc.city).trim() : "";
  const region = loc.region ? String(loc.region).trim() : "";
  const postal = loc.postal_code ?? loc.postalCode ?? "";
  if (city) parts.push(city);
  if (region && (!city || foldGeo(region) !== foldGeo(city))) parts.push(region);
  if (postal) parts.push(String(postal).trim());
  const base = parts.join(", ");
  const srcLabel = loc.source ? LOCATION_SOURCE_LABELS[loc.source] : "";
  if (base && srcLabel) return `${base} (${srcLabel})`;
  return base;
}

function parsePresetValue(preset) {
  if (!preset || preset === "custom") return { minScore: null, maxScore: null, maxOp: "lte" };
  const [op, raw] = String(preset).split(":");
  const bound = Number(raw);
  if (!Number.isFinite(bound)) return { minScore: null, maxScore: null, maxOp: "lte" };
  if (op === "lt") return { minScore: null, maxScore: bound, maxOp: "lt" };
  if (op === "lte") return { minScore: null, maxScore: bound, maxOp: "lte" };
  if (op === "gte") return { minScore: bound, maxScore: null, maxOp: "lte" };
  return { minScore: null, maxScore: null, maxOp: "lte" };
}

function inferPresetFromBounds(metric, minScore, maxScore, maxOp) {
  const hasMin = typeof minScore === "number" && Number.isFinite(minScore);
  const hasMax = typeof maxScore === "number" && Number.isFinite(maxScore);
  if (!hasMin && !hasMax) return "";
  const presets = metric === "need" ? SCORE_PRESETS_NEED : SCORE_PRESETS_10;
  for (const entry of presets) {
    if (!entry.value || entry.value === "custom") continue;
    const parsed = parsePresetValue(entry.value);
    if (
      (parsed.minScore ?? null) === (hasMin ? minScore : null) &&
      (parsed.maxScore ?? null) === (hasMax ? maxScore : null) &&
      (parsed.maxOp ?? "lte") === (maxOp ?? "lte")
    ) {
      return entry.value;
    }
  }
  return "custom";
}

function syncPresetOptions(metricEl, presetEl, rangeEl, minEl, maxEl, target) {
  const isNeed = target.scoreMetric === "need";
  const wanted = isNeed ? SCORE_PRESETS_NEED : SCORE_PRESETS_10;
  const currentKeys = [...presetEl.options].map((o) => o.value).join("|");
  const wantedKeys = wanted.map((o) => o.value).join("|");
  if (currentKeys !== wantedKeys) {
    clear(presetEl);
    for (const entry of wanted) {
      presetEl.append(el("option", { value: entry.value, text: entry.label }));
    }
  }
  metricEl.value = target.scoreMetric || "design";
  presetEl.value = target.scorePreset || "";
  const upper = isNeed ? "1" : "10";
  const step = isNeed ? "0.05" : "0.1";
  minEl.max = upper;
  minEl.step = step;
  maxEl.max = upper;
  maxEl.step = step;
  rangeEl.hidden = target.scorePreset !== "custom";
  if (target.scorePreset === "custom") {
    if (document.activeElement !== minEl) {
      minEl.value =
        target.minScore !== null && target.minScore !== undefined ? String(target.minScore) : "";
    }
    if (document.activeElement !== maxEl) {
      maxEl.value =
        target.maxScore !== null && target.maxScore !== undefined ? String(target.maxScore) : "";
    }
  } else {
    minEl.value = "";
    maxEl.value = "";
  }
}

function computeFacetData(items) {
  const regionMap = new Map();
  const cityMap = new Map();
  let unknownRegions = 0;
  let unknownCities = 0;
  for (const item of items) {
    const region = item.region ? String(item.region).trim() : "";
    const city = item.city ? String(item.city).trim() : "";
    if (!region) {
      unknownRegions += 1;
    } else {
      const rKey = foldGeo(region);
      const prev = regionMap.get(rKey);
      if (prev) prev.count += 1;
      else regionMap.set(rKey, { value: region, count: 1 });
    }
    if (!city) {
      unknownCities += 1;
    } else {
      const cKey = `${foldGeo(city)}::${region ? foldGeo(region) : ""}`;
      const prev = cityMap.get(cKey);
      if (prev) prev.count += 1;
      else cityMap.set(cKey, { value: city, region: region || null, count: 1 });
    }
  }
  return {
    regions: [...regionMap.values()].sort((a, b) => b.count - a.count || a.value.localeCompare(b.value)),
    cities: [...cityMap.values()].sort((a, b) => b.count - a.count || a.value.localeCompare(b.value)),
    unknownRegions,
    unknownCities,
  };
}

function populateLocationSelects(regionEl, cityEl, facets, selectedRegion, selectedCity) {
  const data = facets ?? { regions: [], cities: [], unknownRegions: 0, unknownCities: 0 };
  const prevR = selectedRegion ?? "";
  clear(regionEl);
  regionEl.append(el("option", { value: "", text: "All regions" }));
  for (const entry of data.regions) {
    regionEl.append(
      el("option", { value: entry.value, text: `${entry.value} (${entry.count.toLocaleString()})` }),
    );
  }
  if (data.unknownRegions > 0 || prevR === UNKNOWN_LOC) {
    regionEl.append(
      el("option", {
        value: UNKNOWN_LOC,
        text: `Unknown (${data.unknownRegions.toLocaleString()})`,
      }),
    );
  }
  if (prevR && ![...regionEl.options].some((o) => o.value === prevR)) {
    regionEl.append(el("option", { value: prevR, text: `${prevR} (0)` }));
  }
  regionEl.value = prevR;

  // Cascade cities based on selected region.
  const cityCounts = new Map();
  let matchingUnknown = 0;
  for (const entry of data.cities) {
    if (prevR === UNKNOWN_LOC) {
      if (entry.region) continue;
    } else if (prevR) {
      if (!entry.region || foldGeo(entry.region) !== foldGeo(prevR)) continue;
    }
    const cKey = foldGeo(entry.value);
    const prev = cityCounts.get(cKey);
    if (prev) prev.count += entry.count;
    else cityCounts.set(cKey, { value: entry.value, count: entry.count });
  }
  if (!prevR) matchingUnknown = data.unknownCities;
  else if (prevR === UNKNOWN_LOC) matchingUnknown = data.unknownRegions;

  const prevC = selectedCity ?? "";
  clear(cityEl);
  cityEl.append(el("option", { value: "", text: "All cities" }));
  const sortedCities = [...cityCounts.values()].sort(
    (a, b) => b.count - a.count || a.value.localeCompare(b.value),
  );
  for (const entry of sortedCities) {
    cityEl.append(
      el("option", { value: entry.value, text: `${entry.value} (${entry.count.toLocaleString()})` }),
    );
  }
  if (matchingUnknown > 0 || prevC === UNKNOWN_LOC) {
    cityEl.append(
      el("option", {
        value: UNKNOWN_LOC,
        text: `Unknown (${matchingUnknown.toLocaleString()})`,
      }),
    );
  }
  if (prevC && ![...cityEl.options].some((o) => o.value === prevC)) {
    cityEl.append(el("option", { value: prevC, text: `${prevC} (0)` }));
  }
  cityEl.value = prevC;
}

function matchesLocationAndScore(item, target) {
  if (target.region) {
    if (target.region === UNKNOWN_LOC) {
      if (item.region && String(item.region).trim() !== "") return false;
    } else if (!item.region || foldGeo(item.region) !== foldGeo(target.region)) {
      return false;
    }
  }
  if (target.city) {
    if (target.city === UNKNOWN_LOC) {
      if (item.city && String(item.city).trim() !== "") return false;
    } else if (!item.city || foldGeo(item.city) !== foldGeo(target.city)) {
      return false;
    }
  }
  const hasMin = typeof target.minScore === "number" && Number.isFinite(target.minScore);
  const hasMax = typeof target.maxScore === "number" && Number.isFinite(target.maxScore);
  if (hasMin || hasMax) {
    const val = metricValueOf(item, target.scoreMetric || "design");
    if (val === null) return false;
    if (hasMin && val < target.minScore) return false;
    if (hasMax) {
      if (target.maxOp === "lt") {
        if (!(val < target.maxScore)) return false;
      } else if (!(val <= target.maxScore)) {
        return false;
      }
    }
  }
  return true;
}

function countSecondaryFilters(target) {
  let count = 0;
  if (target.region) count += 1;
  if (target.city) count += 1;
  const hasMin = typeof target.minScore === "number" && Number.isFinite(target.minScore);
  const hasMax = typeof target.maxScore === "number" && Number.isFinite(target.maxScore);
  if (hasMin || hasMax) count += 1;
  return count;
}

function countAllFilters(target, isList) {
  let count = countSecondaryFilters(target);
  if (target.query && target.query.trim()) count += 1;
  if (isList) {
    if (target.verdict && target.verdict !== "all") count += 1;
    if (target.status && target.status !== "all") count += 1;
  } else if (target.verdict) {
    count += 1;
  }
  return count;
}

function appendFilterParams(params, target, isList) {
  if (isList) {
    if (target.verdict && target.verdict !== "all") params.set("verdict", target.verdict);
    if (target.status && target.status !== "all") params.set("status", target.status);
  } else if (target.verdict) {
    params.set("verdict", target.verdict);
  }
  if (target.region) params.set("region", target.region);
  if (target.city) params.set("city", target.city);
  const hasMin = typeof target.minScore === "number" && Number.isFinite(target.minScore);
  const hasMax = typeof target.maxScore === "number" && Number.isFinite(target.maxScore);
  if (hasMin || hasMax) {
    params.set("scoreMetric", target.scoreMetric || "design");
    if (hasMin) params.set("minScore", String(target.minScore));
    if (hasMax) {
      params.set("maxScore", String(target.maxScore));
      if (target.maxOp === "lt") params.set("scoreMaxOp", "lt");
    }
  }
  const q = (target.query ?? "").trim();
  if (q) params.set("q", q);
}

function hydrateFiltersFromUrl(target, isList) {
  const params = new URLSearchParams(location.search);
  const verdict = (params.get("verdict") ?? "").trim();
  if (isList) target.verdict = verdict || "all";
  else target.verdict = verdict || "";
  if (isList) target.status = (params.get("status") ?? "").trim() || "all";
  target.region = (params.get("region") ?? "").trim();
  target.city = (params.get("city") ?? "").trim();
  target.query = (params.get("q") ?? "").trim();
  const metricRaw = (params.get("scoreMetric") ?? params.get("metric") ?? "design").trim();
  target.scoreMetric = ["design", "visual", "navigation", "credibility", "need"].includes(metricRaw)
    ? metricRaw
    : "design";
  const rawMin = params.get("minScore") ?? params.get("min");
  const rawMax = params.get("maxScore") ?? params.get("max");
  const minVal = rawMin !== null && rawMin.trim() !== "" ? Number(rawMin) : null;
  const maxVal = rawMax !== null && rawMax.trim() !== "" ? Number(rawMax) : null;
  target.minScore = minVal !== null && Number.isFinite(minVal) ? minVal : null;
  target.maxScore = maxVal !== null && Number.isFinite(maxVal) ? maxVal : null;
  target.maxOp = (params.get("scoreMaxOp") ?? params.get("maxOp")) === "lt" ? "lt" : "lte";
  target.scorePreset = inferPresetFromBounds(
    target.scoreMetric,
    target.minScore,
    target.maxScore,
    target.maxOp,
  );
}

function syncFiltersToUrl(target, isList) {
  const params = new URLSearchParams();
  appendFilterParams(params, target, isList);
  const qs = params.toString();
  const next = qs ? `${location.pathname}?${qs}` : location.pathname;
  if (next !== `${location.pathname}${location.search}`) {
    history.replaceState(history.state, "", next);
  }
}

function rowScorePair(item, metric) {
  const d10 = designScore10Of(item.design_quality ?? item.design);
  const needVal = item.need_score ?? item.need;
  const visVal = item.visual;
  const activeVal = metricValueOf(item, metric);

  let primary = "—";
  if (metric === "visual" || metric === "navigation" || metric === "credibility") {
    primary =
      typeof activeVal === "number" ? `${SCORE_METRIC_SHORT[metric]} ${num(activeVal, 1)}/10` : "—";
  } else if (metric === "need") {
    primary = typeof needVal === "number" ? `need ${num(needVal)}` : "—";
  } else if (typeof d10 === "number") {
    primary = `design ${num(d10, 1)}/10`;
  } else if (typeof needVal === "number") {
    primary = `need ${num(needVal)}`;
  }

  const secondaryBits = [];
  if (metric === "need") {
    if (typeof d10 === "number") secondaryBits.push(`design ${num(d10, 1)}`);
  } else {
    if (typeof needVal === "number") secondaryBits.push(`need ${num(needVal)}`);
    if (metric !== "visual" && typeof visVal === "number") secondaryBits.push(`vis ${num(visVal, 1)}`);
  }
  if (typeof item.needDelta === "number" && item.needDelta !== 0) {
    secondaryBits.push(`${item.needDelta > 0 ? "+" : "-"}${num(Math.abs(item.needDelta))}`);
  }
  return {
    primary,
    secondary: secondaryBits.join(" · "),
    compact: [primary, ...secondaryBits].filter((x) => x && x !== "—").join(" · ") || "—",
  };
}

function showBox(id, message) {
  const box = $(id);
  if (!box) return;
  box.textContent = message ?? "";
  box.hidden = !message;
}

async function copyTextWithFeedback(text, button, defaultLabel = "Copy") {
  if (!text) return;
  try {
    await navigator.clipboard.writeText(text);
    const prevNodes = [...button.childNodes];
    clear(button);
    button.append(svgIcon("check"), el("span", { text: "Copied" }));
    button.disabled = true;
    setTimeout(() => {
      if (!button.isConnected) return;
      clear(button);
      for (const n of prevNodes) button.append(n);
      button.disabled = false;
    }, 1500);
  } catch {
    window.prompt("Copy this text:", text);
  }
}

/* ------------------------------------------------------------------- urls */

const TRIM_EDGES = /^[<>"'“”‘’\s]+|[<>"'“”‘’\s.,;]+$/g;

function splitUrls(text) {
  const seen = new Set();
  const urls = [];
  for (const raw of String(text).split(/[\s,;]+/)) {
    const cleaned = raw.replace(TRIM_EDGES, "");
    if (!cleaned) continue;
    const key = cleaned.toLowerCase().replace(/^https?:\/\//, "").replace(/\/$/, "");
    if (seen.has(key)) continue;
    seen.add(key);
    urls.push(cleaned);
  }
  return urls;
}

function looksLikeAddress(value) {
  const host = value.replace(/^https?:\/\//i, "").split("/")[0];
  if (!host || /\s/.test(host)) return false;
  if (host.startsWith("localhost") || host.includes(".")) return /[a-z0-9-]\.[a-z]{2,}/i.test(host);
  return false;
}

function readForm() {
  const urls = splitUrls($("urls").value);
  return { urls, bad: urls.filter((u) => !looksLikeAddress(u)) };
}

function estimateRuntimeText(count) {
  if (count <= 0) return "";
  const minutes = Math.max(1, Math.round((count * 3) / 60));
  if (minutes < 60) return `~${minutes} min`;
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  return m ? `~${h}h ${m}m` : `~${h}h`;
}

function urlHintKey(value) {
  return String(value ?? "")
    .trim()
    .replace(TRIM_EDGES, "")
    .toLowerCase()
    .replace(/^https?:\/\//, "")
    .replace(/\/$/, "");
}

function updateCount() {
  const { urls, bad } = readForm();
  const limit = appConfig.maxUrls;
  const count = $("url-count");
  count.textContent = `${urls.length.toLocaleString()} / ${limit.toLocaleString()}`;
  count.classList.toggle("over", urls.length > limit);

  let matchedHints = 0;
  if (state.csvLocationHints && state.csvLocationHints.size > 0) {
    for (const u of urls) {
      if (state.csvLocationHints.has(urlHintKey(u))) matchedHints += 1;
    }
  }

  const estimate = $("credit-estimate");
  if (urls.length > 0 && urls.length <= limit) {
    const bits = [
      `~${urls.length.toLocaleString()} Firecrawl ${urls.length === 1 ? "credit" : "credits"}`,
      estimateRuntimeText(urls.length),
    ];
    if (matchedHints > 0) {
      bits.push(`${matchedHints.toLocaleString()} with location hints`);
    }
    estimate.textContent = bits.join(" · ");
    estimate.hidden = false;
  } else {
    estimate.hidden = true;
  }

  const warning = $("url-warning");
  if (urls.length > limit) {
    warning.textContent = `Remove ${(urls.length - limit).toLocaleString()} to stay within ${limit.toLocaleString()}.`;
  } else if (bad.length > 0) {
    warning.textContent = `Not a web address: ${bad.slice(0, 3).join(", ")}${bad.length > 3 ? "…" : ""}`;
  } else {
    warning.textContent = "";
  }
}

function showFormError(message) {
  showBox("form-error", message);
}

/* ------------------------------------------------------------ recent rail */

let recentJobs = [];

/** Keeps the shared rail in sync while its own batch page polls. */
function rememberJob(job) {
  if (!job || typeof job.id !== "string") return;
  const entry = {
    id: job.id,
    createdAt: job.createdAt,
    total: job.total,
    done: job.done,
    failed: job.failed ?? 0,
    status: job.status,
    firstUrl: job.firstUrl ?? "",
  };
  recentJobs = [entry, ...recentJobs.filter((item) => item.id !== entry.id)]
    .sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1))
    .slice(0, RECENT_LIMIT);
  if (document.body.dataset.view === "home") renderRecent();
}

function renderRecent() {
  const list = recentJobs;
  $("recent-empty").hidden = list.length > 0;
  const ul = $("recent-list");
  clear(ul);

  for (const entry of list) {
    const status = STATUS_LABELS[entry.status] ?? entry.status;
    const label = entry.firstUrl
      ? entry.total > 1
        ? `${hostOf(entry.firstUrl)} + ${entry.total - 1}`
        : hostOf(entry.firstUrl)
      : `#${entry.id.slice(0, 8)}`;

    const itemBtn = el(
      "button",
      {
        class: "recent-item",
        type: "button",
        onclick: () => openJob(entry.id, { push: true }),
        title: `Open batch ${entry.id}`,
      },
      [
        el("div", { class: "recent-main" }, [
          el("div", { class: "recent-top" }, [
            el("span", { class: "status-pill", "data-tone": entry.status, text: status }),
            el("span", { class: "recent-domain mono", text: label }),
          ]),
          el("span", {
            class: "recent-meta",
            text: `${entry.done}/${entry.total} analysed · ${shortDate(entry.createdAt)}`,
          }),
        ]),
        svgIcon("chevron-right"),
      ],
    );
    ul.append(el("li", {}, itemBtn));
  }
}

/** The rail belongs to every visitor, so it always comes from the server. */
async function refreshRecentJobs() {
  try {
    const res = await api(`/v1/jobs?limit=${RECENT_LIMIT}`);
    if (res.ok && Array.isArray(res.data?.jobs)) {
      recentJobs = res.data.jobs.filter((entry) => entry && typeof entry.id === "string");
      if (document.body.dataset.view === "home") renderRecent();
    }
  } catch {
    // Keep the last list on screen when the network hiccups.
  }
}

/* -------------------------------------------------------------------- api */

async function api(path, options = {}) {
  const response = await fetch(path, {
    ...options,
    headers: { "content-type": "application/json", ...(options.headers ?? {}) },
  });
  const text = await response.text();
  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = null;
  }
  return { ok: response.ok, status: response.status, data };
}

function apiErrorMessage(result, fallback) {
  if (result.data && typeof result.data.error === "string") return result.data.error;
  if (result.status === 404) return "This batch has expired or does not exist.";
  return `${fallback} (HTTP ${result.status})`;
}

/* ------------------------------------------------------------------ views */

function loadSeenIndices(jobId) {
  try {
    const raw = JSON.parse(sessionStorage.getItem(`sitescout.seen.v1.${jobId}`) ?? "[]");
    if (!Array.isArray(raw)) return new Set();
    return new Set(raw.filter((n) => Number.isInteger(n) && n >= 0));
  } catch {
    return new Set();
  }
}

function saveSeenIndices(jobId, seenSet) {
  try {
    sessionStorage.setItem(`sitescout.seen.v1.${jobId}`, JSON.stringify([...seenSet]));
  } catch {
    // Ignore storage failures.
  }
}

function syncBackdrop() {
  const view = document.body.dataset.view;
  const jobOpen = view === "job" && state.selectedIndex !== null;
  const listOpen = view === "list" && listState.selectedKey !== null;
  const isDrawerWidth = window.matchMedia("(max-width: 1079px)").matches;
  const open = (jobOpen || listOpen) && isDrawerWidth;
  $("drawer-backdrop").hidden = !open;
  document.body.classList.toggle("drawer-open", open);
  for (const node of [$("topbar"), $("site-foot")]) {
    if (node) node.inert = open;
  }
  for (const node of [$("job-header"), $("control-strip"), $("job-ledger-col"), $("job-foot")]) {
    if (node) node.inert = jobOpen && isDrawerWidth;
  }
  for (const node of [$("list-header"), $("list-toolbar"), $("list-bulk"), $("list-ledger-col")]) {
    if (node) node.inert = listOpen && isDrawerWidth;
  }
}

function setView(name) {
  document.body.dataset.view = name;
  for (const [key, node] of Object.entries(views)) node.hidden = key !== name;
  if (name === "home") document.title = "SiteScout — Redesign Prospecting Workbench";
  if (name === "job") window.scrollTo({ top: 0, behavior: "smooth" });

  const nav = name === "lists" || name === "list" ? "lists" : "home";
  for (const link of document.querySelectorAll("[data-nav]")) {
    const active = link.dataset.nav === nav;
    link.classList.toggle("active", active);
    if (active) link.setAttribute("aria-current", "page");
    else link.removeAttribute("aria-current");
  }
  syncBackdrop();
}

function goHome(push = true) {
  stopPolling();
  stopCountdownLoop();
  state.jobId = null;
  state.job = null;
  state.notice = null;
  state.selectedIndex = null;
  state.renderedDossierKey = null;
  setView("home");
  if (push) history.pushState({ view: "home" }, "", "/");
  refreshRecentJobs();
  $("urls").focus({ preventScroll: true });
}

function openJob(id, { push = false, hydrateQuery = false } = {}) {
  if (!id) return;
  const changed = state.jobId !== id;
  state.jobId = id;
  state.failures = 0;
  if (changed) {
    state.selectedIndex = null;
    state.renderedDossierKey = null;
    state.lastLiveKey = "";
    state.seenIndices = loadSeenIndices(id);
    state.detailCache.clear();
    state.detailLoading.clear();
    state.detailErrors.clear();
    state.allSummaries = null;
    state.pageItems = [];
    state.pageTotal = 0;
    state.visibleRows = [];
    state.lastDoneFetched = -1;
    state.offset = 0;
    state.verdict = "";
    state.facets = null;
    state.facetsDone = -1;
    state.notice = null;
    resetJobView();
    if (hydrateQuery) {
      hydrateFiltersFromUrl(state, false);
      $("search").value = state.query;
      $("verdict-filter").value = state.verdict;
      syncPresetOptions(
        $("score-metric"),
        $("score-preset"),
        $("job-score-range"),
        $("score-min"),
        $("score-max"),
        state,
      );
      if (countSecondaryFilters(state) > 0) {
        state.mobileFiltersOpen = true;
        $("job-facets-row").classList.add("is-open");
        $("job-filters-toggle").setAttribute("aria-expanded", "true");
      }
    }
  }
  setView("job");
  if (push) history.pushState({ view: "job", id }, "", `/j/${id}`);
  tick();
}

function resetJobView() {
  $("job-status").textContent = "Loading";
  $("job-status").dataset.tone = "queued";
  $("job-title").textContent = "Batch";
  $("job-sub").textContent = "";
  $("progress-fill").style.setProperty("--progress", "0");
  $("progress").setAttribute("aria-valuenow", "0");
  $("progress-pct").textContent = "0%";
  $("progress-text").textContent = "Fetching batch status…";
  $("progress-band").dataset.tone = "queued";
  $("banner-resume").hidden = true;
  $("retry").hidden = true;
  $("job-pause").hidden = true;
  $("job-resume").hidden = true;
  $("job-cancel").hidden = true;
  $("job-danger-slot").hidden = true;
  $("job-add-list").hidden = true;
  clear($("job-totals"));
  clear($("results"));
  $("results-wrap").hidden = true;
  $("results-pager").hidden = true;
  $("toolbar").hidden = true;
  $("load-all").hidden = true;
  $("job-empty").hidden = true;
  $("job-foot").hidden = true;
  showBox("job-error", "");
  $("download").disabled = false;
  $("search").value = "";
  $("verdict-filter").value = "";
  $("sort").value = "index-asc";
  state.query = "";
  state.verdict = "";
  state.sort = "index-asc";
  state.region = "";
  state.city = "";
  state.scoreMetric = "design";
  state.scorePreset = "";
  state.minScore = null;
  state.maxScore = null;
  state.maxOp = "lte";
  state.mobileFiltersOpen = false;
  $("job-facets-row").classList.remove("is-open");
  $("job-filters-toggle").setAttribute("aria-expanded", "false");
  syncPresetOptions(
    $("score-metric"),
    $("score-preset"),
    $("job-score-range"),
    $("score-min"),
    $("score-max"),
    state,
  );
  populateLocationSelects($("region-filter"), $("city-filter"), null, "", "");
  $("job-match-count").textContent = "";
  $("job-clear-filters").hidden = true;
  closeJobDossier(false);
}

/* ---------------------------------------------------------------- polling */

function stopPolling() {
  if (state.timer) clearTimeout(state.timer);
  state.timer = null;
}

function stopCountdownLoop() {
  if (state.countdownInterval) clearInterval(state.countdownInterval);
  state.countdownInterval = null;
}

function syncCountdownLoop(job) {
  stopCountdownLoop();
  if (!job || (job.status !== "waiting" && job.status !== "paused" && !(Number(job.waiting) > 0))) {
    return;
  }
  state.countdownInterval = setInterval(() => {
    if (document.body.dataset.view !== "job" || !state.job) {
      stopCountdownLoop();
      return;
    }
    renderProgress(state.job);
  }, 1000);
}

function scheduleNext(delay = POLL_MS) {
  stopPolling();
  if (!state.jobId || document.hidden) return;
  state.timer = setTimeout(tick, delay);
}

async function tick() {
  const id = state.jobId;
  if (!id || state.inFlight) return;
  state.inFlight = true;
  try {
    const result = await api(`/v1/jobs/${encodeURIComponent(id)}`);
    if (state.jobId !== id) return;

    if (!result.ok) {
      const terminal = result.status === 404;
      state.failures += terminal ? 99 : 1;
      showBox(
        "job-error",
        apiErrorMessage(result, terminal ? "" : "Could not read the batch. It may still be running."),
      );
      if (!terminal && state.failures < 6) scheduleNext(POLL_MS * 2);
      return;
    }

    state.failures = 0;
    const job = result.data?.job;
    if (!job) {
      showBox("job-error", "The server sent an unexpected answer.");
      return;
    }
    renderJob(job);
    rememberJob(job);

    let loadedResults = true;
    if (job.done > 0 && job.done !== state.lastDoneFetched) {
      if (state.allSummaries === null) {
        loadedResults = await fetchResultsPage();
      } else if (job.status === "completed" || job.status === "cancelled") {
        loadedResults = await loadAllSummaries();
      }
      if (loadedResults) state.lastDoneFetched = job.done;
    }

    if (!loadedResults) {
      scheduleNext(3000);
    } else if (job.status === "completed" || job.status === "cancelled" || job.status === "failed") {
      stopPolling();
    } else if (job.status === "paused") {
      if (job.resumeAt) scheduleNext(PAUSED_POLL_MS);
      else stopPolling();
    } else {
      scheduleNext(POLL_MS);
    }
  } catch {
    if (state.jobId !== id) return;
    state.failures += 1;
    if (state.failures < 6) {
      showBox("job-error", "Connection dropped briefly. Reconnecting…");
      scheduleNext(POLL_MS * 2);
    } else {
      showBox(
        "job-error",
        "Could not reach the server. Your batch keeps running; reload the page in a moment.",
      );
    }
  } finally {
    state.inFlight = false;
  }
}

/* --------------------------------------------------------------- job view */

function renderJob(job) {
  state.job = job;
  showBox("job-error", "");

  const waiting = Number(job.waiting) || 0;
  const statusKey = job.status === "running" && waiting > 0 ? "waiting" : job.status;
  const chip = $("job-status");
  chip.textContent = STATUS_LABELS[statusKey] ?? job.status;
  chip.dataset.tone = statusKey;

  const first = job.firstUrl || job.urls?.[0] || "";
  $("job-title").textContent =
    job.total === 1 ? hostOf(first) : `${hostOf(first)} and ${(job.total - 1).toLocaleString()} more`;

  const sub = $("job-sub");
  clear(sub);
  const subBits = [`${job.total.toLocaleString()} ${job.total === 1 ? "site" : "sites"}`];
  if (job.createdAt) subBits.push(formatDate(job.createdAt));
  if (job.ttlDays) subBits.push(`kept ${job.ttlDays}d`);
  sub.append(document.createTextNode(`${subBits.join(" · ")} · batch `));
  sub.append(el("span", { class: "mono", text: job.id }));

  const liveKey = `${statusKey}:${job.status === "completed" ? job.done : ""}`;
  if (state.lastLiveKey !== liveKey) {
    state.lastLiveKey = liveKey;
    const liveNode = $("job-live");
    if (liveNode) {
      liveNode.textContent =
        job.status === "completed"
          ? `All ${job.total} websites analysed.`
          : `Batch status: ${STATUS_LABELS[statusKey] ?? job.status}.`;
    }
  }

  $("job-pause").hidden = !job.canPause;
  $("job-resume").hidden = !job.canResume;
  $("job-cancel").hidden = !job.canCancel;
  $("job-danger-slot").hidden = false;
  $("job-add-list").hidden = !(Number(job.done) > 0);

  renderProgress(job);
  syncCountdownLoop(job);
  renderTotals(job);
  renderJobFoot(job);

  if (state.pageItems.length > 0 || state.allSummaries !== null || Number(job.done) === 0) {
    renderResults(job);
  }

  document.title =
    job.status === "completed"
      ? `Batch of ${job.total} — SiteScout`
      : `Analysing ${job.done}/${job.total} — SiteScout`;
}

function renderProgress(job) {
  const total = Number(job.total) || 0;
  const done = Number(job.done) || 0;
  const waiting = Number(job.waiting) || 0;
  const percent = total > 0 ? Math.round((done / total) * 100) : 0;

  $("progress-fill").style.setProperty("--progress", String(percent / 100));
  $("progress").setAttribute("aria-valuenow", String(percent));
  $("progress-pct").textContent = `${percent}%`;

  const band = $("progress-band");
  const tone =
    job.status === "running" && waiting > 0 ? "waiting" : job.status || "queued";
  band.dataset.tone = tone;

  $("banner-resume").hidden = !job.canResume;
  const unfinished =
    job.status !== "completed" && job.status !== "cancelled" && done < total;
  const retry = $("retry");
  retry.hidden = !unfinished || !job.canRetry;
  retry.disabled = false;
  retry.textContent = done > 0 ? "Retry missing" : "Start analysis";

  const text = $("progress-text");
  if (state.notice && job.status !== "paused" && waiting === 0 && job.status !== "waiting") {
    text.textContent = state.notice;
    return;
  }

  if (job.status === "completed") {
    text.textContent = `All ${total.toLocaleString()} ${
      total === 1 ? "website" : "websites"
    } analysed${job.elapsed_s ? ` in ${formatDuration(job.elapsed_s)}` : ""}.`;
  } else if (job.status === "cancelled") {
    text.textContent = `Cancelled with ${done.toLocaleString()} of ${total.toLocaleString()} saved reports.`;
  } else if (job.status === "failed") {
    text.textContent = `Stopped at ${done.toLocaleString()} of ${total.toLocaleString()} analysed.`;
  } else if (job.status === "paused") {
    const base = cleanStatusText(job.statusMessage || "Batch paused.");
    const when = job.resumeAt ? countdown(job.resumeAt) : "";
    const clock = job.resumeAt ? shortTime(job.resumeAt) : "";
    text.textContent = `${done.toLocaleString()} / ${total.toLocaleString()} analysed · ${base}${
      when ? ` (resumes in ${when}${clock ? ` at ${clock}` : ""})` : ""
    }`;
  } else if (waiting > 0 || job.status === "waiting") {
    const when = countdown(job.next_retry_at);
    const clock = job.next_retry_at ? shortTime(job.next_retry_at) : "";
    const statusClean = cleanStatusText(job.statusMessage || "Quota cooldown active.");
    text.textContent = `${done.toLocaleString()} / ${total.toLocaleString()} analysed · ${statusClean}${
      when ? ` Retrying in ${when}${clock ? ` (${clock})` : ""}.` : ""
    } Safe to close this tab.`;
  } else if (done === 0) {
    text.textContent = `0 / ${total.toLocaleString()} analysed · first results arrive within ~30–60s. Safe to close this tab.`;
  } else {
    const remaining = total - done;
    const average = job.elapsed_s && done > 0 ? job.elapsed_s / done : 0;
    const eta = average > 0 ? ` · ~${formatDuration(average * remaining)} left` : "";
    text.textContent = `${done.toLocaleString()} / ${total.toLocaleString()} analysed${eta} · safe to close this tab.`;
  }
}

function renderTotals(job) {
  const host = $("job-totals");
  const done = Number(job.done) || 0;
  const totals = job.totals ?? {};

  const wanted = [];
  if (done > 0) wanted.push({ key: "", label: "All", count: done });
  for (const verdict of VERDICTS) {
    const count = Number(totals[verdict.key] ?? 0);
    if (count === 0 && state.verdict !== verdict.key) continue;
    wanted.push({ key: verdict.key, label: verdict.label, count });
  }

  const existing = [...host.children];
  const sameShape =
    existing.length === wanted.length &&
    wanted.every((entry, idx) => (existing[idx].dataset.verdict ?? "") === entry.key);

  if (sameShape) {
    wanted.forEach((entry, idx) => {
      const btn = existing[idx];
      btn.setAttribute("aria-pressed", state.verdict === entry.key ? "true" : "false");
      const countNode = btn.querySelector(".tab-count");
      const formatted = entry.count.toLocaleString();
      if (countNode && countNode.textContent !== formatted) countNode.textContent = formatted;
    });
    return;
  }

  clear(host);
  for (const entry of wanted) {
    host.append(
      el(
        "button",
        {
          class: "verdict-tab",
          type: "button",
          "aria-pressed": state.verdict === entry.key ? "true" : "false",
          dataset: entry.key ? { verdict: entry.key } : {},
          onclick: () => applyVerdictFilter(entry.key),
        },
        [
          el("span", { text: entry.label }),
          el("span", { class: "tab-count", text: entry.count.toLocaleString() }),
        ],
      ),
    );
  }
}

function applyVerdictFilter(verdictKey) {
  state.verdict = verdictKey;
  $("verdict-filter").value = verdictKey;
  state.offset = 0;
  if (state.job) renderTotals(state.job);
  syncFiltersToUrl(state, false);
  if (state.allSummaries !== null && state.job) {
    renderResults(state.job);
  } else {
    fetchResultsPage();
  }
}

function updateJobFilterControls(doneCount, matchedCount) {
  const facetSource = state.allSummaries !== null ? computeFacetData(state.allSummaries) : state.facets;
  populateLocationSelects($("region-filter"), $("city-filter"), facetSource, state.region, state.city);
  syncPresetOptions(
    $("score-metric"),
    $("score-preset"),
    $("job-score-range"),
    $("score-min"),
    $("score-max"),
    state,
  );
  const totalActive = countAllFilters(state, false);
  const secActive = countSecondaryFilters(state);
  const matchNode = $("job-match-count");
  if (doneCount > 0) {
    matchNode.textContent =
      totalActive > 0
        ? `${matchedCount.toLocaleString()} / ${doneCount.toLocaleString()} match`
        : `${doneCount.toLocaleString()} total`;
  } else {
    matchNode.textContent = "";
  }
  $("job-clear-filters").hidden = totalActive === 0;
  const toggle = $("job-filters-toggle");
  toggle.textContent = secActive > 0 ? `Filters (${secActive})` : "Filters";
}

function resetJobFilters() {
  state.verdict = "";
  state.query = "";
  state.region = "";
  state.city = "";
  state.scoreMetric = "design";
  state.scorePreset = "";
  state.minScore = null;
  state.maxScore = null;
  state.maxOp = "lte";
  state.offset = 0;
  $("search").value = "";
  $("verdict-filter").value = "";
  if (state.job) renderTotals(state.job);
  syncFiltersToUrl(state, false);
  if (state.allSummaries !== null && state.job) {
    renderResults(state.job);
  } else {
    fetchResultsPage();
  }
}

function renderJobFoot(job) {
  const foot = $("job-foot");
  const note = $("job-foot-note");
  if (job.status === "completed" || job.status === "cancelled") {
    note.textContent = `Reports remain accessible via this link and JSON export for ${
      job.ttlDays ?? 30
    } days.`;
    foot.hidden = false;
  } else {
    foot.hidden = true;
  }
}

async function fetchResultsPage() {
  const id = state.jobId;
  if (!id) return false;
  const params = new URLSearchParams({
    offset: String(state.offset),
    limit: String(PAGE_SIZE),
  });
  appendFilterParams(params, state, false);
  const doneNow = Number(state.job?.done) || 0;
  if (state.facets === null || state.facetsDone !== doneNow) {
    params.set("facets", "1");
  }

  try {
    const result = await api(`/v1/jobs/${encodeURIComponent(id)}/results?${params.toString()}`);
    if (state.jobId !== id) return false;
    if (!result.ok || !result.data) {
      showBox("job-error", apiErrorMessage(result, "Could not load website summaries. Retrying…"));
      return false;
    }
    state.pageItems = Array.isArray(result.data.results) ? result.data.results : [];
    state.pageTotal = Number(result.data.total ?? state.pageItems.length) || 0;
    if (result.data.facets) {
      state.facets = result.data.facets;
      state.facetsDone = doneNow;
    }
    showBox("job-error", "");
    if (state.job) renderResults(state.job);
    return true;
  } catch {
    if (state.jobId === id) {
      showBox("job-error", "Could not load website summaries. Retrying…");
    }
    return false;
  }
}

async function loadAllSummaries() {
  const id = state.jobId;
  if (!id || state.loadingAll) return false;
  state.loadingAll = true;
  const btn = $("load-all");
  btn.disabled = true;

  const collected = [];
  let offset = 0;
  try {
    for (;;) {
      if (state.jobId !== id) return false;
      const params = new URLSearchParams({ offset: String(offset), limit: "100" });
      if (offset === 0) params.set("facets", "1");
      const res = await api(`/v1/jobs/${encodeURIComponent(id)}/results?${params.toString()}`);
      if (!res.ok || !res.data) {
        showBox("job-error", apiErrorMessage(res, "Could not load all website summaries."));
        return false;
      }
      if (res.data.facets) {
        state.facets = res.data.facets;
        state.facetsDone = Number(state.job?.done) || collected.length;
      }
      const chunk = Array.isArray(res.data.results) ? res.data.results : [];
      collected.push(...chunk);
      const total = Number(res.data.total ?? collected.length) || collected.length;
      btn.textContent = `Loading ${collected.length}/${total}…`;
      if (res.data.next_offset === null || res.data.next_offset === undefined || chunk.length === 0) {
        state.pageTotal = total;
        break;
      }
      offset = res.data.next_offset;
    }
    if (state.jobId === id) {
      state.allSummaries = collected;
      state.offset = 0;
      showBox("job-error", "");
      if (state.job) renderResults(state.job);
      return true;
    }
    return false;
  } catch {
    if (state.jobId === id) {
      showBox("job-error", "Could not load all website summaries.");
    }
    return false;
  } finally {
    state.loadingAll = false;
    btn.disabled = false;
    btn.textContent = "Load all";
  }
}

async function fetchDetail(index, { silent = false } = {}) {
  const id = state.jobId;
  if (!id || index === null || index === undefined) return;
  if (state.detailCache.has(index) || state.detailLoading.has(index)) return;
  state.detailLoading.add(index);
  try {
    const res = await api(`/v1/jobs/${encodeURIComponent(id)}/results/${index}`);
    if (state.jobId !== id) return;
    if (!res.ok || !res.data?.report) {
      state.detailErrors.set(index, apiErrorMessage(res, "Could not load full report."));
    } else {
      state.detailErrors.delete(index);
      state.detailCache.set(index, res.data.report);
    }
  } catch {
    if (state.jobId === id) state.detailErrors.set(index, "Could not reach the server.");
  } finally {
    state.detailLoading.delete(index);
    if (!silent && state.jobId === id && state.selectedIndex === index) {
      renderJobDossier();
    }
  }
}

function matchesSummaryQuery(item, query) {
  if (!query) return true;
  const haystack = [
    item.input_url,
    item.final_url,
    item.business_name,
    item.business_title,
    item.city,
    item.region,
    item.category,
    item.platform,
    item.reason,
  ]
    .filter(Boolean)
    .join(" ")
    .toLowerCase();
  return haystack.includes(query);
}

function sortedSummaries(items) {
  const list = [...items];
  const need = (r) =>
    typeof r.need_score === "number" ? r.need_score : Number.NEGATIVE_INFINITY;
  const quality = (r) =>
    typeof r.design_quality === "number" ? r.design_quality : Number.POSITIVE_INFINITY;
  switch (state.sort) {
    case "need-desc":
      list.sort((a, b) => need(b) - need(a) || a.index - b.index);
      break;
    case "quality-asc":
      list.sort((a, b) => quality(a) - quality(b) || need(b) - need(a));
      break;
    case "url-asc":
      list.sort((a, b) =>
        String(a.input_url ?? "").localeCompare(String(b.input_url ?? ""), undefined, {
          numeric: true,
        }),
      );
      break;
    default:
      list.sort((a, b) => a.index - b.index);
  }
  return list;
}

function renderResults(job) {
  const doneCount = Number(job.done) || 0;
  const source = state.allSummaries ?? state.pageItems;
  const query = state.query.trim().toLowerCase();
  const filtered = sortedSummaries(
    state.allSummaries !== null
      ? source.filter(
          (item) =>
            (!state.verdict || item.verdict === state.verdict) &&
            matchesLocationAndScore(item, state) &&
            matchesSummaryQuery(item, query),
        )
      : source,
  );

  let pageRows = filtered;
  let totalForPager = state.pageTotal;
  if (state.allSummaries !== null) {
    totalForPager = filtered.length;
    if (state.offset >= totalForPager) state.offset = 0;
    pageRows = filtered.slice(state.offset, state.offset + PAGE_SIZE);
  }
  state.visibleRows = pageRows;

  updateJobFilterControls(doneCount, totalForPager);

  const listNode = $("results");
  const existingChildren = [...listNode.children];
  const sameIndices =
    existingChildren.length === pageRows.length &&
    pageRows.every((item, idx) => Number(existingChildren[idx].dataset.index) === item.index);

  if (sameIndices) {
    pageRows.forEach((item, idx) => {
      const li = existingChildren[idx];
      const isSelected = state.selectedIndex === item.index;
      const isSeen = state.seenIndices.has(item.index);
      li.classList.toggle("is-selected", isSelected);
      li.classList.toggle("is-seen", isSeen);
      const btn = li.querySelector(".row-inspect-btn");
      if (btn) btn.setAttribute("aria-expanded", isSelected ? "true" : "false");
      const scorePair = rowScorePair(item, state.scoreMetric);
      const pri = li.querySelector(".score-primary");
      const sec = li.querySelector(".score-secondary");
      const mob = li.querySelector(".row-mobile-score");
      if (pri && pri.textContent !== scorePair.primary) pri.textContent = scorePair.primary;
      if (sec && sec.textContent !== scorePair.secondary) sec.textContent = scorePair.secondary;
      if (mob && mob.textContent !== scorePair.compact) mob.textContent = scorePair.compact;
    });
  } else {
    clear(listNode);
    for (const item of pageRows) {
      listNode.append(summaryRowNode(item));
    }
  }

  $("toolbar").hidden = doneCount === 0 && source.length === 0;
  $("results-wrap").hidden = pageRows.length === 0;

  const loadAllBtn = $("load-all");
  const canLoadAll =
    doneCount > PAGE_SIZE &&
    state.allSummaries === null &&
    (state.pageTotal > state.pageItems.length || doneCount > PAGE_SIZE);
  loadAllBtn.hidden = !canLoadAll;
  if (canLoadAll && !state.loadingAll) {
    loadAllBtn.textContent = `Load all ${doneCount.toLocaleString()}`;
  }

  const pager = $("results-pager");
  const totalPages = Math.max(1, Math.ceil(totalForPager / PAGE_SIZE));
  const currentPage = Math.floor(state.offset / PAGE_SIZE) + 1;
  pager.hidden = totalForPager <= PAGE_SIZE;
  $("page-info").textContent = `Page ${currentPage} of ${totalPages} (${totalForPager.toLocaleString()} rows)`;
  $("page-prev").disabled = state.offset <= 0;
  $("page-next").disabled = state.offset + PAGE_SIZE >= totalForPager;

  const empty = $("job-empty");
  if (doneCount === 0) {
    empty.textContent =
      job.status === "completed" || job.status === "cancelled"
        ? "This batch has no saved reports."
        : "Waiting for the first site to finish. Reports appear here automatically as chunks complete.";
    empty.hidden = false;
  } else if (pageRows.length === 0) {
    empty.textContent =
      state.region && state.region !== UNKNOWN_LOC
        ? `No websites match ${state.city ? `${state.city}, ` : ""}${state.region} with the current filters. Try Clear filters.`
        : "No websites match these filters. Try Clear filters.";
    empty.hidden = false;
  } else {
    empty.hidden = true;
  }

  if (state.selectedIndex !== null) {
    const cacheReady = state.detailCache.has(state.selectedIndex) || state.detailErrors.has(state.selectedIndex);
    const cacheKey = `${state.selectedIndex}:${cacheReady ? "1" : "0"}:${state.visibleRows.length}`;
    if (state.renderedDossierKey !== cacheKey) renderJobDossier();
  }
}

function selectJobItem(index, { scroll = false, focusDrawer = true } = {}) {
  const wasClosed = state.selectedIndex === null;
  state.selectedIndex = index;
  state.seenIndices.add(index);
  if (state.jobId) saveSeenIndices(state.jobId, state.seenIndices);
  state.renderedDossierKey = null;
  fetchDetail(index);

  // Preload adjacent visible reports for instantaneous J/K stepping.
  const pos = state.visibleRows.findIndex((row) => row.index === index);
  if (pos > 0) fetchDetail(state.visibleRows[pos - 1].index, { silent: true });
  if (pos >= 0 && pos + 1 < state.visibleRows.length) {
    fetchDetail(state.visibleRows[pos + 1].index, { silent: true });
  }

  let selectedLi = null;
  for (const li of $("results").children) {
    const rowIdx = Number(li.dataset.index);
    const active = rowIdx === index;
    li.classList.toggle("is-selected", active);
    if (active) {
      li.classList.add("is-seen");
      selectedLi = li;
    }
    const btn = li.querySelector(".row-inspect-btn");
    if (btn) btn.setAttribute("aria-expanded", active ? "true" : "false");
  }

  if (scroll && selectedLi) {
    selectedLi.scrollIntoView({ block: "nearest", behavior: "smooth" });
  }

  renderJobDossier();
  syncDossierGeometry();
  if (focusDrawer && wasClosed && window.matchMedia("(max-width: 1079px)").matches) {
    $("job-dossier").querySelector('[aria-label="Close inspector"]')?.focus({ preventScroll: true });
  }
}

function closeJobDossier(focusRow = false) {
  const closedIdx = state.selectedIndex;
  state.selectedIndex = null;
  state.renderedDossierKey = null;
  $("job-workbench").classList.remove("has-dossier");
  $("job-dossier").hidden = true;
  clear($("job-dossier"));
  syncBackdrop();
  for (const li of $("results").children) {
    li.classList.remove("is-selected");
    const btn = li.querySelector(".row-inspect-btn");
    if (btn) btn.setAttribute("aria-expanded", "false");
    if (focusRow && Number(li.dataset.index) === closedIdx) {
      btn?.focus({ preventScroll: true });
    }
  }
}

function summaryRowNode(item) {
  const verdict = verdictMeta(item.verdict);
  const url = item.final_url || item.input_url || "";
  const isSelected = state.selectedIndex === item.index;
  const isSeen = state.seenIndices.has(item.index);
  const scores = rowScorePair(item, state.scoreMetric);
  const locText = formatLocationShort(item);
  const bizLine = [item.business_name, locText].filter(Boolean).join(" · ");

  const inspectBtn = el(
    "button",
    {
      class: "row-inspect-btn",
      type: "button",
      "aria-expanded": isSelected ? "true" : "false",
      "aria-label": `Inspect report for ${hostOf(url)}`,
      onclick: (event) => {
        event.stopPropagation();
        if (state.selectedIndex === item.index) closeJobDossier(true);
        else selectJobItem(item.index);
      },
    },
    [el("span", { text: "Inspect" }), svgIcon("chevron-right")],
  );

  const href = siteHref(url);
  const openLink = href
    ? el(
        "a",
        {
          class: "row-open-link",
          href,
          target: "_blank",
          rel: "noopener noreferrer",
          title: `Open ${url} in new tab`,
          "aria-label": `Open ${hostOf(url)} in new tab`,
          onclick: (event) => event.stopPropagation(),
        },
        [svgIcon("external")],
      )
    : null;

  const li = el(
    "li",
    {
      class: `ledger-row${isSelected ? " is-selected" : ""}${isSeen ? " is-seen" : ""}`,
      tabindex: "0",
      dataset: { index: String(item.index) },
      onclick: () => selectJobItem(item.index),
      onkeydown: (event) => {
        if (event.target !== event.currentTarget) return;
        if (event.key === "Enter" || event.key === " ") {
          event.preventDefault();
          selectJobItem(item.index);
        }
      },
    },
    el("div", { class: "ledger-row-inner" }, [
      el("div", { class: "row-verdict-col" }, [
        el("span", { class: "verdict-badge", "data-tone": verdict.tone, text: verdict.label }),
        el("span", { class: "row-mobile-score mono", text: scores.compact }),
      ]),
      el("div", { class: "row-site-col" }, [
        el("span", {
          class: "inspected-dot",
          title: isSeen ? "Inspected" : "Not yet inspected",
        }),
        el("div", { class: "row-title-line" }, [
          el("span", { class: "row-host", text: hostOf(url), title: url }),
        ]),
        bizLine
          ? el("span", { class: "row-biz" }, [
              item.business_name ? document.createTextNode(item.business_name) : null,
              item.business_name && locText ? document.createTextNode(" · ") : null,
              locText ? el("span", { class: "row-location", text: locText }) : null,
            ])
          : null,
        el("span", { class: "row-reason", text: item.reason || "—", title: item.reason || "" }),
      ]),
      el("div", { class: "row-score-col" }, [
        el("span", { class: "score-primary", text: scores.primary }),
        scores.secondary ? el("span", { class: "score-secondary", text: scores.secondary }) : null,
      ]),
      el("div", { class: "row-actions-col" }, [inspectBtn, openLink]),
    ]),
  );
  return li;
}

function replaceDossierContent(host, head, bodyChildren) {
  const active = document.activeElement;
  const hadFocus = Boolean(active && host.contains(active));
  const navKey = hadFocus ? active.closest?.("[data-dossier-nav]")?.dataset?.dossierNav : null;

  clear(host);
  host.append(head, el("div", { class: "dossier-body" }, bodyChildren));

  if (hadFocus) {
    const candidate = navKey ? host.querySelector(`[data-dossier-nav="${navKey}"]`) : null;
    const target =
      candidate && !candidate.disabled
        ? candidate
        : host.querySelector('[data-dossier-nav="close"]');
    target?.focus({ preventScroll: true });
  }
}

function renderJobDossier() {
  const index = state.selectedIndex;
  const host = $("job-dossier");
  if (index === null) {
    closeJobDossier(false);
    return;
  }

  const item =
    state.visibleRows.find((r) => r.index === index) ??
    state.pageItems.find((r) => r.index === index) ??
    (state.allSummaries ?? []).find((r) => r.index === index);
  const report = state.detailCache.get(index);
  const err = state.detailErrors.get(index);

  $("job-workbench").classList.add("has-dossier");
  host.hidden = false;
  syncBackdrop();
  state.renderedDossierKey = `${index}:${report || err ? "1" : "0"}:${state.visibleRows.length}`;

  const rows = state.visibleRows;
  const pos = rows.findIndex((r) => r.index === index);
  const prevItem = pos > 0 ? rows[pos - 1] : null;
  const nextItem = pos >= 0 && pos + 1 < rows.length ? rows[pos + 1] : null;

  const url = report?.final_url || report?.input_url || item?.final_url || item?.input_url || "";
  const href = siteHref(url);
  const verdict = verdictMeta(report?.verdict || item?.verdict || "UNSCORED");
  const businessName = report?.business?.name || item?.business_name || "";

  const closeBtn = el(
    "button",
    {
      class: "icon-btn",
      type: "button",
      "aria-label": "Close inspector",
      dataset: { dossierNav: "close" },
      onclick: () => closeJobDossier(true),
    },
    svgIcon("close"),
  );

  const prevBtn = el(
    "button",
    {
      class: "step-btn",
      type: "button",
      disabled: !prevItem,
      title: "Previous website (K)",
      dataset: { dossierNav: "prev" },
      onclick: () => prevItem && selectJobItem(prevItem.index),
    },
    [svgIcon("chevron-left"), el("span", { text: "Prev" })],
  );

  const nextBtn = el(
    "button",
    {
      class: "step-btn",
      type: "button",
      disabled: !nextItem,
      title: "Next website (J)",
      dataset: { dossierNav: "next" },
      onclick: () => nextItem && selectJobItem(nextItem.index),
    },
    [el("span", { text: "Next" }), svgIcon("chevron-right")],
  );

  const head = el("div", { class: "dossier-head" }, [
    el("div", { class: "dossier-nav-row" }, [
      el("div", { class: "dossier-step-group" }, [
        prevBtn,
        el("span", {
          class: "dossier-pos mono",
          text: pos >= 0 ? `${pos + 1} / ${rows.length}` : "",
        }),
        nextBtn,
      ]),
      el("div", { class: "dossier-step-group" }, [
        href
          ? el(
              "a",
              {
                class: "btn btn-secondary btn-sm",
                href,
                target: "_blank",
                rel: "noopener noreferrer",
                dataset: { dossierNav: "visit" },
              },
              [el("span", { text: "Visit site" }), svgIcon("external")],
            )
          : null,
        closeBtn,
      ]),
    ]),
    el("div", { class: "dossier-title-block" }, [
      el("div", { class: "dossier-domain-row" }, [
        el("h2", { class: "dossier-host", text: hostOf(url) || "Website" }),
        el("span", { class: "verdict-badge", "data-tone": verdict.tone, text: verdict.label }),
      ]),
      businessName ? el("p", { class: "dossier-biz", text: businessName }) : null,
    ]),
  ]);

  let bodyChildren;
  if (report) {
    bodyChildren = resultSections(report, item ? { city: item.city, region: item.region, postal_code: item.postal_code, source: item.location_source } : null);
  } else if (err) {
    bodyChildren = [el("div", { class: "alert-box", "data-tone": "bad", role: "alert", text: err })];
  } else {
    bodyChildren = [el("p", { class: "hint", text: "Loading detailed website report…" })];
  }

  replaceDossierContent(host, head, bodyChildren);
}

function resultSections(report, fallbackLocation = null) {
  const sections = [];

  const opening = report.outreach?.opening_line;
  if (opening) {
    const copyPitchBtn = el(
      "button",
      {
        class: "pitch-copy-btn",
        type: "button",
        onclick: (event) => copyTextWithFeedback(opening, event.currentTarget, "Copy pitch"),
      },
      [svgIcon("copy"), el("span", { text: "Copy pitch" })],
    );
    sections.push(
      el("div", { class: "pitch-band" }, [
        el("div", { class: "pitch-head" }, [
          el("span", { class: "section-heading", text: "Draft opening line (edit before sending)" }),
          copyPitchBtn,
        ]),
        el("p", { class: "pitch-text", text: opening }),
      ]),
    );
  }

  const contact = contactNodes(report);
  if (contact) sections.push(dossierSection("Contact routes", contact));

  const reasons = report.reasons ?? [];
  if (reasons.length > 0) {
    sections.push(
      dossierSection(
        "Why this verdict",
        el(
          "ul",
          { class: "reasons-list" },
          reasons.map((reason) => el("li", { text: reason })),
        ),
      ),
    );
  }

  const meta = [];
  if (typeof report.need_score === "number") {
    const visual = report.scores?.visual?.score_0_to_10;
    meta.push(kv("Redesign need", `${num(report.need_score)} / 1.00`));
    meta.push(
      kv(
        "Visual appeal",
        typeof visual === "number"
          ? `${num(visual, 1)} / 10`
          : `${num(report.design_quality * 10, 1)} / 10`,
      ),
    );
    meta.push(kv("Model confidence", `${num((report.model_confidence ?? 0) * 100, 0)}%`));
  }
  if (report.design_era?.name) meta.push(kv("Design era", humanLabel(report.design_era.name)));
  if (report.category?.name) {
    meta.push(
      kv(
        "Category",
        `${humanLabel(report.category.name)}${
          typeof report.category.confidence === "number"
            ? ` (${num(report.category.confidence * 100, 0)}%)`
            : ""
        }`,
      ),
    );
  }
  if (report.signals?.platform) meta.push(kv("Platform", humanLabel(report.signals.platform)));
  const locFormatted = formatLocationFull(report.location ?? report.signals?.location ?? fallbackLocation);
  if (locFormatted) meta.push(kv("Location", locFormatted));
  if (report.analyzed_at) meta.push(kv("Analysed", formatDate(report.analyzed_at)));
  if (meta.length > 0) {
    sections.push(el("dl", { class: "metrics-grid" }, meta));
  }

  const scores = report.scores;
  if (scores && typeof scores === "object") {
    const rows = Object.keys(SCORE_LABELS)
      .filter((key) => scores[key])
      .map((key) => {
        const value = Number(scores[key].score_0_to_10) || 0;
        const tone = toneForScore(value);
        const detail = [
          scores[key].label,
          typeof scores[key].confidence === "number"
            ? `${Math.round(scores[key].confidence * 100)}%`
            : "",
        ]
          .filter(Boolean)
          .join(" · ");
        return el("div", { class: "grade-item" }, [
          el("div", { class: "grade-label-row" }, [
            el("span", {}, [
              el("span", { class: "grade-name", text: SCORE_LABELS[key] }),
              detail ? el("span", { class: "grade-sub", text: ` · ${detail}` }) : null,
            ]),
            el("span", { class: "grade-val", text: `${value.toFixed(1)} / 10` }),
          ]),
          el("div", { class: "meter-track" }, [
            el("span", {
              class: "meter-fill",
              "data-tone": tone,
              style: `--pct:${Math.max(3, Math.min(100, value * 10))}%`,
            }),
          ]),
        ]);
      });
    if (rows.length > 0) {
      sections.push(
        dossierSection("Design grades (0–10, higher = better)", el("div", { class: "grades-list" }, rows)),
      );
    }
  }

  const issues = (report.issues ?? []).filter((issue) => issue && issue.label);
  if (issues.length > 0 && (report.verdict === "REACH_OUT" || report.verdict === "MAYBE")) {
    sections.push(
      dossierSection(
        "Talking points",
        el(
          "ul",
          { class: "pill-list" },
          issues.slice(0, 6).map((issue) => el("li", { class: "tag-chip", text: issue.label })),
        ),
      ),
    );
  }

  const checks = report.signals?.checks ?? [];
  if (checks.length > 0) {
    sections.push(
      dossierSection(
        "Technical checks",
        el(
          "ul",
          { class: "pill-list" },
          checks.map((check) =>
            el(
              "li",
              { class: "tag-chip", "data-tone": check.ok ? "good" : "bad" },
              [svgIcon(check.ok ? "check" : "cross"), el("span", { text: check.text })],
            ),
          ),
        ),
      ),
    );
  }

  const warnings = report.warnings ?? [];
  if (warnings.length > 0) {
    sections.push(
      dossierSection(
        "Caveats",
        el(
          "ul",
          { class: "warnings-list" },
          warnings.map((warning) => el("li", { text: warning })),
        ),
      ),
    );
  }

  const elapsed = report.elapsed_s;
  if (typeof elapsed === "number") {
    sections.push(
      el("p", {
        class: "hint",
        text: `${report.from_cache ? "Cached result" : `Checked in ${formatDuration(elapsed)}`}`,
      }),
    );
  }

  return sections;
}

function dossierSection(title, content) {
  return el("section", { class: "dossier-section" }, [
    el("h3", { class: "section-heading", text: title }),
    content,
  ]);
}

function kv(term, value) {
  return el("div", { class: "metric-cell" }, [
    el("dt", { text: term }),
    el("dd", { text: String(value) }),
  ]);
}

function contactNodes(report) {
  const contact = report.contact ?? {};
  const links = [];
  for (const email of contact.emails ?? []) {
    links.push(
      el("li", {}, [
        el("a", { class: "contact-chip mono", href: `mailto:${email}`, text: email }),
      ]),
    );
  }
  for (const phone of contact.phones ?? []) {
    const dial = String(phone).replace(/[^\d+]/g, "");
    links.push(el("li", {}, el("a", { class: "contact-chip mono", href: `tel:${dial}`, text: phone })));
  }
  if (contact.whatsapp) {
    const digits = String(contact.whatsapp).replace(/[^\d]/g, "");
    links.push(
      el(
        "li",
        {},
        el("a", {
          class: "contact-chip",
          href: `https://wa.me/${digits}`,
          text: `WhatsApp ${contact.whatsapp}`,
          target: "_blank",
          rel: "noopener noreferrer",
        }),
      ),
    );
  }
  if (contact.contact_page) {
    links.push(
      el(
        "li",
        {},
        el(
          "a",
          {
            class: "contact-chip",
            href: contact.contact_page,
            target: "_blank",
            rel: "noopener noreferrer",
          },
          [el("span", { text: "Contact page" }), svgIcon("external")],
        ),
      ),
    );
  }
  if (contact.has_form) {
    links.push(
      el("li", { class: "contact-note" }, [
        svgIcon("check"),
        el("span", { text: "Contact form available on site" }),
      ]),
    );
  }
  for (const [network, href] of Object.entries(contact.social ?? {})) {
    links.push(
      el(
        "li",
        {},
        el(
          "a",
          {
            class: "contact-chip",
            href,
            target: "_blank",
            rel: "noopener noreferrer",
          },
          [el("span", { text: humanLabel(network) }), svgIcon("external")],
        ),
      ),
    );
  }
  if (links.length === 0) return null;
  return el("ul", { class: "contact-grid" }, links);
}

/* ----------------------------------------------------------------- actions */

async function submitBatch(event) {
  event.preventDefault();
  showFormError("");
  const { urls, bad } = readForm();
  const limit = appConfig.maxUrls;

  if (urls.length === 0) return showFormError("Paste at least one website address.");
  if (urls.length > limit) {
    return showFormError(
      `At most ${limit.toLocaleString()} websites per batch. Remove ${(urls.length - limit).toLocaleString()}.`,
    );
  }
  if (bad.length > 0) {
    const shown = bad.slice(0, 5).join(", ");
    const more = bad.length > 5 ? ` and ${bad.length - 5} more` : "";
    return showFormError(`Not a valid web address: ${shown}${more}.`);
  }

  const button = $("submit");
  const label = button.textContent;
  button.disabled = true;
  button.textContent = "Saving batch…";

  try {
    const locations = {};
    if (state.csvLocationHints && state.csvLocationHints.size > 0) {
      for (const u of urls) {
        const hit = state.csvLocationHints.get(urlHintKey(u));
        if (hit) locations[u] = hit;
      }
    }
    const payload = { urls, fresh: $("fresh").checked };
    if (Object.keys(locations).length > 0) payload.locations = locations;
    const result = await api("/v1/jobs", {
      method: "POST",
      body: JSON.stringify(payload),
    });
    if (!result.ok) {
      const retryAfter = result.data?.retry_after_s;
      const suffix = retryAfter ? ` Try again in ${formatDuration(retryAfter)}.` : "";
      showFormError(apiErrorMessage(result, "The batch could not be saved.") + suffix);
      return;
    }
    const job = result.data?.job;
    if (!job?.id) {
      showFormError("The server saved the batch but did not return its link. Try again.");
      return;
    }
    const notice = result.data.warning ?? null;
    $("urls").value = "";
    state.csvLocationHints.clear();
    updateCount();
    openJob(job.id, { push: true });
    state.notice = notice;
    if (notice && state.job) renderProgress(state.job);
  } catch {
    showFormError("Could not reach the server. Check your connection and try again.");
  } finally {
    button.disabled = false;
    button.textContent = label;
  }
}

async function pauseCurrentJob() {
  if (!state.jobId) return;
  const button = $("job-pause");
  button.disabled = true;
  try {
    const res = await api(`/v1/jobs/${encodeURIComponent(state.jobId)}/pause`, {
      method: "POST",
      body: "{}",
    });
    if (!res.ok) {
      showBox("job-error", apiErrorMessage(res, "Could not pause this batch."));
      return;
    }
    if (res.data?.job) renderJob(res.data.job);
  } catch {
    showBox("job-error", "Could not reach the server.");
  } finally {
    button.disabled = false;
  }
}

async function resumeCurrentJob() {
  if (!state.jobId) return;
  const btns = [$("job-resume"), $("banner-resume")];
  btns.forEach((b) => {
    b.disabled = true;
  });
  try {
    const res = await api(`/v1/jobs/${encodeURIComponent(state.jobId)}/resume`, {
      method: "POST",
      body: "{}",
    });
    if (!res.ok) {
      showBox("job-error", apiErrorMessage(res, "Could not resume this batch."));
      return;
    }
    state.notice = null;
    if (res.data?.job) renderJob(res.data.job);
    scheduleNext(2000);
  } catch {
    showBox("job-error", "Could not reach the server.");
  } finally {
    btns.forEach((b) => {
      b.disabled = false;
    });
  }
}

function cancelCurrentJob() {
  if (!state.jobId) return;
  const jobId = state.jobId;
  confirmAction({
    title: "Cancel batch",
    message: "Stop remaining websites? Completed reports stay saved for 30 days.",
    label: "Cancel batch",
    run: async () => {
      const res = await api(`/v1/jobs/${encodeURIComponent(jobId)}/cancel`, {
        method: "POST",
        body: "{}",
      });
      if (!res.ok) {
        modalError(apiErrorMessage(res, "Could not cancel this batch."));
        return false;
      }
      if (state.jobId === jobId && res.data?.job) renderJob(res.data.job);
      stopPolling();
      stopCountdownLoop();
    },
  });
}

function deleteCurrentJob() {
  if (!state.jobId) return;
  const jobId = state.jobId;
  const running = state.job && state.job.status !== "completed";
  confirmAction({
    title: "Delete batch",
    message: running
      ? "Stop this batch and permanently delete it and its reports? This cannot be undone. Copies already added to a list stay."
      : "Permanently delete this batch and all its reports? This cannot be undone. Copies already added to a list stay.",
    label: "Delete batch",
    run: async () => {
      const res = await api(`/v1/jobs/${encodeURIComponent(jobId)}`, { method: "DELETE" });
      if (!res.ok) {
        modalError(apiErrorMessage(res, "Could not delete this batch."));
        return false;
      }
      stopPolling();
      stopCountdownLoop();
      recentJobs = recentJobs.filter((entry) => entry.id !== jobId);
      goHome();
    },
  });
}

function formatBytes(bytes) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

async function downloadJobJson() {
  const id = state.jobId;
  if (!id) return;
  const btn = $("download");
  const labelNode = btn.querySelector("span") ?? btn;
  btn.disabled = true;
  labelNode.textContent = "Downloading…";
  try {
    const response = await fetch(`/v1/jobs/${encodeURIComponent(id)}/report.json`);
    if (!response.ok) {
      showBox("job-error", `Download failed (HTTP ${response.status}).`);
      labelNode.textContent = "JSON";
      return;
    }
    let blob;
    if (response.body && typeof response.body.getReader === "function") {
      const reader = response.body.getReader();
      const chunks = [];
      let received = 0;
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value) {
          chunks.push(value);
          received += value.byteLength;
          labelNode.textContent = `Downloading ${formatBytes(received)}`;
        }
      }
      blob = new Blob(chunks, { type: "application/json;charset=utf-8" });
    } else {
      blob = await response.blob();
    }
    downloadBlob(`sitescout-${id}.json`, blob);
    labelNode.textContent = `Saved (${formatBytes(blob.size)})`;
    setTimeout(() => {
      if (labelNode.isConnected) labelNode.textContent = "JSON";
    }, 2500);
  } catch {
    showBox("job-error", "Could not download the JSON report.");
    labelNode.textContent = "JSON";
  } finally {
    btn.disabled = false;
  }
}

async function retryJob() {
  if (!state.jobId) return;
  const button = $("retry");
  button.disabled = true;
  button.textContent = "Queueing…";
  try {
    const result = await api(`/v1/jobs/${encodeURIComponent(state.jobId)}/retry`, {
      method: "POST",
      body: "{}",
    });
    if (!result.ok) {
      showBox("job-error", apiErrorMessage(result, "The batch could not be restarted."));
      return;
    }
    showBox("job-error", "");
    state.notice = null;
    if (result.data?.job) renderJob(result.data.job);
    scheduleNext(1500);
  } catch {
    showBox("job-error", "Could not reach the server. Try again in a moment.");
  } finally {
    button.disabled = false;
    button.textContent = "Retry missing";
  }
}

function detectDelimiter(line) {
  let commas = 0;
  let semis = 0;
  let tabs = 0;
  let inQuotes = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (ch === '"') inQuotes = !inQuotes;
    else if (!inQuotes) {
      if (ch === ",") commas += 1;
      else if (ch === ";") semis += 1;
      else if (ch === "\t") tabs += 1;
    }
  }
  if (tabs >= semis && tabs >= commas && tabs > 0) return "\t";
  if (semis > commas) return ";";
  return ",";
}

function parseDelimitedLine(line, delimiter) {
  const fields = [];
  let current = "";
  let inQuotes = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (inQuotes) {
      if (ch === '"' && line[i + 1] === '"') {
        current += '"';
        i += 1;
      } else if (ch === '"') {
        inQuotes = false;
      } else {
        current += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === delimiter) {
      fields.push(current.trim());
      current = "";
    } else {
      current += ch;
    }
  }
  fields.push(current.trim());
  return fields;
}

function loadFile(file) {
  if (!file) return;
  const reader = new FileReader();
  reader.addEventListener("load", () => {
    const rawText = String(reader.result ?? "").replace(/^\uFEFF/, "");
    const lines = rawText.split(/\r?\n/).filter((line) => line.trim() !== "");
    if (lines.length === 0) {
      showFormError("That file has no website addresses in it.");
      return;
    }
    const delimiter = detectDelimiter(lines[0]);
    const firstCols = parseDelimitedLine(lines[0], delimiter);
    const normHead = (h) => h.toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_|_$/g, "");
    const headers = firstCols.map(normHead);

    const urlIdx = headers.findIndex((h) =>
      /^(url|urls|website|websites|domain|domains|site|sites|host)$/.test(h),
    );
    const cityIdx = headers.findIndex((h) => /^(city|plaats|stad|gemeente|town|locality)$/.test(h));
    const regionIdx = headers.findIndex((h) => /^(region|province|provincie|state)$/.test(h));
    const postalIdx = headers.findIndex((h) => /^(postal_code|postcode|zip|zipcode)$/.test(h));
    const countryIdx = headers.findIndex((h) => /^(country|land)$/.test(h));
    const hasHeader = urlIdx >= 0;

    const dataLines = hasHeader ? lines.slice(1) : lines;
    const addrCol = hasHeader ? urlIdx : 0;
    const rows = [];
    let hintsAdded = 0;

    for (const line of dataLines) {
      const cols = parseDelimitedLine(line, delimiter);
      const addr = (cols[addrCol] ?? "").replace(/^["']|["']$/g, "").trim();
      if (!addr) continue;
      rows.push(addr);

      if (hasHeader && (cityIdx >= 0 || regionIdx >= 0 || postalIdx >= 0 || countryIdx >= 0)) {
        const city = cityIdx >= 0 ? (cols[cityIdx] ?? "").trim() : "";
        const region = regionIdx >= 0 ? (cols[regionIdx] ?? "").trim() : "";
        const postalCode = postalIdx >= 0 ? (cols[postalIdx] ?? "").trim() : "";
        const country = countryIdx >= 0 ? (cols[countryIdx] ?? "").trim() : "";
        if (city || region || postalCode || country) {
          state.csvLocationHints.set(urlHintKey(addr), {
            ...(city ? { city } : {}),
            ...(region ? { region } : {}),
            ...(postalCode ? { postal_code: postalCode } : {}),
            ...(country ? { country } : {}),
          });
          hintsAdded += 1;
        }
      }
    }

    if (rows.length === 0) {
      showFormError("That file has no website addresses in it.");
      return;
    }
    const existing = $("urls").value.trim();
    $("urls").value = `${existing ? `${existing}\n` : ""}${rows.join("\n")}`;
    showFormError("");
    updateCount();
  });
  reader.addEventListener("error", () => showFormError("The file could not be read."));
  reader.readAsText(file);
}

/* ------------------------------------------------------------------ lists */

function statusMeta(key) {
  return (
    SITE_STATUSES.find((entry) => entry.key === key) ?? {
      key,
      label: String(key ?? "New"),
      tone: "plain",
    }
  );
}

function listKey() {
  try {
    return localStorage.getItem(LIST_KEY_STORAGE) ?? "";
  } catch {
    return "";
  }
}

function rememberListKey(value) {
  try {
    if (value) localStorage.setItem(LIST_KEY_STORAGE, value);
    else localStorage.removeItem(LIST_KEY_STORAGE);
  } catch {
    // Ignore storage quota / private mode failures.
  }
}

function listHeaders() {
  const key = listKey();
  return key ? { "x-sitescout-list-key": key } : {};
}

async function listApi(path, options = {}) {
  return api(path, {
    ...options,
    headers: { ...listHeaders(), ...(options.headers ?? {}) },
  });
}

function slug(value) {
  return (
    String(value ?? "")
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-|-$/g, "") || "list"
  );
}

function downloadBlob(name, blob) {
  const url = URL.createObjectURL(blob);
  const link = el("a", { href: url, download: name });
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1500);
}

function downloadText(name, text, type = "application/json") {
  downloadBlob(name, new Blob([text], { type: `${type};charset=utf-8` }));
}

/* -------------------------------------------------------------- dialogues */

function openModal({ title, body = [], actions = [] }) {
  const dialog = $("modal");
  if (dialog.open) dialog.close();

  $("modal-title").textContent = title;
  const bodyHost = $("modal-body");
  clear(bodyHost);
  for (const node of [].concat(body).flat(Infinity)) {
    if (node === null || node === undefined || node === false) continue;
    bodyHost.append(node instanceof Node ? node : document.createTextNode(String(node)));
  }

  const actionHost = $("modal-actions");
  clear(actionHost);
  for (const action of actions) {
    const kind =
      action.kind === "primary"
        ? "btn-primary"
        : action.kind === "danger"
          ? "btn-danger"
          : "btn-secondary";
    const button = el("button", {
      class: `btn ${kind}`,
      type: "button",
      text: action.label,
      disabled: action.disabled === true,
    });
    button.addEventListener("click", async () => {
      if (!action.onClick) {
        closeModal();
        return;
      }
      const label = button.textContent;
      button.disabled = true;
      try {
        const keepOpen = await action.onClick();
        if (keepOpen !== false) closeModal();
      } catch (err) {
        modalError(err instanceof Error ? err.message : String(err));
      } finally {
        button.disabled = false;
        button.textContent = label;
      }
    });
    actionHost.append(button);
  }
  actionHost.hidden = actions.length === 0;
  dialog.showModal();
}

function closeModal() {
  const dialog = $("modal");
  if (dialog.open) dialog.close();
}

function modalError(message) {
  const body = $("modal-body");
  let box = body.querySelector(".modal-error");
  if (!box) {
    box = el("div", { class: "alert-box modal-error", "data-tone": "bad", role: "alert" });
    body.prepend(box);
  }
  box.textContent = message;
  box.hidden = false;
}

function modalResults(title, rows, note = null) {
  $("modal-title").textContent = title;
  const body = $("modal-body");
  clear(body);
  if (note) body.append(el("p", { class: "hint", text: note }));
  body.append(
    el(
      "ul",
      { class: "import-results" },
      rows.map((row) =>
        el("li", { class: row.ok ? "" : "bad" }, [
          el("strong", { text: row.name }),
          el("span", { text: row.text }),
        ]),
      ),
    ),
  );
  const actions = $("modal-actions");
  clear(actions);
  actions.hidden = false;
  actions.append(
    el("button", {
      class: "btn btn-primary",
      type: "button",
      text: "Done",
      onclick: closeModal,
    }),
  );
}

function field(labelText, control) {
  return el("label", { class: "field-inline" }, [
    el("span", { class: "field-label", text: labelText }),
    control,
  ]);
}

function textInput(props = {}) {
  return el("input", { type: "text", class: "input", ...props });
}

function choiceRow(list, checked = false, suffix = "") {
  const box = el("input", { type: "checkbox", value: list.id });
  box.checked = checked;
  return el("label", { class: "toggle-check" }, [
    box,
    el("span", { text: list.name }),
    el("span", { class: "hint", text: suffix ? ` · ${suffix}` : "" }),
  ]);
}

function choicesFrom(host) {
  return [...host.querySelectorAll('input[type="checkbox"]')]
    .filter((box) => box.checked)
    .map((box) => box.value);
}

function listName(id) {
  return listState.lists.find((list) => list.id === id)?.name ?? id.slice(0, 8);
}

function accessMessage() {
  if (listState.owner) return "";
  if (listState.management === "key") {
    return "Read-only public view: outreach notes, status, and contact routes are hidden until unlocked.";
  }
  if (listState.management === "disabled") {
    return "List editing is disabled on this deployment; lists are read-only.";
  }
  return "";
}

/* ------------------------------------------------------------ unlock flow */

function openKeyModal() {
  const input = el("input", {
    type: "password",
    class: "input",
    autocomplete: "current-password",
    placeholder: "SITESCOUT_LIST_KEY",
  });
  openModal({
    title: "Management key",
    body: [
      el("p", {
        class: "hint",
        text: "This deployment protects list edits with a management key. Paste it once; this browser remembers it locally.",
      }),
      field("Key", input),
    ],
    actions: [
      {
        label: "Unlock",
        kind: "primary",
        onClick: async () => {
          const value = input.value.trim();
          if (!value) {
            modalError("Paste the management key.");
            return false;
          }
          rememberListKey(value);
          const result = await listApi("/v1/lists");
          if (!result.ok) {
            rememberListKey("");
            modalError(apiErrorMessage(result, "That key was not accepted."));
            return false;
          }
          listState.owner = Boolean(result.data?.owner);
          listState.management = result.data?.management ?? "key";
          if (document.body.dataset.view === "lists") await loadLists();
          else if (document.body.dataset.view === "list" && listState.list) {
            await loadList(listState.list.id);
          }
          return true;
        },
      },
    ],
  });
  input.focus();
}

/* -------------------------------------------------------------- dashboard */

async function openLists({ push = false } = {}) {
  stopPolling();
  stopCountdownLoop();
  state.jobId = null;
  state.job = null;
  state.selectedIndex = null;
  listState.list = null;
  listState.sites = [];
  listState.batches = [];
  listState.detail.clear();
  listState.detailErrors.clear();
  listState.selectedKey = null;
  listState.renderedDossierKey = null;
  listState.selected.clear();
  listState.selecting = false;
  setView("lists");
  if (push) history.pushState({ view: "lists" }, "", "/lists");
  document.title = "Lists — SiteScout";
  await loadLists();
}

async function loadLists() {
  showBox("lists-error", "");
  const result = await listApi("/v1/lists");
  if (!result.ok) {
    listState.lists = [];
    if (result.status === 401) {
      listState.owner = false;
      listState.management = "key";
      renderLists();
      showBox("lists-error", "Management key was not accepted. Press Unlock to enter it again.");
      return;
    }
    renderLists();
    showBox("lists-error", apiErrorMessage(result, "Could not load lists."));
    return;
  }
  listState.lists = Array.isArray(result.data?.lists) ? result.data.lists : [];
  listState.owner = Boolean(result.data?.owner);
  listState.management = result.data?.management ?? "open";
  renderLists();
}

function renderLists() {
  const owner = listState.owner;
  $("lists-new").hidden = !owner;
  $("lists-import").hidden = !owner;
  $("lists-unlock").hidden = owner || listState.management !== "key";

  showBox("lists-access", accessMessage());

  const grid = $("lists-grid");
  clear(grid);
  for (const list of listState.lists) {
    const bits = [`${list.siteCount} ${list.siteCount === 1 ? "site" : "sites"}`];
    if (list.updatedAt) bits.push(`updated ${shortDate(list.updatedAt)}`);
    if (list.visibility !== "public") bits.push(list.visibility);

    const card = el(
      "a",
      {
        class: "list-card",
        href: `/l/${list.id}`,
        onclick: (event) => {
          event.preventDefault();
          openList(list.id, { push: true });
        },
      },
      [
        el("div", { class: "list-card-head" }, [
          el("h2", { text: list.name }),
          el("span", { class: "count mono", text: String(list.siteCount) }),
        ]),
        list.description ? el("p", { class: "list-card-desc", text: list.description }) : null,
        el("p", { class: "list-card-meta", text: bits.join(" · ") }),
      ],
    );
    grid.append(card);
  }

  $("lists-empty").hidden = listState.lists.length > 0;
}

/* ---------------------------------------------------------------- one list */

async function openList(id, { push = false, hydrateQuery = false } = {}) {
  stopPolling();
  stopCountdownLoop();
  state.jobId = null;
  state.job = null;
  state.selectedIndex = null;
  listState.list = null;
  listState.sites = [];
  listState.batches = [];
  listState.detail.clear();
  listState.detailErrors.clear();
  listState.selectedKey = null;
  listState.renderedDossierKey = null;
  listState.visibleSitesCache = [];
  listState.selected.clear();
  listState.selecting = false;
  listState.query = "";
  listState.verdict = "all";
  listState.status = "all";
  listState.region = "";
  listState.city = "";
  listState.scoreMetric = "design";
  listState.scorePreset = "";
  listState.minScore = null;
  listState.maxScore = null;
  listState.maxOp = "lte";
  listState.sort = "need-desc";
  resetListView();
  if (hydrateQuery) {
    hydrateFiltersFromUrl(listState, true);
    $("list-search").value = listState.query;
    $("list-verdict").value = listState.verdict;
    $("list-status").value = listState.status;
    syncPresetOptions(
      $("list-score-metric"),
      $("list-score-preset"),
      $("list-score-range"),
      $("list-score-min"),
      $("list-score-max"),
      listState,
    );
    if (countSecondaryFilters(listState) > 0) {
      listState.mobileFiltersOpen = true;
      $("list-facets-row").classList.add("is-open");
      $("list-filters-toggle").setAttribute("aria-expanded", "true");
    }
  }
  setView("list");
  if (push) history.pushState({ view: "list", id }, "", `/l/${encodeURIComponent(id)}`);
  await loadList(id);
}

function resetListView() {
  $("list-title").textContent = "Loading…";
  for (const id of [
    "list-add-batch",
    "list-export",
    "list-backup",
    "list-import",
    "list-manage",
    "list-select",
    "list-unlock",
  ]) {
    $(id).hidden = true;
  }
  $("list-description").hidden = true;
  $("list-description").textContent = "";
  $("list-meta").textContent = "";
  clear($("list-totals"));
  clear($("list-sites"));
  $("list-wrap").hidden = true;
  $("list-toolbar").hidden = true;
  $("list-bulk").hidden = true;
  $("list-empty").hidden = true;
  showBox("list-error", "");
  $("list-search").value = "";
  $("list-verdict").value = "all";
  $("list-status").value = "all";
  $("list-sort").value = "need-desc";
  listState.mobileFiltersOpen = false;
  $("list-facets-row").classList.remove("is-open");
  $("list-filters-toggle").setAttribute("aria-expanded", "false");
  syncPresetOptions(
    $("list-score-metric"),
    $("list-score-preset"),
    $("list-score-range"),
    $("list-score-min"),
    $("list-score-max"),
    listState,
  );
  populateLocationSelects($("list-region"), $("list-city"), null, "", "");
  $("list-match-count").textContent = "";
  $("list-clear-filters").hidden = true;
  closeListDossier(false);
}

async function loadList(id) {
  showBox("list-error", "");
  const result = await listApi(`/v1/lists/${encodeURIComponent(id)}`);
  if (!result.ok) {
    $("list-title").textContent = "List not found";
    $("list-meta").textContent = "";
    showBox("list-error", apiErrorMessage(result, "This list does not exist or may have been deleted."));
    for (const button of [
      "list-add-batch",
      "list-export",
      "list-backup",
      "list-import",
      "list-manage",
      "list-unlock",
    ]) {
      $(button).hidden = true;
    }
    return;
  }

  listState.list = result.data.list;
  listState.sites = Array.isArray(result.data.sites) ? result.data.sites : [];
  listState.batches = Array.isArray(result.data.batches) ? result.data.batches : [];
  listState.owner = Boolean(result.data.owner);
  listState.management = result.data.management ?? "open";
  listState.detail.clear();
  listState.detailErrors.clear();
  if (listState.selectedKey && !listState.sites.some((s) => s.key === listState.selectedKey)) {
    listState.selectedKey = null;
  }
  renderList();
}

function renderList() {
  const list = listState.list;
  if (!list) return;
  const owner = listState.owner;

  $("list-title").textContent = list.name;
  const description = $("list-description");
  description.textContent = list.description ?? "";
  description.hidden = !description.textContent;

  const bits = [`${list.siteCount} ${list.siteCount === 1 ? "site" : "sites"}`];
  if (list.createdAt) bits.push(`created ${shortDate(list.createdAt)}`);
  if (list.updatedAt) bits.push(`updated ${shortDate(list.updatedAt)}`);
  if (list.visibility !== "public") bits.push(list.visibility);
  $("list-meta").textContent = bits.join(" · ");

  for (const id of [
    "list-add-batch",
    "list-export",
    "list-backup",
    "list-import",
    "list-manage",
    "list-select",
  ]) {
    $(id).hidden = !owner;
  }
  $("list-unlock").hidden = owner || listState.management !== "key";
  $("list-status").hidden = !owner;

  showBox("list-access", accessMessage());
  document.title = `${list.name} — SiteScout`;
  renderListTotals();
  renderListSites();
}

function renderListTotals() {
  const host = $("list-totals");
  clear(host);
  const totalCount = listState.sites.length;
  if (totalCount === 0) return;

  const verdicts = {};
  let attention = 0;
  for (const site of listState.sites) {
    verdicts[site.verdict] = (verdicts[site.verdict] ?? 0) + 1;
    if (site.attention) attention += 1;
  }

  const makeVerdictTab = (key, label, count) =>
    el(
      "button",
      {
        class: "verdict-tab",
        type: "button",
        "aria-pressed": listState.verdict === key ? "true" : "false",
        dataset: key !== "all" ? { verdict: key } : {},
        onclick: () => {
          listState.verdict = key;
          $("list-verdict").value = key;
          renderListTotals();
          renderListSites();
          syncFiltersToUrl(listState, true);
        },
      },
      [
        el("span", { text: label }),
        el("span", { class: "tab-count", text: count.toLocaleString() }),
      ],
    );

  host.append(makeVerdictTab("all", "All", totalCount));
  for (const verdict of VERDICTS) {
    const count = verdicts[verdict.key] ?? 0;
    if (count === 0 && listState.verdict !== verdict.key) continue;
    host.append(makeVerdictTab(verdict.key, verdict.label, count));
  }
  if (attention > 0 || listState.verdict === "attention") {
    host.append(makeVerdictTab("attention", "Needs re-check", attention));
  }
}

function siteHaystack(site) {
  return [
    site.host,
    site.url,
    site.inputUrl,
    site.name,
    site.title,
    site.city,
    site.region,
    site.postalCode,
    site.category,
    site.era,
    site.platform,
    site.email,
    site.phone,
    site.notes,
    ...(site.tags ?? []),
  ]
    .filter(Boolean)
    .join(" ")
    .toLowerCase();
}

function visibleSites() {
  const query = listState.query.trim().toLowerCase();
  const sites = listState.sites.filter((site) => {
    if (listState.verdict === "attention" && !site.attention) return false;
    if (
      listState.verdict !== "all" &&
      listState.verdict !== "attention" &&
      site.verdict !== listState.verdict
    ) {
      return false;
    }
    if (listState.status !== "all" && (site.status ?? "new") !== listState.status) return false;
    if (!matchesLocationAndScore(site, listState)) return false;
    if (query && !siteHaystack(site).includes(query)) return false;
    return true;
  });

  const need = (site) => (typeof site.need === "number" ? site.need : -1);
  const visual = (site) => (typeof site.visual === "number" ? site.visual : 99);
  const checked = (site) => Date.parse(site.profileAt ?? site.lastAttemptAt ?? "") || 0;
  const added = (site) => Date.parse(site.firstAddedAt ?? "") || 0;
  const statusRank = (site) =>
    SITE_STATUSES.findIndex((entry) => entry.key === (site.status ?? "new"));

  switch (listState.sort) {
    case "need-asc":
      sites.sort((a, b) => need(a) - need(b) || a.host.localeCompare(b.host));
      break;
    case "visual-asc":
      sites.sort((a, b) => visual(a) - visual(b) || need(b) - need(a));
      break;
    case "checked-desc":
      sites.sort((a, b) => checked(b) - checked(a));
      break;
    case "added-desc":
      sites.sort((a, b) => added(b) - added(a));
      break;
    case "name-asc":
      sites.sort((a, b) => a.host.localeCompare(b.host, undefined, { numeric: true }));
      break;
    case "status":
      sites.sort((a, b) => statusRank(a) - statusRank(b) || need(b) - need(a));
      break;
    default:
      sites.sort((a, b) => need(b) - need(a) || visual(a) - visual(b));
  }
  return sites;
}

function updateListFilterControls(totalCount, matchedCount) {
  const facets = computeFacetData(listState.sites);
  populateLocationSelects($("list-region"), $("list-city"), facets, listState.region, listState.city);
  syncPresetOptions(
    $("list-score-metric"),
    $("list-score-preset"),
    $("list-score-range"),
    $("list-score-min"),
    $("list-score-max"),
    listState,
  );
  const totalActive = countAllFilters(listState, true);
  const secActive = countSecondaryFilters(listState);
  const matchNode = $("list-match-count");
  if (totalCount > 0) {
    matchNode.textContent =
      totalActive > 0
        ? `${matchedCount.toLocaleString()} / ${totalCount.toLocaleString()} match`
        : `${totalCount.toLocaleString()} total`;
  } else {
    matchNode.textContent = "";
  }
  $("list-clear-filters").hidden = totalActive === 0;
  const toggle = $("list-filters-toggle");
  toggle.textContent = secActive > 0 ? `Filters (${secActive})` : "Filters";
  const exportBtn = $("list-export");
  if (exportBtn && !exportBtn.hidden) {
    exportBtn.textContent =
      totalActive > 0 ? `Export CSV (${matchedCount.toLocaleString()})` : "Export CSV";
  }
}

function resetListFilters() {
  listState.verdict = "all";
  listState.status = "all";
  listState.query = "";
  listState.region = "";
  listState.city = "";
  listState.scoreMetric = "design";
  listState.scorePreset = "";
  listState.minScore = null;
  listState.maxScore = null;
  listState.maxOp = "lte";
  $("list-search").value = "";
  $("list-verdict").value = "all";
  $("list-status").value = "all";
  renderListTotals();
  renderListSites();
  syncFiltersToUrl(listState, true);
}

function renderListSites() {
  const host = $("list-sites");
  clear(host);
  const visible = visibleSites();
  listState.visibleSitesCache = visible;
  for (const site of visible) host.append(siteNode(site));

  updateListFilterControls(listState.sites.length, visible.length);

  $("list-toolbar").hidden = listState.sites.length === 0;
  $("list-wrap").hidden = visible.length === 0;

  const empty = $("list-empty");
  if (listState.sites.length === 0) {
    empty.textContent = listState.owner
      ? "This list is empty. Open any finished batch and press “Add to list”, or import a report.json."
      : "This list is empty.";
    empty.hidden = false;
  } else if (visible.length === 0) {
    empty.textContent =
      listState.region && listState.region !== UNKNOWN_LOC
        ? `No websites match ${listState.city ? `${listState.city}, ` : ""}${listState.region} with the current filters. Try Clear filters.`
        : "No websites match these filters. Try Clear filters.";
    empty.hidden = false;
  } else {
    empty.hidden = true;
  }
  renderBulk();

  if (listState.selectedKey) {
    renderListDossier();
  }
}

function selectListSite(key, { scroll = false, focusDrawer = true } = {}) {
  const wasClosed = listState.selectedKey === null;
  listState.selectedKey = key;
  listState.renderedDossierKey = null;
  const site = listState.sites.find((s) => s.key === key);
  if (site) ensureDetail(site);

  let selectedLi = null;
  for (const li of $("list-sites").children) {
    const active = li.dataset.site === key;
    li.classList.toggle("is-selected", active);
    if (active) selectedLi = li;
    const btn = li.querySelector(".row-inspect-btn");
    if (btn) btn.setAttribute("aria-expanded", active ? "true" : "false");
  }
  if (scroll && selectedLi) {
    selectedLi.scrollIntoView({ block: "nearest", behavior: "smooth" });
  }
  renderListDossier();
  syncDossierGeometry();
  if (focusDrawer && wasClosed && window.matchMedia("(max-width: 1079px)").matches) {
    $("list-dossier").querySelector('[aria-label="Close dossier"]')?.focus({ preventScroll: true });
  }
}

function closeListDossier(focusRow = false) {
  const key = listState.selectedKey;
  listState.selectedKey = null;
  listState.renderedDossierKey = null;
  $("list-workbench").classList.remove("has-dossier");
  $("list-dossier").hidden = true;
  clear($("list-dossier"));
  syncBackdrop();
  for (const li of $("list-sites").children) {
    li.classList.remove("is-selected");
    const btn = li.querySelector(".row-inspect-btn");
    if (btn) btn.setAttribute("aria-expanded", "false");
    if (focusRow && li.dataset.site === key) {
      btn?.focus({ preventScroll: true });
    }
  }
}

function siteNode(site) {
  const verdict = verdictMeta(site.verdict);
  const status = statusMeta(site.status);
  const href = siteHref(site.url);
  const checkedAt = site.profileAt ?? site.lastAttemptAt ?? "";
  const isSelected = listState.selectedKey === site.key;

  let picker = null;
  if (listState.selecting && listState.owner) {
    const box = el("input", { type: "checkbox", "aria-label": `Select ${site.host}` });
    box.checked = listState.selected.has(site.key);
    box.addEventListener("change", () => togglePicked(site.key, box.checked));
    picker = el("span", { class: "pick-box", onclick: (event) => event.stopPropagation() }, box);
  }

  const scores = rowScorePair(site, listState.scoreMetric);
  const locText = formatLocationShort(site);
  const bizTitle = site.name || site.title || "";

  const inspectBtn = el(
    "button",
    {
      class: "row-inspect-btn",
      type: "button",
      "aria-expanded": isSelected ? "true" : "false",
      "aria-label": `Inspect ${site.host}`,
      onclick: (event) => {
        event.stopPropagation();
        if (listState.selectedKey === site.key) closeListDossier(true);
        else selectListSite(site.key);
      },
    },
    [el("span", { text: "Inspect" }), svgIcon("chevron-right")],
  );

  const openLink = href
    ? el(
        "a",
        {
          class: "row-open-link",
          href,
          target: "_blank",
          rel: "noopener noreferrer",
          title: `Open ${site.url} in new tab`,
          "aria-label": `Open ${site.host} in new tab`,
          onclick: (event) => event.stopPropagation(),
        },
        [svgIcon("external")],
      )
    : null;

  return el(
    "li",
    {
      class: `ledger-row list-row${isSelected ? " is-selected" : ""}`,
      tabindex: "0",
      dataset: { site: site.key },
      onclick: () => selectListSite(site.key),
      onkeydown: (event) => {
        if (event.target !== event.currentTarget) return;
        if (event.key === "Enter" || event.key === " ") {
          event.preventDefault();
          selectListSite(site.key);
        }
      },
    },
    el("div", { class: "ledger-row-inner" }, [
      el("div", { class: "row-verdict-col" }, [
        el("div", { class: "row-title-line" }, [
          picker,
          el("span", { class: "verdict-badge", "data-tone": verdict.tone, text: verdict.label }),
        ]),
        el("span", { class: "row-mobile-score mono", text: scores.compact }),
      ]),
      el("div", { class: "row-site-col" }, [
        el("div", { class: "row-title-line" }, [
          el("span", { class: "row-host", text: site.host }),
          listState.owner
            ? el("span", { class: "outreach-pill", "data-tone": status.tone, text: status.label })
            : null,
          site.attention
            ? el("span", {
                class: "recheck-flag",
                title: "Latest check failed; showing previous scores.",
                text: "re-check failed",
              })
            : null,
        ]),
        bizTitle || locText
          ? el("span", { class: "row-biz" }, [
              bizTitle ? document.createTextNode(bizTitle) : null,
              bizTitle && locText ? document.createTextNode(" · ") : null,
              locText ? el("span", { class: "row-location", text: locText }) : null,
            ])
          : null,
        el("span", {
          class: "row-reason",
          text:
            site.notes ||
            (checkedAt ? `Checked ${shortDate(checkedAt)}` : "Not yet checked") +
              (site.tags?.length ? ` · ${site.tags.join(", ")}` : ""),
        }),
      ]),
      el("div", { class: "row-score-col" }, [
        el("span", { class: "score-primary", text: scores.primary }),
        scores.secondary ? el("span", { class: "score-secondary", text: scores.secondary }) : null,
      ]),
      el("div", { class: "row-actions-col" }, [inspectBtn, openLink]),
    ]),
  );
}

async function ensureDetail(site) {
  const list = listState.list;
  if (!list) return;
  if (listState.detail.has(site.key) || listState.pending.has(site.key)) return;
  const listId = list.id;
  listState.pending.add(site.key);
  const result = await listApi(
    `/v1/lists/${encodeURIComponent(listId)}/sites/${encodeURIComponent(site.key)}`,
  );
  listState.pending.delete(site.key);
  if (listState.list?.id !== listId) return;
  if (!result.ok) {
    listState.detailErrors.set(site.key, apiErrorMessage(result, "Could not load this site."));
  } else {
    listState.detailErrors.delete(site.key);
    listState.detail.set(site.key, result.data.site);
  }
  if (listState.selectedKey === site.key) renderListDossier();
}

function renderListDossier() {
  const key = listState.selectedKey;
  const host = $("list-dossier");
  if (!key) {
    closeListDossier(false);
    return;
  }

  const site = listState.sites.find((s) => s.key === key);
  if (!site) {
    closeListDossier(false);
    return;
  }

  const error = listState.detailErrors.get(key);
  const detail = listState.detail.get(key);

  $("list-workbench").classList.add("has-dossier");
  host.hidden = false;
  syncBackdrop();

  const visible = listState.visibleSitesCache;
  const pos = visible.findIndex((s) => s.key === key);
  const prevSite = pos > 0 ? visible[pos - 1] : null;
  const nextSite = pos >= 0 && pos + 1 < visible.length ? visible[pos + 1] : null;

  const href = siteHref(site.url);
  const verdict = verdictMeta(site.verdict);

  const head = el("div", { class: "dossier-head" }, [
    el("div", { class: "dossier-nav-row" }, [
      el("div", { class: "dossier-step-group" }, [
        el(
          "button",
          {
            class: "step-btn",
            type: "button",
            disabled: !prevSite,
            title: "Previous website (K)",
            dataset: { dossierNav: "prev" },
            onclick: () => prevSite && selectListSite(prevSite.key),
          },
          [svgIcon("chevron-left"), el("span", { text: "Prev" })],
        ),
        el("span", {
          class: "dossier-pos mono",
          text: pos >= 0 ? `${pos + 1} / ${visible.length}` : "",
        }),
        el(
          "button",
          {
            class: "step-btn",
            type: "button",
            disabled: !nextSite,
            title: "Next website (J)",
            dataset: { dossierNav: "next" },
            onclick: () => nextSite && selectListSite(nextSite.key),
          },
          [el("span", { text: "Next" }), svgIcon("chevron-right")],
        ),
      ]),
      el("div", { class: "dossier-step-group" }, [
        href
          ? el(
              "a",
              {
                class: "btn btn-secondary btn-sm",
                href,
                target: "_blank",
                rel: "noopener noreferrer",
                dataset: { dossierNav: "visit" },
              },
              [el("span", { text: "Visit site" }), svgIcon("external")],
            )
          : null,
        el(
          "button",
          {
            class: "icon-btn",
            type: "button",
            "aria-label": "Close dossier",
            dataset: { dossierNav: "close" },
            onclick: () => closeListDossier(true),
          },
          svgIcon("close"),
        ),
      ]),
    ]),
    el("div", { class: "dossier-title-block" }, [
      el("div", { class: "dossier-domain-row" }, [
        el("h2", { class: "dossier-host", text: site.host }),
        el("span", { class: "verdict-badge", "data-tone": verdict.tone, text: verdict.label }),
      ]),
      site.name || site.title
        ? el("p", { class: "dossier-biz", text: site.name || site.title })
        : null,
    ]),
  ]);

  let parts;
  if (!detail) {
    parts = [
      error
        ? el("div", { class: "alert-box", "data-tone": "bad", text: error })
        : el("p", { class: "hint", text: "Loading saved website report…" }),
    ];
  } else {
    parts = [];
    if (listState.owner) parts.push(siteEditor(detail.summary));
    parts.push(historyBlock(detail.history, detail.summary.runs));
    if (detail.report) {
      parts.push(
        ...resultSections(detail.report, {
          city: detail.summary.city,
          region: detail.summary.region,
          postal_code: detail.summary.postalCode,
          source: detail.summary.locationSource,
        }),
      );
    } else {
      parts.push(
        el("p", {
          class: "hint",
          text: "No full report was retained for this site.",
        }),
      );
    }
  }

  replaceDossierContent(host, head, parts);
}

function siteEditor(site) {
  const status = el("select", {
    class: "select",
    id: "list-site-status",
    name: "status",
    "aria-label": "Outreach status",
  });
  for (const entry of SITE_STATUSES) {
    const option = el("option", { value: entry.key, text: entry.label });
    if (entry.key === (site.status ?? "new")) option.selected = true;
    status.append(option);
  }

  const tags = textInput({
    id: "list-site-tags",
    name: "tags",
    value: (site.tags ?? []).join(", "),
    placeholder: "bakery, overijssel",
    "aria-label": "Tags, comma separated",
  });

  const city = textInput({
    id: "list-site-city",
    name: "city",
    value: site.city ?? "",
    placeholder: "Zwolle",
    "aria-label": "City",
  });

  const region = textInput({
    id: "list-site-region",
    name: "region",
    value: site.region ?? "",
    placeholder: "Overijssel",
    "aria-label": "Region or province",
  });

  const notes = el("textarea", {
    class: "notes-input",
    id: "list-site-notes",
    name: "notes",
    rows: "3",
    maxlength: "2000",
    placeholder: "What pitch did you send, and how did they reply?",
    text: site.notes ?? "",
  });

  const note = el("span", { class: "hint save-note", "aria-live": "polite" });
  const save = el("button", { class: "btn btn-primary btn-sm", type: "button", text: "Save outreach" });
  save.addEventListener("click", () => saveSite(site, { status, notes, tags, city, region, save, note }));

  return el("div", { class: "site-editor" }, [
    el("div", { class: "editor-row" }, [
      el("label", { class: "editor-field" }, [el("span", { text: "Outreach status" }), status]),
      el("label", { class: "editor-field" }, [el("span", { text: "Tags" }), tags]),
    ]),
    el("div", { class: "editor-row even" }, [
      el("label", { class: "editor-field" }, [el("span", { text: "City" }), city]),
      el("label", { class: "editor-field" }, [el("span", { text: "Region / province" }), region]),
    ]),
    el("label", { class: "editor-field" }, [el("span", { text: "Notes" }), notes]),
    el("div", { class: "editor-foot" }, [note, save]),
  ]);
}

async function saveSite(site, controls) {
  const list = listState.list;
  if (!list) return;
  controls.save.disabled = true;
  controls.note.textContent = "Saving…";
  controls.note.classList.remove("bad");

  const body = {
    status: controls.status.value,
    notes: controls.notes.value,
    tags: controls.tags.value
      .split(",")
      .map((tag) => tag.trim())
      .filter(Boolean),
    city: controls.city.value.trim(),
    region: controls.region.value.trim(),
  };

  const result = await listApi(
    `/v1/lists/${encodeURIComponent(list.id)}/sites/${encodeURIComponent(site.key)}`,
    { method: "PATCH", body: JSON.stringify(body) },
  );
  controls.save.disabled = false;

  if (!result.ok) {
    controls.note.textContent = apiErrorMessage(result, "Could not save changes.");
    controls.note.classList.add("bad");
    return;
  }

  const updated = result.data.site;
  const index = listState.sites.findIndex((entry) => entry.key === site.key);
  if (index >= 0) listState.sites[index] = updated;
  const detail = listState.detail.get(site.key);
  if (detail) listState.detail.set(site.key, { ...detail, summary: updated });

  controls.note.textContent = `Saved ${shortTime(new Date())}`;
  syncSiteRow(updated);
  renderListTotals();
  updateListFilterControls(listState.sites.length, visibleSites().length);
  if (listState.selectedKey === updated.key) renderListDossier();
}

function syncSiteRow(site) {
  const row = [...document.querySelectorAll(".list-row")].find(
    (node) => node.dataset.site === site.key,
  );
  if (!row) return;
  const tag = row.querySelector(".outreach-pill");
  if (tag) {
    const meta = statusMeta(site.status);
    tag.textContent = meta.label;
    tag.dataset.tone = meta.tone;
  }
}

function historyBlock(history, total = 0) {
  const runs = Array.isArray(history) ? history : [];
  if (runs.length === 0) {
    return el("p", { class: "hint", text: "No checks recorded for this domain yet." });
  }
  const count = Math.max(total || 0, runs.length);
  const title =
    count > runs.length
      ? `Run history (${runs.length} of ${count})`
      : `Run history (${runs.length})`;

  const rows = runs.map((run) => {
    const verdict = verdictMeta(run.verdict);
    const when = formatDate(run.at, { day: "numeric", month: "short", year: "numeric" });
    const score = typeof run.need === "number" ? `need ${num(run.need)}` : "not scored";
    const batchLink =
      listState.owner && run.batch
        ? el("a", {
            class: "mono",
            href: `/j/${run.batch}`,
            text: `#${String(run.batch).slice(0, 8)}`,
            title: "Open source batch",
            onclick: (event) => {
              event.preventDefault();
              openJob(run.batch, { push: true });
            },
          })
        : null;

    return el("li", {}, [
      el("div", { class: "history-top" }, [
        el("span", { class: "verdict-badge sm", "data-tone": verdict.tone, text: verdict.label }),
        el("span", { class: "mono history-when", text: when }),
        el("span", { class: "mono", text: score }),
        batchLink,
      ]),
      run.reason ? el("span", { class: "history-reason", text: run.reason }) : null,
    ]);
  });

  return dossierSection(title, el("ol", { class: "history-list" }, rows));
}

/* ------------------------------------------------------ selection & bulk */

function togglePicked(key, checked) {
  if (checked) listState.selected.add(key);
  else listState.selected.delete(key);
  renderBulk();
}

function renderBulk() {
  const bar = $("list-bulk");
  const active = listState.selecting && listState.owner && listState.sites.length > 0;
  bar.hidden = !active;
  $("list-select").textContent = listState.selecting ? "Stop selecting" : "Select";
  $("bulk-count").textContent = `${listState.selected.size} selected`;
  $("bulk-apply").disabled = listState.selected.size === 0;
  $("bulk-location").disabled = listState.selected.size === 0;
  $("bulk-remove").disabled = listState.selected.size === 0;
}

function bulkLocation() {
  const list = listState.list;
  const keys = [...listState.selected];
  if (!list || keys.length === 0) return;
  const regionInput = textInput({ placeholder: "Overijssel (leave blank to keep)" });
  const cityInput = textInput({ placeholder: "Zwolle (leave blank to keep)" });
  const which = `${keys.length} ${keys.length === 1 ? "site" : "sites"}`;
  openModal({
    title: `Set location for ${which}`,
    body: [
      el("p", {
        class: "hint",
        text: "Updated sites are locked as manual overrides so future re-imports will not overwrite them.",
      }),
      field("Region / province", regionInput),
      field("City", cityInput),
    ],
    actions: [
      { label: "Cancel" },
      {
        label: "Apply location",
        kind: "primary",
        onClick: async () => {
          const region = regionInput.value.trim();
          const city = cityInput.value.trim();
          if (!region && !city) {
            modalError("Enter a region or city to apply.");
            return false;
          }
          const payload = { action: "location", keys };
          if (region) payload.region = region;
          if (city) payload.city = city;
          const result = await listApi(`/v1/lists/${encodeURIComponent(list.id)}/bulk`, {
            method: "POST",
            body: JSON.stringify(payload),
          });
          if (!result.ok) {
            modalError(apiErrorMessage(result, "Could not update location."));
            return false;
          }
          listState.selected.clear();
          listState.selecting = false;
          await loadList(list.id);
        },
      },
    ],
  });
  regionInput.focus();
}

async function bulkStatus() {
  const list = listState.list;
  const keys = [...listState.selected];
  if (!list || keys.length === 0) return;
  const result = await listApi(`/v1/lists/${encodeURIComponent(list.id)}/bulk`, {
    method: "POST",
    body: JSON.stringify({ action: "status", status: $("bulk-status").value, keys }),
  });
  if (!result.ok) {
    showBox("list-error", apiErrorMessage(result, "Could not update selected sites."));
    return;
  }
  listState.selected.clear();
  listState.selecting = false;
  await loadList(list.id);
}

function bulkRemove() {
  const list = listState.list;
  const keys = [...listState.selected];
  if (!list || keys.length === 0) return;
  const which = `${keys.length} ${keys.length === 1 ? "site" : "sites"}`;
  openModal({
    title: "Remove from list",
    body: el("p", {
      class: "hint",
      text: `Remove ${which} from “${list.name}”? Saved reports and outreach notes in this list will be deleted. Original batches remain untouched.`,
    }),
    actions: [
      { label: "Cancel" },
      {
        label: "Remove",
        kind: "danger",
        onClick: async () => {
          const result = await listApi(`/v1/lists/${encodeURIComponent(list.id)}/bulk`, {
            method: "POST",
            body: JSON.stringify({ action: "remove", keys }),
          });
          if (!result.ok) {
            modalError(apiErrorMessage(result, "Could not remove these sites."));
            return false;
          }
          listState.selected.clear();
          listState.selecting = false;
          await loadList(list.id);
        },
      },
    ],
  });
}

/* ------------------------------------------------------------- add a batch */

function batchIdFrom(value) {
  const raw = String(value ?? "").trim();
  if (!raw) return "";
  const match = /\/j\/([A-Za-z0-9_-]{20,32})/.exec(raw);
  if (match) return match[1];
  return /^[A-Za-z0-9_-]{20,32}$/.test(raw) ? raw : "";
}

function batchLabel(job) {
  const bits = [];
  if (job.createdAt) bits.push(shortDate(job.createdAt));
  if (job.total) bits.push(`${job.total} ${job.total === 1 ? "site" : "sites"}`);
  const first = job.firstUrl ? hostOf(job.firstUrl) : "";
  if (first) bits.push(job.total > 1 ? `${first} + ${job.total - 1}` : first);
  if (job.imported) bits.push(`${job.imported} already in list`);
  return bits.join(" · ") || job.id.slice(0, 8);
}

async function openAddToList({ jobId = state.jobId, listId = null } = {}) {
  let wanted = jobId ?? "";

  const listsResult = await listApi("/v1/lists");
  if (!listsResult.ok) {
    openModal({
      title: "Add to list",
      body: el("div", {
        class: "alert-box",
        "data-tone": "bad",
        text: apiErrorMessage(listsResult, "Could not load lists."),
      }),
    });
    return;
  }
  listState.owner = Boolean(listsResult.data?.owner);
  listState.management = listsResult.data?.management ?? "open";
  if (!listState.owner) {
    openKeyModal();
    return;
  }
  listState.lists = Array.isArray(listsResult.data.lists) ? listsResult.data.lists : [];

  const currentListId = listId ?? listState.list?.id ?? listState.lists[0]?.id ?? null;
  let jobs = [];
  if (currentListId) {
    const batchResult = await listApi(`/v1/lists/${encodeURIComponent(currentListId)}/batches`);
    if (batchResult.ok) jobs = Array.isArray(batchResult.data.jobs) ? batchResult.data.jobs : [];
  }
  if (wanted && !jobs.some((job) => job.id === wanted)) {
    jobs.unshift({
      id: wanted,
      createdAt: state.job?.id === wanted ? state.job.createdAt : null,
      total: state.job?.id === wanted ? state.job.total : 0,
      firstUrl: state.job?.id === wanted ? (state.job.firstUrl ?? state.job.urls?.[0] ?? "") : "",
    });
  }
  if (!wanted) wanted = jobs[0]?.id ?? "";

  const batchSelect = el("select", { class: "select", "aria-label": "Batch to add" });
  if (jobs.length === 0) {
    batchSelect.append(el("option", { value: "", text: "No batches found — paste link below" }));
  }
  for (const job of jobs) {
    const option = el("option", { value: job.id, text: batchLabel(job) });
    if (job.id === wanted) option.selected = true;
    batchSelect.append(option);
  }

  const manual = textInput({ placeholder: "Or paste a batch link (/j/…)" });
  const choiceHost = el("div", { class: "choice-grid" });
  if (listState.lists.length === 0) {
    choiceHost.append(el("p", { class: "hint", text: "No lists yet. Create one below." }));
  }
  for (const list of listState.lists) {
    choiceHost.append(
      choiceRow(
        list,
        list.id === currentListId,
        `${list.siteCount} ${list.siteCount === 1 ? "site" : "sites"}`,
      ),
    );
  }

  const newName = textInput({ placeholder: "New list name" });
  const create = el("button", { class: "btn btn-secondary", type: "button", text: "Create" });
  create.addEventListener("click", async () => {
    const name = newName.value.trim();
    if (!name) {
      newName.focus();
      return;
    }
    create.disabled = true;
    const result = await listApi("/v1/lists", { method: "POST", body: JSON.stringify({ name }) });
    create.disabled = false;
    if (!result.ok) {
      modalError(apiErrorMessage(result, "Could not create list."));
      return;
    }
    const list = result.data.list;
    listState.lists.push(list);
    if (choiceHost.querySelector("p")) clear(choiceHost);
    choiceHost.append(choiceRow(list, true, "new"));
    newName.value = "";
  });

  const importProgress = el("p", { class: "hint mono", id: "add-batch-progress", hidden: true });

  openModal({
    title: "Add batch to list",
    body: [
      el("p", {
        class: "hint",
        text: "Copy finished reports from a batch into one or more permanent lists.",
      }),
      field("Batch", batchSelect),
      field("Other batch link", manual),
      el("h3", { class: "section-heading", text: "Target lists" }),
      choiceHost,
      el("div", { class: "inline-create" }, [newName, create]),
      importProgress,
    ],
    actions: [
      {
        label: "Add to selected lists",
        kind: "primary",
        onClick: async () => {
          const targetIds = choicesFrom(choiceHost);
          if (targetIds.length === 0) {
            modalError("Choose at least one list.");
            return false;
          }
          const typed = manual.value.trim();
          const manualId = batchIdFrom(typed);
          if (typed && !manualId) {
            modalError("Paste the full /j/… link or ID of a batch.");
            return false;
          }
          const chosen = manualId || batchSelect.value;
          if (!chosen) {
            modalError("Choose a batch.");
            return false;
          }

          const totals = new Map(
            targetIds.map((id) => [id, { added: 0, updated: 0, unchanged: 0, error: null }]),
          );
          let offset = 0;
          let batchInfo = {};

          importProgress.hidden = false;
          importProgress.textContent = "Importing batch…";

          for (;;) {
            const result = await listApi("/v1/lists/import", {
              method: "POST",
              body: JSON.stringify({ jobId: chosen, listIds: targetIds, offset, limit: 200 }),
            });
            if (!result.ok) {
              importProgress.hidden = true;
              modalError(apiErrorMessage(result, "The batch could not be imported."));
              return false;
            }
            batchInfo = result.data.batch ?? batchInfo;
            for (const entry of result.data.results ?? []) {
              const row = totals.get(entry.listId);
              if (!row) continue;
              if (entry.ok === false) row.error = entry.error;
              else {
                row.added += entry.added ?? 0;
                row.updated += entry.updated ?? 0;
                row.unchanged += entry.unchanged ?? 0;
              }
            }
            const nextOffset = result.data.nextOffset;
            const totalCount = batchInfo.total ?? "?";
            if (nextOffset === null || nextOffset === undefined) break;
            offset = nextOffset;
            importProgress.textContent = `Importing ${Math.min(offset, Number(totalCount) || offset)} / ${totalCount}…`;
          }

          const rows = [...totals.entries()].map(([id, row]) => ({
            name: listName(id),
            ok: !row.error,
            text:
              row.error ??
              `${row.added} added · ${row.updated} updated · ${row.unchanged} unchanged`,
          }));
          modalResults(
            "Batch imported",
            rows,
            batchInfo.ready !== undefined
              ? `${batchInfo.ready} of ${batchInfo.total} websites had finished reports.`
              : null,
          );
          if (listState.list && targetIds.includes(listState.list.id)) {
            await loadList(listState.list.id);
          }
          return false;
        },
      },
    ],
  });
}

/* -------------------------------------------------------------- importing */

async function openImportModal({ listId = listState.list?.id ?? null } = {}) {
  const listsResult = await listApi("/v1/lists");
  if (!listsResult.ok) {
    openModal({
      title: "Import",
      body: el("div", {
        class: "alert-box",
        "data-tone": "bad",
        text: apiErrorMessage(listsResult, "Could not load lists."),
      }),
    });
    return;
  }
  listState.owner = Boolean(listsResult.data?.owner);
  listState.management = listsResult.data?.management ?? "open";
  if (!listState.owner) {
    openKeyModal();
    return;
  }
  listState.lists = Array.isArray(listsResult.data.lists) ? listsResult.data.lists : [];

  if (listState.lists.length === 0) {
    openModal({
      title: "Import",
      body: el("p", { class: "hint", text: "Create a list first, then import reports into it." }),
    });
    return;
  }

  const file = el("input", { type: "file", accept: ".json,application/json" });
  const text = el("textarea", {
    class: "url-input mono import-text",
    spellcheck: "false",
    placeholder: '[ { "input_url": "https://…", "verdict": "REACH_OUT", … } ]',
  });
  file.addEventListener("change", () => {
    const chosen = file.files?.[0];
    if (!chosen) return;
    const reader = new FileReader();
    reader.addEventListener("load", () => {
      text.value = String(reader.result ?? "");
    });
    reader.addEventListener("error", () => modalError("The file could not be read."));
    reader.readAsText(chosen);
  });

  const choiceHost = el("div", { class: "choice-grid" });
  for (const list of listState.lists) {
    choiceHost.append(
      choiceRow(
        list,
        list.id === listId,
        `${list.siteCount} ${list.siteCount === 1 ? "site" : "sites"}`,
      ),
    );
  }

  openModal({
    title: "Import JSON",
    body: [
      el("p", {
        class: "hint",
        text: "Load a report.json from CLI or batch download, or restore a SiteScout list backup.",
      }),
      field("File", file),
      text,
      el("h3", { class: "section-heading", text: "Import into" }),
      choiceHost,
    ],
    actions: [
      {
        label: "Import",
        kind: "primary",
        onClick: async () => {
          const raw = text.value.trim();
          if (!raw) {
            modalError("Paste JSON contents or choose a file.");
            return false;
          }

          let parsed;
          try {
            parsed = JSON.parse(raw);
          } catch {
            modalError("Not valid JSON.");
            return false;
          }

          const targetIds = choicesFrom(choiceHost);
          if (targetIds.length === 0) {
            modalError("Choose at least one list.");
            return false;
          }

          const reports = Array.isArray(parsed)
            ? parsed
            : Array.isArray(parsed?.reports)
              ? parsed.reports
              : null;
          const backup = !reports && parsed && Array.isArray(parsed.sites) ? parsed : null;

          if (!reports && !backup) {
            modalError(
              "Expected a report.json array (or { reports: [...] }) or a SiteScout list backup file.",
            );
            return false;
          }

          if (backup) {
            await runRestore(backup, targetIds);
            return false;
          }

          const totals = new Map(
            targetIds.map((id) => [id, { added: 0, updated: 0, unchanged: 0, failed: 0, error: null }]),
          );
          const chunkSize = 25;
          for (let index = 0; index < reports.length; index += chunkSize) {
            const chunk = reports.slice(index, index + chunkSize);
            const result = await listApi("/v1/lists/reports", {
              method: "POST",
              body: JSON.stringify({ reports: chunk, listIds: targetIds }),
            });
            if (!result.ok) {
              modalError(apiErrorMessage(result, "The reports could not be imported."));
              return false;
            }
            for (const entry of result.data.results ?? []) {
              const total = totals.get(entry.listId);
              if (!total) continue;
              if (entry.ok === false) total.error = entry.error;
              else {
                total.added += entry.added ?? 0;
                total.updated += entry.updated ?? 0;
                total.unchanged += entry.unchanged ?? 0;
                total.failed += entry.failed ?? 0;
              }
            }
          }

          modalResults(
            "Reports imported",
            [...totals.entries()].map(([id, row]) => ({
              name: listName(id),
              ok: !row.error,
              text:
                row.error ??
                `${row.added} added · ${row.updated} updated · ${row.unchanged} unchanged${
                  row.failed ? ` · ${row.failed} skipped` : ""
                }`,
            })),
            `${reports.length} ${reports.length === 1 ? "report" : "reports"} processed.`,
          );
          if (listState.list && targetIds.includes(listState.list.id)) {
            await loadList(listState.list.id);
          }
          return false;
        },
      },
    ],
  });
}

async function runRestore(backup, targetIds) {
  const sites = backup.sites ?? [];
  const batches = Array.isArray(backup.batches) ? backup.batches : [];
  const rows = [];
  const chunkSize = 15;

  for (const id of targetIds) {
    let restored = 0;
    let skipped = 0;
    let error = null;

    for (let index = 0; index < sites.length && !error; index += chunkSize) {
      const chunk = sites.slice(index, index + chunkSize);
      const chunkResult = await listApi(`/v1/lists/${encodeURIComponent(id)}/restore`, {
        method: "POST",
        body: JSON.stringify({
          sites: chunk,
          batches: index === 0 ? batches : [],
        }),
      });
      if (!chunkResult.ok) {
        error = apiErrorMessage(chunkResult, "Could not restore this list.");
        break;
      }
      restored += chunkResult.data.restored ?? 0;
      skipped += chunkResult.data.skipped ?? 0;
    }

    rows.push({
      name: listName(id),
      ok: !error,
      text: error ?? `${restored} restored · ${skipped} already present`,
    });
  }

  modalResults(
    "Backup restored",
    rows,
    `${sites.length} ${sites.length === 1 ? "site" : "sites"} in backup.`,
  );
  if (listState.list && targetIds.includes(listState.list.id)) {
    await loadList(listState.list.id);
  }
}

/* --------------------------------------------------------------- exporting */

async function exportCsv() {
  const list = listState.list;
  if (!list) return;
  const button = $("list-export");
  button.disabled = true;
  try {
    const params = new URLSearchParams();
    appendFilterParams(params, listState, true);
    const qs = params.toString();
    const url = `/v1/lists/${encodeURIComponent(list.id)}/export.csv${qs ? `?${qs}` : ""}`;
    const response = await fetch(url, {
      headers: listHeaders(),
    });
    if (!response.ok) {
      let message = `HTTP ${response.status}`;
      try {
        const data = await response.json();
        if (typeof data?.error === "string") message = data.error;
      } catch {
        // Ignore non-JSON error body.
      }
      showBox("list-error", message);
      return;
    }
    downloadBlob(`sitescout-${slug(list.name)}.csv`, await response.blob());
  } catch {
    showBox("list-error", "Could not reach the server to build CSV.");
  } finally {
    button.disabled = false;
  }
}

async function backupList() {
  const list = listState.list;
  if (!list) return;
  const button = $("list-backup");
  const label = button.textContent;
  button.disabled = true;
  button.textContent = "Preparing…";

  try {
    const keys = listState.sites.map((site) => site.key);
    const sites = [];
    for (let index = 0; index < keys.length; index += 40) {
      const result = await listApi(`/v1/lists/${encodeURIComponent(list.id)}/sites`, {
        method: "POST",
        body: JSON.stringify({ keys: keys.slice(index, index + 40) }),
      });
      if (!result.ok) {
        showBox("list-error", apiErrorMessage(result, "Could not export backup."));
        return;
      }
      sites.push(...(result.data.sites ?? []));
    }

    const payload = {
      format: "sitescout-list-backup",
      version: 1,
      exportedAt: new Date().toISOString(),
      list: {
        name: list.name,
        description: list.description,
        visibility: list.visibility,
      },
      batches: listState.batches,
      sites,
    };
    downloadText(
      `sitescout-${slug(list.name)}-backup.json`,
      JSON.stringify(payload, null, 2),
    );
  } catch {
    showBox("list-error", "Could not reach the server to create backup.");
  } finally {
    button.disabled = false;
    button.textContent = label;
  }
}

/* ------------------------------------------------------------- create/manage */

function openCreateList() {
  const name = textInput({ placeholder: "Amsterdam bakeries", maxlength: "80" });
  const description = textInput({
    placeholder: "Optional note on niche or region",
    maxlength: "200",
  });
  const visibility = el("select", { class: "select" });
  visibility.append(el("option", { value: "public", text: "Public — listed on Lists page" }));
  visibility.append(
    el("option", { value: "unlisted", text: "Unlisted — accessible via direct link only" }),
  );
  if (listState.management === "key") {
    visibility.append(
      el("option", { value: "private", text: "Private — requires management key" }),
    );
  }

  openModal({
    title: "New list",
    body: [
      field("Name", name),
      field("Description", description),
      field("Visibility", visibility),
    ],
    actions: [
      {
        label: "Create list",
        kind: "primary",
        onClick: async () => {
          if (!name.value.trim()) {
            modalError("Give the list a name.");
            return false;
          }
          const result = await listApi("/v1/lists", {
            method: "POST",
            body: JSON.stringify({
              name: name.value,
              description: description.value,
              visibility: visibility.value,
            }),
          });
          if (!result.ok) {
            modalError(apiErrorMessage(result, "Could not create list."));
            return false;
          }
          const list = result.data.list;
          listState.lists.unshift(list);
          await openList(list.id, { push: true });
        },
      },
    ],
  });
  name.focus();
}

function openManageList() {
  const list = listState.list;
  if (!list) return;

  const name = textInput({ value: list.name, maxlength: "80" });
  const description = textInput({ value: list.description ?? "", maxlength: "200" });
  const visibility = el("select", { class: "select" });
  for (const option of [
    { value: "public", label: "Public — listed on Lists page" },
    { value: "unlisted", label: "Unlisted — accessible via direct link only" },
    ...(listState.management === "key"
      ? [{ value: "private", label: "Private — requires management key" }]
      : []),
  ]) {
    const node = el("option", { value: option.value, text: option.label });
    if (option.value === list.visibility) node.selected = true;
    visibility.append(node);
  }

  openModal({
    title: "Manage list",
    body: [
      field("Name", name),
      field("Description", description),
      field("Visibility", visibility),
      el("div", { class: "danger-zone" }, [
        el("h3", { class: "section-heading", text: "Danger zone" }),
        el("div", { class: "danger-row" }, [
          el("p", { class: "hint", text: "Clear all websites from this list while keeping settings." }),
          el("button", {
            class: "btn btn-secondary",
            type: "button",
            text: "Remove all sites",
            onclick: () =>
              confirmAction({
                title: "Remove all sites",
                message: `Remove all ${list.siteCount} sites from “${list.name}”? Batches remain intact.`,
                label: "Remove all",
                run: async () => {
                  const result = await listApi(
                    `/v1/lists/${encodeURIComponent(list.id)}/clear`,
                    { method: "POST", body: "{}" },
                  );
                  if (!result.ok) {
                    modalError(apiErrorMessage(result, "Could not clear list."));
                    return false;
                  }
                  await loadList(list.id);
                },
              }),
          }),
        ]),
        el("div", { class: "danger-row" }, [
          el("p", { class: "hint", text: "Permanently delete this list and everything inside it." }),
          el("button", {
            class: "btn btn-danger",
            type: "button",
            text: "Delete list",
            onclick: () =>
              confirmAction({
                title: "Delete list",
                message: `Delete “${list.name}” permanently? This cannot be undone.`,
                label: "Delete list",
                run: async () => {
                  const result = await listApi(`/v1/lists/${encodeURIComponent(list.id)}`, {
                    method: "DELETE",
                  });
                  if (!result.ok) {
                    modalError(apiErrorMessage(result, "Could not delete list."));
                    return false;
                  }
                  await openLists({ push: true });
                },
              }),
          }),
        ]),
      ]),
    ],
    actions: [
      {
        label: "Save changes",
        kind: "primary",
        onClick: async () => {
          if (!name.value.trim()) {
            modalError("The list needs a name.");
            return false;
          }
          const result = await listApi(`/v1/lists/${encodeURIComponent(list.id)}`, {
            method: "PATCH",
            body: JSON.stringify({
              name: name.value,
              description: description.value,
              visibility: visibility.value,
            }),
          });
          if (!result.ok) {
            modalError(apiErrorMessage(result, "Could not save list."));
            return false;
          }
          listState.list = { ...listState.list, ...result.data.list };
          renderList();
        },
      },
    ],
  });
  name.focus();
}

function confirmAction({ title, message, label, run }) {
  openModal({
    title,
    body: el("p", { class: "hint", text: message }),
    actions: [
      { label: "Cancel" },
      {
        label,
        kind: "danger",
        onClick: async () => {
          const keep = await run();
          return keep === false ? false : undefined;
        },
      },
    ],
  });
}

/* ------------------------------------------------------------------ wiring */

$("batch-form").addEventListener("submit", submitBatch);
$("urls").addEventListener("input", () => {
  if (state.countTimer) clearTimeout(state.countTimer);
  const len = $("urls").value.length;
  if (len > 5000) state.countTimer = setTimeout(updateCount, 120);
  else updateCount();
});

$("load-sample").addEventListener("click", () => {
  const samples = "arngren.net\nfunda.nl\nberkshirehathaway.com";
  const current = $("urls").value.trim();
  $("urls").value = current ? `${current}\n${samples}` : samples;
  showFormError("");
  updateCount();
  $("urls").focus();
});

$("file").addEventListener("change", (event) => {
  loadFile(event.target.files?.[0]);
  event.target.value = "";
});

const composerPanel = $("composer-panel");
composerPanel.addEventListener("dragover", (event) => {
  event.preventDefault();
  composerPanel.classList.add("drop-active");
});
composerPanel.addEventListener("dragleave", (event) => {
  if (!composerPanel.contains(event.relatedTarget)) {
    composerPanel.classList.remove("drop-active");
  }
});
composerPanel.addEventListener("drop", (event) => {
  event.preventDefault();
  composerPanel.classList.remove("drop-active");
  const file = event.dataTransfer?.files?.[0];
  if (file) loadFile(file);
});

$("retry").addEventListener("click", retryJob);
$("job-pause").addEventListener("click", pauseCurrentJob);
$("job-resume").addEventListener("click", resumeCurrentJob);
$("banner-resume").addEventListener("click", resumeCurrentJob);
$("job-cancel").addEventListener("click", cancelCurrentJob);
$("job-delete").addEventListener("click", deleteCurrentJob);
$("copy-link").addEventListener("click", () => {
  if (state.jobId) copyTextWithFeedback(`${location.origin}/j/${state.jobId}`, $("copy-link"), "Copy link");
});
$("job-add-list").addEventListener("click", () => openAddToList());
$("new-batch").addEventListener("click", () => goHome(true));
$("download").addEventListener("click", downloadJobJson);
$("load-all").addEventListener("click", loadAllSummaries);
$("page-prev").addEventListener("click", () => {
  state.offset = Math.max(0, state.offset - PAGE_SIZE);
  if (state.allSummaries === null) fetchResultsPage();
  else if (state.job) renderResults(state.job);
});
$("page-next").addEventListener("click", () => {
  state.offset += PAGE_SIZE;
  if (state.allSummaries === null) fetchResultsPage();
  else if (state.job) renderResults(state.job);
});
$("verdict-filter").addEventListener("change", (event) => {
  applyVerdictFilter(event.target.value);
});
$("search").addEventListener("input", (event) => {
  state.query = event.target.value;
  state.offset = 0;
  syncFiltersToUrl(state, false);
  if (state.allSummaries !== null && state.job) {
    renderResults(state.job);
    return;
  }
  if (state.searchTimer) clearTimeout(state.searchTimer);
  state.searchTimer = setTimeout(() => {
    if (state.jobId) fetchResultsPage();
  }, 250);
});
$("sort").addEventListener("change", (event) => {
  state.sort = event.target.value;
  state.offset = 0;
  if (state.job) renderResults(state.job);
});

function triggerJobFilterRefresh() {
  state.offset = 0;
  syncFiltersToUrl(state, false);
  if (state.allSummaries !== null && state.job) renderResults(state.job);
  else fetchResultsPage();
}

$("region-filter").addEventListener("change", (event) => {
  state.region = event.target.value;
  // Reset city when switching region so incompatible city selections never hide everything.
  state.city = "";
  triggerJobFilterRefresh();
});
$("city-filter").addEventListener("change", (event) => {
  state.city = event.target.value;
  triggerJobFilterRefresh();
});
$("score-metric").addEventListener("change", (event) => {
  const next = event.target.value;
  const prevIsNeed = state.scoreMetric === "need";
  const nextIsNeed = next === "need";
  state.scoreMetric = next;
  if (prevIsNeed !== nextIsNeed) {
    state.scorePreset = "";
    state.minScore = null;
    state.maxScore = null;
    state.maxOp = "lte";
  }
  triggerJobFilterRefresh();
});
$("score-preset").addEventListener("change", (event) => {
  const val = event.target.value;
  state.scorePreset = val;
  if (val === "custom") {
    $("job-score-range").hidden = false;
    $("score-min").focus();
    return;
  }
  const parsed = parsePresetValue(val);
  state.minScore = parsed.minScore;
  state.maxScore = parsed.maxScore;
  state.maxOp = parsed.maxOp;
  triggerJobFilterRefresh();
});
for (const [elId, fieldName] of [["score-min", "minScore"], ["score-max", "maxScore"]]) {
  $(elId).addEventListener("input", (event) => {
    const raw = event.target.value.trim();
    const parsed = raw === "" ? null : Number(raw);
    state[fieldName] = parsed !== null && Number.isFinite(parsed) ? parsed : null;
    state.maxOp = "lte";
    if (state.searchTimer) clearTimeout(state.searchTimer);
    state.searchTimer = setTimeout(triggerJobFilterRefresh, 200);
  });
}
$("job-clear-filters").addEventListener("click", resetJobFilters);
$("job-filters-toggle").addEventListener("click", () => {
  state.mobileFiltersOpen = !state.mobileFiltersOpen;
  $("job-facets-row").classList.toggle("is-open", state.mobileFiltersOpen);
  $("job-filters-toggle").setAttribute("aria-expanded", state.mobileFiltersOpen ? "true" : "false");
});

document.querySelectorAll("[data-home]").forEach((link) => {
  link.addEventListener("click", (event) => {
    event.preventDefault();
    goHome(true);
  });
});

document.querySelectorAll("[data-lists]").forEach((link) => {
  link.addEventListener("click", (event) => {
    event.preventDefault();
    openLists({ push: true });
  });
});

$("drawer-backdrop").addEventListener("click", () => {
  if (document.body.dataset.view === "job") closeJobDossier(true);
  else if (document.body.dataset.view === "list") closeListDossier(true);
});

window.addEventListener("resize", syncBackdrop);

document.addEventListener("keydown", (event) => {
  if ($("modal").open) return;
  const tag = event.target?.tagName?.toLowerCase();
  const isTyping = tag === "input" || tag === "textarea" || tag === "select" || event.target?.isContentEditable;
  if (event.key === "Escape") {
    if (document.body.dataset.view === "job" && state.selectedIndex !== null) {
      closeJobDossier(true);
    } else if (document.body.dataset.view === "list" && listState.selectedKey !== null) {
      closeListDossier(true);
    }
    return;
  }
  if (isTyping) return;

  if (document.body.dataset.view === "job" && state.visibleRows.length > 0) {
    if (event.key === "j" || event.key === "ArrowDown") {
      event.preventDefault();
      const idx = state.visibleRows.findIndex((r) => r.index === state.selectedIndex);
      const next = idx < 0 ? 0 : Math.min(state.visibleRows.length - 1, idx + 1);
      selectJobItem(state.visibleRows[next].index, { scroll: true, focusDrawer: false });
    } else if (event.key === "k" || event.key === "ArrowUp") {
      event.preventDefault();
      const idx = state.visibleRows.findIndex((r) => r.index === state.selectedIndex);
      const prev = idx <= 0 ? 0 : idx - 1;
      selectJobItem(state.visibleRows[prev].index, { scroll: true, focusDrawer: false });
    }
  } else if (document.body.dataset.view === "list" && listState.visibleSitesCache.length > 0) {
    if (event.key === "j" || event.key === "ArrowDown") {
      event.preventDefault();
      const idx = listState.visibleSitesCache.findIndex((s) => s.key === listState.selectedKey);
      const next = idx < 0 ? 0 : Math.min(listState.visibleSitesCache.length - 1, idx + 1);
      selectListSite(listState.visibleSitesCache[next].key, { scroll: true, focusDrawer: false });
    } else if (event.key === "k" || event.key === "ArrowUp") {
      event.preventDefault();
      const idx = listState.visibleSitesCache.findIndex((s) => s.key === listState.selectedKey);
      const prev = idx <= 0 ? 0 : idx - 1;
      selectListSite(listState.visibleSitesCache[prev].key, { scroll: true, focusDrawer: false });
    }
  }
});

/* ------------------------------------------------------------- list wiring */

$("lists-new").addEventListener("click", () => openCreateList());
$("lists-unlock").addEventListener("click", openKeyModal);
$("lists-import").addEventListener("click", () => openImportModal({}));
$("list-add-batch").addEventListener("click", () => openAddToList({}));
$("list-export").addEventListener("click", exportCsv);
$("list-backup").addEventListener("click", backupList);
$("list-import").addEventListener("click", () => openImportModal({}));
$("list-manage").addEventListener("click", openManageList);
$("list-unlock").addEventListener("click", openKeyModal);
$("modal-close").addEventListener("click", closeModal);

$("modal").addEventListener("click", (event) => {
  if (event.target === $("modal")) closeModal();
});

$("list-search").addEventListener("input", (event) => {
  listState.query = event.target.value;
  renderListSites();
  syncFiltersToUrl(listState, true);
});
$("list-verdict").addEventListener("change", (event) => {
  listState.verdict = event.target.value;
  renderListTotals();
  renderListSites();
  syncFiltersToUrl(listState, true);
});
$("list-status").addEventListener("change", (event) => {
  listState.status = event.target.value;
  renderListSites();
  syncFiltersToUrl(listState, true);
});
$("list-sort").addEventListener("change", (event) => {
  listState.sort = event.target.value;
  renderListSites();
});
$("list-region").addEventListener("change", (event) => {
  listState.region = event.target.value;
  listState.city = "";
  renderListSites();
  syncFiltersToUrl(listState, true);
});
$("list-city").addEventListener("change", (event) => {
  listState.city = event.target.value;
  renderListSites();
  syncFiltersToUrl(listState, true);
});
$("list-score-metric").addEventListener("change", (event) => {
  const next = event.target.value;
  const prevIsNeed = listState.scoreMetric === "need";
  const nextIsNeed = next === "need";
  listState.scoreMetric = next;
  if (prevIsNeed !== nextIsNeed) {
    listState.scorePreset = "";
    listState.minScore = null;
    listState.maxScore = null;
    listState.maxOp = "lte";
  }
  renderListSites();
  syncFiltersToUrl(listState, true);
});
$("list-score-preset").addEventListener("change", (event) => {
  const val = event.target.value;
  listState.scorePreset = val;
  if (val === "custom") {
    $("list-score-range").hidden = false;
    $("list-score-min").focus();
    return;
  }
  const parsed = parsePresetValue(val);
  listState.minScore = parsed.minScore;
  listState.maxScore = parsed.maxScore;
  listState.maxOp = parsed.maxOp;
  renderListSites();
  syncFiltersToUrl(listState, true);
});
for (const [elId, fieldName] of [["list-score-min", "minScore"], ["list-score-max", "maxScore"]]) {
  $(elId).addEventListener("input", (event) => {
    const raw = event.target.value.trim();
    const parsed = raw === "" ? null : Number(raw);
    listState[fieldName] = parsed !== null && Number.isFinite(parsed) ? parsed : null;
    listState.maxOp = "lte";
    renderListSites();
    syncFiltersToUrl(listState, true);
  });
}
$("list-clear-filters").addEventListener("click", resetListFilters);
$("list-filters-toggle").addEventListener("click", () => {
  listState.mobileFiltersOpen = !listState.mobileFiltersOpen;
  $("list-facets-row").classList.toggle("is-open", listState.mobileFiltersOpen);
  $("list-filters-toggle").setAttribute(
    "aria-expanded",
    listState.mobileFiltersOpen ? "true" : "false",
  );
});

$("list-select").addEventListener("click", () => {
  listState.selecting = !listState.selecting;
  listState.selected.clear();
  renderListSites();
});
$("bulk-all").addEventListener("click", () => {
  for (const site of visibleSites()) listState.selected.add(site.key);
  renderListSites();
});
$("bulk-apply").addEventListener("click", bulkStatus);
$("bulk-location").addEventListener("click", bulkLocation);
$("bulk-remove").addEventListener("click", bulkRemove);
$("bulk-cancel").addEventListener("click", () => {
  listState.selecting = false;
  listState.selected.clear();
  renderListSites();
});

window.addEventListener("popstate", () => {
  const listMatch = /^\/l\/([A-Za-z0-9_-]{20,32})\/?$/.exec(location.pathname);
  if (listMatch) {
    openList(listMatch[1], { hydrateQuery: true });
    return;
  }
  if (/^\/lists\/?$/.test(location.pathname)) {
    openLists();
    return;
  }
  const match = /^\/j\/([A-Za-z0-9_-]{20,32})\/?$/.exec(location.pathname);
  if (match) {
    openJob(match[1], { hydrateQuery: true });
    return;
  }
  stopPolling();
  stopCountdownLoop();
  state.jobId = null;
  state.job = null;
  state.notice = null;
  setView("home");
});

document.addEventListener("visibilitychange", () => {
  if (!state.jobId) {
    if (!document.hidden && document.body.dataset.view === "home") refreshRecentJobs();
    return;
  }
  if (document.hidden) {
    stopPolling();
    stopCountdownLoop();
  } else {
    tick();
  }
});

/* -------------------------------------------------------------------- boot */

async function loadConfig() {
  try {
    const res = await api("/v1/config");
    if (!res.ok || !res.data) return;
    if (typeof res.data.maxUrls === "number" && res.data.maxUrls > 0) {
      appConfig.maxUrls = res.data.maxUrls;
    }
    if (typeof res.data.dailyUrlBudget === "number") {
      appConfig.dailyUrlBudget = res.data.dailyUrlBudget;
    }
    if (typeof res.data.model === "string" && res.data.model) {
      appConfig.model = res.data.model;
    }
    if (typeof res.data.engine === "string" && res.data.engine) {
      appConfig.engine = res.data.engine;
    }
    if (typeof res.data.chunkConcurrency === "number") {
      appConfig.chunkConcurrency = res.data.chunkConcurrency;
    }
    if (typeof res.data.ttlDays === "number") {
      appConfig.ttlDays = res.data.ttlDays;
    }
    const lede = $("home-lede");
    if (lede) {
      lede.textContent =
        `Paste up to ${appConfig.maxUrls.toLocaleString()} addresses or drop a .txt / .csv file. ` +
        `Each site gets three 1440×900 captures and a design verdict. Close the tab anytime — ` +
        `batches finish on the server and stay here for ${appConfig.ttlDays} days.`;
    }
    updateCount();
  } catch {
    // Keep defaults offline.
  }
}

function syncDossierGeometry() {
  const view = document.body.dataset.view;
  const activeStrip =
    view === "job" ? $("control-strip") : view === "list" ? $("list-toolbar") : null;
  if (activeStrip && !activeStrip.hidden) {
    document.documentElement.style.setProperty(
      "--strip-h",
      `${Math.ceil(activeStrip.getBoundingClientRect().height)}px`,
    );
  } else {
    document.documentElement.style.setProperty("--strip-h", "0px");
  }
  const pane = view === "job" ? $("job-dossier") : view === "list" ? $("list-dossier") : null;
  if (pane && !pane.hidden && window.matchMedia("(min-width: 1080px)").matches) {
    const topPx = Math.max(80, Math.round(pane.getBoundingClientRect().top));
    document.documentElement.style.setProperty("--dossier-top", `${topPx}px`);
  }
}

const stripTargets = [$("control-strip"), $("list-toolbar")].filter(Boolean);
if (typeof ResizeObserver === "function" && stripTargets.length > 0) {
  const observer = new ResizeObserver(syncDossierGeometry);
  for (const target of stripTargets) observer.observe(target);
}
window.addEventListener("scroll", syncDossierGeometry, { passive: true });
window.addEventListener("resize", syncDossierGeometry, { passive: true });

renderRecent();
updateCount();
loadConfig();
refreshRecentJobs();

const listDeepLink = /^\/l\/([A-Za-z0-9_-]{20,32})\/?$/.exec(location.pathname);
const deepLink = /^\/j\/([A-Za-z0-9_-]{20,32})\/?$/.exec(location.pathname);
if (listDeepLink) openList(listDeepLink[1], { hydrateQuery: true });
else if (/^\/lists\/?$/.test(location.pathname)) openLists();
else if (deepLink) openJob(deepLink[1], { hydrateQuery: true });
else setView("home");
