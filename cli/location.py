"""Deterministic location extraction mirroring `api/_lib/location.ts`.

Precedence:
  manual > csv > jsonld > microdata > postcode > text > url > phone > None
"""
from __future__ import annotations

import json
import re
from html import unescape
from typing import Any, Optional
from urllib.parse import unquote, urlparse

from nl_geo import (
    AMBIGUOUS_NL_CITIES,
    NL_CITY_TO_PROVINCE,
    NL_DOMAIN_CITY_KEYS,
    NL_PROVINCE_PROSE_NAMES,
    fold_geo,
    location_from_nl_phone,
    lookup_nl_city,
    normalize_nl_postcode,
    normalize_nl_province,
    province_from_nl_postcode,
)

_GENERIC_REGIONS = {
    "nl", "nld", "nederland", "netherlands", "the netherlands", "holland", "eu", "europe",
}
_BAD_POSTCODE_UNITS = {
    "PX", "EM", "PT", "VH", "VW", "MB", "GB", "KB", "TB", "KG", "ML", "MS",
    "HZ", "KW", "BV", "NV", "CM", "MM", "KM", "SA", "SD", "SS",
}

_ATTR_RE = re.compile(r"""([\w:.-]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+))""")
_JSONLD_RE = re.compile(r"""<script\b[^>]*type=["']application/ld\+json["'][^>]*>([\s\S]*?)</script>""", re.I)
_ITEMPROP_RE = re.compile(
    r"""<([a-z][a-z0-9]*)\b[^>]*\bitemprop=["'](addressLocality|addressRegion|postalCode|addressCountry)["'][^>]*?(?:/>|>([\s\S]*?)</\1>)""",
    re.I,
)
_NL_POSTCODE_RE = re.compile(r"\b([1-9]\d{3})\s?([A-Za-z]{2})\b")
_NL_POSTCODE_CITY_RE = re.compile(
    r"\b([1-9]\d{3})\s?([A-Za-z]{2})\s*,?\s*([A-Z'\u2019][A-Za-z\u00c0-\u00ff'\u2019-]+(?:\s+(?:aan|a/d|op|in|de|den|het|ter|van)\s+(?:den\s+|de\s+|het\s+)?[A-Z'\u2019][A-Za-z\u00c0-\u00ff'\u2019-]+|\s+[A-Z'\u2019][A-Za-z\u00c0-\u00ff'\u2019-]+)?)"
)
_ADDRESS_CTX_RE = re.compile(
    r"adres|address|bezoek|postbus|vestiging|kantoor|kvk|nederland|nl\b|\d{1,4}\s*(?:[a-z]\b)?\s*,?\s*$",
    re.I,
)

_SORTED_PROSE_PROVINCES = sorted(NL_PROVINCE_PROSE_NAMES.keys(), key=len, reverse=True)
_SORTED_UNAMBIGUOUS_CITIES = sorted(
    (k for k in NL_CITY_TO_PROVINCE if len(k) >= 4 and k not in AMBIGUOUS_NL_CITIES),
    key=len,
    reverse=True,
)


def empty_location() -> dict[str, Optional[str]]:
    return {"city": None, "region": None, "postal_code": None, "country": None, "source": None}


def has_location(loc: Optional[dict[str, Any]]) -> bool:
    return bool(loc and (loc.get("city") or loc.get("region") or loc.get("postal_code") or loc.get("country")))


def _clean_text(value: Any, max_len: int) -> Optional[str]:
    if not isinstance(value, str):
        return None
    norm = re.sub(r"\s+", " ", value).strip()
    return norm[:max_len] if norm else None


def _parse_attrs(tag: str) -> dict[str, str]:
    out: dict[str, str] = {}
    for m in _ATTR_RE.finditer(tag):
        raw = m.group(2) if m.group(2) is not None else (m.group(3) if m.group(3) is not None else m.group(4) or "")
        out[m.group(1).lower()] = unescape(raw)
    return out


def _html_to_text(html: str) -> str:
    clean = re.sub(r"<!--.*?-->", " ", html, flags=re.S)
    clean = re.sub(r"<script\b.*?</script>", " ", clean, flags=re.S | re.I)
    clean = re.sub(r"<style\b.*?</style>", " ", clean, flags=re.S | re.I)
    return re.sub(r"\s+", " ", unescape(re.sub(r"<[^>]+>", " ", clean))).strip()


def _normalize_country(raw: Optional[str]) -> Optional[str]:
    if not raw:
        return None
    folded = fold_geo(raw)
    if folded in _GENERIC_REGIONS:
        return "NL"
    if re.match(r"^[a-z]{2}$", folded):
        return folded.upper()
    mapping = {
        "belgium": "BE", "belgie": "BE",
        "germany": "DE", "duitsland": "DE", "deutschland": "DE",
        "united kingdom": "GB", "uk": "GB", "great britain": "GB",
        "united states": "US", "usa": "US", "us": "US",
        "france": "FR", "frankrijk": "FR",
    }
    return mapping.get(folded) or _clean_text(raw, 40)


def _title_if_all_caps(text: str) -> str:
    if len(text) >= 3 and text == text.upper() and re.search(r"[A-Z]", text):
        return text.title()
    return text


def _finalize_location(
    city: Optional[str],
    region: Optional[str],
    postal_code: Optional[str],
    country: Optional[str],
    source: str,
) -> Optional[dict[str, Optional[str]]]:
    country = _normalize_country(_clean_text(country, 40))
    city = _clean_text(city, 80)
    region = _clean_text(region, 80)
    postal_code = _clean_text(postal_code, 20)

    if region and fold_geo(region) in _GENERIC_REGIONS:
        country = country or "NL"
        region = None

    is_nl = not country or country == "NL"
    if postal_code and is_nl:
        nl_pc = normalize_nl_postcode(postal_code)
        if nl_pc:
            postal_code = nl_pc
            country = country or "NL"
            region = region or province_from_nl_postcode(nl_pc)

    if city:
        city = _title_if_all_caps(city)
        if is_nl:
            hit = lookup_nl_city(city)
            if hit:
                city = hit[0]
                country = country or "NL"
                region = region or hit[1]

    if region:
        nl_prov = normalize_nl_province(region)
        if nl_prov and is_nl:
            region = nl_prov
            country = country or "NL"
        else:
            region = _title_if_all_caps(region)

    if not city and not region and not postal_code:
        return None
    return {"city": city, "region": region, "postal_code": postal_code, "country": country, "source": source}


def _extract_jsonld(html: str) -> Optional[dict[str, Optional[str]]]:
    candidates: list[tuple[Optional[str], Optional[str], Optional[str], Optional[str]]] = []

    def is_postal_type(value: Any) -> bool:
        if isinstance(value, str):
            return value.lower().endswith("postaladdress")
        if isinstance(value, list):
            return any(is_postal_type(v) for v in value)
        return False

    def visit(node: Any, depth: int) -> None:
        if depth > 8 or not isinstance(node, (dict, list)):
            return
        if isinstance(node, list):
            for item in node:
                visit(item, depth + 1)
            return
        has_field = any(isinstance(node.get(k), str) for k in ("addressLocality", "addressRegion", "postalCode"))
        if has_field or is_postal_type(node.get("@type")):
            c_raw = node.get("addressCountry")
            if isinstance(c_raw, dict):
                c_raw = c_raw.get("name")
            candidates.append((
                node.get("addressLocality") if isinstance(node.get("addressLocality"), str) else None,
                node.get("addressRegion") if isinstance(node.get("addressRegion"), str) else None,
                node.get("postalCode") if isinstance(node.get("postalCode"), str) else None,
                c_raw if isinstance(c_raw, str) else None,
            ))
        for key, value in node.items():
            if key.lower() in ("areaserved", "servicearea"):
                continue
            if isinstance(value, (dict, list)):
                visit(value, depth + 1)

    for m in _JSONLD_RE.finditer(html):
        raw = (m.group(1) or "").strip()
        if not raw:
            continue
        try:
            visit(json.loads(raw), 0)
        except ValueError:
            continue

    best = None
    for cand in candidates:
        loc = _finalize_location(*cand, "jsonld")
        if not loc:
            continue
        if loc["city"] and loc["region"]:
            return loc
        best = best or loc
    return best


def _extract_microdata(html: str) -> Optional[dict[str, Optional[str]]]:
    city = region = postal_code = country = None
    for m in _ITEMPROP_RE.finditer(html):
        tag = m.group(0)
        prop = m.group(2).lower()
        open_end = tag.find(">")
        open_tag = tag[: open_end + 1] if open_end >= 0 else tag
        attrs = _parse_attrs(open_tag)
        val = _clean_text(attrs.get("content") or unescape(re.sub(r"<[^>]+>", " ", m.group(3) or "")), 80)
        if not val:
            continue
        if prop == "addresslocality" and not city:
            city = val
        elif prop == "addressregion" and not region:
            region = val
        elif prop == "postalcode" and not postal_code:
            postal_code = val
        elif prop == "addresscountry" and not country:
            country = val

    for tag in re.findall(r"<meta\b[^>]*>", html, re.I):
        attrs = _parse_attrs(tag)
        name = attrs.get("name", "").lower()
        content = _clean_text(attrs.get("content"), 80)
        if not content:
            continue
        if name == "geo.region" and not region:
            nl_prov = normalize_nl_province(content)
            if nl_prov:
                region = nl_prov
                country = country or "NL"
            else:
                iso_m = re.match(r"^([A-Z]{2})[-_]([A-Za-z0-9]{1,3})$", content)
                if iso_m:
                    country = country or iso_m.group(1).upper()
                    region = content.upper()
        elif name == "geo.placename" and not city:
            city = content

    return _finalize_location(city, region, postal_code, country, "microdata")


def _word_match(folded_text: str, phrase: str) -> bool:
    return bool(re.search(rf"(^|[^a-z0-9]){re.escape(phrase)}($|[^a-z0-9])", folded_text, re.I))


def _scan_postcode(text: str, strict: bool) -> Optional[dict[str, Optional[str]]]:
    for m in _NL_POSTCODE_CITY_RE.finditer(text):
        digits, pair = m.group(1), m.group(2).upper()
        if pair in _BAD_POSTCODE_UNITS:
            continue
        raw_city = (m.group(3) or "").strip()
        hit = lookup_nl_city(raw_city) or lookup_nl_city(raw_city.split()[0] if raw_city else "")
        if hit:
            return _finalize_location(hit[0], hit[1], f"{digits} {pair}", "NL", "postcode")

    for m in _NL_POSTCODE_RE.finditer(text):
        digits, pair = m.group(1), m.group(2).upper()
        if pair in _BAD_POSTCODE_UNITS:
            continue
        if strict:
            ctx = text[max(0, m.start() - 45) : min(len(text), m.start() + 35)]
            if not _ADDRESS_CTX_RE.search(ctx):
                continue
        province = province_from_nl_postcode(digits)
        if province:
            return _finalize_location(None, province, f"{digits} {pair}", "NL", "postcode")
    return None


def _extract_text_location(scopes: list[str]) -> Optional[dict[str, Optional[str]]]:
    for scope in scopes:
        folded = fold_geo(scope)
        provinces = {NL_PROVINCE_PROSE_NAMES[k] for k in _SORTED_PROSE_PROVINCES if _word_match(folded, k)}
        cities: dict[str, tuple[str, str]] = {}
        for k in _SORTED_UNAMBIGUOUS_CITIES:
            if _word_match(folded, k):
                entry = NL_CITY_TO_PROVINCE[k]
                cities[entry[0]] = entry
        if len(provinces) >= 2:
            continue
        if len(cities) == 1:
            name, prov = next(iter(cities.values()))
            return _finalize_location(name, prov, None, "NL", "text")
        if len(provinces) == 1:
            return _finalize_location(None, next(iter(provinces)), None, "NL", "text")
    return None


def _match_from_phones(phones: Optional[list[str]]) -> Optional[dict[str, Optional[str]]]:
    if not phones:
        return None
    for phone in phones:
        hit = location_from_nl_phone(phone)
        if hit:
            return _finalize_location(hit[0], hit[1], None, "NL", "phone")
    return None


def _match_from_url_and_title(
    input_url: Optional[str] = None,
    final_url: Optional[str] = None,
    business_name: Optional[str] = None,
    business_title: Optional[str] = None,
    tags: Optional[list[str]] = None,
) -> Optional[dict[str, Optional[str]]]:
    segments: list[str] = []
    hosts: list[str] = []
    for raw_url in (final_url, input_url):
        if not raw_url:
            continue
        parsed = urlparse(raw_url if re.match(r"^[a-z][a-z0-9+.-]*://", raw_url, re.I) else "https://" + raw_url)
        if parsed.hostname:
            host = parsed.hostname.lower()
            hosts.append(host[4:] if host.startswith("www.") else host)
        path = unquote(parsed.path or "")
        if path and path != "/":
            segments.append(path)

    for tag in tags or []:
        folded = fold_geo(tag)
        city = lookup_nl_city(folded)
        if city:
            return _finalize_location(city[0], city[1], None, "NL", "url")
        prov = normalize_nl_province(folded)
        if prov:
            return _finalize_location(None, prov, None, "NL", "url")

    ordered = [
        " ".join(segments),
        business_title or "",
        business_name or "",
        " ".join(hosts),
    ]
    for raw in ordered:
        text = fold_geo(re.sub(r"[-_./]+", " ", raw))
        if not text:
            continue
        provinces = {NL_PROVINCE_PROSE_NAMES[k] for k in _SORTED_PROSE_PROVINCES if _word_match(text, k)}
        if len(provinces) >= 2:
            continue
        cities: dict[str, tuple[str, str]] = {}
        for k in _SORTED_UNAMBIGUOUS_CITIES:
            if _word_match(text, k):
                entry = NL_CITY_TO_PROVINCE[k]
                cities[entry[0]] = entry
        if len(cities) == 1:
            name, prov = next(iter(cities.values()))
            return _finalize_location(name, prov, None, "NL", "url")
        if len(provinces) == 1:
            return _finalize_location(None, next(iter(provinces)), None, "NL", "url")

    for host in hosts:
        parts = host.split(".")
        label = fold_geo("".join(parts[:-1]) if len(parts) > 1 else host)
        for k in NL_DOMAIN_CITY_KEYS:
            if k in label:
                entry = NL_CITY_TO_PROVINCE[k]
                return _finalize_location(entry[0], entry[1], None, "NL", "url")
    return None


def infer_location_from_metadata(
    input_url: Optional[str] = None,
    final_url: Optional[str] = None,
    business_name: Optional[str] = None,
    business_title: Optional[str] = None,
    tags: Optional[list[str]] = None,
    phones: Optional[list[str]] = None,
) -> dict[str, Optional[str]]:
    from_url = _match_from_url_and_title(input_url, final_url, business_name, business_title, tags)
    from_phone = _match_from_phones(phones)
    if from_url:
        if not from_url.get("city") and from_phone and from_phone.get("region") == from_url.get("region"):
            return {**from_url, "city": from_phone["city"]}
        return from_url
    return from_phone or empty_location()


def extract_location_from_html(
    html: str,
    input_url: Optional[str] = None,
    final_url: Optional[str] = None,
    title: Optional[str] = None,
    site_name: Optional[str] = None,
    phones: Optional[list[str]] = None,
) -> dict[str, Optional[str]]:
    if html and len(html) >= 20:
        jsonld = _extract_jsonld(html)
        if jsonld and (jsonld.get("city") or jsonld.get("region")):
            return jsonld

        microdata = _extract_microdata(html)
        if microdata and (microdata.get("city") or microdata.get("region")):
            return microdata

        scopes = [
            _html_to_text(inner)
            for _tag, inner in re.findall(r"<(address|footer)\b[^>]*>([\s\S]*?)</\1>", html, re.I)
        ]
        scopes = [s for s in scopes if len(s) >= 4]
        for scope in scopes:
            pc = _scan_postcode(scope, False)
            if pc:
                return pc

        body_pc = _scan_postcode(_html_to_text(html), True)
        if body_pc:
            return body_pc

        from_text = _extract_text_location(scopes)
        if from_text:
            if not from_text.get("city"):
                from_phone = _match_from_phones(phones)
                if from_phone and from_phone.get("region") == from_text.get("region"):
                    return {**from_text, "city": from_phone["city"]}
            return from_text

    return infer_location_from_metadata(
        input_url=input_url,
        final_url=final_url,
        business_name=site_name,
        business_title=title,
        phones=phones,
    )
