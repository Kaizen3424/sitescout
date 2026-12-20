/**
 * Deterministic NL-first location extraction tests (no network, no Redis).
 */
import assert from "node:assert/strict";
import test from "node:test";

import {
  extractLocationFromHtml,
  formatLocation,
  inferLocationFromMetadata,
  mergeLocation,
} from "../api/_lib/location.js";
import {
  locationFromNlPhone,
  lookupNlCity,
  normalizeNlPostcode,
  normalizeNlProvince,
  provinceFromNlPostcode,
} from "../api/_lib/nl-geo.js";

test("nl-geo: province normalization and border postcodes", () => {
  assert.equal(normalizeNlProvince("Overijssel"), "Overijssel");
  assert.equal(normalizeNlProvince("ov"), "Overijssel");
  assert.equal(normalizeNlProvince("NL-OV"), "Overijssel");
  assert.equal(normalizeNlProvince("Fryslân"), "Friesland");
  assert.equal(normalizeNlProvince("North Holland"), "Noord-Holland");
  assert.equal(normalizeNlProvince("South Holland"), "Zuid-Holland");

  assert.equal(normalizeNlPostcode("8011aw"), "8011 AW");
  assert.equal(normalizeNlPostcode("8011 SS"), null);
  assert.equal(extractLocationFromHtml("<p>Screen width 1080 px</p>").postal_code, null); // 'px' blocked in HTML scanner

  assert.equal(provinceFromNlPostcode("7411 AB"), "Overijssel"); // Deventer
  assert.equal(provinceFromNlPostcode("7439 AA"), "Gelderland"); // Epse border
  assert.equal(provinceFromNlPostcode("7511 HN"), "Overijssel"); // Enschede
  assert.equal(provinceFromNlPostcode("7740 AA"), "Drenthe"); // Coevorden border
  assert.equal(provinceFromNlPostcode("8011 AW"), "Overijssel"); // Zwolle
  assert.equal(provinceFromNlPostcode("8259 AA"), "Flevoland"); // Dronten border
  assert.equal(provinceFromNlPostcode("8260 AA"), "Overijssel"); // Kampen
  assert.equal(provinceFromNlPostcode("1012 AB"), "Noord-Holland"); // Amsterdam
  assert.equal(provinceFromNlPostcode("3011 AA"), "Zuid-Holland"); // Rotterdam
  assert.equal(provinceFromNlPostcode("3511 AA"), "Utrecht"); // Utrecht

  assert.deepEqual(lookupNlCity("The Hague"), { name: "Den Haag", province: "Zuid-Holland" });
  assert.deepEqual(lookupNlCity("Den Bosch"), { name: "'s-Hertogenbosch", province: "Noord-Brabant" });
  assert.deepEqual(lookupNlCity("Zwolle"), { name: "Zwolle", province: "Overijssel" });
});

test("nl-geo: Dutch landline area codes (netnummers)", () => {
  assert.deepEqual(locationFromNlPhone("+310306598988"), { city: "Utrecht", region: "Utrecht" });
  assert.deepEqual(locationFromNlPhone("0031402118040"), { city: "Eindhoven", region: "Noord-Brabant" });
  assert.deepEqual(locationFromNlPhone("+31204202400"), { city: "Amsterdam", region: "Noord-Holland" });
  assert.deepEqual(locationFromNlPhone("0384210000"), { city: "Zwolle", region: "Overijssel" });
  assert.deepEqual(locationFromNlPhone("0534301234"), { city: "Enschede", region: "Overijssel" });
  assert.deepEqual(locationFromNlPhone("0570612345"), { city: "Deventer", region: "Overijssel" });
  assert.deepEqual(locationFromNlPhone("0742501234"), { city: "Hengelo", region: "Overijssel" });
  assert.deepEqual(locationFromNlPhone("0546812345"), { city: "Almelo", region: "Overijssel" });

  // Skip mobile, national, malformed, and foreign phones
  assert.equal(locationFromNlPhone("0629343334"), null);
  assert.equal(locationFromNlPhone("0851234567"), null);
  assert.equal(locationFromNlPhone("0884483150"), null);
  assert.equal(locationFromNlPhone("08001234"), null);
  assert.equal(locationFromNlPhone("2031234567"), null);
  assert.equal(locationFromNlPhone("31201234567"), null);
  assert.equal(locationFromNlPhone("+442079460958"), null);
  assert.equal(locationFromNlPhone("004930123456"), null);
});

test("extractLocationFromHtml: JSON-LD skips areaServed and supports global addresses", () => {
  const html = `
    <html><head>
      <script type="application/ld+json">{
        "@context": "https://schema.org",
        "@type": "LocalBusiness",
        "areaServed": ["Gelderland", "Utrecht", "Overijssel", "Drenthe"],
        "address": {
          "@type": "PostalAddress",
          "streetAddress": "Grote Markt 1",
          "postalCode": "8011AW",
          "addressLocality": "Zwolle",
          "addressCountry": "NL"
        }
      }</script>
    </head><body></body></html>
  `;
  const loc = extractLocationFromHtml(html, { inputUrl: "https://example.nl" });
  assert.equal(loc.city, "Zwolle");
  assert.equal(loc.region, "Overijssel");
  assert.equal(loc.postal_code, "8011 AW");
  assert.equal(loc.country, "NL");
  assert.equal(loc.source, "jsonld");

  const usHtml = `
    <html><head>
      <script type="application/ld+json">{
        "@type": "PostalAddress",
        "addressLocality": "Austin",
        "addressRegion": "TX",
        "postalCode": "78701",
        "addressCountry": "US"
      }</script>
    </head><body></body></html>
  `;
  const us = extractLocationFromHtml(usHtml, { inputUrl: "https://example.com" });
  assert.equal(us.city, "Austin");
  assert.equal(us.region, "TX");
  assert.equal(us.country, "US");
  assert.equal(us.source, "jsonld");
});

test("extractLocationFromHtml: microdata, geo meta tags, postcode, and false-positive guards", () => {
  const microHtml = `
    <html><head>
      <meta name="geo.region" content="NL-OV">
      <meta name="geo.placename" content="Enschede">
    </head><body><p>Welcome</p></body></html>
  `;
  const micro = extractLocationFromHtml(microHtml);
  assert.equal(micro.city, "Enschede");
  assert.equal(micro.region, "Overijssel");
  assert.equal(micro.source, "microdata");

  const footerHtml = `
    <html><body>
      <main>Screen width 1080 px, file size 1000 mb, founded 2026 bv. The best agency around.</main>
      <footer>Bezoekadres: Brink 12, 7411 AB Deventer</footer>
    </body></html>
  `;
  const pc = extractLocationFromHtml(footerHtml);
  assert.equal(pc.city, "Deventer");
  assert.equal(pc.region, "Overijssel");
  assert.equal(pc.postal_code, "7411 AB");
  assert.equal(pc.source, "postcode");

  // Multi-province footer must NOT falsely claim one HQ province
  const multiProvHtml = `
    <html><body>
      <main>Best services in town.</main>
      <footer>Wij werken in Overijssel, Gelderland en Utrecht.</footer>
    </body></html>
  `;
  const none = extractLocationFromHtml(multiProvHtml, { inputUrl: "https://generic-agency.nl" });
  assert.equal(none.region, null);
  assert.equal(none.city, null);
  assert.equal(none.source, null);

  // Dutch word "huizen" (houses) must NOT match town Huizen in titles or footers
  const huizenHit = inferLocationFromMetadata({
    inputUrl: "https://www.funda.nl/",
    businessTitle: "Zoek huizen en appartementen te koop / huur in Nederland | Funda",
  });
  assert.equal(huizenHit.city, null);
  assert.equal(huizenHit.region, null);
});

test("inferLocationFromMetadata: branch URL beats phone, phone fills missing metadata", () => {
  // Branch URL wins over a phone fallback in another city
  const branch = inferLocationFromMetadata({
    inputUrl: "https://www.123wonen.nl/verhuurmakelaar/breda",
    finalUrl: "https://www.123wonen.nl/verhuurmakelaar/breda",
    businessTitle: "Verhuurmakelaar Breda",
    phones: ["+31204202400"],
  });
  assert.equal(branch.city, "Breda");
  assert.equal(branch.region, "Noord-Brabant");
  assert.equal(branch.source, "url");

  // Phone fallback recovers city/region when URL/title have no location
  const phoneOnly = inferLocationFromMetadata({
    inputUrl: "https://www.benuwmakelaar.nl/",
    finalUrl: "https://www.benuwmakelaar.nl/",
    businessName: "Makelaarskantoor BEN",
    businessTitle: "Home - Makelaarskantoor BEN",
    phones: ["0612345678", "+31204202400"],
  });
  assert.equal(phoneOnly.city, "Amsterdam");
  assert.equal(phoneOnly.region, "Noord-Holland");
  assert.equal(phoneOnly.source, "phone");

  // Embedded city >= 6 chars in domain
  const domain = inferLocationFromMetadata({
    inputUrl: "https://www.iqmakelaarsamsterdam.nl/",
  });
  assert.equal(domain.city, "Amsterdam");
  assert.equal(domain.region, "Noord-Holland");
  assert.equal(domain.source, "url");
});

test("mergeLocation: CSV overrides HTML per field while HTML fills gaps", () => {
  const htmlLoc = {
    city: "Utrecht",
    region: "Utrecht",
    postal_code: "3511 AA",
    country: "NL",
    source: "jsonld" as const,
  };
  const merged = mergeLocation(htmlLoc, { city: "Zwolle" });
  assert.equal(merged.city, "Zwolle");
  assert.equal(merged.region, "Overijssel");
  assert.equal(merged.postal_code, "3511 AA");
  assert.equal(merged.source, "csv");
  assert.equal(formatLocation(merged), "Zwolle, Overijssel, 3511 AA");
});
