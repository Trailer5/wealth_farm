import tempfile
import unittest
from contextlib import closing
from dataclasses import replace
from datetime import datetime
from pathlib import Path
from unittest.mock import Mock, patch

from src.research_orchestration.information import collect, fetch_pages, normalize
from src.daily_data.information_repository import InformationRepository
from src.data_src.cninfo import CninfoDataSource
from src.data_src.common import DataSourceError
from src.data_src.eastmoney import EastmoneyResearchReportDataSource
from src.data_src.google_news.provider import parse_rss
from src.data_src.models import DisclosureDocument, NewsItem, ResearchReport
from src.data_store import SQLiteDataStore
from src.event_intel.sqlite_repository import SQLiteEventIntelRepository
from src.event_knowledge.follow_up import follow_up
from src.master_data import Asset


class InformationTest(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.path = Path(folder.name) / "information.sqlite3"
        self.database = self.path.with_name("cache.sqlite3")
        self.repo = InformationRepository(self.path)
        self.addCleanup(self.repo.close)
        self.stock = Asset("stock:one", "stock", "600519", "甲公司", "cn_a", "sh")
        self.start, self.end = "2026-01-05", "2026-01-06"
        self.doc = DisclosureDocument("d1", "600519", "公告", self.end, None, "cninfo", "https://example.org/d")
        self.news = NewsItem("google_news", "news", "甲公司与乙公司", "https://example.org/n", self.end)
        self.report = ResearchReport("r1", "600519", "研报", self.end, "机构", None, None,
                                     "https://example.org/r", "eastmoney_research")

    def test_failure_does_not_advance_or_write_partial_source(self):
        rows = {"cninfo": [self.doc, replace(self.doc, symbol="000858")],
                "eastmoney_research": [self.report, self.report],
                "google_news": [self.news, replace(self.news, title="无关内容")]}
        result = collect(self.repo, self.stock, self.start, self.end, fetch=lambda source, *args: rows[source],
                         database=self.database)
        self.assertIn("error", result["cninfo"])
        self.assertEqual(result["eastmoney_research"]["duplicates"], 1)
        self.assertEqual(result["google_news"]["ignored"], 1)
        self.assertEqual(self.repo.resume(self.stock.asset_id, "cninfo", self.start, self.end), self.start)
        self.assertEqual(self.repo.resume(self.stock.asset_id, "google_news", self.start, self.end), self.end)
        cache = SQLiteDataStore(self.database, read_only=True)
        self.assertFalse(cache.get_disclosure_documents("600519"))
        self.assertEqual(len(cache.get_research_reports("600519")), 1)
        intel = SQLiteEventIntelRepository(self.database, read_only=True)
        self.assertEqual(len(intel.find_items(source="google_news", text="甲公司")), 1)
        rows["cninfo"] = [self.doc, replace(self.doc, title="冲突")]
        failed = collect(self.repo, self.stock, self.start, self.end, fetch=lambda source, *args: rows[source])
        self.assertIn("Conflicting", failed["cninfo"]["error"])
        rows["cninfo"] = [self.doc]
        retry = collect(self.repo, self.stock, self.start, self.end, fetch=lambda source, *args: rows[source])
        self.assertEqual(retry["cninfo"]["new"], 1)
        self.assertEqual(retry["google_news"]["unchanged"], 1)

    def test_revision_and_preview_keep_previous_versions(self):
        def save(repo, doc):
            item = normalize(doc, "cninfo", self.stock, self.start, self.end)
            return repo.save(self.stock.asset_id, "cninfo", self.start, self.end, "2026-01-06T10:00:00Z", [item])

        self.assertEqual(save(self.repo, self.doc)["new"], 1)
        self.assertEqual(save(self.repo, replace(self.doc, raw={"volatile": True}))["unchanged"], 1)
        updated = replace(self.doc, title="更正")
        with closing(InformationRepository(self.path, preview=True)) as preview:
            self.assertEqual(save(preview, updated)["revised"], 1)
        self.assertEqual(save(self.repo, updated)["revised"], 1)
        with closing(InformationRepository(self.path, read_only=True)) as reader:
            latest, = reader.latest(self.stock.asset_id, self.start, self.end)
            self.assertEqual(latest["revision"], 2)
            self.assertEqual([row["title"] for row in reader.history(latest["record_id"])], ["公告", "更正"])
            self.assertFalse(reader.latest(self.stock.asset_id, self.start, self.start))

    def test_known_on_selects_before_filtering_revised_publication_day(self):
        for timestamp, day in [("2026-01-05T15:59:59Z", self.start), ("2026-01-05T16:00:00Z", self.end)]:
            item = normalize(replace(self.doc, announcement_date=day), "cninfo", self.stock, self.start, self.end)
            self.repo.save(self.stock.asset_id, "cninfo", self.start, self.end, timestamp, [item])
        first, = self.repo.latest(self.stock.asset_id, self.start, self.start, known_on=self.start)
        self.assertEqual(first["revision"], 1)
        self.assertFalse(self.repo.latest(self.stock.asset_id, self.start, self.start, known_on=self.end))
        self.assertFalse(self.repo.latest(self.stock.asset_id, self.start, self.end, known_on="2026-01-04"))

    def test_shared_news_never_becomes_a_confirmed_relation(self):
        other = replace(self.stock, asset_id="stock:two", standard_symbol="000858", display_name="乙公司")
        for asset in (self.stock, other):
            item = normalize(self.news, "google_news", asset, self.start, self.end)
            self.repo.save(asset.asset_id, "google_news", self.start, self.end, "2026-01-06T10:00:00Z", [item])
        found = self.repo.latest(other.asset_id, self.start, self.end)
        self.assertEqual(found, self.repo.latest(self.stock.asset_id, self.start, self.end))
        self.assertEqual([link["review_status"] for link in found[0]["related_assets"]], ["candidate", "candidate"])
        with self.assertRaises(ValueError):
            normalize(self.news, "google_news", other, self.start, self.start)

    def test_review_is_scoped_to_asset_version_and_shanghai_day(self):
        other = replace(self.stock, asset_id="stock:two", standard_symbol="000858", display_name="乙公司")
        news = replace(self.news, title="甲公司与乙公司发布回购公告")

        def save(asset, article):
            item = normalize(article, "google_news", asset, self.start, self.end)
            self.repo.save(asset.asset_id, "google_news", self.start, self.end, "2026-01-06T10:00:00Z", [item])

        def queue(asset=self.stock, end="2026-01-07", status="open"):
            return follow_up(self.repo, asset.asset_id, self.start, end, status=status)

        save(self.stock, news)
        save(other, news)
        lead, = queue()
        key = (self.stock.asset_id, lead["record_id"], lead["revision"])
        with patch("src.daily_data.information_repository.datetime") as clock:
            clock.now.return_value = datetime.fromisoformat("2026-01-06T16:00:00+00:00")
            for state in ("needs_research", "verified", "verified"):
                self.repo.review(*key, state, "local-note")
            self.assertEqual(len(self.repo.review_history(*key[:2])), 2)
            self.assertFalse(queue())
            self.assertEqual(queue(end=self.end)[0]["review_status"], "pending")
            self.assertEqual(queue(other)[0]["review_status"], "pending")
            closed, = queue(status="verified")
            self.assertNotIn("local-note", str(closed))
            self.assertEqual(closed["relation_status"], "candidate")
            self.repo.review(*key, "pending", "重新检查")
            self.assertEqual(queue()[0]["review_status"], "pending")
            self.repo.review(*key, "irrelevant", "主体不符")
            save(self.stock, news)
            self.assertFalse(queue())
            save(self.stock, replace(news, title="甲公司与乙公司回购更正公告"))
            self.assertEqual(queue()[0]["review_status"], "pending")
            with self.assertRaises(ValueError):
                self.repo.review(*key, "verified", "旧版本")
            with self.assertRaises(ValueError):
                self.repo.review("stock:other", key[1], queue()[0]["revision"], "irrelevant", "无关联")

    def test_invalid_responses_and_repeated_pages_are_not_empty_successes(self):
        http = Mock()
        http.post_json.return_value = http.get_json.return_value = {"error": "rejected"}
        with self.assertRaises(DataSourceError):
            CninfoDataSource(http).search_announcements()
        with self.assertRaises(DataSourceError):
            EastmoneyResearchReportDataSource(http).search_stock_reports("600519", self.start, self.end)
        with self.assertRaises(DataSourceError):
            parse_rss("<html/>", language="zh")
        page = [replace(self.doc, document_id=str(index)) for index in range(30)]
        with patch.object(CninfoDataSource, "search_announcements", side_effect=[page, page]):
            with self.assertRaisesRegex(ValueError, "repeated"):
                fetch_pages(source="cninfo", symbol="600519", start=self.start, end=self.end)