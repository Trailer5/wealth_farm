"""Attribution before screening. See docs/modules/5-研究产物/标的发现模块.md."""

from __future__ import annotations

from datetime import date
from typing import Any


def _text(item: dict[str, Any], key: str) -> str:
    value = item.get(key)
    if not isinstance(value, str) or not value.strip():
        raise ValueError(f"选题来源缺少非空字段 {key}")
    return value.strip()


def _origin(item: dict[str, Any]) -> str:
    origin = _text(item, "origin")
    if origin not in {"user", "rule", "agent"}:
        raise ValueError("origin 必须是 user、rule 或 agent")
    return origin


def _items(item: dict[str, Any], key: str) -> list[dict[str, Any]]:
    values = item.get(key, [])
    if not isinstance(values, list) or not all(isinstance(value, dict) for value in values):
        raise ValueError(f"{key} 应为对象列表")
    return values


def _materials(
    lead: dict[str, Any], as_of_date: str, originals: dict[str, str], dates: dict[str, str],
) -> dict[str, Any]:
    grouped: dict[str, dict[str, str]] = {"lead": {}, "review": {}}
    for item in _items(lead, "materials"):
        if set(item) != {"role", "ref", "original_ref", "available_on"}:
            raise ValueError("材料需要 role、ref、original_ref 和 available_on")
        role = _text(item, "role")
        if role not in grouped:
            raise ValueError("材料 role 必须是 lead 或 review")
        ref = _text(item, "ref")
        original = _text(item, "original_ref")
        day = _text(item, "available_on")
        if date.fromisoformat(day).isoformat() != day or day > as_of_date:
            raise ValueError("材料可见日必须是截止日及以前的 YYYY-MM-DD")
        for key in (original, ref):
            if originals.setdefault(key, original) != original:
                raise ValueError("同一材料不能指向不同原件，转载须直接引用原件")
        if dates.setdefault(ref, day) != day:
            raise ValueError("同一材料可见日不一致")
        grouped[role][ref] = day
    primary = {originals[ref] for ref in grouped["lead"]}
    reviewed = {originals[ref] for ref in grouped["review"]}
    return {
        "materials": [
            {"role": role, "ref": ref, "original_ref": originals[ref], "available_on": values[ref]}
            for role, values in grouped.items() for ref in sorted(values)
        ],
        "lead_originals": sorted(primary),
        "additional_review_originals": sorted(reviewed - primary) if primary else [],
    }


def topic_sources(
    spec: dict[str, Any] | None, *, symbols: set[str], supplied: bool, as_of_date: str, recorded_on: str,
) -> tuple[dict[str, Any], dict[str, dict[str, Any]]]:
    """Separate scope selection, named leads and rule hits; never award a ranking bonus."""
    default = "supplied" if supplied else "rule"
    sources = {symbol: {"origin": default, "autonomous": False} for symbol in symbols}
    context: dict[str, Any] = {"origin": default, "mode": "unspecified", "supplied_list": supplied}
    if spec is None:
        return context, sources
    if not isinstance(spec, dict) or set(spec) != {"mode", "origin", "ref", "leads"}:
        raise ValueError("选题输入需要 mode、origin、ref 和 leads，见 discover --help")
    mode = _text(spec, "mode")
    if mode not in {"live", "replay"}:
        raise ValueError("mode 必须是 live 或 replay")
    context.update(origin=_origin(spec), ref=_text(spec, "ref"), mode=mode)
    if mode == "live" and recorded_on != as_of_date:
        context["mode"] = "replay"
    seen = set()
    originals: dict[str, str] = {}
    dates: dict[str, str] = {}
    primary, reviewed = set(), set()
    for lead in _items(spec, "leads"):
        if set(lead) - {"symbol", "origin", "ref", "materials"}:
            raise ValueError("线索只接受 symbol、origin、ref 和 materials")
        symbol = _text(lead, "symbol").zfill(6)
        if symbol not in symbols or symbol in seen:
            raise ValueError(f"选题 {symbol} 不在本批范围内或重复登记")
        seen.add(symbol)
        origin = _origin(lead)
        evidence = _materials(lead, as_of_date, originals, dates)
        primary.update(evidence["lead_originals"])
        reviewed.update(evidence["additional_review_originals"])
        sources[symbol] = {
            "origin": origin, "ref": _text(lead, "ref"), **evidence,
            "autonomous": (origin == context["origin"] == "agent" and not supplied
                           and context["mode"] == "live" and bool(evidence["lead_originals"])),
        }
    context["lead_originals"] = sorted(primary)
    context["additional_review_originals"] = sorted(reviewed - primary)
    return context, sources