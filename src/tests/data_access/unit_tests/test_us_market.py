import tempfile
import unittest
from datetime import datetime, timezone
from pathlib import Path
from types import SimpleNamespace

from src.data_access import (
    DATASET_STOCK_DAILY_BARS,
    DATASET_STOCK_TOTAL_RETURN_BARS,
    AssetInput,
    DataAccessFetchError,
    DataAccessRequest,
    DataAccessService,
    SQLiteDataAccessRepository,
)
from src.data_access.trading_calendar import us_latest_completed_date
from src.data_src.models import DailyBar, SecurityInfo
from src.data_src.sina.us_stock import bars_with_qfq_preclose
from src.data_src.nasdaq.provider import parse_history
from src.data_store import SQLiteDataStore
from src.master_data import MARKET_US, MasterDataService, SQLiteMasterDataRepository


class FakeUsFetch:
    def __init__(self, store):
        self.store = store
        self.requests = []

    def fetch_and_store_us_total_return_bars(self, symbol, start_date, end_date, *, fund, source, timeout_seconds=None):
        self.requests.append((source, start_date, end_date))
        bars = [
            DailyBar(symbol, day, close, close, close, close, 1.0, None, f"{source}:fake", preclose=preclose)
            for day, close, preclose in (("2024-06-07", 1208.88, 1209.98), ("2024-06-10", 121.79, 120.888))
            if start_date <= day <= end_date
        ]
        stored = self.store.upsert_total_return_bars("stock_total_return_bars", bars)
        return SimpleNamespace(fetched_count=len(bars), stored_count=stored)

    def fetch_and_store_total_return_bars(self, *args, **kwargs):
        raise AssertionError("US assets must not use A-share sources")


class UsMarketAccessTest(unittest.TestCase):
    def _prices(self, *, missing=None, dividend=0, middle=90, last=100):
        days = ["2024-06-06", "2024-06-07", "2024-06-10", "2024-06-11"]
        rows = [{"d": day, "c": price} for day, price in zip(days, (100, 100, middle, last))]
        primary = bars_with_qfq_preclose(
            "NVDA", [row for row in rows if not (missing == "raw" and row["d"] == days[2])],
            [(days[0], 1, -dividend), (days[2], 1, 0)], days[1], days[-1],
        )
        if missing == "parsed":
            primary = [bar for bar in primary if bar.trade_date != days[2]]
        backup = parse_history({"data": {"tradesTable": {"rows": [
            {"date": f"06/{row['d'][-2:]}/2024", "close": str(row["c"])} for row in reversed(rows)
        ]}}}, "NVDA", days[1], days[-1])

        def fetch(symbol, start_date, end_date, *, source, **kwargs):
            bars = primary if source == "sina_us" else backup
            stored = self.fetch.store.upsert_total_return_bars(DATASET_STOCK_TOTAL_RETURN_BARS, bars)
            return SimpleNamespace(fetched_count=len(bars), stored_count=stored)

        self.fetch.fetch_and_store_us_total_return_bars = fetch
        return DataAccessRequest(asset=AssetInput(asset_id=self.asset.asset_id), dataset=DATASET_STOCK_TOTAL_RETURN_BARS,
                                 start_date=days[1], end_date=days[-1])

    def test_cached_raw_gap_exposes_the_same_overlapping_return_intervals(self):
        request = self._prices(missing="raw")
        fresh = self.service.get(request)
        cached = self.service.get(request)
        self.assertTrue(fresh.fetched_remote)
        self.assertFalse(cached.fetched_remote)
        self.assertEqual(fresh.metadata["source_conflicts"], cached.metadata["source_conflicts"])
        (conflict,) = cached.metadata["source_conflicts"]
        self.assertFalse(conflict["comparable"])
        self.assertEqual(conflict["references"]["sina_us"]["date"], "2024-06-07")
        self.assertEqual(conflict["references"]["nasdaq_us"]["date"], "2024-06-10")
        self.assertEqual([bar["close"] for bar in cached.records], [100, 90, 100])
        self.assertEqual(cached.metadata["price_basis"], "total_return")
        self.assertEqual(cached.records[-1]["return_link"]["used_preclose"], 90)
        self.assertEqual(cached.records[-1]["return_link"]["reference_date"], "2024-06-07")
        self.assertEqual(cached.records[-1]["return_link"]["comparison"], "incomparable")

    def test_only_split_adjusted_prices_do_not_authorize_total_return(self):
        from dataclasses import replace

        request = self._prices(dividend=2, middle=99, last=99)
        response = self.service.get(replace(request, remote_sources=("nasdaq_us",)))
        self.assertEqual(response.metadata["price_basis"], "price")
        self.assertEqual([bar["close"] for bar in response.records], [100, 99, 99])
        self.assertEqual(len(response.metadata["return_gaps"]), 2)
        self.assertEqual(response.records, self.service.get(request).records)

    def test_refresh_cannot_prefer_old_primary_after_failure_then_switch_on_cache_hit(self):
        from dataclasses import replace

        request = self._prices(dividend=2, middle=99, last=99)
        self.service.get(request)
        fetch = self.fetch.fetch_and_store_us_total_return_bars

        def unavailable(*args, source, **kwargs):
            if source == "sina_us":
                raise RuntimeError("unavailable")
            return fetch(*args, source=source, **kwargs)

        self.fetch.fetch_and_store_us_total_return_bars = unavailable
        refreshed = self.service.get(replace(request, parameters={"refresh": True}))
        self.assertEqual(refreshed.metadata["price_basis"], "price")
        self.assertEqual(refreshed.records, self.service.get(request).records)

    def test_parsed_gap_does_not_prove_absence_of_a_distribution(self):
        response = self.service.get(self._prices(missing="parsed", dividend=2, middle=99, last=99))
        self.assertEqual(response.metadata["price_basis"], "price")
        (gap,) = response.metadata["return_gaps"]
        self.assertEqual(gap["to_date"], "2024-06-10")
        self.assertEqual(gap["comparison"], "not_compared")
        self.assertEqual(response.records[-1]["price_basis"], "total_return")

    def test_cannot_distribute_a_multi_day_dividend_across_missing_rows(self):
        response = self.service.get(self._prices(missing="raw", dividend=2, middle=99, last=99))
        self.assertEqual(response.metadata["price_basis"], "unavailable")
        self.assertIsNone(response.records[-1]["return_link"]["used_preclose"])
        self.assertEqual(response.records[-1]["unadjusted_close"], 99)

    def test_small_dividend_can_reverse_sign_below_the_numeric_tolerance(self):
        request = self._prices(dividend=0.1, middle=99.95, last=99.95)
        fresh = self.service.get(request)
        self.assertEqual(fresh.metadata["source_conflict_count"], 1)
        self.assertFalse(fresh.metadata["source_conflicts"][0]["comparable"])
        self.assertAlmostEqual(fresh.records[-1]["close"] / fresh.records[0]["close"], 99.95 / 99.9)
        self.assertEqual(fresh.metadata["price_basis"], "total_return")
        self.assertEqual(fresh.metadata["source_conflicts"], self.service.get(request).metadata["source_conflicts"])

    def setUp(self):
        self.temp_dir = tempfile.TemporaryDirectory()
        path = Path(self.temp_dir.name) / "db.sqlite3"
        store = SQLiteDataStore(path)
        self.master_data = MasterDataService(SQLiteMasterDataRepository(path))
        self.fetch = FakeUsFetch(store)
        self.service = DataAccessService(
            master_data=self.master_data,
            repository=SQLiteDataAccessRepository(store),
            fetch_service=self.fetch,
            trading_calendar=SimpleNamespace(),  # an SSE calendar call would fail on this stub
            # Sunday morning in Shanghai: Friday's US session has closed.
            clock=lambda: datetime(2026, 11, 15, 1, 0, tzinfo=timezone.utc),
        )
        self.asset = self.master_data.register_us_listing(
            SecurityInfo(symbol="NVDA", name="NVIDIA", security_type="stock", exchange="nasdaq", source="nasdaq_us")
        )

    def tearDown(self):
        self.temp_dir.cleanup()

    def test_us_bars_use_us_sources_and_chain_total_return_across_the_split(self):
        response = self.service.get(
            DataAccessRequest(
                asset=AssetInput(asset_id=self.asset.asset_id),
                dataset=DATASET_STOCK_TOTAL_RETURN_BARS,
                start_date="2024-06-07",
                end_date="2024-06-10",
            )
        )

        self.assertEqual({item[0] for item in self.fetch.requests}, {"sina_us", "nasdaq_us"})
        self.assertEqual(response.metadata["trading_calendar"], "us_session_close")
        closes = [item["close"] for item in response.records]
        self.assertAlmostEqual(closes[1] / closes[0], 121.79 / 120.888)
        self.assertAlmostEqual(response.records[-1]["unadjusted_close"], 121.79)

    def test_registering_twice_returns_the_same_asset(self):
        again = self.master_data.register_us_listing(
            SecurityInfo(symbol="NVDA", name="NVIDIA", security_type="stock", exchange="nasdaq", source="nasdaq_us")
        )

        self.assertEqual(again.asset_id, self.asset.asset_id)
        self.assertEqual(again.market, MARKET_US)

    def test_us_assets_only_have_total_return_bars(self):
        with self.assertRaises(DataAccessFetchError):
            self.service.get(
                DataAccessRequest(
                    asset=AssetInput(asset_id=self.asset.asset_id),
                    dataset=DATASET_STOCK_DAILY_BARS,
                    start_date="2024-06-07",
                    end_date="2024-06-10",
                )
            )

    def test_latest_completed_us_session(self):
        cases = {
            # Friday 15:00 New York: the session is still open, so Thursday.
            datetime(2026, 11, 13, 20, 0, tzinfo=timezone.utc): "2026-11-12",
            # Friday 17:00 New York.
            datetime(2026, 11, 13, 22, 0, tzinfo=timezone.utc): "2026-11-13",
            # Sunday: back to Friday.
            datetime(2026, 11, 15, 18, 0, tzinfo=timezone.utc): "2026-11-13",
        }
        for now, expected in cases.items():
            with self.subTest(now=now):
                self.assertEqual(us_latest_completed_date(now), expected)


if __name__ == "__main__":
    unittest.main()
