import tempfile
import unittest
from dataclasses import replace
from datetime import date, datetime, timedelta, timezone
from decimal import Decimal
from pathlib import Path

from src.research_contracts import (
    ActionTrigger,
    ActionType,
    ClaimComparison,
    Confidence,
    QuantityRule,
    QuantityRuleKind,
    ResearchHorizon,
    SettleableAction,
    SettlementMethod,
    SettlementRule,
    SubjectType,
    TriggerKind,
    View,
    ViewClaim,
    ViewOrigin,
)
from src.research_ledger import (
    ClaimResult,
    LedgerScope,
    LedgerSettlementService,
    PriceDataUnavailable,
    PricePoint,
    ResearchLedgerService,
    SQLiteResearchLedgerRepository,
    SettlementStatus,
)
from src.research_ledger.decision_review import review_system_views


AS_OF = "2026-01-02"
CHECKPOINT = "2026-02-01"


class LedgerSettlementTest(unittest.TestCase):
    def test_real_parsed_gap_retry_from_prices_to_the_same_checkpoint(self):
        from src.research_ledger import DataAccessPriceSeriesSource
        from src.research_orchestration.portfolio_diagnosis import PortfolioDiagnosisService
        from src.research_orchestration.price_history import PriceHistoryService
        from src.tests.data_access.unit_tests.test_us_market import UsMarketAccessTest

        case = UsMarketAccessTest()
        case.setUp()
        self.addCleanup(case.tearDown)
        request = case._prices(missing="parsed", dividend=2, middle=99, last=99)
        case.service.get(request)
        asset = case.asset
        source = DataAccessPriceSeriesSource(data_access=case.service, master_data=case.master_data, allow_remote=False)
        history = PriceHistoryService(data_access=case.service, master_data=case.master_data, data_fetch=case.fetch)
        query = dict(start_date="2024-06-07", end_date="2024-06-11", rows=True, allow_remote=False)
        result = history.history(asset, **query)
        self.assertEqual(result["last"]["close"], 99)
        self.assertIsNone(result["total_return"])
        self.assertIsNone(result["max_drawdown"])
        self.assertTrue(result["next_actions"])
        self.assertEqual(result["rows"][1]["return_link"]["basis"], "split_adjusted_price")
        self.assertIsNone(result["rows"][0]["total_return_level"])
        self.assertEqual(result["rows"][1]["total_return_level"], 99)
        diagnosis = PortfolioDiagnosisService(
            portfolio_risk=None, master_data=case.master_data, data_access=case.service, sector_data=None,
            fund_facts=None, fund_portfolio=None, index_weights=None, report_root=self.temp_dir.name,
        )
        gaps = []
        self.assertEqual(diagnosis.levels(source, asset, "2024-06-11", gaps), {"2024-06-10": 99, "2024-06-11": 99})
        self.assertIn("2024-06-10", gaps[0])
        rule = SettlementRule(SettlementMethod.PRICE_RELATIVE, asset.asset_id)
        view = _view(asset_id=asset.asset_id, claim=ViewClaim("total_return", ClaimComparison.ABOVE, Decimal(0)),
                     settlement_rule=rule)
        entry = self._record(replace(view, as_of_date="2024-06-06", expires_on="2024-07-06"))
        self.settlement.prices = source
        (gap,) = self.settlement.settle_due("2024-07-06").appended
        self.assertEqual(gap.status, SettlementStatus.DATA_INSUFFICIENT)
        self.assertIn("2024-06-10", gap.note)
        self.assertIn("nasdaq_us", gap.note)
        case._prices(dividend=2, middle=99, last=99)
        refreshed = history.history(asset, **{**query, "allow_remote": True}, refresh=True)
        self.assertTrue(refreshed["fetched_remote"])
        self.assertFalse(refreshed["gaps"])
        self.settlement.clock = lambda: datetime(2026, 2, 3, tzinfo=timezone.utc)
        (fixed,) = self.settlement.settle_due("2024-07-06").appended
        self.assertEqual(fixed.claim_result, ClaimResult.MET)
        self.assertAlmostEqual(float(fixed.asset_return), 99 / 98 - 1, places=6)
        self.assertEqual(fixed.checkpoint_date, gap.checkpoint_date)
        self.assertEqual(len(self.ledger.list_settlements(entry.entry_id, user_id="user:a")), 2)
        self.assertAlmostEqual(history.history(asset, **query)["total_return"], 99 / 98 - 1, places=6)

    def test_single_anchor_or_price_only_cannot_settle_a_total_return_claim(self):
        self.prices.set("index:b", _daily(Decimal("100"), Decimal("0")))
        series = _daily(Decimal("100"), Decimal("1"))
        view = _view(claim=ViewClaim("total_return", ClaimComparison.ABOVE, Decimal(0)))
        self.prices.set("stock:a", series[:2])
        (missing,) = self._settle(view)
        self.assertEqual(missing.status, SettlementStatus.DATA_INSUFFICIENT)
        series[2] = replace(series[2], basis="price")
        self.prices.set("stock:a", series)
        (price_only,) = self.settlement.settle_due(CHECKPOINT).appended
        self.assertEqual(price_only.status, SettlementStatus.DATA_INSUFFICIENT)
        self.assertIsNone(price_only.asset_return)

    def test_only_links_inside_the_actual_interval_block_settlement(self):
        for role in ("stock:a", "index:b", "stock:c"):
            with self.subTest(role=role):
                series = _daily(Decimal("100"), Decimal("1"))
                for key in ("stock:a", "index:b", "stock:c"):
                    self.prices.set(key, series)
                series[2] = replace(series[2], return_gap="缺少分派依据")
                self.prices.set(role, series)
                rule = replace(_rule(), alternative_id="stock:c")
                view = replace(_view(claim=None, settlement_rule=rule), view_id=f"view:gap:{role}")
                (result,) = self._settle(view)
                self.assertEqual(result.status, SettlementStatus.DATA_INSUFFICIENT)
                self.assertIsNone(result.asset_return)
                self.assertIn("缺少分派依据", result.note)
        series = _daily(Decimal("100"), Decimal("1"))
        series[1] = replace(series[1], return_gap="参考日之前")
        series[-1] = replace(series[-1], return_gap="期限之后")
        self.prices.set("stock:a", series)
        self.prices.set("index:b", series)
        (result,) = self._settle(_view(claim=None))
        self.assertEqual(result.status, SettlementStatus.SETTLED)

    def test_late_bridge_cannot_validate_earlier_checkpoint_and_retry_keeps_diff(self):
        series = _daily(Decimal("100"), Decimal("1"))
        self.prices.set("stock:a", series)
        self.prices.set("index:b", series)
        entry = self._record(_view(claim=ViewClaim("total_return", ClaimComparison.ABOVE, Decimal(0))))
        self.settlement.settle_due(CHECKPOINT)
        series[3] = replace(series[3], verified_on="2026-02-02")
        self.prices.set("stock:a", series)
        self.settlement.clock = lambda: datetime(2026, 2, 3, tzinfo=timezone.utc)
        (blocked,) = self.settlement.settle_due(CHECKPOINT, recompute=True).appended
        self.assertEqual(blocked.status, SettlementStatus.DATA_INSUFFICIENT)
        self.prices.set("stock:a", _daily(Decimal("100"), Decimal("-1")))
        self.settlement.clock = lambda: datetime(2026, 2, 4, tzinfo=timezone.utc)
        (updated,) = self.settlement.settle_due(CHECKPOINT).appended
        self.assertEqual(updated.claim_result, ClaimResult.MISSED)
        (row,) = self.ledger.track_record(user_id="user:a")["entries"]
        self.assertEqual(len(row["settlements"]), 1)
        self.assertEqual(len(row["settlement_changes"]), 2)
        change = row["settlement_changes"][-1]
        self.assertEqual(change["previous_id"], blocked.settlement_id)
        self.assertEqual(change["differences"]["asset_return"], {"before": None, "after": str(updated.asset_return)})
        self.assertEqual(len(self.ledger.list_settlements(entry.entry_id, user_id="user:a")), 3)
        self.assertEqual(self.settlement.settle_due(CHECKPOINT, recompute=True).appended, ())

    def setUp(self):
        self.temp_dir = tempfile.TemporaryDirectory()
        repository = SQLiteResearchLedgerRepository(
            Path(self.temp_dir.name) / "ledger.sqlite3"
        )
        self.ledger = ResearchLedgerService(repository)
        self.prices = _FakePrices()
        self.settlement = LedgerSettlementService(
            repository=repository,
            prices=self.prices,
            clock=lambda: datetime(2026, 2, 2, tzinfo=timezone.utc),
        )

    def tearDown(self):
        self.temp_dir.cleanup()

    def _record(self, artifact):
        (entry,) = self.ledger.record(
            (artifact,),
            scope=LedgerScope.PERSONAL,
            user_id="user:a",
            source_ref="test",
        )
        return entry

    def _settle(self, artifact, **kwargs):
        entry = self._record(artifact)
        self.settlement.settle_due(CHECKPOINT, **kwargs)
        return self.ledger.list_settlements(entry.entry_id, user_id="user:a")

    def test_system_review_uses_only_final_results_known_at_shanghai_cutoff(self):
        repository = self.ledger.repository
        self.ledger.clock = lambda: datetime(2026, 1, 2, tzinfo=timezone.utc)
        view = _view(claim=ViewClaim("total_return", ClaimComparison.UNDERPERFORM))
        entry, _ = self.ledger.record(
            (view, replace(view, view_id="view:later", expires_on="2026-02-10")),
            scope=LedgerScope.OBJECTIVE, user_id=None, source_ref="final-report:hidden",
        )
        self._record(replace(view, view_id="view:private"))
        self.ledger.record((replace(view, view_id="view:demo"),), scope=LedgerScope.OBJECTIVE,
                           user_id=None, source_ref="dev-seed:demo")
        self.ledger.clock = lambda: datetime(2026, 1, 3, tzinfo=timezone.utc)
        self.ledger.record((replace(view, view_id="view:late"),), scope=LedgerScope.OBJECTIVE,
                           user_id=None, source_ref="request:late")
        self.prices.set("index:b", _daily(Decimal("100"), Decimal("0")))
        self.prices.set("stock:a", _daily(Decimal("10"), Decimal("-0.1")))
        self.settlement.clock = lambda: datetime(2026, 2, 2, 15, 59, tzinfo=timezone.utc)
        self.settlement.settle_due(CHECKPOINT)
        self.prices.set("stock:a", _daily(Decimal("10"), Decimal("0.1")))
        self.settlement.clock = lambda: datetime(2026, 2, 2, 16, tzinfo=timezone.utc)
        self.settlement.settle_due(CHECKPOINT, recompute=True)
        self.ledger.clock = lambda: datetime(2026, 2, 4, tzinfo=timezone.utc)
        self.ledger.record_revision(replace(view, view_id="view:revision"), supersedes_entry_id=entry.entry_id,
                                    user_id=None, source_ref="request:revision")
        reader = SQLiteResearchLedgerRepository(repository.db_path, read_only=True)

        def verify(day, *, explain=False):
            entries = reader.list_entries(user_id=None)
            expected = review_system_views(entries, reader.list_settlements, as_of_date=day, explain=explain)
            result = review_system_views(
                entries, reader.list_settlements, as_of_date=day, explain=explain,
                batch_settlements=reader.iter_settlements,
            )
            self.assertEqual(result, expected)
            return result

        self.assertEqual(verify(CHECKPOINT)["status_counts"]["missing_final"], 1)
        first = verify("2026-02-02")
        self.assertEqual(first["status_counts"], {"met": 1, "dev_seed": 1, "backfilled": 1, "not_due": 1})
        self.assertEqual(first["overall"]["hit_rate"], 1)
        self.assertEqual(first["upcoming"], {"2026-02-10": 1})
        self.assertEqual(first["items"][0]["observed_date"], "2026-01-30")
        self.assertLess(Decimal(first["items"][0]["excess_return"]), 0)
        self.assertNotIn("hidden", str(first))
        self.assertEqual(verify("2026-02-03")["overall"]["hit_rate"], 0)
        self.assertEqual(verify("2026-02-04")["status_counts"]["superseded"], 1)
        self.assertEqual(verify("2026-02-10")["status_counts"]["missing_final"], 1)

        early = verify("2026-02-02", explain=True)
        self.assertEqual(early["overall"], first["overall"])
        original = next(item for item in early["cases"] if item["entry_id"] == entry.entry_id)
        self.assertEqual((original["verdict"], original["revisions"], original["prior_final_results"]), ("met", [], []))
        later = verify("2026-02-04", explain=True)
        self.assertEqual(later["overall"]["directional"], 0)
        original = next(item for item in later["cases"] if item["entry_id"] == entry.entry_id)
        self.assertEqual(original["verdict"], "missed")
        self.assertEqual(original["prior_final_results"][0]["result"], "met")
        self.assertEqual(len(original["revisions"]), 1)
        self.assertTrue(any(item["interim"] and item["verdict"] == "not_due" for item in later["cases"]))

    def test_buy_uses_first_price_after_publication_and_benchmark(self):
        self.prices.set("stock:a", _daily(Decimal("10"), Decimal("0.1")))
        self.prices.set("index:b", _daily(Decimal("100"), Decimal("0.5")))

        (settled,) = self._settle(_action(ActionType.BUY))

        self.assertEqual(settled.status, SettlementStatus.SETTLED)
        self.assertEqual(settled.reference_date, "2026-01-05")
        self.assertEqual(settled.observed_date, "2026-01-30")
        self.assertEqual(settled.reference_value, Decimal("10.1"))
        self.assertGreater(settled.excess_return, 0)
        self.assertEqual(settled.claim_result, ClaimResult.MET)
        self.assertIsNone(settled.note)

    def test_price_basis_is_declared_when_benchmark_is_price_index(self):
        self.prices.set(
            "stock:a",
            [
                replace(item, basis="total_return")
                for item in _daily(Decimal("10"), Decimal("0.1"))
            ],
        )
        self.prices.set(
            "index:b",
            [
                replace(item, basis="price")
                for item in _daily(Decimal("100"), Decimal("0.5"))
            ],
        )

        (settled,) = self._settle(_action(ActionType.BUY))

        self.assertIn("复权总回报", settled.note)
        self.assertIn("基准为价格指数", settled.note)

    def test_wait_view_records_period_performance(self):
        self.prices.set("stock:a", _daily(Decimal("10"), Decimal("-0.1")))
        self.prices.set("index:b", _daily(Decimal("100"), Decimal("0")))

        (settled,) = self._settle(_view(claim=None))

        self.assertEqual(settled.claim_result, ClaimResult.NOT_DIRECTIONAL)
        self.assertLess(settled.asset_return, 0)

    def test_avoid_view_is_met_when_asset_lags_and_tracks_adverse_rise(self):
        series = _daily(Decimal("10"), Decimal("0.1"))
        series[5] = PricePoint(series[5].date, Decimal("12"))
        self.prices.set("stock:a", series)
        self.prices.set("index:b", _daily(Decimal("100"), Decimal("10")))

        (settled,) = self._settle(
            _view(
                claim=ViewClaim("total_return", ClaimComparison.UNDERPERFORM)
            )
        )

        self.assertEqual(settled.claim_result, ClaimResult.MET)
        self.assertEqual(
            settled.max_adverse,
            (Decimal("12") / Decimal("10.1") - 1).quantize(
                Decimal("0.00000001")
            ),
        )

    def test_suspension_and_delisting_use_last_price_with_note(self):
        self.prices.set(
            "stock:a",
            [
                item
                for item in _daily(Decimal("10"), Decimal("0.1"))
                if item.date <= "2026-01-09"
            ],
        )
        self.prices.set("index:b", _daily(Decimal("100"), Decimal("0")))

        (settled,) = self._settle(_view(claim=None))

        self.assertEqual(settled.status, SettlementStatus.SETTLED)
        self.assertEqual(settled.observed_date, "2026-01-09")
        self.assertIn("停牌、退市", settled.note)

    def test_leading_price_gap_is_data_insufficient(self):
        self.prices.set(
            "stock:a",
            [
                item
                for item in _daily(Decimal("10"), Decimal("0.1"))
                if item.date >= "2026-01-26"
            ],
        )
        self.prices.set("index:b", _daily(Decimal("100"), Decimal("0")))

        (settled,) = self._settle(_view(claim=None))

        self.assertEqual(settled.status, SettlementStatus.DATA_INSUFFICIENT)
        self.assertIn("2026-01-26", settled.note)

    def test_track_record_keeps_entries_separate_and_includes_unsettled(self):
        self.prices.set("stock:a", _daily(Decimal("10"), Decimal("0.1")))
        self.prices.set("index:b", _daily(Decimal("100"), Decimal("0")))
        view = _view(claim=None)
        first = self._record(view)
        second = self._record(replace(view, view_id="view:second"))
        self.settlement.settle_due(CHECKPOINT)
        pending = self._record(replace(view, view_id="view:pending"))

        record = self.ledger.track_record(user_id="user:a", active_on=AS_OF)
        by_id = {item["entry_id"]: item["settlements"] for item in record["entries"]}
        self.assertEqual(by_id[pending.entry_id], [])
        self.assertEqual(record["checkpoint_counts"], {"not_directional": 2})
        ids = (first.entry_id, *(f"missing:{index}" for index in range(998)), second.entry_id)
        results = tuple(self.ledger.repository.iter_settlements(ids))
        self.assertEqual(len(results), 2)
        for item in results:
            self.assertEqual(by_id[item.entry_id], [item.to_dict()])

    def test_track_record_keeps_latest_settlement_per_checkpoint(self):
        self.prices.set("stock:a", _daily(Decimal("10"), Decimal("0.1")))
        self.prices.set("index:b", _daily(Decimal("100"), Decimal("0")))
        self._record(_view(claim=None))
        self.settlement.settle_due(CHECKPOINT)
        self.prices.set("stock:a", _daily(Decimal("10"), Decimal("-0.1")))
        self.settlement.clock = lambda: datetime(
            2026,
            2,
            3,
            tzinfo=timezone.utc,
        )
        self.settlement.settle_due(CHECKPOINT, recompute=True)

        record = self.ledger.track_record(user_id="user:a")

        (item,) = record["entries"]
        (settlement,) = item["settlements"]
        self.assertLess(Decimal(str(settlement["asset_return"])), 0)
        self.assertEqual(record["checkpoint_counts"], {"not_directional": 1})
        self.assertEqual(self.ledger.track_record(user_id="user:b")["entries"], [])

    def test_open_fund_uses_confirmed_nav_after_publication(self):
        self.prices.set(
            "fund:a",
            [
                PricePoint("2026-01-02", Decimal("1.00")),
                PricePoint("2026-01-05", Decimal("1.01")),
                PricePoint("2026-01-30", Decimal("1.05")),
                PricePoint("2026-02-02", Decimal("2.00")),
            ],
        )
        self.prices.set("index:b", _daily(Decimal("100"), Decimal("0")))

        (settled,) = self._settle(_view(claim=None, asset_id="fund:a"))

        self.assertEqual(settled.reference_date, "2026-01-05")
        self.assertEqual(settled.observed_value, Decimal("1.05"))

    def test_remote_failure_is_retryable_and_not_zero_return(self):
        self.prices.fail("stock:a")
        self.prices.set("index:b", _daily(Decimal("100"), Decimal("0")))
        entry = self._record(_view(claim=None))

        self.settlement.settle_due(CHECKPOINT)
        self.prices.set("stock:a", _daily(Decimal("10"), Decimal("0.1")))
        self.settlement.settle_due(CHECKPOINT)
        rerun = self.settlement.settle_due(CHECKPOINT)

        by_status = {
            item.status: item
            for item in self.ledger.list_settlements(
                entry.entry_id,
                user_id="user:a",
            )
        }
        self.assertIsNone(
            by_status[SettlementStatus.DATA_INSUFFICIENT].asset_return
        )
        self.assertIn(SettlementStatus.SETTLED, by_status)
        self.assertEqual(rerun.appended, ())

    def test_recovered_original_result_is_latest_and_still_idempotent(self):
        series = _daily(Decimal("100"), Decimal("1"))
        self.prices.set("index:b", series)
        self.prices.set("stock:a", series)
        self._record(_view(claim=None))
        (original,) = self.settlement.settle_due(CHECKPOINT).appended
        self.prices.fail("stock:a")
        self.settlement.clock = lambda: datetime(2026, 2, 3, tzinfo=timezone.utc)
        self.settlement.settle_due(CHECKPOINT, recompute=True)
        self.prices.set("stock:a", series)
        self.settlement.clock = lambda: datetime(2026, 2, 4, tzinfo=timezone.utc)
        (restored,) = self.settlement.settle_due(CHECKPOINT).appended
        self.assertEqual(restored.asset_return, original.asset_return)
        self.assertNotEqual(restored.settlement_id, original.settlement_id)
        self.assertEqual(self.settlement.settle_due(CHECKPOINT, recompute=True).appended, ())
        (row,) = self.ledger.track_record(user_id="user:a")["entries"]
        self.assertEqual(row["settlements"][0]["settlement_id"], restored.settlement_id)

    def test_revised_data_appends_without_overwriting(self):
        self.prices.set("stock:a", _daily(Decimal("10"), Decimal("0.1")))
        self.prices.set("index:b", _daily(Decimal("100"), Decimal("0")))
        entry = self._record(_view(claim=None))
        self.settlement.settle_due(CHECKPOINT)
        self.prices.set("stock:a", _daily(Decimal("10"), Decimal("0.2")))

        unchanged = self.settlement.settle_due(CHECKPOINT)
        revised = self.settlement.settle_due(CHECKPOINT, recompute=True)

        self.assertEqual(unchanged.appended, ())
        self.assertEqual(len(revised.appended), 1)
        self.assertEqual(
            len(
                self.ledger.list_settlements(
                    entry.entry_id,
                    user_id="user:a",
                )
            ),
            2,
        )

    def test_unsupported_judgements_are_marked_not_settleable(self):
        metric = _view(
            claim=ViewClaim(
                "cpi_yoy",
                ClaimComparison.ABOVE,
                Decimal("0.03"),
            ),
            subject_type=SubjectType.MACRO,
            asset_id="macro:cn",
            settlement_rule=SettlementRule(
                SettlementMethod.METRIC_OBSERVATION,
                "cpi_yoy",
            ),
        )
        conditional = replace(
            _action(ActionType.BUY),
            action_id="action:conditional",
            trigger=ActionTrigger(
                TriggerKind.CONDITIONAL,
                valid_from=AS_OF,
                valid_until="2026-03-31",
                observability_key="pe_ttm",
                condition="pe_ttm <= 20",
            ),
        )

        for artifact in (metric, conditional):
            with self.subTest(artifact=type(artifact).__name__):
                (settled,) = self._settle(artifact)
                self.assertEqual(
                    settled.status,
                    SettlementStatus.NOT_SETTLEABLE,
                )
                self.assertTrue(settled.note)
        self.assertEqual(self.prices.requests, [])


class _FakePrices:
    def __init__(self):
        self.data = {}
        self.requests = []

    def set(self, asset_id, points):
        self.data[asset_id] = tuple(points)

    def fail(self, asset_id):
        self.data[asset_id] = PriceDataUnavailable("remote timeout")

    def series(self, asset_id, start, end):
        self.requests.append((asset_id, start, end))
        value = self.data[asset_id]
        if isinstance(value, PriceDataUnavailable):
            raise value
        return tuple(item for item in value if start <= item.date)


def _daily(start_value, step):
    """Weekday prices from AS_OF to beyond the checkpoint."""

    points = []
    day = date.fromisoformat(AS_OF)
    value = start_value
    while day <= date(2026, 2, 10):
        if day.weekday() < 5:
            points.append(PricePoint(day.isoformat(), value))
            value += step
        day += timedelta(days=1)
    return points


def _rule(asset_id="stock:a"):
    return SettlementRule(
        SettlementMethod.PRICE_RELATIVE,
        asset_id,
        benchmark_id="index:b",
    )


def _view(
    *,
    claim,
    asset_id="stock:a",
    subject_type=SubjectType.ASSET,
    settlement_rule=None,
):
    return View(
        view_id=f"view:{asset_id}:{claim.comparison.value if claim else 'none'}",
        subject_type=subject_type,
        subject_id=asset_id,
        origin=ViewOrigin.SYSTEM,
        proposition="测试观点",
        horizon=ResearchHorizon.SHORT,
        as_of_date=AS_OF,
        expires_on=CHECKPOINT,
        confidence=Confidence.MEDIUM,
        claim=claim,
        falsifiers=("测试证伪条件",),
        settlement_rule=settlement_rule or _rule(asset_id),
    )


def _action(action_type):
    return SettleableAction(
        action_id=f"action:{action_type.value}",
        asset_id="stock:a",
        action_type=action_type,
        horizon=ResearchHorizon.SHORT,
        trigger=ActionTrigger(
            TriggerKind.SCHEDULED,
            valid_from=AS_OF,
            valid_until=AS_OF,
            scheduled_on=AS_OF,
        ),
        quantity_rule=QuantityRule(
            QuantityRuleKind.UNAVAILABLE,
            description="缺少组合约束",
        ),
        settlement_rule=_rule(),
    )


if __name__ == "__main__":
    unittest.main()
