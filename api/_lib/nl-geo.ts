/**
 * Netherlands-first geographic lookup tables (zero external calls).
 *
 * Covers all 12 Dutch provinces, official PostNL 4-digit postcode ranges
 * (with border splits), curated Dutch municipalities/cities (including full
 * Overijssel coverage), and Dutch geographic landline area codes (netnummers).
 */

export const NL_PROVINCES = [
  "Drenthe",
  "Flevoland",
  "Friesland",
  "Gelderland",
  "Groningen",
  "Limburg",
  "Noord-Brabant",
  "Noord-Holland",
  "Overijssel",
  "Utrecht",
  "Zeeland",
  "Zuid-Holland",
] as const;

export type NlProvince = (typeof NL_PROVINCES)[number];

/** Lowercase, strip diacritics, collapse punctuation/spaces for matching. */
export function foldGeo(value: string): string {
  return value
    .normalize("NFD")
    .replace(/\p{Diacritic}/gu, "")
    .toLowerCase()
    .replace(/['’`]/g, "'")
    .replace(/\s+/g, " ")
    .trim();
}

export const NL_PROVINCE_ALIASES: Record<string, NlProvince> = {
  drenthe: "Drenthe",
  dr: "Drenthe",
  "nl-dr": "Drenthe",
  flevoland: "Flevoland",
  fl: "Flevoland",
  "nl-fl": "Flevoland",
  friesland: "Friesland",
  fryslan: "Friesland",
  fr: "Friesland",
  "nl-fr": "Friesland",
  gelderland: "Gelderland",
  ge: "Gelderland",
  gl: "Gelderland",
  gld: "Gelderland",
  "nl-ge": "Gelderland",
  groningen: "Groningen",
  gr: "Groningen",
  "nl-gr": "Groningen",
  limburg: "Limburg",
  li: "Limburg",
  lb: "Limburg",
  "nl-li": "Limburg",
  "noord-brabant": "Noord-Brabant",
  "noord brabant": "Noord-Brabant",
  "north brabant": "Noord-Brabant",
  "north-brabant": "Noord-Brabant",
  brabant: "Noord-Brabant",
  nb: "Noord-Brabant",
  "nl-nb": "Noord-Brabant",
  "noord-holland": "Noord-Holland",
  "noord holland": "Noord-Holland",
  "north holland": "Noord-Holland",
  "north-holland": "Noord-Holland",
  nh: "Noord-Holland",
  "nl-nh": "Noord-Holland",
  overijssel: "Overijssel",
  ov: "Overijssel",
  "nl-ov": "Overijssel",
  utrecht: "Utrecht",
  ut: "Utrecht",
  "nl-ut": "Utrecht",
  zeeland: "Zeeland",
  ze: "Zeeland",
  zl: "Zeeland",
  "nl-ze": "Zeeland",
  "zuid-holland": "Zuid-Holland",
  "zuid holland": "Zuid-Holland",
  "south holland": "Zuid-Holland",
  "south-holland": "Zuid-Holland",
  zh: "Zuid-Holland",
  "nl-zh": "Zuid-Holland",
};

/** ISO 3166-2:NL codes & full/alias province names (safe for prose matching). */
export const NL_PROVINCE_PROSE_NAMES: Record<string, NlProvince> = {
  drenthe: "Drenthe",
  flevoland: "Flevoland",
  friesland: "Friesland",
  fryslan: "Friesland",
  gelderland: "Gelderland",
  groningen: "Groningen",
  limburg: "Limburg",
  "noord-brabant": "Noord-Brabant",
  "noord brabant": "Noord-Brabant",
  "north brabant": "Noord-Brabant",
  "noord-holland": "Noord-Holland",
  "noord holland": "Noord-Holland",
  "north holland": "Noord-Holland",
  overijssel: "Overijssel",
  utrecht: "Utrecht",
  zeeland: "Zeeland",
  "zuid-holland": "Zuid-Holland",
  "zuid holland": "Zuid-Holland",
  "south holland": "Zuid-Holland",
};

/**
 * PostNL 4-digit postcode ranges mapped to province (inclusive).
 * Ordered numerically; explicit border splits match official Postcodes in Nederland.
 */
export const NL_POSTCODE_RANGES: ReadonlyArray<readonly [number, number, NlProvince]> = [
  // Noord-Holland (Amsterdam, Het Gooi, Zaanstad, West-Friesland, Haarlem, Alkmaar, IJmond)
  [1000, 1299, "Noord-Holland"],
  // Flevoland (Almere)
  [1300, 1379, "Flevoland"],
  // Noord-Holland (Purmerend, Waterland, Bussum, Huizen, Texel, Alkmaar, Beverwijk, Haarlem)
  [1380, 1393, "Noord-Holland"],
  [1394, 1394, "Utrecht"], // Abcoude border
  [1395, 1425, "Noord-Holland"],
  [1426, 1427, "Utrecht"], // De Hoef / Mijdrecht border
  [1428, 2158, "Noord-Holland"],
  // Zuid-Holland (Hillegom/Lisse/Leiden/Den Haag/Delft/Zoetermeer/Gouda/Rotterdam/Dordrecht)
  [2159, 2164, "Zuid-Holland"],
  [2165, 2165, "Noord-Holland"], // Lisserbroek
  [2166, 2199, "Zuid-Holland"],
  [2200, 3449, "Zuid-Holland"],
  // Utrecht (Woerden border & Utrecht metro, Zeist, Amersfoort, Veenendaal)
  [3400, 3419, "Utrecht"],
  [3420, 3429, "Utrecht"],
  [3430, 3439, "Utrecht"],
  [3450, 3769, "Utrecht"],
  [3770, 3794, "Gelderland"], // Barneveld
  [3795, 3836, "Utrecht"], // Amersfoort / Leusden / Soest
  [3837, 3888, "Gelderland"], // Nijkerk / Putten / Ermelo / Harderwijk
  [3890, 3899, "Flevoland"], // Zeewolde
  [3900, 3999, "Utrecht"], // Veenendaal / Doorn / Houten / Wijk bij Duurstede
  // Gelderland (Betuwe / Tiel / Culemborg)
  [4000, 4119, "Gelderland"],
  [4120, 4139, "Utrecht"], // Vianen / Hagestein
  [4140, 4146, "Utrecht"], // Leerdam
  [4147, 4162, "Gelderland"],
  [4163, 4169, "Utrecht"],
  [4170, 4199, "Gelderland"],
  [4200, 4209, "Zuid-Holland"], // Gorinchem
  [4210, 4219, "Gelderland"],
  [4220, 4249, "Zuid-Holland"],
  [4250, 4299, "Noord-Brabant"], // Werkendam / Woudrichem
  // Zeeland
  [4300, 4599, "Zeeland"],
  // Noord-Brabant
  [4600, 5299, "Noord-Brabant"],
  [5300, 5335, "Gelderland"], // Zaltbommel / Maasdriel
  [5336, 5799, "Noord-Brabant"],
  // Limburg (Noord)
  [5800, 5819, "Limburg"],
  [5820, 5849, "Noord-Brabant"], // Boxmeer / Sint Anthonis / Mill
  [5850, 6499, "Limburg"],
  // Gelderland (Nijmegen, Arnhem, Achterhoek, Apeldoorn, Zutphen)
  [6500, 6583, "Gelderland"],
  [6584, 6599, "Limburg"], // Mook / Gennep
  [6600, 7399, "Gelderland"],
  // Overijssel (Deventer, Twente, Rijssen, Almelo, Hardenberg)
  [7400, 7438, "Overijssel"],
  [7439, 7439, "Gelderland"], // Epse border
  [7440, 7739, "Overijssel"],
  // Drenthe (Coevorden)
  [7740, 7766, "Drenthe"],
  // Overijssel (Hardenberg / Balkbrug / Dedemsvaart)
  [7767, 7799, "Overijssel"],
  // Drenthe (Emmen, Hoogeveen, Meppel)
  [7800, 7949, "Drenthe"],
  [7950, 7955, "Overijssel"], // Staphorst / Rouveen
  [7956, 7991, "Drenthe"],
  // Overijssel (Zwolle, Raalte, Ommen, Dalfsen)
  [8000, 8049, "Overijssel"],
  [8050, 8054, "Gelderland"], // Hattem
  [8055, 8069, "Overijssel"], // Hasselt / Zwartsluis
  [8070, 8099, "Gelderland"], // Nunspeet / Elburg / Oldebroek / Wezep
  [8100, 8159, "Overijssel"], // Raalte / Wijhe / Olst / Heino
  [8160, 8195, "Gelderland"], // Epe / Heerde / Wapenveld
  [8196, 8199, "Overijssel"], // Welsum
  // Flevoland (Lelystad, Dronten)
  [8200, 8259, "Flevoland"],
  // Overijssel (Kampen, IJsselmuiden)
  [8260, 8299, "Overijssel"],
  // Flevoland (Noordoostpolder, Emmeloord, Urk)
  [8300, 8322, "Flevoland"],
  // Overijssel (Steenwijk, Giethoorn, Vollenhove, Blokzijl)
  [8323, 8349, "Overijssel"],
  [8350, 8354, "Drenthe"],
  [8355, 8379, "Overijssel"],
  [8380, 8387, "Drenthe"],
  // Friesland
  [8388, 9299, "Friesland"],
  // Drenthe / Groningen
  [9300, 9349, "Drenthe"],
  [9350, 9399, "Groningen"],
  [9400, 9499, "Drenthe"],
  [9500, 9509, "Groningen"], // Stadskanaal
  [9510, 9539, "Drenthe"],
  [9540, 9563, "Groningen"],
  [9564, 9564, "Drenthe"],
  [9565, 9569, "Groningen"],
  [9570, 9579, "Drenthe"],
  [9580, 9653, "Groningen"],
  [9654, 9659, "Drenthe"],
  [9660, 9759, "Groningen"],
  [9760, 9769, "Drenthe"], // Eelde / Paterswolde
  [9770, 9999, "Groningen"],
];

const INVALID_POSTCODE_PAIRS = new Set(["SA", "SD", "SS"]);

/** Returns normalized "1234 AB" NL postcode or null if invalid. */
export function normalizeNlPostcode(raw: string): string | null {
  const match = /^\s*([1-9]\d{3})\s?([A-Za-z]{2})\s*$/.exec(raw ?? "");
  if (!match) return null;
  const pair = match[2]!.toUpperCase();
  if (INVALID_POSTCODE_PAIRS.has(pair)) return null;
  return `${match[1]} ${pair}`;
}

/** Looks up the Dutch province for a 4-digit NL postcode prefix. */
export function provinceFromNlPostcode(raw: string | number): NlProvince | null {
  const code = typeof raw === "number" ? raw : Number.parseInt(String(raw).slice(0, 4), 10);
  if (!Number.isInteger(code) || code < 1000 || code > 9999) return null;
  // Note: 3400-3449 overlaps Zuid-Holland and Utrecht in the rough table; check Utrecht-specific block first.
  if (code >= 3400 && code <= 3449) return "Utrecht";
  for (const [min, max, province] of NL_POSTCODE_RANGES) {
    if (code >= min && code <= max) return province;
  }
  return null;
}

/** Normalizes a raw region string to canonical Dutch province if matched. */
export function normalizeNlProvince(raw: string): NlProvince | null {
  const folded = foldGeo(raw ?? "");
  if (!folded) return null;
  return NL_PROVINCE_ALIASES[folded] ?? null;
}

export interface CityEntry {
  name: string;
  province: NlProvince;
}

/**
 * Curated Dutch cities, municipalities (gemeenten), and notable towns.
 * Keys are folded lowercase ASCII. Overijssel has full town-level coverage.
 */
const CITY_TUPLES: ReadonlyArray<readonly [string, NlProvince, (readonly string[])?]> = [
  // ---- Overijssel (comprehensive) ----
  ["Zwolle", "Overijssel"],
  ["Enschede", "Overijssel"],
  ["Deventer", "Overijssel"],
  ["Almelo", "Overijssel"],
  ["Hengelo", "Overijssel"],
  ["Kampen", "Overijssel"],
  ["Hardenberg", "Overijssel"],
  ["Oldenzaal", "Overijssel"],
  ["Steenwijk", "Overijssel"],
  ["Steenwijkerland", "Overijssel"],
  ["Nijverdal", "Overijssel"],
  ["Rijssen", "Overijssel", ["rijssen-holten"]],
  ["Holten", "Overijssel"],
  ["Raalte", "Overijssel"],
  ["Ommen", "Overijssel"],
  ["Borne", "Overijssel"],
  ["Haaksbergen", "Overijssel"],
  ["Losser", "Overijssel"],
  ["Wierden", "Overijssel"],
  ["Dalfsen", "Overijssel"],
  ["Staphorst", "Overijssel"],
  ["Rouveen", "Overijssel"],
  ["Genemuiden", "Overijssel"],
  ["Hasselt", "Overijssel"],
  ["Zwartsluis", "Overijssel"],
  ["Zwartewaterland", "Overijssel"],
  ["Olst", "Overijssel", ["olst-wijhe"]],
  ["Wijhe", "Overijssel"],
  ["Heino", "Overijssel"],
  ["Hellendoorn", "Overijssel"],
  ["Tubbergen", "Overijssel"],
  ["Twenterand", "Overijssel"],
  ["Vriezenveen", "Overijssel"],
  ["Vroomshoop", "Overijssel"],
  ["Westerhaar", "Overijssel"],
  ["Den Ham", "Overijssel"],
  ["Dedemsvaart", "Overijssel"],
  ["Balkbrug", "Overijssel"],
  ["Nieuwleusen", "Overijssel"],
  ["Lemelerveld", "Overijssel"],
  ["IJsselmuiden", "Overijssel"],
  ["Dinkelland", "Overijssel"],
  ["Denekamp", "Overijssel"],
  ["Ootmarsum", "Overijssel"],
  ["De Lutte", "Overijssel"],
  ["Hof van Twente", "Overijssel"],
  ["Goor", "Overijssel"],
  ["Delden", "Overijssel"],
  ["Markelo", "Overijssel"],
  ["Diepenheim", "Overijssel"],
  ["Bentelo", "Overijssel"],
  ["Enter", "Overijssel"],
  ["Glanerbrug", "Overijssel"],
  ["Boekelo", "Overijssel"],
  ["Lonneker", "Overijssel"],
  ["Bathmen", "Overijssel"],
  ["Schalkhaar", "Overijssel"],
  ["Diepenveen", "Overijssel"],
  ["Giethoorn", "Overijssel"],
  ["Vollenhove", "Overijssel"],
  ["Blokzijl", "Overijssel"],
  ["Sint Jansklooster", "Overijssel"],
  ["Gramsbergen", "Overijssel"],
  ["Slagharen", "Overijssel"],
  ["Bergentheim", "Overijssel"],
  ["Sibculo", "Overijssel"],
  ["Lutten", "Overijssel"],
  ["Bornerbroek", "Overijssel"],
  ["Zenderen", "Overijssel"],
  ["Weerselo", "Overijssel"],
  ["Deurningen", "Overijssel"],
  ["Rossum", "Overijssel"],

  // ---- Noord-Holland ----
  ["Amsterdam", "Noord-Holland"],
  ["Haarlem", "Noord-Holland"],
  ["Alkmaar", "Noord-Holland"],
  ["Amstelveen", "Noord-Holland"],
  ["Zaandam", "Noord-Holland", ["zaanstad"]],
  ["Hoofddorp", "Noord-Holland", ["haarlemmermeer"]],
  ["Hilversum", "Noord-Holland"],
  ["Purmerend", "Noord-Holland"],
  ["Hoorn", "Noord-Holland"],
  ["Den Helder", "Noord-Holland"],
  ["Beverwijk", "Noord-Holland"],
  ["Heerhugowaard", "Noord-Holland"],
  ["IJmuiden", "Noord-Holland", ["velsen"]],
  ["Bussum", "Noord-Holland", ["gooise meren"]],
  ["Naarden", "Noord-Holland"],
  ["Weesp", "Noord-Holland"],
  ["Huizen", "Noord-Holland"],
  ["Laren", "Noord-Holland"],
  ["Blaricum", "Noord-Holland"],
  ["Muiden", "Noord-Holland"],
  ["Diemen", "Noord-Holland"],
  ["Aalsmeer", "Noord-Holland"],
  ["Uithoorn", "Noord-Holland"],
  ["Badhoevedorp", "Noord-Holland"],
  ["Schiphol", "Noord-Holland"],
  ["Zandvoort", "Noord-Holland"],
  ["Heemstede", "Noord-Holland"],
  ["Bloemendaal", "Noord-Holland"],
  ["Castricum", "Noord-Holland"],
  ["Heemskerk", "Noord-Holland"],
  ["Heiloo", "Noord-Holland"],
  ["Bergen", "Noord-Holland"],
  ["Schagen", "Noord-Holland"],
  ["Enkhuizen", "Noord-Holland"],
  ["Medemblik", "Noord-Holland"],
  ["Edam", "Noord-Holland", ["edam-volendam"]],
  ["Volendam", "Noord-Holland"],
  ["Monnickendam", "Noord-Holland"],
  ["Texel", "Noord-Holland", ["den burg"]],
  ["Krommenie", "Noord-Holland"],
  ["Wormerveer", "Noord-Holland"],
  ["Assendelft", "Noord-Holland"],
  ["Landsmeer", "Noord-Holland"],
  ["Ouderkerk aan de Amstel", "Noord-Holland"],
  ["Nieuw-Vennep", "Noord-Holland"],

  // ---- Zuid-Holland ----
  ["Rotterdam", "Zuid-Holland"],
  ["Den Haag", "Zuid-Holland", ["'s-gravenhage", "the hague", "gravenhage", "den-haag", "the-hague"]],
  ["Leiden", "Zuid-Holland"],
  ["Delft", "Zuid-Holland"],
  ["Dordrecht", "Zuid-Holland"],
  ["Zoetermeer", "Zuid-Holland"],
  ["Gouda", "Zuid-Holland"],
  ["Schiedam", "Zuid-Holland"],
  ["Vlaardingen", "Zuid-Holland"],
  ["Alphen aan den Rijn", "Zuid-Holland", ["alphen a/d rijn", "alphen"]],
  ["Spijkenisse", "Zuid-Holland"],
  ["Capelle aan den IJssel", "Zuid-Holland", ["capelle a/d ijssel"]],
  ["Barendrecht", "Zuid-Holland"],
  ["Ridderkerk", "Zuid-Holland"],
  ["Zwijndrecht", "Zuid-Holland"],
  ["Papendrecht", "Zuid-Holland"],
  ["Sliedrecht", "Zuid-Holland"],
  ["Gorinchem", "Zuid-Holland"],
  ["Maassluis", "Zuid-Holland"],
  ["Rijswijk", "Zuid-Holland"],
  ["Voorburg", "Zuid-Holland", ["leidschendam-voorburg"]],
  ["Leidschendam", "Zuid-Holland"],
  ["Wassenaar", "Zuid-Holland"],
  ["Katwijk", "Zuid-Holland"],
  ["Noordwijk", "Zuid-Holland"],
  ["Lisse", "Zuid-Holland"],
  ["Hillegom", "Zuid-Holland"],
  ["Leiderdorp", "Zuid-Holland"],
  ["Oegstgeest", "Zuid-Holland"],
  ["Voorschoten", "Zuid-Holland"],
  ["Waddinxveen", "Zuid-Holland"],
  ["Boskoop", "Zuid-Holland"],
  ["Bodegraven", "Zuid-Holland"],
  ["Krimpen aan den IJssel", "Zuid-Holland"],
  ["Berkel en Rodenrijs", "Zuid-Holland", ["lansingerland"]],
  ["Bergschenhoek", "Zuid-Holland"],
  ["Bleiswijk", "Zuid-Holland"],
  ["Pijnacker", "Zuid-Holland", ["pijnacker-nootdorp"]],
  ["Nootdorp", "Zuid-Holland"],
  ["Naaldwijk", "Zuid-Holland", ["westland"]],
  ["'s-Gravenzande", "Zuid-Holland"],
  ["Monster", "Zuid-Holland"],
  ["Wateringen", "Zuid-Holland"],
  ["Hellevoetsluis", "Zuid-Holland"],
  ["Brielle", "Zuid-Holland"],
  ["Oud-Beijerland", "Zuid-Holland", ["hoeksche waard"]],
  ["Hendrik-Ido-Ambacht", "Zuid-Holland"],
  ["Alblasserdam", "Zuid-Holland"],
  ["Schoonhoven", "Zuid-Holland"],
  ["Leerdam", "Zuid-Holland"],
  ["Sassenheim", "Zuid-Holland", ["teylingen"]],

  // ---- Utrecht ----
  ["Utrecht", "Utrecht"],
  ["Amersfoort", "Utrecht"],
  ["Veenendaal", "Utrecht"],
  ["Nieuwegein", "Utrecht"],
  ["Zeist", "Utrecht"],
  ["Woerden", "Utrecht"],
  ["Houten", "Utrecht"],
  ["IJsselstein", "Utrecht"],
  ["Soest", "Utrecht"],
  ["De Bilt", "Utrecht"],
  ["Bilthoven", "Utrecht"],
  ["Maarssen", "Utrecht", ["stichtse vecht"]],
  ["Vleuten", "Utrecht"],
  ["De Meern", "Utrecht"],
  ["Breukelen", "Utrecht"],
  ["Baarn", "Utrecht"],
  ["Bunschoten", "Utrecht", ["spakenburg"]],
  ["Leusden", "Utrecht"],
  ["Wijk bij Duurstede", "Utrecht"],
  ["Doorn", "Utrecht"],
  ["Driebergen", "Utrecht", ["driebergen-rijsenburg"]],
  ["Rhenen", "Utrecht"],
  ["Bunnik", "Utrecht"],
  ["Vianen", "Utrecht"],
  ["Mijdrecht", "Utrecht", ["de ronde venen"]],
  ["Montfoort", "Utrecht"],
  ["Oudewater", "Utrecht"],
  ["Lopik", "Utrecht"],
  ["Eemnes", "Utrecht"],
  ["Abcoude", "Utrecht"],

  // ---- Noord-Brabant ----
  ["Eindhoven", "Noord-Brabant"],
  ["Tilburg", "Noord-Brabant"],
  ["Breda", "Noord-Brabant"],
  ["'s-Hertogenbosch", "Noord-Brabant", ["den bosch", "hertogenbosch", "den-bosch"]],
  ["Helmond", "Noord-Brabant"],
  ["Oss", "Noord-Brabant"],
  ["Roosendaal", "Noord-Brabant"],
  ["Bergen op Zoom", "Noord-Brabant"],
  ["Oosterhout", "Noord-Brabant"],
  ["Waalwijk", "Noord-Brabant"],
  ["Veldhoven", "Noord-Brabant"],
  ["Veghel", "Noord-Brabant", ["meierijstad"]],
  ["Uden", "Noord-Brabant"],
  ["Boxtel", "Noord-Brabant"],
  ["Valkenswaard", "Noord-Brabant"],
  ["Best", "Noord-Brabant"],
  ["Geldrop", "Noord-Brabant", ["geldrop-mierlo"]],
  ["Nuenen", "Noord-Brabant"],
  ["Etten-Leur", "Noord-Brabant"],
  ["Dongen", "Noord-Brabant"],
  ["Goirle", "Noord-Brabant"],
  ["Oisterwijk", "Noord-Brabant"],
  ["Vught", "Noord-Brabant"],
  ["Rosmalen", "Noord-Brabant"],
  ["Schijndel", "Noord-Brabant"],
  ["Sint-Oedenrode", "Noord-Brabant"],
  ["Deurne", "Noord-Brabant"],
  ["Gemert", "Noord-Brabant"],
  ["Boxmeer", "Noord-Brabant"],
  ["Cuijk", "Noord-Brabant"],
  ["Grave", "Noord-Brabant"],
  ["Steenbergen", "Noord-Brabant"],
  ["Zundert", "Noord-Brabant"],
  ["Rijen", "Noord-Brabant"],
  ["Kaatsheuvel", "Noord-Brabant"],
  ["Drunen", "Noord-Brabant"],
  ["Bladel", "Noord-Brabant"],
  ["Eersel", "Noord-Brabant"],
  ["Son en Breugel", "Noord-Brabant"],
  ["Waalre", "Noord-Brabant"],
  ["Heeze", "Noord-Brabant"],
  ["Cranendonck", "Noord-Brabant"],
  ["Asten", "Noord-Brabant"],
  ["Someren", "Noord-Brabant"],

  // ---- Gelderland ----
  ["Nijmegen", "Gelderland"],
  ["Arnhem", "Gelderland"],
  ["Apeldoorn", "Gelderland"],
  ["Ede", "Gelderland"],
  ["Doetinchem", "Gelderland"],
  ["Zutphen", "Gelderland"],
  ["Harderwijk", "Gelderland"],
  ["Barneveld", "Gelderland"],
  ["Wageningen", "Gelderland"],
  ["Tiel", "Gelderland"],
  ["Culemborg", "Gelderland"],
  ["Zaltbommel", "Gelderland"],
  ["Wijchen", "Gelderland"],
  ["Beuningen", "Gelderland"],
  ["Elst", "Gelderland", ["overbetuwe"]],
  ["Bemmel", "Gelderland"],
  ["Zevenaar", "Gelderland"],
  ["Duiven", "Gelderland"],
  ["Westervoort", "Gelderland"],
  ["Rheden", "Gelderland"],
  ["Velp", "Gelderland"],
  ["Dieren", "Gelderland"],
  ["Renkum", "Gelderland"],
  ["Oosterbeek", "Gelderland"],
  ["Bennekom", "Gelderland"],
  ["Lunteren", "Gelderland"],
  ["Nijkerk", "Gelderland"],
  ["Putten", "Gelderland"],
  ["Ermelo", "Gelderland"],
  ["Nunspeet", "Gelderland"],
  ["Elburg", "Gelderland"],
  ["Oldebroek", "Gelderland"],
  ["Wezep", "Gelderland"],
  ["Hattem", "Gelderland"],
  ["Heerde", "Gelderland"],
  ["Epe", "Gelderland"],
  ["Vaassen", "Gelderland"],
  ["Twello", "Gelderland", ["voorst"]],
  ["Lochem", "Gelderland"],
  ["Eibergen", "Gelderland"],
  ["Borculo", "Gelderland"],
  ["Groenlo", "Gelderland"],
  ["Lichtenvoorde", "Gelderland"],
  ["Winterswijk", "Gelderland"],
  ["Aalten", "Gelderland"],
  ["Didam", "Gelderland"],
  ["Terborg", "Gelderland"],
  ["Ulft", "Gelderland"],
  ["Doesburg", "Gelderland"],
  ["Brummen", "Gelderland"],
  ["Druten", "Gelderland"],
  ["Malden", "Gelderland"],
  ["Groesbeek", "Gelderland"],
  ["Geldermalsen", "Gelderland"],
  ["Buren", "Gelderland"],
  ["Huissen", "Gelderland"],

  // ---- Groningen ----
  ["Groningen", "Groningen"],
  ["Veendam", "Groningen"],
  ["Hoogezand", "Groningen", ["midden-groningen"]],
  ["Stadskanaal", "Groningen"],
  ["Delfzijl", "Groningen"],
  ["Appingedam", "Groningen"],
  ["Winschoten", "Groningen"],
  ["Haren", "Groningen"],
  ["Leek", "Groningen"],
  ["Zuidhorn", "Groningen"],
  ["Bedum", "Groningen"],
  ["Winsum", "Groningen"],
  ["Uithuizen", "Groningen"],
  ["Ter Apel", "Groningen"],
  ["Sappemeer", "Groningen"],

  // ---- Friesland ----
  ["Leeuwarden", "Friesland", ["ljouwert"]],
  ["Drachten", "Friesland", ["smallingerland"]],
  ["Sneek", "Friesland"],
  ["Heerenveen", "Friesland"],
  ["Harlingen", "Friesland"],
  ["Franeker", "Friesland"],
  ["Dokkum", "Friesland"],
  ["Joure", "Friesland"],
  ["Wolvega", "Friesland"],
  ["Bolsward", "Friesland"],
  ["Lemmer", "Friesland"],
  ["Gorredijk", "Friesland"],
  ["Workum", "Friesland"],
  ["Stavoren", "Friesland"],
  ["Oosterwolde", "Friesland"],
  ["Burgum", "Friesland"],
  ["Grou", "Friesland"],
  ["Makkum", "Friesland"],
  ["Terschelling", "Friesland"],
  ["Ameland", "Friesland"],
  ["Vlieland", "Friesland"],
  ["Schiermonnikoog", "Friesland"],

  // ---- Drenthe ----
  ["Emmen", "Drenthe"],
  ["Assen", "Drenthe"],
  ["Hoogeveen", "Drenthe"],
  ["Meppel", "Drenthe"],
  ["Coevorden", "Drenthe"],
  ["Beilen", "Drenthe"],
  ["Roden", "Drenthe"],
  ["Klazienaveen", "Drenthe"],
  ["Borger", "Drenthe"],
  ["Zuidlaren", "Drenthe"],
  ["Eelde", "Drenthe"],
  ["Paterswolde", "Drenthe"],
  ["Vries", "Drenthe"],
  ["Gieten", "Drenthe"],
  ["Westerbork", "Drenthe"],
  ["Sleen", "Drenthe"],
  ["Smilde", "Drenthe"],
  ["Dwingeloo", "Drenthe"],
  ["Diever", "Drenthe"],
  ["Havelte", "Drenthe"],

  // ---- Flevoland ----
  ["Almere", "Flevoland"],
  ["Lelystad", "Flevoland"],
  ["Dronten", "Flevoland"],
  ["Emmeloord", "Flevoland", ["noordoostpolder"]],
  ["Zeewolde", "Flevoland"],
  ["Urk", "Flevoland"],
  ["Swifterbant", "Flevoland"],
  ["Biddinghuizen", "Flevoland"],

  // ---- Limburg ----
  ["Maastricht", "Limburg"],
  ["Venlo", "Limburg"],
  ["Sittard", "Limburg", ["sittard-geleen"]],
  ["Geleen", "Limburg"],
  ["Heerlen", "Limburg"],
  ["Roermond", "Limburg"],
  ["Weert", "Limburg"],
  ["Kerkrade", "Limburg"],
  ["Venray", "Limburg"],
  ["Landgraaf", "Limburg"],
  ["Brunssum", "Limburg"],
  ["Valkenburg", "Limburg", ["valkenburg aan de geul"]],
  ["Echt", "Limburg", ["echt-susteren"]],
  ["Tegelen", "Limburg"],
  ["Blerick", "Limburg"],
  ["Panningen", "Limburg"],
  ["Horst", "Limburg"],
  ["Gennep", "Limburg"],
  ["Meerssen", "Limburg"],
  ["Stein", "Limburg"],
  ["Beek", "Limburg"],
  ["Voerendaal", "Limburg"],
  ["Vaals", "Limburg"],
  ["Gulpen", "Limburg"],
  ["Reuver", "Limburg"],
  ["Heythuysen", "Limburg"],
  ["Nederweert", "Limburg"],

  // ---- Zeeland ----
  ["Middelburg", "Zeeland"],
  ["Vlissingen", "Zeeland"],
  ["Goes", "Zeeland"],
  ["Terneuzen", "Zeeland"],
  ["Zierikzee", "Zeeland"],
  ["Hulst", "Zeeland"],
  ["Oostburg", "Zeeland"],
  ["Sluis", "Zeeland"],
  ["Veere", "Zeeland"],
  ["Domburg", "Zeeland"],
  ["Kamperland", "Zeeland"],
  ["Kapelle", "Zeeland"],
  ["Yerseke", "Zeeland"],
  ["Tholen", "Zeeland"],
  ["Axel", "Zeeland"],
  ["Breskens", "Zeeland"],
  ["Renesse", "Zeeland"],
  ["Heinkenszand", "Zeeland"],
];

export const NL_CITY_TO_PROVINCE: Record<string, CityEntry> = {};
for (const [name, province, aliases] of CITY_TUPLES) {
  NL_CITY_TO_PROVINCE[foldGeo(name)] = { name, province };
  if (aliases) {
    for (const alias of aliases) {
      NL_CITY_TO_PROVINCE[foldGeo(alias)] = { name, province };
    }
  }
}

/**
 * Short or Dutch-word cities that frequently collide with normal words or URL
 * tokens ("best", "enter", "monster", "echt", "beek", "horn", "goes", "ede").
 * These require structured data, postcode, or explicit address/slug context.
 */
export const AMBIGUOUS_NL_CITIES = new Set([
  "best",
  "enter",
  "monster",
  "echt",
  "beek",
  "goes",
  "horn",
  "ede",
  "epe",
  "oss",
  "urk",
  "stein",
  "horst",
  "bergen",
  "alphen",
  "velsen",
  "buren",
  "laren",
  "rossum",
  "vries",
  "leek",
  "sluis",
  "axel",
  "borne",
  "goor",
  "olst",
  "holten",
  "huizen",
  "heden",
  "haren",
  "gravenhage",
  "den ham",
  "de lutte",
]);

/** Looks up a canonical Dutch city/province entry by exact folded name. */
export function lookupNlCity(raw: string): CityEntry | null {
  const folded = foldGeo(raw ?? "");
  if (!folded) return null;
  return NL_CITY_TO_PROVINCE[folded] ?? null;
}

/** Names eligible for embedded domain substring matching (length >= 6, unambiguous). */
export const NL_DOMAIN_CITY_KEYS: ReadonlyArray<string> = Object.keys(NL_CITY_TO_PROVINCE)
  .filter((key) => key.length >= 6 && !key.includes(" ") && !key.includes("'") && !AMBIGUOUS_NL_CITIES.has(key))
  .sort((a, b) => b.length - a.length);

/**
 * Dutch geographic telephone area codes (netnummers) mapped to principal city
 * and province. Non-geographic prefixes (06, 08x, 09x) are intentionally absent.
 */
export const NL_PHONE_AREA_CODES: Record<string, { city: string; region: NlProvince }> = {
  // 3-digit metro netnummers
  "010": { city: "Rotterdam", region: "Zuid-Holland" },
  "013": { city: "Tilburg", region: "Noord-Brabant" },
  "015": { city: "Delft", region: "Zuid-Holland" },
  "020": { city: "Amsterdam", region: "Noord-Holland" },
  "023": { city: "Haarlem", region: "Noord-Holland" },
  "024": { city: "Nijmegen", region: "Gelderland" },
  "026": { city: "Arnhem", region: "Gelderland" },
  "030": { city: "Utrecht", region: "Utrecht" },
  "033": { city: "Amersfoort", region: "Utrecht" },
  "035": { city: "Hilversum", region: "Noord-Holland" },
  "036": { city: "Almere", region: "Flevoland" },
  "038": { city: "Zwolle", region: "Overijssel" },
  "040": { city: "Eindhoven", region: "Noord-Brabant" },
  "043": { city: "Maastricht", region: "Limburg" },
  "045": { city: "Heerlen", region: "Limburg" },
  "046": { city: "Sittard", region: "Limburg" },
  "050": { city: "Groningen", region: "Groningen" },
  "053": { city: "Enschede", region: "Overijssel" },
  "055": { city: "Apeldoorn", region: "Gelderland" },
  "058": { city: "Leeuwarden", region: "Friesland" },
  "070": { city: "Den Haag", region: "Zuid-Holland" },
  "071": { city: "Leiden", region: "Zuid-Holland" },
  "072": { city: "Alkmaar", region: "Noord-Holland" },
  "073": { city: "'s-Hertogenbosch", region: "Noord-Brabant" },
  "074": { city: "Hengelo", region: "Overijssel" },
  "075": { city: "Zaandam", region: "Noord-Holland" },
  "076": { city: "Breda", region: "Noord-Brabant" },
  "077": { city: "Venlo", region: "Limburg" },
  "078": { city: "Dordrecht", region: "Zuid-Holland" },
  "079": { city: "Zoetermeer", region: "Zuid-Holland" },

  // 4-digit geographic netnummers — Overijssel
  "0521": { city: "Steenwijk", region: "Overijssel" },
  "0523": { city: "Hardenberg", region: "Overijssel" },
  "0529": { city: "Ommen", region: "Overijssel" },
  "0541": { city: "Oldenzaal", region: "Overijssel" },
  "0546": { city: "Almelo", region: "Overijssel" },
  "0547": { city: "Goor", region: "Overijssel" },
  "0548": { city: "Rijssen", region: "Overijssel" },
  "0570": { city: "Deventer", region: "Overijssel" },
  "0572": { city: "Raalte", region: "Overijssel" },

  // 4-digit — Zuid-Holland
  "0167": { city: "Steenbergen", region: "Noord-Brabant" },
  "0172": { city: "Alphen aan den Rijn", region: "Zuid-Holland" },
  "0174": { city: "Naaldwijk", region: "Zuid-Holland" },
  "0180": { city: "Capelle aan den IJssel", region: "Zuid-Holland" },
  "0181": { city: "Spijkenisse", region: "Zuid-Holland" },
  "0182": { city: "Gouda", region: "Zuid-Holland" },
  "0183": { city: "Gorinchem", region: "Zuid-Holland" },
  "0184": { city: "Sliedrecht", region: "Zuid-Holland" },
  "0186": { city: "Oud-Beijerland", region: "Zuid-Holland" },
  "0187": { city: "Middelharnis", region: "Zuid-Holland" },
  "0252": { city: "Lisse", region: "Zuid-Holland" },
  "0345": { city: "Culemborg", region: "Gelderland" },
  "0347": { city: "Vianen", region: "Utrecht" },
  "0348": { city: "Woerden", region: "Utrecht" },

  // 4-digit — Noord-Holland
  "0222": { city: "Texel", region: "Noord-Holland" },
  "0223": { city: "Den Helder", region: "Noord-Holland" },
  "0224": { city: "Schagen", region: "Noord-Holland" },
  "0226": { city: "Heerhugowaard", region: "Noord-Holland" },
  "0227": { city: "Middenmeer", region: "Noord-Holland" },
  "0228": { city: "Enkhuizen", region: "Noord-Holland" },
  "0229": { city: "Hoorn", region: "Noord-Holland" },
  "0251": { city: "Beverwijk", region: "Noord-Holland" },
  "0255": { city: "IJmuiden", region: "Noord-Holland" },
  "0294": { city: "Weesp", region: "Noord-Holland" },
  "0297": { city: "Aalsmeer", region: "Noord-Holland" },
  "0299": { city: "Purmerend", region: "Noord-Holland" },

  // 4-digit — Utrecht
  "0317": { city: "Wageningen", region: "Gelderland" },
  "0318": { city: "Ede", region: "Gelderland" },
  "0342": { city: "Barneveld", region: "Gelderland" },
  "0343": { city: "Doorn", region: "Utrecht" },
  "0344": { city: "Tiel", region: "Gelderland" },
  "0346": { city: "Maarssen", region: "Utrecht" },

  // 4-digit — Flevoland
  "0320": { city: "Lelystad", region: "Flevoland" },
  "0321": { city: "Dronten", region: "Flevoland" },
  "0527": { city: "Emmeloord", region: "Flevoland" },

  // 4-digit — Zeeland
  "0111": { city: "Zierikzee", region: "Zeeland" },
  "0113": { city: "Goes", region: "Zeeland" },
  "0114": { city: "Hulst", region: "Zeeland" },
  "0115": { city: "Terneuzen", region: "Zeeland" },
  "0117": { city: "Oostburg", region: "Zeeland" },
  "0118": { city: "Middelburg", region: "Zeeland" },
  "0166": { city: "Tholen", region: "Zeeland" },

  // 4-digit — Noord-Brabant
  "0162": { city: "Oosterhout", region: "Noord-Brabant" },
  "0164": { city: "Bergen op Zoom", region: "Noord-Brabant" },
  "0165": { city: "Roosendaal", region: "Noord-Brabant" },
  "0168": { city: "Zevenbergen", region: "Noord-Brabant" },
  "0411": { city: "Boxtel", region: "Noord-Brabant" },
  "0412": { city: "Oss", region: "Noord-Brabant" },
  "0413": { city: "Veghel", region: "Noord-Brabant" },
  "0416": { city: "Waalwijk", region: "Noord-Brabant" },
  "0418": { city: "Zaltbommel", region: "Gelderland" },
  "0485": { city: "Cuijk", region: "Noord-Brabant" },
  "0486": { city: "Grave", region: "Noord-Brabant" },
  "0492": { city: "Helmond", region: "Noord-Brabant" },
  "0493": { city: "Deurne", region: "Noord-Brabant" },
  "0495": { city: "Weert", region: "Limburg" },
  "0497": { city: "Eersel", region: "Noord-Brabant" },
  "0499": { city: "Best", region: "Noord-Brabant" },

  // 4-digit — Gelderland
  "0313": { city: "Dieren", region: "Gelderland" },
  "0314": { city: "Doetinchem", region: "Gelderland" },
  "0315": { city: "Terborg", region: "Gelderland" },
  "0316": { city: "Zevenaar", region: "Gelderland" },
  "0341": { city: "Harderwijk", region: "Gelderland" },
  "0481": { city: "Elst", region: "Gelderland" },
  "0487": { city: "Druten", region: "Gelderland" },
  "0488": { city: "Zetten", region: "Gelderland" },
  "0525": { city: "Elburg", region: "Gelderland" },
  "0543": { city: "Winterswijk", region: "Gelderland" },
  "0544": { city: "Groenlo", region: "Gelderland" },
  "0545": { city: "Eibergen", region: "Gelderland" },
  "0571": { city: "Twello", region: "Gelderland" },
  "0573": { city: "Lochem", region: "Gelderland" },
  "0575": { city: "Zutphen", region: "Gelderland" },
  "0577": { city: "Uddel", region: "Gelderland" },
  "0578": { city: "Epe", region: "Gelderland" },

  // 4-digit — Limburg
  "0475": { city: "Roermond", region: "Limburg" },
  "0478": { city: "Venray", region: "Limburg" },

  // 4-digit — Friesland
  "0511": { city: "Veenwouden", region: "Friesland" },
  "0512": { city: "Drachten", region: "Friesland" },
  "0513": { city: "Heerenveen", region: "Friesland" },
  "0514": { city: "Balk", region: "Friesland" },
  "0515": { city: "Sneek", region: "Friesland" },
  "0516": { city: "Oosterwolde", region: "Friesland" },
  "0517": { city: "Harlingen", region: "Friesland" },
  "0518": { city: "Sint Annaparochie", region: "Friesland" },
  "0519": { city: "Dokkum", region: "Friesland" },
  "0561": { city: "Wolvega", region: "Friesland" },
  "0562": { city: "Terschelling", region: "Friesland" },
  "0566": { city: "Irnsum", region: "Friesland" },

  // 4-digit — Drenthe
  "0522": { city: "Meppel", region: "Drenthe" },
  "0524": { city: "Coevorden", region: "Drenthe" },
  "0528": { city: "Hoogeveen", region: "Drenthe" },
  "0591": { city: "Emmen", region: "Drenthe" },
  "0592": { city: "Assen", region: "Drenthe" },
  "0593": { city: "Beilen", region: "Drenthe" },
  "0599": { city: "Stadskanaal", region: "Groningen" },

  // 4-digit — Groningen
  "0594": { city: "Zuidhorn", region: "Groningen" },
  "0595": { city: "Warffum", region: "Groningen" },
  "0596": { city: "Delfzijl", region: "Groningen" },
  "0597": { city: "Winschoten", region: "Groningen" },
  "0598": { city: "Hoogezand", region: "Groningen" },
};

const NON_GEO_NL_PREFIX = /^0(?:6|800|84|85|87|88|900|906|909|91)/;

/**
 * Extracts a Dutch city + province from a geographic landline number.
 * Strictly ignores non-+31 international numbers, mobile 06, national 085/088,
 * and bare digit blobs without a leading 0/+31/0031.
 */
export function locationFromNlPhone(raw: string): { city: string; region: NlProvince } | null {
  const trimmed = String(raw ?? "").trim();
  if (!trimmed) return null;
  if (trimmed.startsWith("+") && !trimmed.startsWith("+31")) return null;
  if (trimmed.startsWith("00") && !trimmed.startsWith("0031")) return null;

  let digits = trimmed.replace(/[^\d+]/g, "");
  if (digits.startsWith("+31")) digits = `0${digits.slice(3).replace(/^0/, "")}`;
  else if (digits.startsWith("0031")) digits = `0${digits.slice(4).replace(/^0/, "")}`;

  if (!digits.startsWith("0")) return null;
  if (!/^0[1-9]\d{8,14}$/.test(digits)) return null;
  if (NON_GEO_NL_PREFIX.test(digits)) return null;

  const p4 = digits.slice(0, 4);
  if (NL_PHONE_AREA_CODES[p4]) return NL_PHONE_AREA_CODES[p4]!;
  const p3 = digits.slice(0, 3);
  if (NL_PHONE_AREA_CODES[p3]) return NL_PHONE_AREA_CODES[p3]!;
  return null;
}
