"""Cash available at a common deadline. See docs/modules/4-个人数据/组合与风险管理模块.md「同一本金复盘」."""

from __future__ import annotations

from collections import defaultdict
from datetime import date
from decimal import Decimal
from typing import Any


def _day(value: Any, field: str) -> str:
    if not isinstance(value, str) or date.fromisoformat(value).isoformat() != value:
        raise ValueError(f"{field} 需要 YYYY-MM-DD")
    return value


def _text(row: dict[str, Any], field: str) -> str:
    value = row.get(field)
    if not isinstance(value, str) or not value.strip():
        raise ValueError(f"资金复盘缺少 {field}")
    return value.strip()


def _money(value: Any, field: str, *, signed: bool = False) -> Decimal:
    if isinstance(value, bool) or not isinstance(value, (int, float, str)):
        raise ValueError(f"{field} 需要明确金额")
    try:
        amount = Decimal(str(value))
    except ArithmeticError as exc:
        raise ValueError(f"{field} 金额无效") from exc
    if not amount.is_finite() or (not signed and amount < 0):
        raise ValueError(f"{field} 金额无效")
    return amount


def _rows(value: Any, field: str) -> list[dict[str, Any]]:
    if not isinstance(value, list) or not all(isinstance(row, dict) for row in value):
        raise ValueError(f"{field} 需要对象列表")
    return value


def _path(
    path: dict[str, Any], flows: dict[str, Decimal], use_on: str, required: Decimal,
    decision_on: str, currency: str,
) -> dict[str, Any]:
    if any(key in path for key in ("flows", "use_on", "required", "decision_on", "constraints_ref")):
        raise ValueError("各路径必须共用外部资金流、决策日、用款与约束，不能单独指定")
    risk = path.get("risk", "unknown")
    if risk not in ("within", "breach", "unknown"):
        raise ValueError("risk 需要 within / breach / unknown")
    result: dict[str, Any] = {
        "ref": _text(path, "ref"), "risk": risk, "timeline": [], "lots": [],
        "available": None, "shortfall": None, "gaps": [],
    }
    if risk != "unknown":
        result["risk_ref"] = _text(path, "risk_ref")
    if risk != "within":
        result["gaps"].append("超出风险约束" if risk == "breach" else "未核实途中风险")
    events: dict[str, list[tuple[str, str, Decimal | None]]] = defaultdict(list)
    seen = set()
    for item in _rows(path.get("lots"), "lots"):
        ref = _text(item, "ref")
        if ref in seen:
            raise ValueError(f"重复资金占用：{ref}")
        seen.add(ref)
        start = _day(item.get("start"), "start")
        release = _day(item.get("available_on"), "available_on")
        amount = _money(item.get("amount"), "amount")
        if item.get("currency", currency) != currency:
            raise ValueError(f"{ref} 未换算到 {currency}")
        if not amount or not decision_on <= start < release or start > use_on:
            raise ValueError(f"{ref} 需要正数占用、用款日前起算且可用日晚于占用日")
        lot = {
            "ref": ref, "asset_id": _text(item, "asset_id"), "start": start,
            "available_on": release, "amount": str(amount),
        }
        if "action_id" in item:
            lot["action_id"] = _text(item, "action_id")
        result["lots"].append(lot)
        events[start].append(("occupy", ref, -amount))
        if release > use_on:
            result["gaps"].append(f"{ref} 用款日仍未到账，不计入可用现金")
            continue
        if item.get("proceeds") is None or item.get("exit_cost") is None:
            events[release].append(("release", ref, None))
            continue
        proceeds = _money(item["proceeds"], "proceeds")
        cost = _money(item["exit_cost"], "exit_cost")
        lot.update(proceeds=str(proceeds), exit_cost=str(cost))
        events[release].append(("release", ref, proceeds - cost))
    cash = Decimal(0)
    for day in sorted(set(flows) | set(events) | {use_on}):
        cash += flows.get(day, 0)
        row: dict[str, Any] = {"date": day, "external": str(flows.get(day, 0)), "events": [], "cash": None}
        result["timeline"].append(row)
        for kind, ref, change in sorted(events[day], key=lambda event: event[0] == "occupy"):
            if change is None:
                result["gaps"].append(f"{day} {ref} 缺回款或退出税费，不能当作零")
                return result
            cash += change
            row["events"].append({"kind": kind, "ref": ref, "change": str(change)})
        if cash < 0:
            result["gaps"].append(f"{day} 可用资金不足，缺 {-cash}，不能透支或重复占用")
            return result
        row["cash"] = str(cash)
    result["available"] = str(cash)
    result["shortfall"] = str(max(Decimal(0), required - cash))
    if cash < required:
        result["gaps"].append(f"用款日缺 {required - cash}")
    return result


def replay_capital(spec: dict[str, Any], *, as_of_date: str) -> dict[str, Any]:
    """Replay dated all-in debits and gross receipts in one currency; idle cash earns zero.

    Positive external flows and released net cash are usable before that day's debits.
    Results are scenarios, never proof of execution. Amounts are decimal strings.
    """
    use_on = _day(spec.get("use_on"), "use_on")
    if use_on > _day(as_of_date, "as_of_date"):
        raise ValueError("用款日尚未到达复盘截止日")
    decision_on = _day(spec.get("decision_on"), "decision_on")
    if decision_on > use_on or decision_on == date.min.isoformat():
        raise ValueError("决策日期无效或晚于用款日")
    currency = _text(spec, "currency")
    required = _money(spec.get("required"), "required")
    flows: defaultdict[str, Decimal] = defaultdict(Decimal)
    receipts = {}
    for flow in _rows(spec.get("flows"), "flows"):
        ref = _text(flow, "ref")
        if ref in receipts:
            raise ValueError(f"重复外部资金流水：{ref}")
        day = _day(flow.get("date"), "date")
        if day > use_on or flow.get("currency", currency) != currency:
            raise ValueError("资金流须在用款日内且统一币种")
        amount = _money(flow.get("amount"), "amount", signed=True)
        receipts[ref] = {"ref": ref, "date": day, "amount": str(amount)}
        flows[day] += amount
    if not flows or flows[min(flows)] <= 0:
        raise ValueError("需要首笔正数到账")
    paths = {}
    for name in ("original", "simple", "research"):
        path = spec.get(name)
        if name == "original" and path is None:
            continue
        if not isinstance(path, dict) or path.get("currency", currency) != currency:
            raise ValueError(f"{name} 需要同币种路径")
        paths[name] = _path(path, flows, use_on, required, decision_on, currency)
    differences = {}
    cash_only = []
    for name in ("original", "simple"):
        base = paths.get(name, {}).get("available")
        active = paths["research"]["available"]
        differences[name] = None if base is None or active is None else str(Decimal(active) - Decimal(base))
        if differences[name] is not None and (paths[name]["gaps"] or paths["research"]["gaps"]):
            cash_only.append(name)
    return {
        "currency": currency, "start": min(flows), "decision_on": decision_on, "use_on": use_on, "required": str(required),
        "flows": sorted(receipts.values(), key=lambda item: item["date"]), "constraints_ref": _text(spec, "constraints_ref"),
        "paths": paths, "available_difference": differences, "cash_only": cash_only,
    }