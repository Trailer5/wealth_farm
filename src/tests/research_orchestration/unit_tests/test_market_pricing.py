import math
import unittest
from datetime import date, timedelta
from unittest.mock import Mock

from src.research_orchestration.market_pricing import (
    MarketPricingService,
    analyse,
    growth_curve,
    implied_growth_at,
    price_at_growth,
    swings,
    view_template,
)


def _rows(log_levels):
    return [
        {"date": f"2025-{index:04d}", "close": round(math.exp(value) * 100, 6), "total_return_level": math.exp(value)}
        for index, value in enumerate(log_levels)
    ]


def _wave(i):
    return 0.03 * math.sin(i / 5)


class MarketPricingTest(unittest.TestCase):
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
