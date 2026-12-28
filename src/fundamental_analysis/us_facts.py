"""Trailing-twelve-month values and annual history from SEC XBRL company facts (pure functions).

Each fact in companyfacts carries start/end dates (durations) or an end date (instants), the form and
the filed date. Values are taken only from filings made on or before the as-of date. Trailing twelve
months are rebuilt as last fiscal year + current year-to-date − prior-year year-to-date, because 10-Qs
report year-to-date (and three-month) figures but no fourth quarter. Design notes:
docs/modules/3-分析工具/估值与财务分析模块.md「美股估值」.
"""

from __future__ import annotations

from datetime import date
from typing import Any

# First concept present wins; companies tag revenue differently across years.
CONCEPTS = {
    "revenue": ("RevenueFromContractWithCustomerExcludingAssessedTax", "Revenues", "SalesRevenueNet"),
    "net_income": ("NetIncomeLoss",),
    "operating_cash_flow": ("NetCashProvidedByUsedInOperatingActivities",),
    "capex": ("PaymentsToAcquirePropertyPlantAndEquipment",),
    "eps_diluted": ("EarningsPerShareDiluted",),
}
INSTANTS = {
    "cash": ("CashAndCashEquivalentsAtCarryingValue",),
    "short_investments": ("ShortTermInvestments", "AvailableForSaleSecuritiesDebtSecuritiesCurrent"),
    "debt": ("LongTermDebt",),
    "debt_noncurrent": ("LongTermDebtNoncurrent",),
    "debt_current": ("LongTermDebtCurrent", "DebtCurrent"),
}
SHARES = ("EntityCommonStockSharesOutstanding",)
REPORT_FORMS = ("10-K", "10-Q", "10-K/A", "10-Q/A")
STATEMENT_ANCHORS = {"Assets", "Liabilities", "StockholdersEquity"}.union(*INSTANTS.values())


def _days(start: str, end: str) -> int:
    return (date.fromisoformat(end) - date.fromisoformat(start)).days


def _visible(row: dict[str, Any], as_of_date: str) -> bool:
    return (row.get("form") in REPORT_FORMS and bool(row.get("end"))
            and row["end"] <= row.get("filed", "9999") <= as_of_date)


def _latest_statement_end(facts: dict[str, Any], as_of_date: str) -> str | None:
    """Ignore cover-page shares and incidental post-period events in the filing."""
    return max((
        row["end"]
        for name, concept in facts.get("us-gaap", {}).items()
        for rows in (concept.get("units") or {}).values()
        for row in rows
        if _visible(row, as_of_date) and (name in STATEMENT_ANCHORS or (
            row.get("start") and 80 <= _days(row["start"], row["end"]) <= 380
        ))
    ), default=None)


def _entries(facts: dict[str, Any], taxonomy: str, names: tuple[str, ...], as_of_date: str) -> list[dict[str, Any]]:
    for name in names:
        concept = facts.get(taxonomy, {}).get(name)
        if not concept:
            continue
        units = concept.get("units") or {}
        rows = next(iter(units.values()), [])
        rows = [row for row in rows if _visible(row, as_of_date)]
        if rows:
            return rows
    return []


def _durations(rows: list[dict[str, Any]]) -> dict[tuple[str, str], float]:
    """Latest filed value per (start, end)."""

    latest: dict[tuple[str, str], tuple[str, float]] = {}
    for row in rows:
        if "start" not in row:
            continue
        key = (row["start"], row["end"])
        if key not in latest or row["filed"] >= latest[key][0]:
            latest[key] = (row["filed"], float(row["val"]))
    return {key: value for key, (_, value) in latest.items()}


def _annual_values(durations: dict[tuple[str, str], float]) -> list[tuple[str, float]]:
    return sorted({(end, value) for (start, end), value in durations.items() if 350 <= _days(start, end) <= 380})


def ttm(facts: dict[str, Any], names: tuple[str, ...], as_of_date: str) -> dict[str, Any] | None:
    durations = _durations(_entries(facts, "us-gaap", names, as_of_date))
    years = _annual_values(durations)
    if not years or (len(years) > 1 and years[-2][0] == years[-1][0]):
        return None
    end, value = years[-1]
    ytd = [key for key in durations if _days(end, key[0]) == 1 and 80 <= _days(*key) <= 290]
    if not ytd:
        return {"value": value, "period_end": end, "basis": "fiscal_year"}
    current = max(ytd, key=lambda key: (key[1], _days(*key)))
    span = _days(*current)
    prior = [
        key for key in durations
        if (key[0], end) in durations and 350 <= _days(key[0], end) <= 380
        and abs(_days(*key) - span) <= 7 and abs(_days(key[1], current[1]) - 365) <= 10 and key[1] <= end
    ]
    if not prior:
        return {"value": value, "period_end": end, "basis": "fiscal_year"}
    value = value + durations[current] - durations[max(prior, key=lambda key: key[1])]
    return {"value": value, "period_end": current[1], "basis": "ttm"}


def annual(facts: dict[str, Any], names: tuple[str, ...], as_of_date: str) -> list[dict[str, Any]]:
    durations = _durations(_entries(facts, "us-gaap", names, as_of_date))
    return [{"fiscal_year_end": end, "value": value} for end, value in _annual_values(durations)]


def instant(facts: dict[str, Any], taxonomy: str, names: tuple[str, ...], as_of_date: str) -> dict[str, Any] | None:
    rows = [row for row in _entries(facts, taxonomy, names, as_of_date) if "start" not in row]
    if not rows:
        return None
    row = max(rows, key=lambda item: (item["end"], item["filed"]))
    return {"value": float(row["val"]), "period_end": row["end"]}


def shares_outstanding(facts: dict[str, Any], as_of_date: str) -> dict[str, Any] | None:
    for name in SHARES:
        concept = facts.get("dei", {}).get(name)
        if not concept:
            continue
        rows = [row for row in next(iter((concept.get("units") or {}).values()), []) if str(row.get("filed", "9999")) <= as_of_date]
        if rows:
            row = max(rows, key=lambda item: (item["end"], item["filed"]))
            return {"value": float(row["val"]), "period_end": row["end"]}
    return None


def summarize(facts: dict[str, Any], as_of_date: str, *, period_end: str | None = None) -> dict[str, Any]:
    """Anchor on visible statement dates before selecting any computable TTM or balance.

    Cover-page share counts have independent observation dates. A prior-period
    value is retained for inspection, never as a substitute for the requested period.
    """

    if period_end is None:
        period_end = _latest_statement_end(facts, as_of_date)
    else:
        if date.fromisoformat(period_end).isoformat() != period_end or period_end > as_of_date:
            raise ValueError("报告期末须为不晚于研究截止日的 YYYY-MM-DD")
        selected = {}
        for name in set().union(*CONCEPTS.values(), *INSTANTS.values()):
            units = facts.get("us-gaap", {}).get(name, {}).get("units") or {}
            selected[name] = {"units": {
                unit: [row for row in rows if row.get("end", "9999") <= period_end]
                for unit, rows in units.items()
            }}
        facts = {**facts, "us-gaap": selected}
    flows = {name: ttm(facts, names, as_of_date) for name, names in CONCEPTS.items() if name != "eps_diluted"}
    balances = {name: instant(facts, "us-gaap", names, as_of_date) for name, names in INSTANTS.items()}
    for item in (*flows.values(), *balances.values()):
        if item is not None:
            item["period_status"] = "current" if item["period_end"] == period_end else "prior_reference"
    history = {name: annual(facts, CONCEPTS[name], as_of_date) for name in ("revenue", "net_income")}
    return {"requested_period_end": period_end, "ttm": flows, "balances": balances,
            "shares": shares_outstanding(facts, as_of_date), "annual": history}
