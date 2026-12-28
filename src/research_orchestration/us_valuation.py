"""US stock valuation: reverse DCF and value at given growth from SEC XBRL facts and USD prices.

The A-share model reads statements from the local financial store; US companies file XBRL with the
SEC instead, so this service reads companyfacts, rebuilds trailing-twelve-month figures and applies
the same DCF arithmetic (src/fundamental_analysis/valuation_models.py). The discount rate is the
10-year Treasury yield plus an equity risk premium. Design notes:
docs/modules/3-分析工具/估值与财务分析模块.md「美股估值」.
"""

from __future__ import annotations

from datetime import date, timedelta
from typing import Any, Callable

from src.fundamental_analysis.us_facts import summarize
from src.fundamental_analysis.valuation_models import implied_growth, present_value

DEFAULT_ERP = 0.05
DEFAULT_TERMINAL_GROWTH = 0.025
EXPLICIT_YEARS = 10
GROWTH_GRID = (0.05, 0.10, 0.15, 0.20, 0.25, 0.30)
NOT_A_TARGET = "价值表说明“在给定增速下值多少”，不是目标价；反向 DCF 说明价格隐含的增速，不说明市场错了"

Fetch = Callable[[str, dict[str, Any]], Any]


class USValuationService:
    def __init__(self, *, fetch: Fetch, price_history: Any) -> None:
        self.fetch = fetch
        self.price_history = price_history

    def run(
        self,
        symbol: str,
        as_of_date: str,
        *,
        risk_free: float | None = None,
        equity_risk_premium: float | None = None,
        terminal_growth: float | None = None,
        allow_remote: bool = True,
        period_end: str | None = None,
    ) -> dict[str, Any]:
        """Value the specified fiscal endpoint (default: latest visible report) at the as-of quote."""
        if not allow_remote:
            raise ValueError("美股估值需要 SEC 财报，离线模式未接入本地财报")
        asset = self.price_history.resolve(symbol, market="us")
        start = (date.fromisoformat(as_of_date) - timedelta(days=20)).isoformat()
        prices = self.price_history.history(asset, start_date=start, end_date=as_of_date, allow_remote=allow_remote)
        if not prices.get("last"):
            raise ValueError(f"{symbol} 在 {as_of_date} 前没有价格")
        facts = self.fetch("sec_company_facts", {"ticker": asset.standard_symbol})
        rate = (
            {"percent": risk_free * 100, "date": as_of_date, "source": "用户指定"}
            if risk_free is not None
            else self.fetch("us_treasury_10y", {"as_of_date": as_of_date})
        )
        return value_us_company(
            facts,
            price=float(prices["last"]["close"]),
            price_date=prices["last"]["date"],
            as_of_date=as_of_date,
            period_end=period_end,
            risk_free=rate,
            equity_risk_premium=DEFAULT_ERP if equity_risk_premium is None else equity_risk_premium,
            terminal_growth=DEFAULT_TERMINAL_GROWTH if terminal_growth is None else terminal_growth,
        ) | {"symbol": asset.standard_symbol, "name": asset.display_name}


def value_us_company(
    facts: dict[str, Any],
    *,
    price: float,
    price_date: str,
    as_of_date: str,
    risk_free: dict[str, Any],
    equity_risk_premium: float,
    terminal_growth: float,
    period_end: str | None = None,
) -> dict[str, Any]:
    """Only matching-period inputs may contribute to a valuation basis."""
    summary = summarize(facts["facts"], as_of_date, period_end=period_end)
    period_end = summary["requested_period_end"]
    gaps: list[str] = []
    next_actions: list[str] = []
    period_label = period_end or "未识别报告期"
    shares = (summary["shares"] or {}).get("value")
    if not shares:
        raise ValueError("SEC 申报里没有流通股数（dei:EntityCommonStockSharesOutstanding）")
    discount = risk_free["percent"] / 100 + equity_risk_premium
    market_cap = price * shares
    flows = summary["ttm"]
    balances = {name: item if item and item["period_status"] == "current" else None
                for name, item in summary["balances"].items()}

    def current_flow(name: str, label: str, affected: str) -> float | None:
        item = flows[name]
        if item and item["period_status"] == "current":
            return item["value"]
        actual = f"仅有 {item['period_end']} 旧期参考" if item else "未取到可计算值"
        gaps.append(f"{period_label} {label}：{actual}，无法按本期{affected}估值")
        next_actions.append(f"核对 {period_label} 的 10-K/10-Q 原表及{label}累计数、上年同期数后重算。")
        return None

    missing = [name for name in ("cash", "short_investments") if balances[name] is None]

    def subtotal(first: str, second: str) -> float | None:
        left, right = balances[first], balances[second]
        if left is None or right is None:
            return None
        return left["value"] + right["value"]

    cash = subtotal("cash", "short_investments")
    debt = (balances["debt"] or {}).get("value")
    parts = subtotal("debt_noncurrent", "debt_current")
    if parts is not None:
        if debt is not None and debt != parts:
            gaps.append(f"{period_label} 债务总额与分项合计冲突，无法确定净债务和企业价值")
            debt = None
        else:
            debt = parts
    elif debt is None:
        missing.append("同一期债务总额或完整分项")
    net_debt = enterprise_value = None
    if missing:
        gaps.append(f"{period_label} 资产负债表缺少 {', '.join(missing)}，无法确定净债务和企业价值")
    elif debt is not None and cash is not None:
        net_debt = debt - cash
        enterprise_value = market_cap + net_debt
    if enterprise_value is None:
        next_actions.append(f"核对 {period_label} 资产负债表的现金、短期投资和债务；旧期余额不能填补。")
    operating = current_flow("operating_cash_flow", "经营现金流", "自由现金流")
    capex = current_flow("capex", "资本开支（购建支出）", "自由现金流")
    fcf = operating - capex if operating is not None and capex is not None else None
    earnings = current_flow("net_income", "净利润", "净利润")
    bases = []
    for name, label, base, target, debt_adjust in (
        ("net_income", "GAAP 归母净利润（TTM）", earnings, market_cap, 0.0),
        ("free_cash_flow", "自由现金流（TTM，经营现金流 − 资本开支）", fcf, enterprise_value, net_debt),
    ):
        if target is None or debt_adjust is None or base is None:
            continue
        if base <= 0:
            gaps.append(f"{label}不为正：该口径的反向 DCF 不适用")
            continue
        growth = implied_growth(target, base, discount_rate=discount, terminal_growth=terminal_growth, years=EXPLICIT_YEARS)
        value_by_growth = {
            f"{rate:.0%}": round(
                (present_value(base, rate, discount_rate=discount, terminal_growth=terminal_growth, years=EXPLICIT_YEARS) - debt_adjust)
                / shares,
                2,
            )
            for rate in GROWTH_GRID
        }
        bases.append(
            {
                "basis": name,
                "period_end": period_end,
                "label": label,
                "base_value": round(base, 0),
                "multiple": round(target / base, 2),
                "implied_growth": None if growth is None else round(growth, 4),
                "value_per_share_by_growth": value_by_growth,
            }
        )
    history = {
        name: [{"fiscal_year_end": row["fiscal_year_end"], "value": round(row["value"], 0)} for row in rows[-6:]]
        for name, rows in summary["annual"].items()
    }
    cagr = {}
    for name, rows in summary["annual"].items():
        if not rows:
            continue
        end = date.fromisoformat(rows[-1]["fiscal_year_end"])
        prior = [row for row in rows if 156 * 7 <= (end - date.fromisoformat(row["fiscal_year_end"])).days <= 157 * 7]
        if len(rows) > 1 and rows[-2]["fiscal_year_end"] == rows[-1]["fiscal_year_end"]:
            gaps.append(f"{name} {end} 财年末数值冲突，停用该口径的 TTM 和三年增速")
        elif len(prior) > 1:
            gaps.append(f"{name} 三年前财年端点冲突，无法计算三年增速")
        elif prior and prior[0]["value"] > 0 and rows[-1]["value"] > 0:
            cagr[f"{name}_3y"] = round((rows[-1]["value"] / prior[0]["value"]) ** (1 / 3) - 1, 4)
    gaps.append("GAAP 口径含一次性项目（如税收利益、收购摊销），项目没有接入非 GAAP 与一致预期")
    return {
        "as_of_date": as_of_date,
        "requested_period_end": period_end,
        "company": facts.get("company"),
        "currency": "USD",
        "market": {
            "price": price,
            "price_date": price_date,
            "shares": shares,
            "shares_as_of": summary["shares"]["period_end"],
            "market_cap": round(market_cap, 0),
            "cash_and_short_investments": None if cash is None else round(cash, 0),
            "debt": None if debt is None else round(debt, 0),
            "enterprise_value": None if enterprise_value is None else round(enterprise_value, 0),
        },
        "ttm": {name: None if item is None else {**item, "value": round(item["value"], 0)}
            for name, item in flows.items()},
        "balances": summary["balances"],
        "assumptions": {
            "risk_free_10y": round(risk_free["percent"] / 100, 6),
            "risk_free_date": risk_free.get("date"),
            "risk_free_source": risk_free.get("source"),
            "equity_risk_premium": equity_risk_premium,
            "discount_rate": round(discount, 6),
            "terminal_growth": terminal_growth,
            "explicit_years": EXPLICIT_YEARS,
        },
        "bases": bases,
        "history": history,
        "historical_cagr": cagr,
        "gaps": gaps,
        "next_actions": next_actions,
        "notes": [NOT_A_TARGET, "TTM = 上一财年 + 本年迄今 − 上年同期迄今，只用截止日前已申报的数据"],
    }
