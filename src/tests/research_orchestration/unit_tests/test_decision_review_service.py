import io
import json
import tempfile
import unittest
from dataclasses import replace
from datetime import date, datetime, timedelta, timezone
from decimal import Decimal
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

from src.portfolio_risk import (
    DiagnosisPosition,
    PreferenceHorizon,
    RiskProfile,
    TradeRecord,
    TradeSide,
    initial_preference,
)
from src.portfolio_risk.capital_replay import replay_capital
from src.research_contracts import (
    ASSET_CLASS_CASH, ASSET_CLASS_EQUITY, ActionTrigger, ActionType, Plan, QuantityRule, QuantityRuleKind,
    ResearchHorizon, ReviewNode, SettleableAction, SettlementMethod, SettlementRule, TriggerKind,
)
from src.research_ledger import LedgerScope
from src.research_orchestration.cli import main
from src.research_orchestration.container import create_default_container
from src.research_orchestration.decision_review import DecisionReviewService

DAYS = [(date(2025, 1, 1) + timedelta(days=index)).isoformat() for index in range(200)]


def _asset_level(index: int) -> float:
    if index <= 50:
        return 100 + 20 * index / 50
    if index <= 100:
        return 120 - 30 * (index - 50) / 50
    return 90 + 10 * (index - 100) / 99


LEVELS = {"asset:a": {day: _asset_level(index) for index, day in enumerate(DAYS)}}
BENCHMARK = {day: 1000 + index for index, day in enumerate(DAYS)}
AS_OF = DAYS[-1]


class _Ledger:
    def __init__(self, entries):
        self.entries = entries

    def track_record(self, *, user_id, known_at):
        return {"entries": self.entries}


class _Diagnosis:
    def collect(self, **_):
        return {
            "positions": [
                DiagnosisPosition("asset:a", "甲", "stock", 60_000.0, {ASSET_CLASS_EQUITY: 1.0}),
                DiagnosisPosition("cash", "现金", "cash", 40_000.0, {ASSET_CLASS_CASH: 1.0}),
            ],
            "levels": LEVELS,
            "benchmark": BENCHMARK,
            "gaps": [],
        }


class _PortfolioRisk:
    def __init__(self, trades, preference):
        self.trades = trades
        self.preference = preference
        self.research_state = SimpleNamespace(
            list_holdings=lambda context: [SimpleNamespace(asset_id="asset:a", quantity=600.0, first_bought_on=None)]
        )

    def list_trades(self, context):
        return self.trades

    def latest_preference(self, context):
        return self.preference


def _plan_action(entry_id, action_type, start, end):
    return {
        "entry_id": entry_id,
        "entry_type": "action",
        "scope": "personal",
        "subject_id": "asset:a",
        "source_ref": "portfolio_plan:x",
        "as_of_date": start,
        "effective_until": end,
        "superseded": False,
        "artifact": {
            "action_type": action_type,
            "horizon": "short",
            "trigger": {"kind": "scheduled", "valid_from": start, "valid_until": end},
        },
        "settlements": [],
    }


def _capital():
    def lot(ref, amount, proceeds):
        return dict(ref=ref, asset_id=f"asset:{ref}", start=DAYS[1], available_on=AS_OF,
                    amount=amount, proceeds=proceeds, exit_cost=0)

    return dict(
        user_id="user:a", currency="CNY", decision_on=DAYS[0], use_on=AS_OF, required=100,
        constraints_ref="mandate", flows=[dict(ref="initial", date=DAYS[0], amount=100)],
        original=dict(ref="index", lots=[lot("index", 100, 103)]),
        simple=dict(ref="cash", lots=[]),
        research=dict(ref="study", lots=[lot("large", 90, 90.9), lot("small", 10, 10.8)]),
    )


class DecisionReviewServiceTest(unittest.TestCase):
    def setUp(self):
        self.preference = initial_preference(
            user_id="user:a",
            recorded_on="2025-01-01",
            risk_profile=RiskProfile.CONSERVATIVE,
            horizon=PreferenceHorizon.OVER_3Y,
            user_statement="最多亏 10%",
        )
        self.trades = [
            TradeRecord(user_id="user:a", asset_id="asset:a", side=TradeSide.BUY, trade_date=DAYS[0], quantity=Decimal("600")),
            TradeRecord(user_id="user:a", asset_id="asset:a", side=TradeSide.SELL, trade_date=DAYS[80], quantity=Decimal("100")),
            TradeRecord(user_id="user:a", asset_id="asset:a", side=TradeSide.BUY, trade_date=DAYS[100], quantity=Decimal("100")),
        ]
        self.entries = [
            _plan_action("buy-step", "buy", DAYS[0], DAYS[5]),
            _plan_action("sell-missed", "reduce", DAYS[20], DAYS[30]),
            _plan_action("open", "add", DAYS[195], "2025-12-31"),
        ]

    def _service(self, report_root):
        return DecisionReviewService(
            ledger=_Ledger(self.entries),
            diagnosis=_Diagnosis(),
            portfolio_risk=_PortfolioRisk(self.trades, self.preference),
            master_data=SimpleNamespace(get_asset=lambda asset_id: None),
            report_root=report_root,
        )

    def test_stated_drawdown_below_realized_gives_calibration_hint(self):
        with tempfile.TemporaryDirectory() as root:
            result = self._service(root).run(user_id="user:a", as_of_date=AS_OF)

            calibration = result["calibration"]
            drawdown = calibration["checks"][0]
            self.assertEqual(drawdown["status"], "exceeds")
            self.assertEqual(drawdown["worst_source"], "realized")
            self.assertAlmostEqual(result["calibration"]["realized"]["max_drawdown"]["drawdown"], 0.25, places=2)
            self.assertLess(calibration["replay"]["max_drawdown"]["drawdown"], 0.25)
            self.assertFalse(calibration["consistent"])
            self.assertTrue(any(item["hint_id"] == "sell_in_drawdown" for item in calibration["behaviours"]))

            execution = result["execution"]
            status = {row["entry_id"]: row["status"] for row in execution["actions"]}
            self.assertEqual(status, {"buy-step": "executed", "sell-missed": "not_executed", "open": "open"})
            self.assertEqual(len(execution["unplanned_trades"]), 2)

            text = Path(result["report_path"]).read_text(encoding="utf-8")
            self.assertIn("## 偏好校准", text)
            self.assertIn("超过自述的 10.0%", text)
            self.assertIn("计划外交易", text)

    def test_development_samples_are_left_out_unless_asked(self):
        seed = _plan_action("seed", "buy", DAYS[0], DAYS[5])
        seed["source_ref"] = "dev-seed:2026-10-26"
        seed["settlements"] = [
            {"checkpoint_date": DAYS[30], "status": "settled", "claim_result": "met", "asset_return": "0.05"}
        ]
        self.entries.append(seed)
        with tempfile.TemporaryDirectory() as root:
            default = self._service(root).run(user_id="user:a", as_of_date=AS_OF, calibrate=False, write_report=False)
            included = self._service(root).run(
                user_id="user:a", as_of_date=AS_OF, calibrate=False, write_report=False, include_dev_seed=True
            )

        self.assertEqual(default["decisions"]["actions"]["overall"]["settled"], 0)
        self.assertIn("1 条开发样例，未计入", default["summary"][0])
        self.assertEqual(included["decisions"]["actions"]["overall"]["settled"], 1)

    def test_review_excludes_later_checkpoints_revisions_and_trades(self):
        self.entries[0]["settlements"] = [
            dict(checkpoint_date=DAYS[1], status="settled", claim_result="missed", asset_return="-0.02"),
            dict(checkpoint_date=AS_OF, status="settled", claim_result="met", asset_return="0.25"),
        ]
        self.entries[0]["superseded"] = True
        self.entries[1]["supersedes_entry_id"] = self.entries[0]["entry_id"]
        with tempfile.TemporaryDirectory() as root:
            service = self._service(root)
            result = service.run(user_id="user:a", as_of_date=DAYS[1], write_report=False)
            self.assertEqual(result["trade_count"], 1)
            self.assertEqual(result["execution"]["unplanned_trades"], [])
            self.assertEqual(result["decisions"]["actions"]["overall"]["timing_contribution_mean"], -0.02)
            self.assertEqual(result["decisions"]["status_counts"], {"settled_action": 1})
            self.assertIsNone(result["calibration"])
            self.assertIn("截止日后还有交易", result["gaps"][0])
            self.trades.clear()
            result = self._service(root).run(user_id="user:a", as_of_date="2024-12-31", write_report=False)
            self.assertIsNone(result["calibration"])
            self.assertIn("最新偏好晚于", result["gaps"][0])

    def test_overlapping_actions_cannot_claim_the_same_trade(self):
        self.entries = [_plan_action(name, "buy", DAYS[0], DAYS[5]) for name in ("one", "two")]
        self.trades = self.trades[:1]
        with tempfile.TemporaryDirectory() as root:
            service = self._service(root)
            result = service.run(user_id="user:a", as_of_date=AS_OF, calibrate=False, write_report=False)
            execution = result["execution"]
            self.assertEqual(execution["counts"], {"ambiguous": 2})
            self.assertEqual(execution["ambiguous_trades"], {self.trades[0].trade_id: ["one", "two"]})
            self.assertEqual(execution["unplanned_trades"], [])
            self.assertFalse(any(row["trades"] for row in execution["actions"]))
            self.entries[1]["artifact"]["trigger"]["valid_until"] = DAYS[1]
            self.trades.append(TradeRecord(user_id="user:a", asset_id="asset:a", side=TradeSide.BUY,
                                           trade_date=DAYS[3], quantity=Decimal("1")))
            result = service.run(user_id="user:a", as_of_date=AS_OF, calibrate=False, write_report=False)
            self.assertEqual(result["execution"]["counts"], {"executed": 1, "ambiguous": 1})
            self.assertEqual(result["execution"]["actions"][0]["trades"], [self.trades[1].trade_id])

    def test_equal_weight_actions_are_not_the_cash_result(self):
        self.entries = []
        for name, gain in (("large", "0.01"), ("small", "0.08")):
            entry = _plan_action(name, "buy", DAYS[0], DAYS[1])
            entry["settlements"] = [{
                "checkpoint_date": AS_OF, "status": "settled", "claim_result": "met",
                "asset_return": gain, "alternative_return": "0.03",
            }]
            self.entries.append(entry)
        with tempfile.TemporaryDirectory() as root:
            result = self._service(root).run(user_id="user:a", as_of_date=AS_OF, calibrate=False, capital_input=_capital())
            text = Path(result["report_path"]).read_text(encoding="utf-8")
        self.assertEqual(result["decisions"]["actions"]["overall"]["timing_contribution_mean"], 0.015)
        replay = result["capital_replay"]
        self.assertEqual(replay["available_difference"], {"original": "-1.3", "simple": "1.7"})
        self.assertEqual(replay["original_basis"]["status"], "reconstructed")
        self.assertIn("仅事后重构", text)
        self.assertIn("-1.30 CNY", text)
        self.assertIn("动作等权，非本金收益", text)

    def test_reuse_only_net_released_funds_and_respect_withdrawals(self):
        spec = _capital()
        spec["flows"].extend([dict(ref="deposit", date=DAYS[20], amount=5), dict(ref="withdraw", date=DAYS[10], amount=-5)])
        first, second = spec["research"]["lots"]
        first.update(available_on=DAYS[10], proceeds=95, exit_cost=1)
        second.update(start=DAYS[10], amount=99, proceeds=110, exit_cost=2)
        spec["research"]["lots"].reverse()
        result = replay_capital(spec, as_of_date=AS_OF)
        self.assertEqual(result["paths"]["research"]["available"], "113")
        self.assertEqual(result["paths"]["research"]["timeline"][2]["cash"], "0")
        self.assertIsNone(result["available_difference"]["original"])
        self.assertIn("缺 5", result["paths"]["original"]["gaps"][-1])
        spec["original"]["lots"][0].update(amount=95, proceeds=98)
        result = replay_capital(spec, as_of_date=AS_OF)
        self.assertEqual(result["available_difference"]["original"], "10")
        for release, debit in ((DAYS[11], 99), (DAYS[10], 100)):
            first["available_on"], second["amount"] = release, debit
            result = replay_capital(spec, as_of_date=AS_OF)
            self.assertIsNone(result["available_difference"]["original"])
            self.assertIn("不能透支", result["paths"]["research"]["gaps"][-1])
            self.assertEqual(result["paths"]["simple"]["available"], "100")

    def test_missing_original_late_cash_and_unknown_returns_are_distinct(self):
        spec = _capital()
        del spec["original"]
        first, second = spec["research"]["lots"]
        first.update(available_on="2025-12-31", proceeds=9999)
        spec["research"].update(risk="breach", risk_ref="stress")
        with tempfile.TemporaryDirectory() as root:
            review = self._service(root).run(user_id="user:a", as_of_date=AS_OF, calibrate=False,
                                             capital_input=spec, write_report=False)
        result = review["capital_replay"]
        self.assertEqual(result["original_basis"]["status"], "reconstructed")
        self.assertIsNone(result["available_difference"]["original"])
        self.assertEqual(result["paths"]["research"]["shortfall"], "89.2")
        self.assertEqual(result["cash_only"], ["simple"])
        self.assertNotIn("9999", str(result))
        self.assertTrue(any("超出风险" in gap for gap in review["gaps"]))
        del second["proceeds"]
        self.assertIsNone(replay_capital(spec, as_of_date=AS_OF)["paths"]["research"]["available"])
        second["proceeds"] = 0
        self.assertEqual(replay_capital(spec, as_of_date=AS_OF)["paths"]["research"]["available"], "0")

    def test_no_duplicate_receipts_or_private_top_ups(self):
        spec = _capital()
        spec["flows"].append(dict(spec["flows"][0]))
        with self.assertRaisesRegex(ValueError, "重复外部"):
            replay_capital(spec, as_of_date=AS_OF)
        spec["flows"][1]["ref"] = "second"
        spec["research"]["flows"] = []
        with self.assertRaisesRegex(ValueError, "共用"):
            replay_capital(spec, as_of_date=AS_OF)
        del spec["research"]["flows"]
        for name in ("original", "research"):
            spec[name].update(risk="within", risk_ref="checked")
        result = replay_capital(spec, as_of_date=AS_OF)
        self.assertEqual(result["paths"]["research"]["available"], "201.7")
        self.assertEqual(result["cash_only"], ["simple"])

    def test_replay_rejects_invalid_amounts_and_mixed_inputs(self):
        for changes in (dict(currency="USD"), dict(amount=-1), dict(amount=True), dict(proceeds="NaN"),
                        dict(exit_cost=-1), dict(start=DAYS[0], available_on=DAYS[0]), dict(ref="small")):
            spec = _capital()
            spec["research"]["lots"][0].update(changes)
            with self.subTest(changes=changes), self.assertRaises(ValueError):
                replay_capital(spec, as_of_date=AS_OF)
        with self.assertRaises(ValueError):
            replay_capital(_capital(), as_of_date=DAYS[1])

    def test_capital_cli_checks_personal_plan_at_decision_not_after_revision(self):
        spec = _capital()
        action = SettleableAction(
            action_id="buy-index", asset_id="asset:index", action_type=ActionType.BUY,
            horizon=ResearchHorizon.MEDIUM_LONG,
            trigger=ActionTrigger(kind=TriggerKind.SCHEDULED, valid_from=DAYS[1], valid_until=AS_OF, scheduled_on=DAYS[1]),
            quantity_rule=QuantityRule(kind=QuantityRuleKind.USER_DEFINED, description="原定投入"),
            settlement_rule=SettlementRule(method=SettlementMethod.PRICE_RELATIVE, observed_id="asset:index"),
        )
        with tempfile.TemporaryDirectory() as root:
            db = Path(root) / "test.sqlite3"
            container = create_default_container(db, root)
            owner = container.user_space.create_user("Owner").user_id
            other = container.user_space.create_user("Other").user_id
            spec["user_id"] = owner
            plan = Plan(plan_id="before", user_id=owner, as_of_date="2024-12-31", version=1,
                        actions=(action,), review_nodes=(ReviewNode(review_on=AS_OF, focus="用款"),))
            ledger = container.decision_review.ledger
            ledger.clock = lambda: datetime(2024, 12, 31, tzinfo=timezone.utc)
            prior, = ledger.record((plan,), scope=LedgerScope.PERSONAL, user_id=owner, source_ref="plan:1")
            ledger.clock = lambda: datetime(2025, 1, 2, tzinfo=timezone.utc)
            backfill = ledger.record_revision(replace(plan, plan_id="after", version=2),
                                              supersedes_entry_id=prior.entry_id, user_id=owner, source_ref="plan:2")
            spec["original"]["lots"][0]["action_id"] = action.action_id

            def review(user_id, entry_id):
                spec["original"]["plan_entry_id"] = entry_id
                output = io.StringIO()
                with patch("sys.stdin", io.StringIO(json.dumps(spec))):
                    code = main(["decision-review", "--db-path", str(db), "--user-id", user_id,
                                 "--as-of-date", AS_OF, "--capital-json", "-", "--no-calibration", "--no-report"], stdout=output)
                self.assertEqual(code, 0, output.getvalue())
                return json.loads(output.getvalue())["capital_replay"]["original_basis"]["status"]

            self.assertEqual(review(owner, prior.entry_id), "prior_actions_matched")
            self.assertEqual(review(owner, backfill.entry_id), "reconstructed")
            spec["user_id"] = other
            self.assertEqual(review(other, prior.entry_id), "reconstructed")
            spec["user_id"] = owner
            spec["original"]["lots"][0]["asset_id"] = "asset:another"
            self.assertEqual(review(owner, prior.entry_id), "reconstructed")
            self.assertEqual(len(ledger.list_entries(user_id=owner)), 2)

    def test_without_trades_or_calibration(self):
        self.trades = []
        with tempfile.TemporaryDirectory() as root:
            result = self._service(root).run(user_id="user:a", as_of_date=AS_OF, calibrate=False, write_report=False)

        self.assertIsNone(result["execution"])
        self.assertNotIn("calibration", result)
        self.assertTrue(any("没有交易流水" in item for item in result["summary"]))


if __name__ == "__main__":
    unittest.main()
