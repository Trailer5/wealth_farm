import io
import json
import math
import tempfile
import unittest
from dataclasses import replace
from datetime import date, timedelta
from unittest.mock import Mock

from src.research_contracts import PROFILE_ORDINARY_COMPANY
from src.research_orchestration.cli import main
from src.research_orchestration.exploration import ResearchExplorationService
from src.research_orchestration.exploration_models import HypothesisImpact, SuitabilityDimension, SuitabilityInputKind
from src.research_orchestration.market_pricing import (
    MarketPricingService,
    analyse,
    compare_earnings_bases,
    earnings_comparison_impact,
    growth_curve,
    implied_growth_at,
    price_at_growth,
    swings,
    view_template,
)
from src.tests.research_orchestration.unit_tests.test_suitability_assessment import _session


def _rows(log_levels):
    return [
        {"date": f"2025-{index:04d}", "close": round(math.exp(value) * 100, 6), "total_return_level": math.exp(value)}
        for index, value in enumerate(log_levels)
    ]


def _wave(i):
    return 0.03 * math.sin(i / 5)


class MarketPricingTest(unittest.TestCase):
    def _comparison(self):
        def disclosed(period, published, earnings, units):
            return {"period": period, "published_on": published, "evidence_ref": f"report:{period}",
                    "basis": "adjusted_net_income", "earnings": earnings, "units": units}

        return {
            "basis": "adjusted_net_income", "unit": "票", "shares": 31.59830675, "first_year_units": 148.22,
            "growth": .10, "payout": .70, "discount_rate": .08, "terminal_growth": .03, "years": 5,
            "bases": [disclosed("2019", "2020-04-29", 15.36, 91.15), disclosed("2020", "2021-04-28", 15.40, 126.48)],
            "observed": disclosed("2021H1", "2021-08-27", 5.943517, 74.11),
        }

    def test_same_price_reverses_with_earnings_base_not_monthly_revenue(self):
        result = compare_earnings_bases(price=13.25, as_of="2021-10-12", inputs=self._comparison())
        self.assertEqual(result["gaps"], [])
        self.assertAlmostEqual(result["required_first_year_earnings"], 23.61, places=2)
        self.assertAlmostEqual(result["required_per_unit"], 15.93, places=2)
        self.assertEqual(result["observed"]["period"], "2021H1")
        self.assertAlmostEqual(result["observed"]["per_unit"], 8.02, places=2)
        self.assertAlmostEqual(result["observed"]["required_minus_per_unit"], 7.91, places=2)
        self.assertEqual([row["covers_price"] for row in result["scenarios"]], [True, False])
        self.assertTrue(result["reversal"])

    def test_cli_uses_actual_close_and_carries_reversal_into_exploration(self):
        rows = _rows([_wave(index) for index in range(400)])
        for offset, row in enumerate(reversed(rows)):
            row["date"] = (date(2021, 10, 12) - timedelta(days=offset)).isoformat()
        rows[-1]["close"] = 13.25
        container = Mock()
        container.price_history.history.return_value = {
            "asset": {"asset_id": "stock:a", "symbol": "A", "name": "A"}, "rows": rows,
        }
        output = io.StringIO()
        with tempfile.NamedTemporaryFile(mode="w", suffix=".json", encoding="utf-8") as source:
            json.dump(self._comparison(), source)
            source.flush()
            code = main([
                "market-pricing", "--symbol", "A", "--benchmark", "B", "--end-date", "2021-10-13",
                "--no-remote", "--no-valuation", "--earnings-comparison", source.name,
            ], container_factory=Mock(return_value=container), stdout=output)
        self.assertEqual(code, 0, output.getvalue())
        comparison = json.loads(output.getvalue())["earnings_comparison"]
        self.assertEqual(comparison["price"], 13.25)
        self.assertEqual(comparison["as_of"], "2021-10-12")
        self.assertEqual(comparison["evidence_refs"], ["report:2019", "report:2020", "report:2021H1"])
        impact = earnings_comparison_impact(comparison, hypothesis_id="thesis", rationale="单位成本能否持续下降？")
        self.assertIs(impact.impact, HypothesisImpact.CONFLICT)
        self.assertIn("2020", impact.rationale)
        self.assertIn("单位成本", impact.rationale)
        sample = _session(PROFILE_ORDINARY_COMPANY, SuitabilityInputKind.COMPANY_FUNDAMENTALS)
        exploration = ResearchExplorationService()
        session = exploration.start(
            session_id=sample.session_id, task=sample.task, baseline_path=None,
            hypotheses=sample.hypotheses, questions=sample.questions, decision_lanes=sample.decision_lanes,
        )
        original = sample.rounds[0]
        refs = (*comparison["evidence_refs"], "quote:2021-10-12", "model:fixed-payout")
        findings = tuple(
            replace(item, text=impact.rationale, hypothesis_impacts=(impact,), evidence_refs=refs,
                    as_of_date=comparison["as_of"], limitations=(comparison["note"],))
            if item.suitability_dimension is SuitabilityDimension.PRICED_EXPECTATION else item
            for item in original.structured_findings
        )
        session = exploration.add_round(session, replace(
            original, structured_findings=findings, evidence_refs=(*original.evidence_refs, *refs),
            findings=tuple(item.text for item in findings),
        ))
        self.assertEqual(session.questions[-1].evidence_refs, refs)
        with self.assertRaisesRegex(ValueError, "单位成本"):
            exploration.mark_ready(session)

    def test_both_bases_on_same_side_do_not_create_a_conflict(self):
        for price, covered in ((9, True), (16, False)):
            result = compare_earnings_bases(price=price, as_of="2021-10-12", inputs=self._comparison())
            self.assertIs(result["reversal"], False)
            self.assertEqual([item["covers_price"] for item in result["scenarios"]], [covered, covered])
            impact = earnings_comparison_impact(result, hypothesis_id="thesis", rationale="基年只影响余量。")
            self.assertIs(impact.impact, HypothesisImpact.NO_REVERSAL)

    def test_incomplete_comparison_is_not_stability(self):
        for changes in ({"basis": "revenue"}, {"unit": "吨"}, {"units": 0},
                {"published_on": "2021-10-13"}, {"evidence_ref": ""}):
            inputs = self._comparison()
            inputs["bases"][1].update(changes)
            result = compare_earnings_bases(price=13.25, as_of="2021-10-12", inputs=inputs)
            self.assertIsNone(result["reversal"])
            self.assertTrue(result["gaps"])
            self.assertEqual(len(result["scenarios"]), 1)
            with self.assertRaisesRegex(ValueError, "gaps"):
                earnings_comparison_impact(result, hypothesis_id="thesis", rationale="不能判断")
        inputs = self._comparison()
        del inputs["first_year_units"]
        result = compare_earnings_bases(price=13.25, as_of="2021-10-12", inputs=inputs)
        self.assertIsNone(result["reversal"])
        self.assertIsNone(result["required_per_unit"])
        self.assertIsNotNone(result["required_first_year_earnings"])

    def test_monthly_revenue_cannot_fill_missing_report_or_override_the_path(self):
        inputs = self._comparison()
        inputs["observed"].update(period="2021-08", basis="revenue", earnings=2.17, units=100)
        result = compare_earnings_bases(price=9, as_of="2021-10-12", inputs=inputs)
        self.assertIsNone(result["observed"])
        self.assertTrue(result["gaps"])
        with self.assertRaisesRegex(ValueError, "gaps"):
            earnings_comparison_impact(result, hypothesis_id="thesis", rationale="缺少实绩")
        inputs["bases"][1]["period"] = "2019"
        self.assertIsNone(compare_earnings_bases(price=9, as_of="2021-10-12", inputs=inputs)["reversal"])
        inputs["bases"][1]["years"] = 10
        with self.assertRaisesRegex(ValueError, "估值路径"):
            compare_earnings_bases(price=9, as_of="2021-10-12", inputs=inputs)

    def test_missing_enterprise_value_is_not_negative_cash_flow(self):
        prices = Mock()
        rows = _rows([0.001 * index + _wave(index) for index in range(400)])
        for offset, row in enumerate(reversed(rows)):
            row["date"] = (date(2026, 11, 17) - timedelta(days=offset)).isoformat()
        prices.history.return_value = {
            "asset": {"asset_id": "stock:a", "symbol": "A", "name": "A"},
            "rows": rows,
        }
        reason = "缺少短期投资，无法确定企业价值"
        model = {
            "market": {"market_cap": 7000, "shares": 10, "enterprise_value": None},
            "assumptions": {"discount_rate": 0.1, "terminal_growth": 0.025, "explicit_years": 10},
            "bases": [],
            "gaps": [reason],
        }
        service = MarketPricingService(price_history=prices, valuation=Mock(return_value=model))
        result = service.run("A", market="us", end_date="2026-11-17")
        self.assertIn(reason, result["gaps"])
        self.assertFalse(any("没有为正" in gap for gap in result["gaps"]))

    def test_a_fall_that_beta_explains_is_sector_repricing_not_the_stock(self):
        bench = [0.002 * i + _wave(i) if i < 300 else 0.6 - 0.003 * (i - 300) + _wave(i) for i in range(400)]
        asset = [1.3 * value for value in bench]

        result = analyse(_rows(asset), _rows(bench))

        self.assertEqual(result["state"]["code"], "sector_repricing")
        self.assertAlmostEqual(result["move"]["beta"], 1.3, places=2)
        self.assertAlmostEqual(result["move"]["residual_since_peak"], 0.0, places=3)
        self.assertLess(result["move"]["drawdown"], -0.10)
        self.assertTrue(result["move"]["structure"]["benchmark"]["lower_highs"])

    def test_a_stock_falling_alone_below_its_long_average_is_repriced(self):
        bench = [0.001 * i + _wave(i) for i in range(400)]
        asset = [value if i < 300 else value - 0.004 * (i - 300) for i, value in enumerate(bench)]

        result = analyse(_rows(asset), _rows(bench))

        self.assertEqual(result["state"]["code"], "idiosyncratic_repricing")
        self.assertLess(result["move"]["residual_since_peak"], -0.15)
        met = {item["id"]: item["met"] for item in result["signposts"]["repricing_confirm"]}
        self.assertTrue(met["below_ma200"])
        self.assertTrue(met["residual"])

    def test_short_history_is_refused_rather_than_diagnosed(self):
        series = [0.001 * i for i in range(100)]

        with self.assertRaises(ValueError):
            analyse(_rows(series), _rows(series))

    def test_fair_range_given_as_growth_is_converted_with_the_valuation_basis(self):
        model = {
            "bases": [{"basis": "net_income", "label": "GAAP 净利润", "base_value": 4.0e9, "implied_growth": 0.29}],
            "market": {"shares": 1.6e9, "market_cap": 7.0e11, "enterprise_value": 6.9e11},
            "assumptions": {"discount_rate": 0.0992, "terminal_growth": 0.025, "explicit_years": 10},
        }
        curve = growth_curve(model)
        bench = [0.002 * i + _wave(i) for i in range(400)]

        result = analyse(_rows(bench), _rows(bench), curve=curve, fair_growth=(0.25, 0.20))

        self.assertAlmostEqual(implied_growth_at(curve, price_at_growth(curve, 0.22)), 0.22, places=5)
        fair = result["valuation"]["fair_range"]
        self.assertAlmostEqual(fair["low"], round(price_at_growth(curve, 0.20), 2))
        self.assertAlmostEqual(fair["implied_growth_high"], 0.25, places=3)
        self.assertEqual(len(result["belief"]["implied_growth_path"]), 4)

    def test_swing_points_need_a_unique_extreme_on_both_sides(self):
        closes = [1, 2, 3, 4, 5, 9, 5, 4, 3, 2, 1, 2, 2]
        dates = [str(i) for i in range(len(closes))]

        points = swings(dates, closes)

        self.assertEqual(points, [{"kind": "high", "date": "5", "close": 9}])

    def test_undetermined_state_has_no_view_to_record(self):
        asset = {"asset_id": "asset:a", "symbol": "AAA", "name": "A"}
        bench = {"asset_id": "asset:b", "symbol": "BBB", "name": "B"}

        self.assertIsNone(view_template("undetermined", asset, bench, "2026-11-23"))
        template = view_template("idiosyncratic_repricing", asset, bench, "2026-11-23")
        self.assertEqual(template["settlement_rule"]["benchmark_id"], "asset:b")
        self.assertEqual(template["claim"]["comparison"], "underperform")


if __name__ == "__main__":
    unittest.main()
