import tempfile
import unittest
from datetime import datetime, timezone
from pathlib import Path

from src.data_src.models import NewsItem
from src.data_src.web_page import decode_page
from src.event_intel import EventIntelService, PoliticalTradeTracker, SQLiteEventIntelRepository


class PoliticalTradeTest(unittest.TestCase):
    def setUp(self):
        self.temp_dir = tempfile.TemporaryDirectory()
        clock = lambda: datetime(2026, 11, 24, 8, 0, tzinfo=timezone.utc)  # noqa: E731
        self.intel = EventIntelService(
            SQLiteEventIntelRepository(Path(self.temp_dir.name) / "db.sqlite3"), fetch=self._fetch, clock=clock
        )
        self.tracker = PoliticalTradeTracker(self.intel, clock=clock)
        self.evidence = self.intel.add_evidence(
            url="https://example.com/trump-nvda", title="Trump NVDA holdings", published_on="2026-11-16"
        )["item_id"]

    def tearDown(self):
        self.temp_dir.cleanup()

    def _fetch(self, task, payload):
        return [
            NewsItem(source="google_news", kind="news", title="Pelosi buys", url="https://example.com/pelosi",
                     published_on="2026-11-20", language="en"),
            NewsItem(source="google_news", kind="news", title="Trump NVDA holdings", url="https://example.com/trump-nvda",
                     published_on="2026-11-16", language="en"),
        ]

    def _report(self, **overrides):
        payload = {
            "person_id": "trump", "kind": "trade", "ticker": "nvda", "direction": "sell",
            "amount_high": "1000000", "disclosed_on": "2026-08-21", "reported_on": "2026-11-17",
            "evidence_refs": [self.evidence], "note": "报道称 8 月 21 日披露全部卖出，最高 100 万美元",
        }
        return payload | overrides

    def test_report_cannot_be_dated_before_its_evidence_or_misuse_direction(self):
        with self.assertRaisesRegex(ValueError, "早于所有证据"):
            self.tracker.record(self._report(reported_on="2026-11-10", disclosed_on="2026-08-21"))
        with self.assertRaisesRegex(ValueError, "hold"):
            self.tracker.record(self._report(kind="holding", direction="buy"))
        with self.assertRaisesRegex(ValueError, "未跟踪"):
            self.tracker.record(self._report(person_id="nobody"))

    def test_two_people_selling_the_same_ticker_is_a_cluster_and_corrections_replace(self):
        first = self.tracker.record(self._report())
        self.tracker.record(self._report(person_id="pelosi", actor="Paul Pelosi", amount_high="5000000"))
        self.assertFalse(self.tracker.record(self._report())["appended"])

        signals = self.tracker.signals(as_of_date="2026-11-24", tickers=("NVDA",))
        row = signals["tickers"][0]
        self.assertEqual((row["ticker"], row["signal"], row["watched"]), ("NVDA", "cluster_sell", True))
        self.assertEqual(row["sellers"], ["Paul Pelosi", "trump"])

        self.tracker.record(self._report(direction="buy", supersedes=first["report_id"]))
        row = self.tracker.signals(as_of_date="2026-11-24")["tickers"][0]
        self.assertEqual(row["signal"], "mixed")
        self.assertEqual(len(self.tracker.reports(ticker="NVDA")), 2)

    def test_scan_marks_items_already_cited_by_a_report(self):
        self.tracker.record(self._report())

        result = self.tracker.scan(since="2026-11-10", until="2026-11-24", person_ids=("trump",))

        items = result["people"][0]["hits"][0]["items"]
        recorded = {item["title"]: item["recorded"] for item in items}
        self.assertEqual(recorded, {"Pelosi buys": False, "Trump NVDA holdings": True})
        self.assertEqual(len(result["unrecorded_item_ids"]), 1)


class DecodePageTest(unittest.TestCase):
    def test_meta_charset_wins_over_a_missing_or_latin1_header(self):
        utf8 = '<html><head><meta charset="utf-8"></head><body>英伟达</body></html>'.encode("utf-8")
        gbk = '<meta http-equiv="Content-Type" content="text/html; charset=gb2312">英伟达'.encode("gbk")

        self.assertIn("英伟达", decode_page(utf8, "text/html"))
        self.assertIn("英伟达", decode_page(utf8, "text/html; charset=ISO-8859-1"))
        self.assertIn("英伟达", decode_page(gbk, "text/html"))
        self.assertIn("英伟达", decode_page("英伟达".encode("utf-8"), "text/html; charset=utf-8"))


if __name__ == "__main__":
    unittest.main()
