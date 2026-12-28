import io
import json
import unittest
from copy import deepcopy
from unittest.mock import Mock, patch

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
        for name in ("NetCashProvidedByUsedInOperatingActivities", "PaymentsToAcquirePropertyPlantAndEquipment"):
            self.accounts[name]["units"]["USD"].extend([
                _flow("2024-12-29", "2025-09-27", 0, "2025-11-04"),
                _flow("2025-12-28", "2026-09-26", 0, "2026-11-04"),
            ])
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

    def test_losing_both_current_flows_cannot_reinstate_prior_quarter_valuation(self):
        operating = self.accounts["NetCashProvidedByUsedInOperatingActivities"]["units"]["USD"]
        capex = self.accounts["PaymentsToAcquirePropertyPlantAndEquipment"]["units"]["USD"]
        for rows, prior, current in ((operating, 110123, 118548), (capex, 39547, 44477)):
            rows[:] = [
                _flow("2024-12-29", "2025-12-27", prior, "2026-02-04", "10-K"),
                _flow("2024-12-29", "2025-09-27", 10000, "2025-11-04"),
                _flow("2025-12-28", "2026-09-26", 10000 + current - prior, "2026-11-04"),
            ]
        full = self.value()
        self.assertEqual(full["bases"][1]["base_value"], 74071)
        operating.pop()
        single = self.value()
        capex.pop()
        both = self.value()
        for result in (single, both):
            self.assertEqual(result["market"], full["market"])
            self.assertEqual(growth_curve(result), growth_curve(full))
            self.assertEqual(result["bases"], full["bases"][:1])
            self.assertEqual(result["requested_period_end"], "2026-09-26")
            self.assertEqual(result["bases"][0]["period_end"], "2026-09-26")
            self.assertEqual(result["ttm"]["operating_cash_flow"]["period_status"], "prior_reference")
            self.assertIn("2025-12-27", str(result["gaps"]))
        self.assertEqual(both["ttm"]["capex"]["period_status"], "prior_reference")
        self.assertIn("购建", str(both["next_actions"]))

    def test_cli_june_fiscal_year_and_march_ttm_at_one_quote(self):
        from src.research_orchestration.cli import main

        march, june, filed = "2024-03-31", "2024-06-30", "2024-07-30"
        million = 1_000_000
        shares = 7_433_038_381
        quote = 1_481_420 * million / shares
        container = Mock()
        asset = container.price_history.resolve.return_value
        asset.standard_symbol, asset.display_name = "MSFT", "Test"
        container.price_history.history.return_value = {"last": {"date": filed, "close": quote}}
        operating = "NetCashProvidedByUsedInOperatingActivities"
        capex = "PaymentsToAcquirePropertyPlantAndEquipment"
        accounts = {}
        for name, previous, current in ((operating, 110123, 118548), (capex, 39547, 44477), ("NetIncomeLoss", 80000, 88136)):
            accounts[name] = {"units": {"USD": [
                _flow("2022-07-01", "2023-06-30", previous * million, "2023-07-27", "10-K"),
                _flow("2022-07-01", "2023-03-31", 10000 * million, "2023-04-25"),
                _flow("2023-07-01", march, 10000 * million, "2024-04-25"),
                _flow("2023-07-01", june, current * million, filed, "10-K"),
            ]}}
        for name, amount in (("CashAndCashEquivalentsAtCarryingValue", 30606), ("ShortTermInvestments", 0), ("LongTermDebt", 0)):
            accounts[name] = {"units": {"USD": [
                {"end": march, "val": amount * million, "filed": "2024-04-25", "form": "10-Q"},
                {"end": june, "val": amount * million, "filed": filed, "form": "10-K"},
            ]}}
        cover = {"EntityCommonStockSharesOutstanding": {"units": {"shares": [
            {"end": "2024-07-25", "val": shares, "filed": filed, "form": "10-K"},
        ]}}}

        def run(*missing, target=None):
            data = deepcopy(accounts)
            for name in missing:
                data[name]["units"]["USD"].pop()
            args = ["valuation-model", "--market", "us", "--symbol", "MSFT", "--as-of-date", filed, "--risk-free", "0.05"]
            if target:
                args.extend(["--period-end", target])
            output = io.StringIO()
            facts = {"facts": {"us-gaap": data, "dei": cover}}
            with patch("src.research_orchestration.cli.run_provider_task", return_value=facts):
                code = main(args, container_factory=Mock(return_value=container), stdout=output)
            self.assertEqual(code, 0, output.getvalue())
            return json.loads(output.getvalue())

        full = run()
        earnings, cash = full["bases"]
        self.assertEqual((cash["period_end"], cash["base_value"], cash["multiple"], cash["implied_growth"]),
                         (june, 74071 * million, 19.59, 0.0743))
        for missing in ((operating,), (capex,), (operating, capex)):
            result = run(*missing)
            self.assertEqual(result["requested_period_end"], june)
            self.assertEqual(result["market"], full["market"])
            self.assertEqual(result["bases"], [earnings])
            self.assertEqual(growth_curve(result), growth_curve(full))
            self.assertIn(march, str(result["gaps"]))
        prior = run(operating, capex, target=march)
        prior_cash = prior["bases"][1]
        self.assertEqual(prior["market"]["price"], full["market"]["price"])
        self.assertEqual((prior_cash["period_end"], prior_cash["base_value"], prior_cash["implied_growth"]),
                         (march, 70576 * million, 0.0809))
        self.assertIsNone(growth_curve(full | {"bases": [prior_cash]}))

    def test_quarter_alone_is_not_ytd_and_future_filing_cannot_fill_the_gap(self):
        rows = self.accounts["NetIncomeLoss"]["units"]["USD"]
        rows[-2]["filed"] = "2026-11-18"
        self.accounts["SubsequentEvent"] = {"units": {"USD": [
            {"end": "2026-10-31", "filed": "2026-11-04", "form": "10-Q", "val": 123},
        ]}}
        model = self.value()
        self.assertEqual(model["requested_period_end"], "2026-09-26")
        self.assertEqual(model["ttm"]["net_income"]["period_status"], "prior_reference")
        self.assertEqual(growth_curve(model)["basis"], "free_cash_flow")
        self.assertEqual(growth_curve(model)["period_end"], "2026-09-26")
        self.accounts["PaymentsToAcquirePropertyPlantAndEquipment"]["units"]["USD"].pop()
        self.assertIsNone(growth_curve(self.value()))

    def test_period_request_and_filing_cutoff_are_independent(self):
        summary = summarize(self.facts, "2026-11-17", period_end="2025-12-27")
        self.assertEqual(summary["requested_period_end"], "2025-12-27")
        self.assertEqual(summary["ttm"]["net_income"]["value"], 400)
        self.assertEqual(summary["shares"]["period_end"], "2026-10-28")
        early = summarize(self.facts, "2026-11-01", period_end="2026-09-26")
        self.assertEqual(early["ttm"]["net_income"]["period_status"], "prior_reference")
        self.assertEqual(summarize(self.facts, "2026-11-01")["requested_period_end"], "2025-12-27")
        with self.assertRaisesRegex(ValueError, "报告期末"):
            summarize(self.facts, "2026-11-01", period_end="2026-12-31")

    def test_old_balance_sheet_blocks_only_enterprise_valuation(self):
        for name in ("CashAndCashEquivalentsAtCarryingValue", "ShortTermInvestments", "LongTermDebtCurrent", "LongTermDebtNoncurrent"):
            self.accounts[name]["units"]["USD"][0]["end"] = "2025-12-27"
        result = self.value()
        self.assertIsNone(result["market"]["enterprise_value"])
        self.assertEqual(result["balances"]["cash"]["period_status"], "prior_reference")
        self.assertEqual([item["basis"] for item in result["bases"]], ["net_income"])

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
