import tempfile
import unittest
from datetime import datetime, timezone
from pathlib import Path
from types import SimpleNamespace

from src.data_src.models import DailyBar
from src.master_data import SW_INDEX_EXCHANGE, MasterDataService, SQLiteMasterDataRepository
from src.sector_data import SectorDataService, SQLiteSectorDataRepository
from src.sector_data.research import _benchmark_bars, _classified_members

CATALOG = {
    1: [{"code": "801120", "name": "食品饮料", "level": 1, "parent_name": None, "constituent_count": 3}],
    2: [{"code": "801125", "name": "白酒Ⅱ", "level": 2, "parent_name": "食品饮料", "constituent_count": 3}],
    3: [
        {"code": "851251", "name": "白酒Ⅲ", "level": 3, "parent_name": "白酒Ⅱ", "constituent_count": 2},
        {"code": "851252", "name": "黄酒", "level": 3, "parent_name": "白酒Ⅱ", "constituent_count": 1},
    ],
}
MEMBERS = {
    "801120": [
        {"symbol": "600519", "name": "贵州茅台", "included_on": "2021-12-13"},
        {"symbol": "000858", "name": "五粮液", "included_on": "2021-12-13"},
        {"symbol": "600059", "name": "古越龙山", "included_on": "2021-12-13"},
    ],
    "851251": [
        {"symbol": "600519", "name": "贵州茅台", "included_on": "2021-12-13"},
        {"symbol": "000858", "name": "五粮液", "included_on": "2021-12-13"},
    ],
    "851252": [{"symbol": "600059", "name": "古越龙山", "included_on": "2021-12-13"}],
}


class FakeFetcher:
    def __init__(self):
        self.calls = []
        self.failing = set()

    def catalog(self, level):
        self.calls.append(("catalog", level))
        return CATALOG[level]

    def constituents(self, codes):
        self.calls.append(("constituents", tuple(codes)))
        return {code: "DataSourceError: rejected" if code in self.failing else MEMBERS[code] for code in codes}

    def level_metrics(self, category, trade_dates):
        self.calls.append(("metrics", category, tuple(trade_dates)))
        return {
            day: [{"index_code": "801120", "trade_date": day, "pe": 20.0 + i, "pb": 5.0, "source": "fake"}]
            for i, day in enumerate(trade_dates)
        }


class FakeDataAccess:
    def get(self, request):
        days = ["2026-08-28", "2026-08-31", "2026-09-29", "2026-09-30", "2026-10-23"]
        return SimpleNamespace(
            records=[{"trade_date": day} for day in days if request.start_date <= day <= request.end_date],
            error=None,
        )


class SectorDataServiceTest(unittest.TestCase):
    def setUp(self):
        self.temp_dir = tempfile.TemporaryDirectory()
        path = Path(self.temp_dir.name) / "db.sqlite3"
        self.fetcher = FakeFetcher()
        self.master_data = MasterDataService(SQLiteMasterDataRepository(path))
        self.service = SectorDataService(
            SQLiteSectorDataRepository(path),
            master_data=self.master_data,
            data_access=FakeDataAccess(),
            fetcher=self.fetcher,
            clock=lambda: datetime(2026, 10, 26, tzinfo=timezone.utc),
        )

    def tearDown(self):
        self.temp_dir.cleanup()

    def test_classification_respects_both_dates_and_index_membership(self):
        rows = [
            {"symbol": symbol, "industry_code": industry, "start_date": start, "update_time": updated}
            for symbol, industry, start, updated in (
                ("600519", "340501", "2021-07-30", "2022-05-09"),
                ("000858", "340501", "2021-07-30", "2022-05-09"),
                ("000858", "340601", "2026-10-20", "2026-10-27"),
                ("600059", "340601", "2021-07-30", "2022-05-09"),
                ("600059", "340501", "2026-10-27", "2026-10-24"),
                ("000001", "340501", "2021-07-30", "2022-05-09"),
            )
        ]
        members = {item["symbol"] for item in MEMBERS["801120"]}
        group = _classified_members(rows, members, "600519", "2026-10-26")
        self.assertEqual({item["symbol"] for item in group}, {"600519", "000858"})

    def test_index_coverage_stops_before_unverified_close(self):
        days = ["2026-10-12", "2026-10-13", "2026-10-14", "2026-10-15"]
        bars = [DailyBar("801120", day, None, None, None, 100, None, None, "fixture")
                for day in (days[0], days[-1])]
        fetch = SimpleNamespace(fetch_index_daily_bars=lambda *args, **kwargs: bars)
        index = SimpleNamespace(standard_symbol="801120", exchange=SW_INDEX_EXCHANGE)
        self.fetcher.level_metrics = lambda category, missing: {
            days[1]: [{"index_code": "801120", "trade_date": days[1], "close": 99, "source": "fixture"}],
            days[2]: [{"index_code": "801010", "trade_date": days[2], "close": 101, "source": "fixture"}],
        }
        saved, last, missing = _benchmark_bars(fetch, self.service, index, days[0], days[-1], set(days))
        self.assertEqual((last, missing), (days[1], [days[2]]))
        self.assertEqual({bar.trade_date for bar in saved}, {days[0], days[1], days[3]})
        bars.pop(0)
        saved, last, missing = _benchmark_bars(fetch, self.service, index, days[0], days[-1], set(days))
        self.assertIsNone(last)
        self.assertEqual(missing, [days[0], days[2]])
        self.assertEqual({bar.trade_date for bar in saved}, {days[1], days[3]})

    def test_offline_peers_do_not_refresh_stale_members(self):
        self.service.peers("600519")
        self.fetcher.calls.clear()
        self.service.clock = lambda: datetime(2026, 12, 18, tzinfo=timezone.utc)
        self.assertEqual(self.service.peers("600519", allow_remote=False)["peer_industry"]["code"], "801125")
        self.assertEqual(self.fetcher.calls, [])

    def test_classify_links_levels_and_caches_reference_data(self):
        path = self.service.classify("600519")
        again = self.service.classify("600519")

        self.assertEqual((path.l1.code, path.l2.code, path.l3.code), ("801120", "801125", "851251"))
        self.assertEqual(again, path)
        self.assertEqual(
            [call for call in self.fetcher.calls if call[0] == "constituents"],
            [("constituents", ("801120",)), ("constituents", ("851251", "851252"))],
        )
        self.assertIsNone(self.service.classify("000001"))

    def test_peers_fall_back_to_level_two_when_level_three_is_small(self):
        few = self.service.peers("600519", min_peers=1)
        wider = self.service.peers("600519", min_peers=2)

        self.assertEqual(few["peer_industry"]["code"], "851251")
        self.assertEqual([p["symbol"] for p in few["peers"]], ["000858"])
        self.assertEqual(wider["peer_industry"]["code"], "801125")
        self.assertEqual({p["symbol"] for p in wider["peers"]}, {"000858", "600059"})

    def test_level_two_members_refuse_a_partial_union(self):
        self.fetcher.failing = {"851252"}
        with self.assertRaisesRegex(Exception, "851252"):
            self.service.members("801125")

        self.fetcher.failing = set()
        members = self.service.members("801125")
        self.assertEqual({m.symbol for m in members}, {"600519", "000858", "600059"})

    def test_index_asset_is_registered_once_on_the_sw_exchange(self):
        first = self.service.index_asset("801120")
        second = self.service.index_asset("801120")

        self.assertEqual(first.asset_id, second.asset_id)
        self.assertEqual(first.exchange, SW_INDEX_EXCHANGE)
        self.assertEqual(first.asset_type, "index")

    def test_valuation_history_samples_month_ends_and_fetches_each_date_once(self):
        first = self.service.valuation_history("801120", start_date="2026-08-01", end_date="2026-10-26")
        second = self.service.valuation_history("801120", start_date="2026-08-01", end_date="2026-10-26")
        level3 = self.service.valuation_history("851251", start_date="2026-08-01", end_date="2026-10-26")

        self.assertEqual(
            [p["trade_date"] for p in first["points"]],
            ["2026-08-31", "2026-09-30", "2026-10-23"],
        )
        self.assertEqual(second["points"], first["points"])
        self.assertEqual(len([c for c in self.fetcher.calls if c[0] == "metrics"]), 1)
        self.assertEqual(level3["points"], [])
        self.assertIn("三级", level3["note"])


if __name__ == "__main__":
    unittest.main()
