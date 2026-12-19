import json
import sqlite3
from decimal import Decimal
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest

from src.research_orchestration.research_snapshot import _industry_inputs, _valuation_inputs, snapshot
from src.data_access.sqlite_repository import SQLiteDataAccessRepository
from src.data_src.models import DailyBar, MacroObservation
from src.fundamental_analysis.dividends import DividendEvent, DividendHistoryService
from src.macro_data.sqlite_repository import SQLiteMacroDataRepository
from src.data_store import SQLiteDataStore
from src.event_intel import SQLiteEventIntelRepository
from src.event_intel.models import IntelItem
from src.financial_data import SQLiteFinancialDataRepository
from src.financial_data.models import FinancialDataPoint, FinancialPeriodKind, FinancialValueScope
from src.master_data import Asset, MasterDataService, SQLiteMasterDataRepository


class ResearchSnapshotTest(unittest.TestCase):
    def setUp(self):
        Path("temp").mkdir(exist_ok=True)
        directory = TemporaryDirectory(dir="temp")
        self.addCleanup(directory.cleanup)
        self.database = Path(directory.name) / "sample.sqlite3"
        self.window = {"start": "2024-01-01", "as_of": "2024-04-15", "limit": 1}

    def test_public_fields_only_and_cutoff(self):
        bars = SQLiteDataStore(self.database)
        bars.initialize()
        bars.upsert_stock_daily_bars([
            DailyBar("600519", day, 1, 1, 1, 1, 1, 1, "fixture", raw={"hidden": "private"})
            for day in ("2024-04-10", "2024-04-11", "2024-04-16")
        ])
        news = SQLiteEventIntelRepository(self.database)
        news.initialize()
        news.save_items([
            IntelItem(str(index), source, "news", "Sample news", "https://example.org", day, summary="private")
            for index, (source, day) in enumerate((("google_news", "2024-04-11"), ("other", "2024-04-12"), ("google_news", "2024-04-17")))
        ], "2024-04-18")
        prices = snapshot(dict(self.window, kind="prices", symbol="600519"), self.database)
        leads = snapshot(dict(self.window, kind="news", query="Sample"), self.database)
        self.assertEqual(prices["rows"][0]["trade_date"], "2024-04-11")
        self.assertTrue(prices["has_more"])
        self.assertEqual(prices["limit"], self.window["limit"])
        self.assertTrue(prices["next_actions"])
        self.assertEqual([row["published_on"] for row in leads["rows"]], ["2024-04-11"])
        self.assertIn("original source", leads["limitation"])
        self.assertNotIn("next_actions", leads)
        self.assertNotIn("private", json.dumps([prices, leads]))

    def test_event_leads_are_dated_prioritized_and_scoped(self):
        from contextlib import closing
        from src.research_orchestration.information import normalize
        from src.daily_data.information_repository import InformationRepository
        from src.data_src.models import DisclosureDocument, NewsItem, ResearchReport

        master = MasterDataService(SQLiteMasterDataRepository(self.database))
        asset = Asset("asset:fixture", "stock", "600519", "甲公司", "cn_a", "sh")
        master.register_asset(asset, source="fixture", raw_symbol="600519")
        query = dict(self.window, kind="events", symbol="600519")
        missing = snapshot(query, self.database)
        self.assertEqual(missing["gap"], "information_cache_missing")
        self.assertEqual(missing["limit"], query["limit"])
        self.assertNotIn("next_actions", missing)
        items = [
            DisclosureDocument("d1", "600519", "关于终止回购及回复问询函的公告", "2024-04-10",
                               None, "cninfo", "https://example.org/d1"),
            DisclosureDocument("d2", "600519", "召开业绩说明会的公告", "2024-04-11",
                               None, "cninfo", "https://example.org/d2"),
            ResearchReport("r1", "600519", "预计净利润增长", "2024-04-12", "机构", None, None,
                           "https://example.org/r1", "eastmoney_research"),
            NewsItem("google_news", "news", "甲公司澄清未收到处罚决定", "https://example.org/n1", "2024-04-15"),
            NewsItem("google_news", "news", "甲公司上涨！两只ETF被增持", "https://example.org/n2", "2024-04-15"),
            NewsItem("google_news", "news", "维持甲公司“增持”评级", "https://example.org/n3", "2024-04-15"),
            NewsItem("google_news", "news", "甲公司与国债逆回购", "https://example.org/n4", "2024-04-15"),
        ]
        with closing(InformationRepository(self.database.with_name("information.sqlite3"))) as repo:
            for item in items:
                record = normalize(item, item.source, asset, query["start"], query["as_of"])
                record["related_assets"].append({"asset_id": "private:other"})
                repo.save(asset.asset_id, item.source, query["start"], query["as_of"],
                          "2024-04-15T03:00:00Z", [record])
        limited = snapshot(query, self.database)
        self.assertTrue(limited["has_more"])
        self.assertEqual(limited["rows"][0]["topics"], ["buyback", "regulatory"])
        self.assertEqual(limited["rows"][0]["url"], items[0].file_url)
        complete = snapshot(dict(query, limit=10), self.database)
        self.assertEqual(complete["limit"], 10)
        self.assertFalse(complete["has_more"])
        self.assertNotIn("next_actions", complete)
        rows = complete["rows"]
        self.assertEqual([row["information_type"] for row in rows], ["disclosure", "research_report", "news"])
        self.assertEqual(rows[1]["topics"], ["earnings_change"])
        self.assertEqual(rows[2]["relation_status"], "candidate")
        self.assertEqual(rows[2]["title"], items[3].title)
        self.assertNotIn("private", json.dumps(rows))
        self.assertFalse(snapshot(dict(query, as_of="2024-04-14"), self.database)["rows"])
        with self.assertRaises(ValueError):
            snapshot(dict(query, tracked=True), self.database)

    def test_disclosure_and_anonymous_routing(self):
        master = MasterDataService(SQLiteMasterDataRepository(self.database))
        master.register_asset(Asset("asset:fixture", "stock", "600519", "Fixture", "cn_a", "sh"),
                              source="fixture", raw_symbol="600519")
        financial = SQLiteFinancialDataRepository(self.database)
        financial.initialize()
        financial.save_points([FinancialDataPoint(
            "asset:fixture", "stock_income_statements", "2024-03-31", "2024-04-16",
            FinancialPeriodKind.Q1, FinancialValueScope.CUMULATIVE, "revenue", "营业收入",
            Decimal("123.45"), "123.45", "CNY", "元", "fixture",
        )])
        query = dict(self.window, kind="financials", symbol="600519", dataset="stock_income_statements", field="revenue")
        empty = snapshot(query, self.database)
        self.assertEqual(empty["gap"], "no_cached_match")
        self.assertIn("reporting periods", empty["limitation"])
        self.assertNotIn("next_actions", empty)
        query["as_of"] = "2024-04-16"
        self.assertEqual(snapshot(query, self.database)["rows"][0]["value"], "123.45")
        route = snapshot(dict(kind="route", symbol="600519", as_of="2024-04-16"), self.database)["routing"]
        self.assertEqual(route["recipe_ids"], ["asset_decision"])
        self.assertIsNone(route["request"].get("user_id"))

    def test_valuation_inputs_respect_publication_and_ex_date(self):
        events = (
            DividendEvent("2024-04-01", "2024-04-12", Decimal("1")),
            DividendEvent("2024-04-11", "2024-04-16", Decimal("2")),
            DividendEvent("2024-04-16", "2024-04-15", Decimal("3")),
        )
        DividendHistoryService(self.database).save_snapshot("600519", "2024-04-18", events)
        source = SQLiteMacroDataRepository(self.database)
        source.initialize()
        source.upsert([
            MacroObservation("cgb_10y", day, day, 2.0, "%", "fixture", published, {"private": True})
            for day, published in [("2024-04-11", "2024-04-12"), ("2024-04-12", "2024-04-16")]
        ], "2024-04-18")
        target = self.database.with_name("snapshot.sqlite3")
        macro = SQLiteMacroDataRepository(target)
        macro.initialize()
        dates = _valuation_inputs("600519", "2024-04-15", self.database, target)
        self.assertEqual(dates, {"dividend_ex_date": "2024-04-12", "cgb_10y": "2024-04-11"})
        self.assertEqual(DividendHistoryService(target).cached_snapshot("600519"), ("2024-04-18", events[:1]))
        rows = macro.list_observations("cgb_10y", "2024-04-01", "2024-04-18")
        self.assertEqual([row.raw for row in rows], [{}])
        with self.assertRaisesRegex(sqlite3.OperationalError, "readonly"):
            DividendHistoryService(self.database, read_only=True).save_snapshot("600519", "2024-04-18", ())
        with self.assertRaisesRegex(sqlite3.OperationalError, "readonly"):
            SQLiteMacroDataRepository(self.database, read_only=True).upsert(rows, "2024-04-18")

    def test_dated_peer_snapshot_does_not_backfill_history(self):
        from src.cross_section import SQLiteCrossSectionRepository
        from src.research_orchestration.container import create_default_container

        source = SQLiteCrossSectionRepository(self.database)
        source.initialize()
        source.replace_reference("sw_classification", "600519:2024-04-16", [
            {"symbol": code, "industry_code": "340501"} for code in ("600519", "000858")
        ])
        source.upsert_valuations("000858", [{"trade_date": "2024-04-15", "pb": 1.0, "private": "hidden"}])
        target = self.database.with_name("offline.sqlite3")
        container = create_default_container(target, target.parent / "reports")
        repository = container.cross_section.repository
        store = SQLiteDataStore(target)
        provenance = SQLiteDataAccessRepository(SQLiteDataStore(self.database, read_only=True))
        _industry_inputs("600519", "2024-04-15", self.database, container, store, provenance)
        self.assertFalse(repository.list_valuations("000858", "2024-04-01", "2024-04-16"))
        _industry_inputs("600519", "2024-04-16", self.database, container, store, provenance)
        rows = repository.list_valuations("000858", "2024-04-01", "2024-04-16")
        self.assertEqual(rows[0]["pb"], 1.0)
        self.assertNotIn("private", rows[0])

    def test_recipe_keeps_missing_coverage_blocked(self):
        master = MasterDataService(SQLiteMasterDataRepository(self.database))
        for kind, symbol in (("stock", "600519"), ("index", "000300")):
            master.register_asset(Asset(f"asset:{kind}", kind, symbol, kind, "cn_a", "sh"),
                                  source="fixture", raw_symbol=symbol)
        store = SQLiteDataStore(self.database)
        SQLiteDataAccessRepository(store).initialize()
        SQLiteFinancialDataRepository(self.database).initialize()
        store.upsert_stock_daily_bars([
            DailyBar("600519", day, 1, 1, 1, 1, 1, 1, "fixture", raw={"hidden": "private"})
            for day in ("2024-04-11", "2024-04-16")
        ])
        query = dict(kind="run-recipe", symbol="600519", as_of="2024-04-15")
        before = self.database.stat().st_mtime_ns
        result = snapshot(query, self.database)
        self.assertEqual(self.database.stat().st_mtime_ns, before)
        self.assertEqual(result["latest_cached_dates"]["600519"], "2024-04-11")
        self.assertEqual(result["stock_coverage_at_cutoff"], [])
        artifacts = result["recipe"]["step_outcomes"][-1]["artifacts"]
        self.assertEqual(artifacts["baseline_status"], "blocked")
        self.assertIn("缺口", artifacts["baseline_markdown"])
        self.assertNotIn("private", json.dumps(result))
        for extra in ({"path": "other"}, {"user_id": "private"}, {"allow_remote": True}):
            with self.assertRaises(ValueError):
                snapshot({**query, **extra}, self.database)
        readonly = SQLiteDataAccessRepository(SQLiteDataStore(self.database, read_only=True))
        with self.assertRaisesRegex(sqlite3.OperationalError, "readonly"):
            readonly.mark_coverage(asset_id="asset:stock", dataset="stock_daily_bars", source="fixture",
                                   start_date="2022-04-15", end_date="2024-04-15")

    def test_read_only_and_invalid_inputs(self):
        self.database.touch()
        for repository in (SQLiteDataStore, SQLiteMasterDataRepository, SQLiteEventIntelRepository, SQLiteFinancialDataRepository):
            with self.assertRaisesRegex(sqlite3.OperationalError, "readonly"):
                repository(self.database, read_only=True).initialize()
        for extra in ({"path": "other"}, {"user_id": "private"}, {"limit": 0}, {"as_of": "2999-12-31"}):
            with self.assertRaises(ValueError):
                snapshot({**self.window, "kind": "prices", "symbol": "600519", **extra}, self.database)