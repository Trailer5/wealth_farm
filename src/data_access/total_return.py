"""Total-return price levels from exchange reference closes and fund NAV."""

from __future__ import annotations

import json
import math
from typing import Any, Iterable

PRICE_BASIS_TOTAL_RETURN = "total_return"
PRICE_BASIS_PRICE = "price"
# Published growth rates have 0.01% precision; larger disagreement marks a distribution or split.
_NAV_GROWTH_TOLERANCE = 0.0005


def reference_evidence(row: dict[str, Any]) -> dict[str, Any]:
    """Return the provider's actual interval, never infer a derived base date from merged rows."""
    raw = row.get("raw_json") or row.get("raw")
    if isinstance(raw, str):
        try:
            raw = json.loads(raw)
        except ValueError:
            raw = None
    evidence = raw.get("return_reference") if isinstance(raw, dict) else None
    if isinstance(evidence, dict):
        return evidence
    source = str(row.get("source", ""))
    if source.endswith(":split_adjusted"):
        return {"basis": "split_adjusted_price"}
    if source.endswith((":qfq_preclose", ":hfq_factor_preclose", ":xdxr_preclose", ":hfq_implied_preclose")):
        return {"basis": "unverified"}
    return {"basis": "exchange_preclose" if _positive(row.get("preclose")) else "price"}


def reference_group(evidence: dict[str, Any]) -> tuple[str, str | None] | None:
    """Compare methods only when rights and reference dates match."""
    basis = evidence.get("basis")
    if basis == "exchange_preclose":
        return PRICE_BASIS_TOTAL_RETURN, None
    day = evidence.get("date")
    if not day or not _positive(evidence.get("close")):
        return None
    if basis in ("qfq_factor", "hfq_factor", "xdxr"):
        return PRICE_BASIS_TOTAL_RETURN, day
    if basis in ("price", "split_adjusted_price"):
        return PRICE_BASIS_PRICE, day
    return None


def _return_link(previous: dict[str, Any], row: dict[str, Any]) -> dict[str, Any]:
    evidence = reference_evidence(row)
    base = evidence.get("date")
    basis = evidence.get("basis")
    reference = _positive(row.get("preclose"))
    sources = row.get("return_sources", {})
    conflict = row.get("return_conflict")
    group = reference_group(evidence)
    comparable = group is not None and sum(
        reference_group(item["reference"]) == group and _positive(item.get("preclose")) is not None
        for item in sources.values()
    ) > 1
    disputed = conflict and row.get("source") in conflict.get("disputed_sources", [])
    link = {
        "from_date": previous["trade_date"], "to_date": row["trade_date"],
        "from_source": previous.get("source"), "source": row.get("source"),
        "reference_date": base, "reference_close": evidence.get("close"), "basis": basis,
        "comparison": ("conflict" if disputed else "consistent") if comparable else (
            "incomparable" if len(sources) > 1 else "not_compared"),
        "status": PRICE_BASIS_TOTAL_RETURN, "used_preclose": reference,
    }
    if disputed:
        link.update(status="unavailable", reason="同口径来源的收益冲突")
    elif base is not None and base != previous["trade_date"]:
        link.update(status="unavailable", reason="前收基准日与上一条行情不一致")
    elif evidence.get("close") is not None and _positive(evidence["close"]) != float(previous["close"]):
        link.update(status="unavailable", reason="前收原价与上一条行情单位或数值不一致")
    elif basis == "hfq_approximate":
        link.update(status="unavailable", reason="加法复权仅近似现金分派，需核对除权参考价")
    elif basis == "unverified" or (group is None and reference is not None):
        link.update(status="unavailable", reason="缺少推算前收的原始基准日，请刷新来源")
    elif not base and previous.get("source") != row.get("source"):
        link.update(status="unavailable", reason="换源时缺少可核对的前收基准日")
    elif reference is None or basis in ("price", "split_adjusted_price"):
        link.update(status=PRICE_BASIS_PRICE, reason="仅有价格，缺少分派或复权依据")
    if link["status"] == "unavailable":
        link["used_preclose"] = None
    return link


def _bridge_missing_prices(rows: list[dict[str, Any]], index: int, start: int) -> None:
    """Use a continuous backup only inside a matching, unchanged primary factor interval."""
    end = rows[index]
    evidence = reference_evidence(end)
    if (start >= index - 1 or evidence.get("basis") != "qfq_factor" or evidence.get("factor_changed") is not False
            or rows[start].get("source") != end.get("source")
            or _positive(evidence.get("close")) != _positive(rows[start]["close"])
            or _positive(end.get("preclose")) != _positive(rows[start]["close"])):
        return
    backup = rows[index - 1].get("source")
    anchor = rows[start].get("return_sources", {}).get(backup)
    if not anchor or _positive(anchor["close"]) != _positive(rows[start]["close"]):
        return
    for offset in range(start + 1, index + 1):
        row = rows[offset]
        item = row.get("return_sources", {}).get(backup)
        if (not item or row.get("return_conflict", {}).get("disputed_sources")
            or item["reference"].get("basis") != "split_adjusted_price"
                or item["reference"].get("date") != rows[offset - 1]["trade_date"]
            or _positive(item["reference"].get("close")) != _positive(rows[offset - 1]["close"])
                or _positive(item["preclose"]) != _positive(rows[offset - 1]["close"])
                or _positive(item["close"]) != _positive(row["close"])
                or (offset < index and row.get("source") != backup)):
            return
    for offset in range(start + 1, index + 1):
        link = rows[offset]["return_link"]
        link.pop("reason", None)
        link.update(status=PRICE_BASIS_TOTAL_RETURN, used_preclose=float(rows[offset - 1]["close"]),
                    bridge_source=backup, verified_on=end["trade_date"], factor_source=end["source"])


def forward_adjusted_bars(
    records: Iterable[dict[str, Any]],
) -> list[dict[str, Any]]:
    """Scale OHLC so close-to-close ratios equal daily total returns.

    A row's price_basis describes the incoming interval. Only verified links
    support total returns. An unavailable link starts another independent segment.
    """

    rows = sorted(
        (
            dict(record)
            for record in records
            if _positive(record.get("close")) is not None
        ),
        key=lambda item: str(item.get("trade_date") or ""),
    )
    if not rows:
        return []
    indexes = {row["trade_date"]: index for index, row in enumerate(rows)}
    for index in range(1, len(rows)):
        row = rows[index]
        link = row["return_link"] = _return_link(rows[index - 1], row)
        if link["status"] == "unavailable" and link["reference_date"] in indexes:
            _bridge_missing_prices(rows, index, indexes[link["reference_date"]])
    factor = 1.0
    output: list[dict[str, Any]] = []
    for index in range(len(rows) - 1, -1, -1):
        row = rows[index]
        close = float(row["close"])
        if index > 0:
            previous_close = float(rows[index - 1]["close"])
            link = row["return_link"]
            reference = link["used_preclose"]
            row["price_basis"] = link["status"]
            row["return_reference"] = ("verified_bridge" if "bridge_source" in link else
                                       link["basis"] if reference else "unavailable" if link["status"] == "unavailable"
                                       else "previous_close")
        else:
            reference = None
            row["return_reference"] = "window_start"
            row["price_basis"] = PRICE_BASIS_PRICE
        row["unadjusted_close"] = close
        row["adjustment_factor"] = factor
        for key in ("open", "high", "low", "close"):
            value = row.get(key)
            if value is not None:
                row[key] = float(value) * factor
        output.append(row)
        if reference is not None:
            factor *= reference / previous_close
        elif row["price_basis"] == "unavailable":
            factor = 1.0
    output.reverse()
    return output


def adjusted_nav_levels(
    records: Iterable[dict[str, Any]],
    *,
    date_key: str = "nav_date",
) -> dict[str, float]:
    """Date to NAV level with distributions reinvested, anchored at the latest unit NAV.

    Day-to-day ratios use unit NAV unless the published daily growth rate
    disagrees, which happens on distribution and split days.
    """

    by_date: dict[str, tuple[float, float | None]] = {}
    for record in records:
        if record.get("estimated"):
            continue
        day = str(record.get(date_key) or "")[:10]
        unit_nav = _positive(record.get("unit_nav"))
        if not day or unit_nav is None or day in by_date:
            continue
        growth = record.get("daily_growth_rate")
        try:
            growth_ratio = (
                1.0 + float(growth) / 100.0 if growth not in (None, "") else None
            )
        except (TypeError, ValueError):
            growth_ratio = None
        by_date[day] = (unit_nav, growth_ratio)
    days = sorted(by_date)
    if not days:
        return {}
    ratios = [1.0]
    for previous, current in zip(days, days[1:]):
        nav_ratio = by_date[current][0] / by_date[previous][0]
        growth_ratio = by_date[current][1]
        if (
            growth_ratio is not None
            and growth_ratio > 0
            and abs(nav_ratio - growth_ratio) > _NAV_GROWTH_TOLERANCE
        ):
            ratios.append(growth_ratio)
        else:
            ratios.append(nav_ratio)
    level = by_date[days[-1]][0]
    levels = {days[-1]: level}
    for index in range(len(days) - 1, 0, -1):
        level /= ratios[index]
        levels[days[index - 1]] = level
    return levels


def _positive(value: object) -> float | None:
    try:
        number = float(value)  # type: ignore[arg-type]
    except (TypeError, ValueError):
        return None
    return number if math.isfinite(number) and number > 0 else None
