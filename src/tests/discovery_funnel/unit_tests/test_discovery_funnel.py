import tempfile
import unittest
from dataclasses import replace
from datetime import date, timedelta
from pathlib import Path
from unittest.mock import patch

from src.discovery_funnel import (
    DiscoveryFunnelService,
    DiscoveryScope,
    SQLiteDiscoveryFunnelRepository,
)
from src.discovery_funnel.features import shift_quarter
from src.discovery_funnel.service import listing_board
from src.discovery_funnel.strategies import EARNINGS_INFLECTION, QUALITY_DRAWDOWN, QUALITY_VALUE, _roe
from src.sector_data import IndustryMember, SwIndustry

AS_OF = "2026-10-23"
INDUSTRY = SwIndustry("801120", "食品饮料", 1, None, 8)
# symbol: (name, level-1 industry, annual ROE %, PE path, market-cap path)
MEMBERS = {
    "000001": ("质量估值", "食品饮料"),
    "000002": ("某银行", "银行"),
    "000003": ("*ST 某某", "食品饮料"),
    "000004": ("盈利拐点", "食品饮料"),
    "000005": ("深度回撤", "食品饮料"),
    "000006": ("估值低位", "食品饮料"),
    "000007": ("平庸甲", "食品饮料"),
    "000008": ("平庸乙", "食品饮料"),
    "000009": ("一次性收益", "食品饮料"),
}


def _days(start: str, end: str) -> list[str]:
    current, last, days = date.fromisoformat(start), date.fromisoformat(end), []
    while current <= last:
        if current.weekday() < 5:
            days.append(current.isoformat())
        current += timedelta(days=1)
    return days


DAYS = _days("2018-01-01", AS_OF)


def _valuation(symbol: str) -> list[dict]:
    rows = []
    total = len(DAYS)
    for index, day in enumerate(DAYS):
        progress = index / total
        pe, cap = 50.0, 1e10 * (1 + progress)
        if symbol == "000001":
            pe = 12.0
        elif symbol == "000009":
            pe = 10.0
        elif symbol == "000004":
            pe = 30.0
        elif symbol == "000005":
            pe = 25.0
            cap = 1e10 * (1 + 2 * progress) if index < total - 260 else 1e10 * 3 * 0.5
        elif symbol == "000006":
            pe = 40 - 25 * progress
        rows.append({"trade_date": day, "close": 10.0, "pe_ttm": pe, "pb": 2.0, "market_cap": cap})
    return rows


def _quarter_profit(symbol: str, period: str) -> float:
    if symbol == "000009":
        return 3e9
    if symbol == "000004" and period == "2026-06-30":
        return 1.3e8
    if symbol == "000004" and period == "2026-03-31":
        return 0.9e8
    return 1e8


def _report_row(symbol: str, period: str) -> dict:
    months = int(period[5:7])
    year = int(period[:4])
    roe = {"000001": 18, "000004": 10, "000005": 20, "000006": 12, "000009": 20}.get(symbol, 3)
    quarters = [f"{year}-{m:02d}-{31 if m in (3, 12) else 30}" for m in (3, 6, 9, 12) if m <= months]
    profit = sum(_quarter_profit(symbol, q) for q in quarters)
    announced = (date.fromisoformat(period) + timedelta(days=30)).isoformat()
    return {
        "symbol": symbol,
        "name": MEMBERS[symbol][0],
        "report_period": period,
        # Year-to-date ROE is seasonal: most of it is earned in the first quarter.
        "roe_percent": roe * {3: 0.4, 6: 0.6, 9: 0.8, 12: 1.0}[months],
        "net_profit": profit,
        "net_profit_yoy_percent": 0.0,
        "revenue": 1e9 * (1 + 0.05 * (year - 2015)) * len(quarters),
        "revenue_yoy_percent": 5.0,
        "debt_ratio_percent": 40.0,
        "operating_cash_flow": -1e8 if months == 3 else 1e8 * months / 3,
        "gross_margin_percent": 40.0,
        "announced_on": announced,
    }


class _CrossSection:
    def __init__(self):
        self.periods = []

    def report_period(self, period, *, as_of_date=None, allow_remote=True):
        self.periods.append(period)
        return {"rows": [_report_row(s, period) for s in MEMBERS], "provider_error": None}

    def valuation_history(self, symbols, *, start_date, end_date, allow_remote=True):
        return {
            "series": {s: [r for r in _valuation(s) if r["trade_date"] <= end_date] for s in symbols},
            "provider_errors": {},
        }

    def market_snapshot(self, *, allow_remote=True):
        return {
            "snapshot_id": "snapshot:1",
            "fetched_at": "2026-10-27T01:00:00+00:00",
            "trade_date": "2026-10-27",
            "rows": [
                {"symbol": s, "name": n, "pe_ttm": 20.0, "pb": 2.0, "quote_date": "2026-10-27"}
                for s, (n, _) in MEMBERS.items()
            ],
        }


class _SectorData:
    def industry(self, code, *, allow_remote=True):
        return INDUSTRY if code == INDUSTRY.code else None

    def members(self, code, *, allow_remote=True):
        return tuple(IndustryMember(s, n, code, None) for s, (n, _) in MEMBERS.items())

    def level1_by_symbol(self, *, allow_remote=True):
        return {
            s: SwIndustry("x", l1, 1, None, 0) for s, (_, l1) in MEMBERS.items()
        }


class DiscoveryFunnelTest(unittest.TestCase):
    def setUp(self):
        self.temp_dir = tempfile.TemporaryDirectory()
        self.service = DiscoveryFunnelService(
            cross_section=_CrossSection(),
            sector_data=_SectorData(),
            repository=SQLiteDiscoveryFunnelRepository(Path(self.temp_dir.name) / "f.sqlite3"),
        )

    def tearDown(self):
        self.temp_dir.cleanup()

    def _one_pack(self, *rules, strategy_ids=None):
        with patch("src.discovery_funnel.service.STRATEGIES", rules):
            return self.service.run(
                DiscoveryScope.parse("industry:801120"), as_of_date=AS_OF, strategy_ids=strategy_ids,
                base_pack_count=1, history=False, allow_remote=False,
            )

    def test_alias_does_not_take_the_one_pack_but_a_different_rule_can(self):
        rules = (QUALITY_VALUE, EARNINGS_INFLECTION)
        original = self._one_pack(*rules)
        repeated = self._one_pack(strategy_ids=("quality_value", "earnings_inflection", "quality_value"))
        alias = replace(QUALITY_VALUE, strategy_id="quality_copy", name="另一种说法")
        copied = self._one_pack(*rules, alias)
        independent = self._one_pack(*rules, QUALITY_DRAWDOWN)

        def priorities(run):
            return {item["symbol"]: item["priority"] for item in run["candidates"]}

        self.assertEqual(original["selected_for_base_pack"], ["000004"])
        self.assertEqual(priorities(original)["000001"], 1.75)
        self.assertEqual(priorities(original)["000004"], 2.0)
        for result in (repeated, copied):
            self.assertEqual(result["selected_for_base_pack"], original["selected_for_base_pack"])
            self.assertEqual(priorities(result), priorities(original))
        self.assertEqual(independent["selected_for_base_pack"], ["000005"])
        self.assertEqual(set(priorities(independent)), set(priorities(original)))
        self.assertEqual(repeated["run_id"], original["run_id"])
        self.assertEqual(self.service.get(copied["run_id"])["strategy_aliases"], {"quality_copy": "quality_value"})
        stored = self.service.get(independent["run_id"])
        ranked = {item["symbol"]: item for item in stored["candidates"]}
        self.assertEqual(ranked["000005"]["strategies"], ["quality_value", "quality_drawdown"])
        self.assertEqual(ranked["000005"]["base_pack_status"], "selected")
        self.assertEqual(ranked["000004"]["base_pack_status"], "budget_limit")
        self.assertEqual(ranked["000009"]["base_pack_status"], "one_off_suspected")
        self.assertEqual(set(stored["members"]), set(MEMBERS))
        self.assertEqual(self.service.get(original["run_id"])["selected_for_base_pack"], ["000004"])

    def test_given_winner_and_rule_screen_keep_different_origins_even_when_selected(self):
        for scope, origin in (("industry:801120", "rule"), ("symbols:4,2", "supplied")):
            run = self.service.run(DiscoveryScope.parse(scope), as_of_date=AS_OF,
                                   strategy_ids=("earnings_inflection",), base_pack_count=1,
                                   history=False, allow_remote=False)
            self.assertEqual(run["selected_for_base_pack"], ["000004"])
            saved = self.service.get(run["run_id"])
            source = saved["members"]["000004"]["topic_source"]
            self.assertEqual(source["origin"], origin)
            self.assertFalse(source["autonomous"])
            self.assertEqual(saved["candidates"][0]["topic_source"], source)
            self.assertEqual(saved["members"]["000002"]["topic_source"]["origin"], origin)
            self.assertTrue(saved["members"]["000002"]["excluded"])

    def test_attribution_is_not_a_vote_and_reviews_follow_original_sources(self):
        from datetime import datetime, timezone

        self.service.clock = lambda: datetime(2026, 10, 23, tzinfo=timezone.utc)
        primary = dict(role="lead", ref="filing", original_ref="filing", available_on=AS_OF)
        copy = dict(primary, role="review", ref="wire")
        buyer = dict(copy, ref="buyer", original_ref="buyer")
        lead = dict(symbol="4", origin="agent", ref="question:a", materials=[primary, copy, buyer])
        given = dict(symbol="1", origin="user", ref="ask:1", materials=[primary, dict(buyer, ref="copy:buyer")])
        spec = dict(mode="live", origin="agent", ref="topic:1", leads=[lead, given])

        def screen(topic, scope="industry:801120"):
            return self.service.run(DiscoveryScope.parse(scope), as_of_date=AS_OF, base_pack_count=1,
                                    history=False, allow_remote=False, topic_input=topic,
                                    strategy_ids=("quality_value", "earnings_inflection"))

        result = screen(spec)
        source = result["members"]["000004"]["topic_source"]
        self.assertTrue(source["autonomous"])
        self.assertEqual(source["additional_review_originals"], ["buyer"])
        self.assertEqual(result["topic_context"]["additional_review_originals"], ["buyer"])
        self.assertEqual(result["topic_context"]["named_leads"]["000001"]["base_pack_status"], "budget_limit")
        same_source = screen(dict(spec, leads=[dict(lead, materials=[primary, copy, dict(copy, ref="wire:2")])]))
        self.assertEqual(same_source["topic_context"]["additional_review_originals"], [])
        repeated = dict(lead, materials=[buyer, primary, copy, copy])
        self.assertEqual(screen(dict(spec, leads=[spec["leads"][1], repeated]))["run_id"], result["run_id"])
        replay = screen(dict(spec, mode="replay"))
        self.assertNotEqual(replay["run_id"], result["run_id"])
        self.assertEqual(replay["selected_for_base_pack"], result["selected_for_base_pack"])
        saved = self.service.get(result["run_id"])
        self.assertEqual(saved["members"]["000001"]["topic_source"]["origin"], "user")
        self.assertEqual(next(row for row in saved["candidates"] if row["symbol"] == "000001")["base_pack_status"], "budget_limit")
        self.assertEqual(saved["members"]["000005"]["topic_source"]["origin"], "rule")
        for run in (replay, screen(spec, "symbols:4,1"), screen(dict(spec, origin="user")),
                    screen(dict(spec, leads=[dict(lead, materials=[copy])]))):
            self.assertFalse(run["members"]["000004"]["topic_source"]["autonomous"])
        self.service.clock = lambda: datetime(2026, 10, 24, tzinfo=timezone.utc)
        self.assertEqual(screen(spec)["run_id"], replay["run_id"])
        for leads in ([lead, dict(lead, symbol="000004")], [dict(lead, symbol="99")],
                      [dict(lead, materials=[dict(primary, available_on="2026-10-24")])],
                      [dict(lead, materials=[primary, dict(primary, original_ref="other")])],
                      [lead, dict(given, materials=[dict(primary, available_on="2026-10-22")])]):
            with self.assertRaises(ValueError):
                screen(dict(spec, leads=leads))

    def test_rule_parameters_and_mechanism_matter_even_when_hits_are_identical(self):
        def with_roe(threshold):
            return replace(QUALITY_VALUE, strategy_id="variant", conditions=(_roe(threshold), *QUALITY_VALUE.conditions[1:]))

        equivalent = self._one_pack(QUALITY_VALUE, with_roe(10.0))
        self.assertEqual(equivalent["strategy_aliases"], {"variant": "quality_value"})
        for variant in (with_roe(10.1), replace(QUALITY_VALUE, strategy_id="variant", sort_key=QUALITY_DRAWDOWN.sort_key)):
            distinct = self._one_pack(QUALITY_VALUE, variant)
            self.assertFalse(distinct["strategy_aliases"])
            for candidate in distinct["candidates"]:
                self.assertEqual(candidate["strategies"], ["quality_value", "variant"])
        with self.assertRaisesRegex(ValueError, "同一策略编号"):
            self._one_pack(QUALITY_VALUE, replace(QUALITY_DRAWDOWN, strategy_id="quality_value"))

    def test_equal_raw_scores_share_the_average_rank(self):
        tied = replace(QUALITY_VALUE, sort_key=lambda features, context: 1.0)
        run = self._one_pack(tied)
        self.assertEqual([item["strategy_scores"]["quality_value"] for item in run["candidates"]], [0.625] * 4)
        self.assertEqual(run["selected_for_base_pack"], ["000001"])

    def test_empty_shortlists_preserve_distinct_eliminations_and_budgets(self):
        scope = DiscoveryScope.parse("symbols:000007")
        def screen(rule, count):
            return self.service.run(scope, as_of_date=AS_OF, strategy_ids=(rule,), base_pack_count=count,
                                    history=False, allow_remote=False)

        original = screen("quality_value", 1)
        other = screen("earnings_inflection", 1)
        skipped = screen("quality_value", 0)
        self.assertFalse(original["candidates"] or other["candidates"])
        self.assertNotEqual(original["run_id"], other["run_id"])
        self.assertNotEqual(original["run_id"], skipped["run_id"])
        stored = self.service.get(original["run_id"])
        self.assertTrue(stored["members"]["000007"]["results"]["quality_value"]["failed"])
        self.assertEqual(stored["base_pack_count"], 1)

    def test_industry_scope_ranks_candidates_with_reasons_and_rule_history(self):
        run = self.service.run(DiscoveryScope.parse("industry:801120"), as_of_date=AS_OF)

        by_symbol = {item["symbol"]: item for item in run["candidates"]}
        self.assertEqual(set(by_symbol), {"000001", "000004", "000005", "000006", "000009"})
        self.assertEqual(run["candidates"][-1]["symbol"], "000009")
        self.assertTrue(by_symbol["000009"]["one_off_suspected"])
        self.assertIn("非经常性损益", by_symbol["000009"]["counter_evidence"][0])
        self.assertNotIn("000009", run["selected_for_base_pack"])
        self.assertIn("valuation_low", by_symbol["000006"]["strategies"])
        self.assertIn("quality_drawdown", by_symbol["000005"]["strategies"])
        self.assertIn("earnings_inflection", by_symbol["000004"]["strategies"])
        self.assertEqual(by_symbol["000004"]["features"]["report_period"], "2026-06-30")
        self.assertAlmostEqual(by_symbol["000004"]["features"]["net_profit_quarter_yoy"], 30.0)
        self.assertAlmostEqual(by_symbol["000001"]["features"]["roe"], 18.0)
        self.assertEqual(by_symbol["000001"]["features"]["roe_basis"], "ttm")
        self.assertGreater(by_symbol["000001"]["features"]["operating_cash_flow"], 0)
        self.assertTrue(by_symbol["000005"]["counter_evidence"])
        self.assertEqual(run["candidates"][0]["rank"], 1)
        self.assertEqual(len(run["selected_for_base_pack"]), 4)
        self.assertEqual(
            set(run["excluded"]),
            {"金融机构：只排除并标注，不参与排序", "ST 或退市整理"},
        )
        quality = next(s for s in run["strategies"] if s["strategy_id"] == "quality_value")
        self.assertEqual(quality["main_elimination_reasons"][0]["condition"], "ROE(TTM) ≥ 10%")
        self.assertGreater(quality["rule_history"]["6m"]["samples"], 5)
        self.assertIn("hit_rate", quality["rule_history"]["12m"])
        self.assertIn("2016-06-30", self.service.cross_section.periods)

    def test_same_inputs_reproduce_the_run_id_and_are_stored(self):
        first = self.service.run(DiscoveryScope.parse("industry:801120"), as_of_date=AS_OF, history=False)
        second = self.service.run(DiscoveryScope.parse("industry:801120"), as_of_date=AS_OF, history=False)

        self.assertEqual(first["run_id"], second["run_id"])
        stored = self.service.get(first["run_id"])
        self.assertEqual(stored["members"]["000007"]["results"]["quality_value"]["passed"], False)
        self.assertIsNone(first["strategies"][0]["rule_history"])

    def test_market_scope_uses_snapshot_and_skips_history_strategies(self):
        with self.assertRaisesRegex(ValueError, "截止日不能早于"):
            self.service.run(DiscoveryScope.parse("market"), as_of_date=AS_OF)

        run = self.service.run(DiscoveryScope.parse("market"), as_of_date="2026-10-27")

        skipped = [s["strategy_id"] for s in run["strategies"] if not s["computed"]]
        self.assertEqual(skipped, ["quality_drawdown", "valuation_low"])
        self.assertEqual(run["data_basis"]["snapshot_id"], "snapshot:1")
        self.assertNotIn("2016-06-30", self.service.cross_section.periods)

    def test_recurring_profit_replaces_the_one_off_heuristic(self):
        calls = []

        def lookup(symbol, as_of_date):
            calls.append(symbol)
            if symbol == "000001":
                return {"report_period": "2026-06-30", "basis": "ttm", "earnings": 4e8,
                        "recurring_earnings": 0.5e8, "non_recurring_share": 0.875}
            if symbol == "000009":
                return {"report_period": "2026-06-30", "basis": "ttm", "earnings": 1.2e10,
                        "recurring_earnings": 1.15e10, "non_recurring_share": 0.04}
            return None

        self.service.recurring_lookup = lookup
        run = self.service.run(
            DiscoveryScope.parse("industry:801120"), as_of_date=AS_OF, base_pack_count=2, history=False
        )

        by_symbol = {item["symbol"]: item for item in run["candidates"]}
        self.assertTrue(by_symbol["000001"]["one_off_suspected"])
        self.assertIn("扣非", by_symbol["000001"]["counter_evidence"][0])
        self.assertFalse(by_symbol["000009"]["one_off_suspected"])
        self.assertEqual(run["candidates"][-1]["symbol"], "000001")
        self.assertNotIn("000001", run["selected_for_base_pack"])
        self.assertIn("000009", calls)
        self.assertTrue(any("逐只" in gap for gap in run["gaps"]))

    def test_scope_parsing_and_quarter_shift(self):
        scope = DiscoveryScope.parse("symbols:600519, 858", label="白酒")
        self.assertEqual(scope.symbols, ("600519", "000858"))
        with self.assertRaises(ValueError):
            DiscoveryScope.parse("index")
        self.assertEqual(shift_quarter("2026-03-31", -1), "2025-12-31")
        self.assertEqual(shift_quarter("2026-06-30", -4), "2025-06-30")

    def test_candidates_carry_the_listing_board_that_needs_its_own_permission(self):
        boards = {code: listing_board(code) for code in ("600519", "002352", "300750", "688012", "920001", "830799")}
        self.assertEqual(
            boards,
            {"600519": "主板", "002352": "主板", "300750": "创业板", "688012": "科创板",
             "920001": "北交所", "830799": "北交所"},
        )


if __name__ == "__main__":
    unittest.main()
