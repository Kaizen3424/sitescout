/**
 * Deterministic location extraction (zero extra Firecrawl/Gemini calls).
 *
 * Precedence (highest to lowest):
 *   manual > csv > jsonld > microdata > postcode > text > url > phone > null
 *
 * Structured JSON-LD and microdata work globally; postcode, footer text, URL
 * fallback, and landline area-code lookup are tuned for the Netherlands.
 */
import {
  AMBIGUOUS_NL_CITIES,
  NL_CITY_TO_PROVINCE,
  NL_DOMAIN_CITY_KEYS,
  NL_PROVINCE_PROSE_NAMES,
  foldGeo,
  locationFromNlPhone,
  lookupNlCity,
  normalizeNlPostcode,
  normalizeNlProvince,
  provinceFromNlPostcode,
} from "./nl-geo.js";
import type { LocationHint, LocationInfo, LocationSource } from "./types.js";

export const LOCATION_SOURCE_RANK: Record<Exclude<LocationSource, null>, number> = {
  manual: 8,
  csv: 7,
  jsonld: 6,
  microdata: 5,
  postcode: 4,
  text: 3,
  url: 2,
  phone: 1,
};

const GENERIC_REGIONS = new Set([
  "nl",
  "nld",
  "nederland",
  "netherlands",
  "the netherlands",
  "holland",
  "eu",
  "europe",
]);

const BAD_POSTCODE_UNITS = new Set([
  "PX",
  "EM",
  "PT",
  "VH",
  "VW",
  "MB",
  "GB",
  "KB",
  "TB",
  "KG",
  "ML",
  "MS",
  "HZ",
  "KW",
  "BV",
  "NV",
  "CM",
  "MM",
  "KM",
  "SA",
  "SD",
  "SS",
]);

const ATTR_RE = /([\w:.-]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+))/g;
const JSONLD_RE = /<script\b[^>]*type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi;
const NL_POSTCODE_RE = /\b([1-9]\d{3})\s?([A-Za-z]{2})\b/g;
const NL_POSTCODE_CITY_RE =
  /\b([1-9]\d{3})\s?([A-Za-z]{2})\s*,?\s*([A-Z'’][A-Za-zÀ-ÿ'’-]+(?:\s+(?:aan|a\/d|op|in|de|den|het|ter|van)\s+(?:den\s+|de\s+|het\s+)?[A-Z'’][A-Za-zÀ-ÿ'’-]+|\s+[A-Z'’][A-Za-zÀ-ÿ'’-]+)?)/g;

const SORTED_PROSE_PROVINCES = Object.keys(NL_PROVINCE_PROSE_NAMES).sort(
  (a, b) => b.length - a.length,
);

const SORTED_UNAMBIGUOUS_CITIES = Object.keys(NL_CITY_TO_PROVINCE)
  .filter((key) => key.length >= 4 && !AMBIGUOUS_NL_CITIES.has(key))
  .sort((a, b) => b.length - a.length);

export function emptyLocation(): LocationInfo {
  return {
    city: null,
    region: null,
    postal_code: null,
    country: null,
    source: null,
  };
}

export function hasLocation(loc: LocationInfo | null | undefined): boolean {
  if (!loc) return false;
  return Boolean(loc.city || loc.region || loc.postal_code || loc.country);
}

export function locationRank(source: LocationSource | undefined): number {
  if (!source) return 0;
  return LOCATION_SOURCE_RANK[source] ?? 0;
}

function cleanText(value: unknown, maxLen: number): string | null {
  if (typeof value !== "string") return null;
  const normalized = value.replace(/\s+/g, " ").trim();
  if (!normalized) return null;
  return normalized.slice(0, maxLen);
}

function decodeEntities(text: string): string {
  const named: Record<string, string> = {
    amp: "&",
    lt: "<",
    gt: ">",
    quot: '"',
    apos: "'",
    nbsp: " ",
  };
  return text
    .replace(/&#x([0-9a-f]+);/gi, (_, hex: string) => {
      const cp = Number.parseInt(hex, 16);
      return Number.isFinite(cp) ? String.fromCodePoint(cp) : "";
    })
    .replace(/&#(\d+);/g, (_, dec: string) => {
      const cp = Number.parseInt(dec, 10);
      return Number.isFinite(cp) ? String.fromCodePoint(cp) : "";
    })
    .replace(/&([a-z]+);/gi, (whole, name: string) => named[name.toLowerCase()] ?? whole);
}

function parseAttrs(tag: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const match of tag.matchAll(ATTR_RE)) {
    out[match[1]!.toLowerCase()] = decodeEntities(match[2] ?? match[3] ?? match[4] ?? "");
  }
  return out;
}

function stripNoise(html: string): string {
  return html
    .replace(/<!--.*?-->/gs, " ")
    .replace(/<script\b.*?<\/script>/gis, " ")
    .replace(/<style\b.*?<\/style>/gis, " ");
}

function htmlToText(html: string): string {
  return decodeEntities(stripNoise(html).replace(/<[^>]+>/g, " "))
    .replace(/\s+/g, " ")
    .trim();
}

function normalizeCountry(raw: string | null): string | null {
  if (!raw) return null;
  const folded = foldGeo(raw);
  if (GENERIC_REGIONS.has(folded)) return "NL";
  if (/^[a-z]{2}$/.test(folded)) return folded.toUpperCase();
  if (folded === "belgium" || folded === "belgie") return "BE";
  if (folded === "germany" || folded === "duitsland" || folded === "deutschland") return "DE";
  if (folded === "united kingdom" || folded === "uk" || folded === "great britain") return "GB";
  if (folded === "united states" || folded === "usa" || folded === "us") return "US";
  if (folded === "france" || folded === "frankrijk") return "FR";
  return cleanText(raw, 40);
}

function titleCaseIfAllCaps(text: string): string {
  if (text.length >= 3 && text === text.toUpperCase() && /[A-Z]/.test(text)) {
    return text.toLowerCase().replace(/(^|[\s-])([a-zà-ÿ])/g, (_, p: string, c: string) => `${p}${c.toUpperCase()}`);
  }
  return text;
}

/** Normalizes extracted fields and derives NL region/country when possible. */
function finalizeLocation(
  raw: {
    city?: string | null;
    region?: string | null;
    postal_code?: string | null;
    country?: string | null;
  },
  source: Exclude<LocationSource, null>,
): LocationInfo | null {
  let country = normalizeCountry(cleanText(raw.country, 40));
  let city = cleanText(raw.city, 80);
  let region = cleanText(raw.region, 80);
  let postalCode = cleanText(raw.postal_code, 20);

  if (region && GENERIC_REGIONS.has(foldGeo(region))) {
    country ??= "NL";
    region = null;
  }

  const isNlOrUnknown = !country || country === "NL";
  if (postalCode && isNlOrUnknown) {
    const nlPc = normalizeNlPostcode(postalCode);
    if (nlPc) {
      postalCode = nlPc;
      country ??= "NL";
      if (!region) {
        region = provinceFromNlPostcode(nlPc);
      }
    }
  }

  if (city) {
    city = titleCaseIfAllCaps(city);
    if (isNlOrUnknown) {
      const nlCity = lookupNlCity(city);
      if (nlCity) {
        city = nlCity.name;
        country ??= "NL";
        region ??= nlCity.province;
      }
    }
  }

  if (region) {
    const nlProv = normalizeNlProvince(region);
    if (nlProv && isNlOrUnknown) {
      region = nlProv;
      country ??= "NL";
    } else {
      region = titleCaseIfAllCaps(region);
    }
  }

  if (!city && !region && !postalCode && !country) return null;
  // Don't emit a bare country-only record when nothing more specific exists.
  if (!city && !region && !postalCode) return null;
  return { city, region, postal_code: postalCode, country, source };
}

/** Validates and normalizes an optional location hint (e.g. from CSV columns). */
export function normalizeLocationHint(raw: unknown): LocationHint | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const rec = raw as Record<string, unknown>;
  const city = cleanText(rec.city, 80);
  const region = cleanText(rec.region, 80);
  const postalCode = cleanText(rec.postal_code ?? rec.postalCode, 20);
  const country = cleanText(rec.country, 40);
  if (!city && !region && !postalCode && !country) return null;
  return {
    ...(city ? { city } : {}),
    ...(region ? { region } : {}),
    ...(postalCode ? { postal_code: postalCode } : {}),
    ...(country ? { country } : {}),
  };
}

/** Extracts PostalAddress objects from JSON-LD, skipping areaServed arrays. */
function extractJsonLd(html: string): LocationInfo | null {
  const candidates: Array<{
    city?: string | null;
    region?: string | null;
    postal_code?: string | null;
    country?: string | null;
  }> = [];

  const isPostalType = (value: unknown): boolean => {
    if (typeof value === "string") return value.toLowerCase().endsWith("postaladdress");
    if (Array.isArray(value)) return value.some(isPostalType);
    return false;
  };

  const visit = (node: unknown, depth: number): void => {
    if (depth > 8 || !node || typeof node !== "object") return;
    if (Array.isArray(node)) {
      for (const item of node) visit(item, depth + 1);
      return;
    }
    const obj = node as Record<string, unknown>;
    const hasAddressField =
      typeof obj.addressLocality === "string" ||
      typeof obj.addressRegion === "string" ||
      typeof obj.postalCode === "string";
    if (hasAddressField || isPostalType(obj["@type"])) {
      const countryRaw =
        typeof obj.addressCountry === "string"
          ? obj.addressCountry
          : obj.addressCountry && typeof obj.addressCountry === "object"
            ? (obj.addressCountry as Record<string, unknown>).name
            : null;
      candidates.push({
        city: typeof obj.addressLocality === "string" ? obj.addressLocality : null,
        region: typeof obj.addressRegion === "string" ? obj.addressRegion : null,
        postal_code: typeof obj.postalCode === "string" ? obj.postalCode : null,
        country: typeof countryRaw === "string" ? countryRaw : null,
      });
    }
    for (const [key, value] of Object.entries(obj)) {
      const low = key.toLowerCase();
      // Skip service area declarations (agencies list 12 provinces there).
      if (low === "areaserved" || low === "servicearea") continue;
      if (value && typeof value === "object") visit(value, depth + 1);
    }
  };

  for (const match of html.matchAll(JSONLD_RE)) {
    const raw = (match[1] ?? "").trim();
    if (!raw) continue;
    try {
      visit(JSON.parse(raw), 0);
    } catch {
      // Ignore malformed JSON-LD blocks.
    }
  }

  let best: LocationInfo | null = null;
  for (const candidate of candidates) {
    const loc = finalizeLocation(candidate, "jsonld");
    if (!loc) continue;
    if (loc.city && loc.region) return loc;
    best ??= loc;
  }
  return best;
}

/** Extracts itemprop address fields and geo.region / geo.placename meta tags. */
function extractMicrodata(html: string): LocationInfo | null {
  let city: string | null = null;
  let region: string | null = null;
  let postalCode: string | null = null;
  let country: string | null = null;

  const itemPropRe =
    /<([a-z][a-z0-9]*)\b[^>]*\bitemprop=["'](addressLocality|addressRegion|postalCode|addressCountry)["'][^>]*?(?:\/>|>([\s\S]*?)<\/\1>)/gi;
  for (const match of html.matchAll(itemPropRe)) {
    const tag = match[0];
    const prop = (match[2] ?? "").toLowerCase();
    const openEnd = tag.indexOf(">");
    const openTag = openEnd >= 0 ? tag.slice(0, openEnd + 1) : tag;
    const tagAttrs = parseAttrs(openTag);
    const val = cleanText(
      tagAttrs.content ?? decodeEntities((match[3] ?? "").replace(/<[^>]+>/g, " ")),
      80,
    );
    if (!val) continue;
    if (prop === "addresslocality" && !city) city = val;
    else if (prop === "addressregion" && !region) region = val;
    else if (prop === "postalcode" && !postalCode) postalCode = val;
    else if (prop === "addresscountry" && !country) country = val;
  }

  for (const match of html.matchAll(/<meta\b[^>]*>/gi)) {
    const tagAttrs = parseAttrs(match[0]);
    const name = (tagAttrs.name ?? "").toLowerCase();
    const content = cleanText(tagAttrs.content, 80);
    if (!content) continue;
    if (name === "geo.region" && !region) {
      const nlProv = normalizeNlProvince(content);
      if (nlProv) {
        region = nlProv;
        country ??= "NL";
      } else {
        const isoMatch = /^([A-Z]{2})[-_]([A-Za-z0-9]{1,3})$/.exec(content);
        if (isoMatch) {
          country ??= isoMatch[1]!.toUpperCase();
          region = content.toUpperCase();
        }
      }
    } else if (name === "geo.placename" && !city) {
      city = content;
    }
  }

  return finalizeLocation({ city, region, postal_code: postalCode, country }, "microdata");
}

function extractAddressScopes(html: string): string[] {
  const scopes: string[] = [];
  for (const match of html.matchAll(/<(address|footer)\b[^>]*>([\s\S]*?)<\/\1>/gi)) {
    const text = htmlToText(match[2] ?? "");
    if (text.length >= 4) scopes.push(text);
  }
  return scopes;
}

function scanPostcodeInText(text: string, strict: boolean): LocationInfo | null {
  // Prefer postcode followed directly by a known NL city.
  for (const match of text.matchAll(NL_POSTCODE_CITY_RE)) {
    const digits = match[1]!;
    const pair = match[2]!.toUpperCase();
    if (BAD_POSTCODE_UNITS.has(pair)) continue;
    const rawCity = (match[3] ?? "").trim();
    const cityHit =
      lookupNlCity(rawCity) ??
      lookupNlCity(rawCity.split(/\s+/)[0] ?? "");
    if (cityHit) {
      return finalizeLocation(
        { city: cityHit.name, region: cityHit.province, postal_code: `${digits} ${pair}`, country: "NL" },
        "postcode",
      );
    }
  }

  // Fallback: standalone valid NL postcode inside <address>/<footer> or near address labels.
  for (const match of text.matchAll(NL_POSTCODE_RE)) {
    const digits = match[1]!;
    const pair = match[2]!.toUpperCase();
    if (BAD_POSTCODE_UNITS.has(pair)) continue;
    const idx = match.index ?? 0;
    if (strict) {
      const ctx = text.slice(Math.max(0, idx - 45), Math.min(text.length, idx + 35));
      if (!/adres|address|bezoek|postbus|vestiging|kantoor|kvk|nederland|nl\b|\d{1,4}\s*(?:[a-z]\b)?\s*,?\s*$/i.test(ctx)) {
        continue;
      }
    }
    const province = provinceFromNlPostcode(digits);
    if (province) {
      return finalizeLocation({ postal_code: `${digits} ${pair}`, region: province, country: "NL" }, "postcode");
    }
  }
  return null;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function wordMatch(foldedText: string, phrase: string): boolean {
  const re = new RegExp(`(^|[^a-z0-9])${escapeRegExp(phrase)}($|[^a-z0-9])`, "i");
  return re.test(foldedText);
}

function extractTextLocation(scopes: string[]): LocationInfo | null {
  for (const scope of scopes) {
    const folded = foldGeo(scope);
    const matchedProvinces = new Set<string>();
    for (const key of SORTED_PROSE_PROVINCES) {
      if (wordMatch(folded, key)) matchedProvinces.add(NL_PROVINCE_PROSE_NAMES[key]!);
    }
    const matchedCities = new Map<string, { name: string; province: string }>();
    for (const key of SORTED_UNAMBIGUOUS_CITIES) {
      if (wordMatch(folded, key)) {
        const entry = NL_CITY_TO_PROVINCE[key]!;
        matchedCities.set(entry.name, entry);
      }
    }
    if (matchedProvinces.size >= 2) {
      // Multi-province scope ("Overijssel, Gelderland en Utrecht") is a service area, not HQ.
      // Guard prevents Utrecht/Groningen (both city & province) from winning falsely.
      continue;
    }
    if (matchedCities.size === 1) {
      const only = [...matchedCities.values()][0]!;
      return finalizeLocation({ city: only.name, region: only.province, country: "NL" }, "text");
    }
    if (matchedProvinces.size === 1) {
      const onlyProv = [...matchedProvinces][0]!;
      return finalizeLocation({ region: onlyProv, country: "NL" }, "text");
    }
  }
  return null;
}

export interface MetadataLocationInput {
  inputUrl?: string | null;
  finalUrl?: string | null;
  businessName?: string | null;
  businessTitle?: string | null;
  tags?: string[] | null;
  phones?: string[] | null;
}

function matchFromUrlAndTitle(input: MetadataLocationInput): LocationInfo | null {
  const segments: string[] = [];
  const hosts: string[] = [];

  for (const rawUrl of [input.finalUrl, input.inputUrl]) {
    if (!rawUrl) continue;
    try {
      const parsed = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(rawUrl) ? rawUrl : `https://${rawUrl}`);
      hosts.push(parsed.hostname.toLowerCase().replace(/^www\./, ""));
      const pathDecoded = decodeURIComponent(parsed.pathname);
      if (pathDecoded && pathDecoded !== "/") segments.push(pathDecoded);
    } catch {
      segments.push(rawUrl);
    }
  }

  // 1. Check explicit tags first (list owner curated tags like "amsterdam" or "overijssel").
  const tagText = (input.tags ?? []).map((t) => foldGeo(t)).filter(Boolean);
  for (const tag of tagText) {
    const city = lookupNlCity(tag);
    if (city) return finalizeLocation({ city: city.name, region: city.province, country: "NL" }, "url");
    const prov = normalizeNlProvince(tag);
    if (prov) return finalizeLocation({ region: prov, country: "NL" }, "url");
  }

  // 2. Check structured text segments (URL path, hostname words, business title, business name).
  const orderedTexts = [
    segments.join(" "),
    input.businessTitle ?? "",
    input.businessName ?? "",
    hosts.join(" "),
  ]
    .map((s) => foldGeo(s.replace(/[-_./]+/g, " ")))
    .filter(Boolean);

  for (const text of orderedTexts) {
    // Check explicit province mentions first if multiple provinces appear (e.g. multi-region page).
    const provinces = new Set<string>();
    for (const key of SORTED_PROSE_PROVINCES) {
      if (wordMatch(text, key)) provinces.add(NL_PROVINCE_PROSE_NAMES[key]!);
    }
    if (provinces.size >= 2) continue;

    // Check unambiguous multi-word and single-word city names first.
    const cities = new Map<string, { name: string; province: string }>();
    for (const key of SORTED_UNAMBIGUOUS_CITIES) {
      if (wordMatch(text, key)) {
        const entry = NL_CITY_TO_PROVINCE[key]!;
        cities.set(entry.name, entry);
      }
    }
    if (cities.size === 1) {
      const only = [...cities.values()][0]!;
      return finalizeLocation({ city: only.name, region: only.province, country: "NL" }, "url");
    }
    if (provinces.size === 1) {
      return finalizeLocation({ region: [...provinces][0]!, country: "NL" }, "url");
    }
  }

  // 3. Embedded domain match for unambiguous city names >= 6 chars (e.g. iqmakelaarsamsterdam.nl).
  for (const host of hosts) {
    const label = host.split(".").slice(0, -1).join("");
    const folded = foldGeo(label);
    for (const key of NL_DOMAIN_CITY_KEYS) {
      if (folded.includes(key)) {
        const entry = NL_CITY_TO_PROVINCE[key]!;
        return finalizeLocation({ city: entry.name, region: entry.province, country: "NL" }, "url");
      }
    }
  }

  return null;
}

function matchFromPhones(phones: string[] | null | undefined): LocationInfo | null {
  if (!phones || phones.length === 0) return null;
  for (const phone of phones) {
    const hit = locationFromNlPhone(phone);
    if (hit) {
      return finalizeLocation({ city: hit.city, region: hit.region, country: "NL" }, "phone");
    }
  }
  return null;
}

/**
 * Best-effort location inference from URL, business name/title, tags, and
 * Dutch geographic landline phone codes (used for capture fallback & legacy rows).
 */
export function inferLocationFromMetadata(input: MetadataLocationInput): LocationInfo {
  const fromUrl = matchFromUrlAndTitle(input);
  const fromPhone = matchFromPhones(input.phones);

  if (fromUrl) {
    // If URL/title yielded only a region and a phone matches a city inside the same region, enrich it.
    if (!fromUrl.city && fromPhone?.city && fromPhone.region === fromUrl.region) {
      return {
        ...fromUrl,
        city: fromPhone.city,
      };
    }
    return fromUrl;
  }
  return fromPhone ?? emptyLocation();
}

export interface HtmlLocationMeta extends MetadataLocationInput {
  title?: string | null;
  siteName?: string | null;
}

/**
 * Full deterministic extraction pipeline on raw HTML + page metadata.
 * Runs JSON-LD and microdata before stripping scripts/styles.
 */
export function extractLocationFromHtml(html: string, meta: HtmlLocationMeta = {}): LocationInfo {
  if (html && html.length >= 20) {
    const jsonld = extractJsonLd(html);
    if (jsonld) {
      // Enrich missing city from postcode/text only if JSON-LD gave region only.
      if (jsonld.city || jsonld.region) return jsonld;
    }

    const microdata = extractMicrodata(html);
    if (microdata && (microdata.city || microdata.region)) return microdata;

    const scopes = extractAddressScopes(html);
    for (const scope of scopes) {
      const pc = scanPostcodeInText(scope, false);
      if (pc) return pc;
    }

    const bodyText = htmlToText(html);
    const bodyPc = scanPostcodeInText(bodyText, true);
    if (bodyPc) return bodyPc;

    const fromText = extractTextLocation(scopes);
    if (fromText) {
      if (!fromText.city) {
        const phone = matchFromPhones(meta.phones);
        if (phone?.city && phone.region === fromText.region) {
          return { ...fromText, city: phone.city };
        }
      }
      return fromText;
    }
  }

  return inferLocationFromMetadata({
    inputUrl: meta.inputUrl,
    finalUrl: meta.finalUrl,
    businessName: meta.businessName ?? meta.siteName ?? null,
    businessTitle: meta.businessTitle ?? meta.title ?? null,
    tags: meta.tags ?? null,
    phones: meta.phones ?? null,
  });
}

/**
 * Merges an optional CSV hint over extracted HTML/metadata location.
 * CSV wins for any field it explicitly provides; HTML fills omitted fields.
 */
export function mergeLocation(
  extracted: LocationInfo | null | undefined,
  hint: LocationHint | null | undefined,
): LocationInfo {
  const base = extracted ?? emptyLocation();
  const normalizedHint = normalizeLocationHint(hint);
  if (!normalizedHint) return base;

  const mergedHint = finalizeLocation(normalizedHint, "csv");
  if (!mergedHint) return base;

  const city = mergedHint.city ?? base.city;
  const region =
    mergedHint.region ??
    (mergedHint.city ? lookupNlCity(mergedHint.city)?.province ?? null : null) ??
    base.region;
  const postalCode = mergedHint.postal_code ?? base.postal_code;
  const country = mergedHint.country ?? base.country;

  return {
    city,
    region,
    postal_code: postalCode,
    country,
    source: "csv",
  };
}

/**
 * Formats a compact display string for dossiers/logs, e.g. "Zwolle, Overijssel".
 */
export function formatLocation(loc: {
  city?: string | null;
  region?: string | null;
  postal_code?: string | null;
  postalCode?: string | null;
} | null | undefined): string {
  if (!loc) return "";
  const parts: string[] = [];
  if (loc.city) parts.push(loc.city);
  if (loc.region && (!loc.city || foldGeo(loc.region) !== foldGeo(loc.city))) {
    parts.push(loc.region);
  }
  const pc = loc.postal_code ?? loc.postalCode ?? null;
  if (pc) parts.push(pc);
  return parts.join(", ");
}
