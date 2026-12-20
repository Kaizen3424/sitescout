"""Unit tests for deterministic NL-first location extraction in cli/."""
from __future__ import annotations

import unittest

from location import extract_location_from_html, infer_location_from_metadata
from nl_geo import location_from_nl_phone, normalize_nl_postcode, province_from_nl_postcode


class TestLocation(unittest.TestCase):
    def test_postcodes_and_borders(self) -> None:
        self.assertEqual(normalize_nl_postcode("8011aw"), "8011 AW")
        self.assertIsNone(normalize_nl_postcode("8011 SS"))
        self.assertEqual(province_from_nl_postcode("7411 AB"), "Overijssel")
        self.assertEqual(province_from_nl_postcode("7439 AA"), "Gelderland")
        self.assertEqual(province_from_nl_postcode("7740 AA"), "Drenthe")
        self.assertEqual(province_from_nl_postcode("8259 AA"), "Flevoland")
        self.assertEqual(province_from_nl_postcode("8260 AA"), "Overijssel")

    def test_phone_area_codes(self) -> None:
        self.assertEqual(location_from_nl_phone("+310306598988"), ("Utrecht", "Utrecht"))
        self.assertEqual(location_from_nl_phone("0031402118040"), ("Eindhoven", "Noord-Brabant"))
        self.assertEqual(location_from_nl_phone("0384210000"), ("Zwolle", "Overijssel"))
        self.assertEqual(location_from_nl_phone("0534301234"), ("Enschede", "Overijssel"))
        self.assertIsNone(location_from_nl_phone("0629343334"))
        self.assertIsNone(location_from_nl_phone("0884483150"))
        self.assertIsNone(location_from_nl_phone("+442079460958"))

    def test_jsonld_skips_area_served(self) -> None:
        html = """
        <html><head><script type="application/ld+json">{
          "@type": "LocalBusiness",
          "areaServed": ["Gelderland", "Utrecht", "Overijssel"],
          "address": {"@type": "PostalAddress", "postalCode": "8011AW", "addressLocality": "Zwolle", "addressCountry": "NL"}
        }</script></head><body></body></html>
        """
        loc = extract_location_from_html(html, input_url="https://example.nl")
        self.assertEqual(loc["city"], "Zwolle")
        self.assertEqual(loc["region"], "Overijssel")
        self.assertEqual(loc["postal_code"], "8011 AW")
        self.assertEqual(loc["source"], "jsonld")

    def test_footer_postcode_and_phone_fallback(self) -> None:
        html = "<html><body><footer>Bezoekadres: Brink 12, 7411 AB Deventer</footer></body></html>"
        loc = extract_location_from_html(html)
        self.assertEqual(loc["city"], "Deventer")
        self.assertEqual(loc["region"], "Overijssel")
        self.assertEqual(loc["source"], "postcode")

        fb = infer_location_from_metadata(
            input_url="https://www.benuwmakelaar.nl/",
            business_title="Home - Makelaarskantoor BEN",
            phones=["0612345678", "+31204202400"],
        )
        self.assertEqual(fb["city"], "Amsterdam")
        self.assertEqual(fb["region"], "Noord-Holland")
        self.assertEqual(fb["source"], "phone")


if __name__ == "__main__":
    unittest.main()
