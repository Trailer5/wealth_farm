import unittest
from copy import deepcopy
from unittest.mock import Mock

from src.fundamental_analysis.us_facts import summarize, ttm
from src.research_orchestration.market_pricing import growth_curve
from src.research_orchestration.us_valuation import USValuationService, value_us_company


def _flow(start, end, val, filed, form="10-Q"):
    return {"start": start, "end": end, "val": val, "filed": filed, "form": form}


FACTS = {
    "us-gaap": {
        "NetIncomeLoss": {"units": {"USD": [
            _flow("2024-12-29", "2025-12-27", 400, "2026-02-04", "10-K"),
            _flow("2023-12-31", "2024-12-28", 160, "2025-02-04", "10-K"),
            _flow("2024-12-29", "2025-09-27", 300, "2025-11-04"),
            _flow("2025-06-29", "2025-09-27", 120, "2025-11-04"),
            _flow("2025-12-28", "2026-09-26", 600, "2026-11-04"),
            _flow("2026-06-28", "2026-09-26", 250, "2026-11-04"),
        ]}},
        "NetCashProvidedByUsedInOperatingActivities": {"units": {"USD": [
            _flow("2024-12-29", "2025-12-27", 500, "2026-02-04", "10-K"),
        ]}},
        "CashAndCashEquivalentsAtCarryingValue": {"units": {"USD": [
            {"end": "2026-09-26", "val": 50, "filed": "2026-11-04", "form": "10-Q"},
        ]}},
    },
    "dei": {"EntityCommonStockSharesOutstanding": {"units": {"shares": [
        {"end": "2026-10-28", "val": 10, "filed": "2026-11-04", "form": "10-Q"},
    ]}}},
}


class USFactsTest(unittest.TestCase):
    def test_ttm_is_fiscal_year_plus_ytd_minus_prior_ytd_and_respects_filing_dates(self):
        now = ttm(FACTS, ("NetIncomeLoss",), "2026-11-17")
        before = ttm(FACTS, ("NetIncomeLoss",), "2026-11-01")

        self.assertEqual(now, {"value": 700.0, "period_end": "2026-09-26", "basis": "ttm"})
        self.assertEqual(before["value"], 400.0)
        self.assertEqual(before["basis"], "fiscal_year")
        summary = summarize(FACTS, "2026-11-17")
        self.assertEqual(summary["shares"]["value"], 10.0)
        self.assertEqual([row["value"] for row in summary["annual"]["net_income"]], [160.0, 400.0])

    def setUp(self):
        self.facts = deepcopy(FACTS)
        self.accounts = self.facts["us-gaap"]
        self.accounts["PaymentsToAcquirePropertyPlantAndEquipment"] = {"units": {"USD": [
            _flow("2024-12-29", "2025-12-27", 0, "2026-02-04", "10-K"),
        ]}}
        for name in ("ShortTermInvestments", "LongTermDebtNoncurrent", "LongTermDebtCurrent"):
            self.accounts[name] = {"units": {"USD": [
                {"end": "2026-09-26", "val": 0, "filed": "2026-11-04", "form": "10-Q"},
            ]}}

    def value(self):
        return value_us_company(
            {"company": "X", "facts": self.facts},
            price=700.0,
            price_date="2026-11-16",
            as_of_date="2026-11-17",
            risk_free={"percent": 5.0, "date": "2026-11-16", "source": "test"},
            equity_risk_premium=0.05,
            terminal_growth=0.025,
        )

    def test_value_table_and_implied_growth(self):
        result = self.value()
        (earnings, cash_flow) = result["bases"]
        self.assertEqual(earnings["multiple"], 10.0)
        self.assertIsNotNone(earnings["implied_growth"])
        values = earnings["value_per_share_by_growth"]
        self.assertLess(values["10%"], values["20%"])
        self.assertEqual(cash_flow["basis"], "free_cash_flow")
        self.assertEqual(result["market"]["enterprise_value"], 7000.0 - 50.0)

    def test_missing_or_misaligned_capex_is_not_zero(self):
        rows = self.accounts["PaymentsToAcquirePropertyPlantAndEquipment"]["units"]["USD"]
        self.assertEqual(self.value()["bases"][1]["base_value"], 500)
        rows[0]["val"] = 40
        self.assertEqual(self.value()["bases"][1]["base_value"], 460)
        rows[0] = _flow("2023-12-31", "2024-12-28", 40, "2025-02-04", "10-K")
        self.assertEqual(len(self.value()["bases"]), 1)
        rows.clear()
        self.assertEqual([item["basis"] for item in self.value()["bases"]], ["net_income"])

    def test_debt_total_and_components_are_alternatives(self):
        current = self.accounts["LongTermDebtCurrent"]["units"]["USD"][0]
        current["val"] = 20
        self.accounts["LongTermDebtNoncurrent"]["units"]["USD"][0]["val"] = 80
        total = dict(current, val=100)
        self.accounts["LongTermDebt"] = {"units": {"USD": [total]}}
        self.assertEqual(self.value()["market"]["enterprise_value"], 7050)
        total["val"] = 110
        conflict = self.value()
        self.assertIsNone(conflict["market"]["debt"])
        self.assertIsNone(conflict["market"]["enterprise_value"])
        self.assertTrue(any("冲突" in gap for gap in conflict["gaps"]))
        total["end"] = "2025-12-27"
        self.assertEqual(self.value()["market"]["debt"], 100)
        del self.accounts["LongTermDebtNoncurrent"]
        self.assertIsNone(self.value()["market"]["debt"])
        total["end"] = current["end"]
        self.assertEqual(self.value()["market"]["debt"], 110)

    def test_missing_cash_never_produces_an_enterprise_curve(self):
        cash_basis = self.value()["bases"][1]
        del self.accounts["CashAndCashEquivalentsAtCarryingValue"]
        self.accounts["LongTermDebtCurrent"]["units"]["USD"][0]["val"] = 200
        model = self.value()
        self.assertEqual(model["market"]["debt"], 200)
        self.assertIsNone(model["market"]["enterprise_value"])
        self.assertEqual(growth_curve(model)["basis"], "net_income")
        del self.accounts["NetIncomeLoss"]
        self.assertEqual(self.value()["bases"], [])
        self.assertIsNone(growth_curve(model | {"bases": [cash_basis]}))

    def test_cagr_uses_fiscal_endpoints_not_row_count(self):
        rows = self.accounts["NetIncomeLoss"]["units"]["USD"]
        rows[:] = [_flow(f"{year}-01-01", f"{year}-12-31", amount, f"{year+1}-02-01", "10-K")
                   for year, amount in ((2020, 100), (2021, 110), (2023, 135), (2024, 160))]
        self.assertEqual(self.value()["historical_cagr"]["net_income_3y"], 0.133)
        rows.pop(1)
        self.assertNotIn("net_income_3y", self.value()["historical_cagr"])

    def test_cagr_distinguishes_revisions_from_conflicting_endpoints(self):
        rows = self.accounts["NetIncomeLoss"]["units"]["USD"]
        rows.append(_flow("2022-01-01", "2022-12-31", 100, "2023-02-01", "10-K"))
        rows.append(_flow("2024-12-30", "2025-12-27", 800, "2026-02-04", "10-K"))
        result = self.value()
        self.assertNotIn("net_income_3y", result["historical_cagr"])
        self.assertIsNone(result["ttm"]["net_income"])
        self.assertTrue(any("财年末数值冲突" in gap for gap in result["gaps"]))
        rows[-1].update(start="2024-12-29", filed="2026-02-05", form="10-K/A")
        self.assertEqual(self.value()["historical_cagr"]["net_income_3y"], 1.0)
        rows.append(_flow("2022-01-02", "2022-12-31", 120, "2023-02-01", "10-K"))
        result = self.value()
        self.assertNotIn("net_income_3y", result["historical_cagr"])
        self.assertEqual(result["ttm"]["net_income"]["value"], 1100)
        self.assertTrue(any("三年前财年端点冲突" in gap for gap in result["gaps"]))

    def test_offline_does_not_request_sec_or_treasury(self):
        fetch = Mock()
        service = USValuationService(fetch=fetch, price_history=Mock())
        for rate in (None, 0.04):
            with self.assertRaisesRegex(ValueError, "离线"):
                service.run("TEST", "2026-11-17", risk_free=rate, allow_remote=False)
        fetch.assert_not_called()
        service.price_history.resolve.return_value.standard_symbol = "TEST"
        service.price_history.resolve.return_value.display_name = "Test"
        service.price_history.history.return_value = {"last": {"date": "2026-11-16", "close": 700}}
        fetch.side_effect = [{"facts": self.facts}, {"percent": 5.0}]
        self.assertEqual(service.run("TEST", "2026-11-17")["market"]["enterprise_value"], 6950)


if __name__ == "__main__":
    unittest.main()
