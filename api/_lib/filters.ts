/**
 * Shared filtering & facet helpers for Batches, Lists, and CSV exports.
 */
import { foldGeo } from "./nl-geo.js";
import type { Verdict } from "./types.js";

export const SCORE_METRICS = ["design", "visual", "navigation", "credibility", "need"] as const;
export type ScoreMetric = (typeof SCORE_METRICS)[number];
export type ScoreMaxOp = "lt" | "lte";

export const UNKNOWN_FILTER = "__unknown__";

export interface FilterParams {
  verdict?: string | null;
  status?: string | null;
  region?: string | null;
  city?: string | null;
  scoreMetric?: ScoreMetric | null;
  minScore?: number | null;
  maxScore?: number | null;
  maxOp?: ScoreMaxOp | null;
  query?: string | null;
}

/** Minimal shape shared by JobSummary and SiteSummary. */
export interface FilterableSite {
  verdict?: Verdict | string | null;
  status?: string | null;
  attention?: boolean;
  region?: string | null;
  city?: string | null;
  design_quality?: number | null;
  design?: number | null;
  visual?: number | null;
  navigation?: number | null;
  credibility?: number | null;
  need_score?: number | null;
  need?: number | null;
  host?: string | null;
  url?: string | null;
  input_url?: string | null;
  inputUrl?: string | null;
  final_url?: string | null;
  business_name?: string | null;
  business_title?: string | null;
  name?: string | null;
  title?: string | null;
  category?: string | null;
  design_era?: string | null;
  era?: string | null;
  platform?: string | null;
  reason?: string | null;
  email?: string | null;
  phone?: string | null;
  notes?: string | null;
  tags?: string[] | null;
}

export interface LocationFacetRegion {
  value: string;
  count: number;
}

export interface LocationFacetCity {
  value: string;
  region: string | null;
  count: number;
}

export interface LocationFacets {
  regions: LocationFacetRegion[];
  cities: LocationFacetCity[];
  unknownRegions: number;
  unknownCities: number;
}

export function isScoreMetric(value: string): value is ScoreMetric {
  return (SCORE_METRICS as readonly string[]).includes(value);
}

/** Converts 0..1 design_quality to 0..10 rounded to 1 decimal, matching UI display. */
export function designScore10Of(designQuality: number | null | undefined): number | null {
  if (typeof designQuality !== "number" || !Number.isFinite(designQuality)) return null;
  return Math.round(designQuality * 100) / 10;
}

export function metricValueOf(item: FilterableSite, metric: ScoreMetric = "design"): number | null {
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
  }
}

export function hasActiveFilters(filters: FilterParams | null | undefined): boolean {
  if (!filters) return false;
  return Boolean(
    (filters.verdict && filters.verdict !== "all") ||
      (filters.status && filters.status !== "all") ||
      filters.region ||
      filters.city ||
      (filters.minScore !== null && filters.minScore !== undefined) ||
      (filters.maxScore !== null && filters.maxScore !== undefined) ||
      (filters.query && filters.query.trim() !== ""),
  );
}

function parseOptionalNumber(raw: string | null, name: string): { value: number | null; error?: string } {
  if (raw === null || raw.trim() === "") return { value: null };
  const n = Number(raw);
  if (!Number.isFinite(n)) return { value: null, error: `'${name}' must be a number.` };
  return { value: n };
}

export function parseFilterQuery(
  params: URLSearchParams,
): { filters: FilterParams; error?: undefined } | { error: string; filters?: undefined } {
  const verdictRaw = (params.get("verdict") ?? "").trim();
  const statusRaw = (params.get("status") ?? "").trim();
  const regionRaw = (params.get("region") ?? "").trim();
  const cityRaw = (params.get("city") ?? "").trim();
  const metricRaw = (params.get("scoreMetric") ?? params.get("metric") ?? "design").trim();
  const maxOpRaw = (params.get("scoreMaxOp") ?? params.get("maxOp") ?? "lte").trim();
  const queryRaw = (params.get("q") ?? "").trim();

  if (metricRaw && !isScoreMetric(metricRaw)) {
    return { error: `Unknown score metric '${metricRaw}'.` };
  }
  if (maxOpRaw && maxOpRaw !== "lt" && maxOpRaw !== "lte") {
    return { error: `'scoreMaxOp' must be 'lt' or 'lte'.` };
  }

  const minRes = parseOptionalNumber(params.get("minScore") ?? params.get("min"), "minScore");
  if (minRes.error) return { error: minRes.error };
  const maxRes = parseOptionalNumber(params.get("maxScore") ?? params.get("max"), "maxScore");
  if (maxRes.error) return { error: maxRes.error };

  const metric: ScoreMetric = metricRaw ? (metricRaw as ScoreMetric) : "design";
  const upperLimit = metric === "need" ? 1 : 10;
  if (minRes.value !== null && (minRes.value < 0 || minRes.value > upperLimit)) {
    return { error: `'minScore' must be between 0 and ${upperLimit} for metric '${metric}'.` };
  }
  if (maxRes.value !== null && (maxRes.value < 0 || maxRes.value > upperLimit)) {
    return { error: `'maxScore' must be between 0 and ${upperLimit} for metric '${metric}'.` };
  }

  return {
    filters: {
      verdict: verdictRaw && verdictRaw !== "all" ? verdictRaw : null,
      status: statusRaw && statusRaw !== "all" ? statusRaw : null,
      region: regionRaw || null,
      city: cityRaw || null,
      scoreMetric: metric,
      minScore: minRes.value,
      maxScore: maxRes.value,
      maxOp: (maxOpRaw === "lt" ? "lt" : "lte") as ScoreMaxOp,
      query: queryRaw || null,
    },
  };
}

function haystackOf(item: FilterableSite): string {
  return [
    item.host,
    item.url,
    item.input_url,
    item.inputUrl,
    item.final_url,
    item.business_name,
    item.business_title,
    item.name,
    item.title,
    item.city,
    item.region,
    item.category,
    item.design_era,
    item.era,
    item.platform,
    item.reason,
    item.email,
    item.phone,
    item.notes,
    ...(item.tags ?? []),
  ]
    .filter(Boolean)
    .join(" ")
    .toLowerCase();
}

export function matchesFilters(item: FilterableSite, filters: FilterParams): boolean {
  if (filters.verdict && filters.verdict !== "all") {
    if (filters.verdict === "attention") {
      if (!item.attention) return false;
    } else if (item.verdict !== filters.verdict) {
      return false;
    }
  }

  if (filters.status && filters.status !== "all") {
    if ((item.status ?? "new") !== filters.status) return false;
  }

  if (filters.region) {
    if (filters.region === UNKNOWN_FILTER) {
      if (item.region && item.region.trim() !== "") return false;
    } else if (!item.region || foldGeo(item.region) !== foldGeo(filters.region)) {
      return false;
    }
  }

  if (filters.city) {
    if (filters.city === UNKNOWN_FILTER) {
      if (item.city && item.city.trim() !== "") return false;
    } else if (!item.city || foldGeo(item.city) !== foldGeo(filters.city)) {
      return false;
    }
  }

  const hasMin = filters.minScore !== null && filters.minScore !== undefined;
  const hasMax = filters.maxScore !== null && filters.maxScore !== undefined;
  if (hasMin || hasMax) {
    const val = metricValueOf(item, filters.scoreMetric ?? "design");
    if (val === null) return false;
    if (hasMin && val < filters.minScore!) return false;
    if (hasMax) {
      if (filters.maxOp === "lt") {
        if (!(val < filters.maxScore!)) return false;
      } else if (!(val <= filters.maxScore!)) {
        return false;
      }
    }
  }

  const q = filters.query?.trim().toLowerCase();
  if (q && !haystackOf(item).includes(q)) return false;

  return true;
}

export function buildLocationFacets(items: FilterableSite[]): LocationFacets {
  const regionMap = new Map<string, { value: string; count: number }>();
  const cityMap = new Map<string, { value: string; region: string | null; count: number }>();
  let unknownRegions = 0;
  let unknownCities = 0;

  for (const item of items) {
    const region = item.region?.trim() || null;
    const city = item.city?.trim() || null;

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
      else cityMap.set(cKey, { value: city, region, count: 1 });
    }
  }

  const regions = [...regionMap.values()].sort(
    (a, b) => b.count - a.count || a.value.localeCompare(b.value),
  );
  const cities = [...cityMap.values()].sort(
    (a, b) => b.count - a.count || a.value.localeCompare(b.value),
  );

  return { regions, cities, unknownRegions, unknownCities };
}
