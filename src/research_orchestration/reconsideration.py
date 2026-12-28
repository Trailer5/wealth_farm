"""Personal reconsideration of previously declined opportunities.

Design: docs/modules/6-编排/问题路由模块.md, 手动例行命令.
"""

from __future__ import annotations

import hashlib
import json
import shlex
from collections import defaultdict
from datetime import date, datetime, timezone
from decimal import Decimal, InvalidOperation
from typing import Any

from src.research_contracts import AssessmentDimension, Confidence, InvestmentThesis, StateAssessment, SubjectType, View
from src.research_ledger import LedgerEntry, LedgerEntryType, LedgerScope, ResearchLedgerService

_FOLLOW_UP = {
    "valuation": "按最新报价、股本和剩余期限重算价格要求，复核原盈利假设。",
    "operations": "核对最先恶化的经营指标及买方原件，查恢复能否持续并传到每股所得。",
    "funding": "先向用户复核这笔钱的用途、期限、在途占用和剩余风险预算。",
}
_MATCH = ("reason", "metric", "unit")
_FIELDS = {
    "watch": (*_MATCH, "entry_id", "disposition", "veto", "comparison", "threshold", "baseline"),
    "observe": (*_MATCH, "asset_id", "value"),
    "review": ("watch_id", "observation_id", "conclusion"),
    "close": ("watch_id", "conclusion"),
}
_SOURCE = "reconsider:"


def _decimal(value: str) -> Decimal:
    try:
        number = Decimal(value)
    except InvalidOperation as exc:
        raise ValueError("复查数值须为有限小数") from exc
    if not number.is_finite():
        raise ValueError("复查数值须为有限小数")
    return number


def _met(condition: dict[str, str], value: str) -> bool:
    threshold = _decimal(condition["threshold"])
    if condition["comparison"] == "at_most":
        return _decimal(value) <= threshold
    if condition["comparison"] == "at_least":
        return _decimal(value) >= threshold
    raise ValueError("comparison 必须是 at_most 或 at_least")


def _values(entry: LedgerEntry) -> dict[str, str]:
    return {item["name"]: item["value"] for item in entry.payload["dimensions"]}


def _ref(entry: LedgerEntry) -> str:
    return entry.payload["dimensions"][0]["evidence_refs"][0]


def _key(asset_id: str, values: dict[str, str]) -> tuple[str, ...]:
    return (asset_id, *(values[name] for name in _MATCH))


def _original(entry: LedgerEntry) -> tuple[str, tuple[str, ...]]:
    artifact = entry.artifact
    if isinstance(artifact, View) and artifact.subject_type is SubjectType.ASSET:
        return artifact.proposition, (*artifact.support_refs, *artifact.counter_refs)
    if isinstance(artifact, InvestmentThesis):
        return artifact.summary, artifact.source_refs
    raise ValueError("需绑定原资产观点或论点版本")


class ReconsiderationService:
    """Append private research notes, never a new prediction, position or plan."""

    def __init__(self, ledger: ResearchLedgerService) -> None:
        self.ledger = ledger

    def record(self, user_id: str, spec: dict[str, str]) -> dict[str, str]:
        """Record one watch, observation, review receipt or explicit stop. See reconsider --help."""
        if not isinstance(spec, dict) or not all(isinstance(value, str) and value.strip() for value in spec.values()):
            raise ValueError("复查输入应为非空字符串字段的对象，数值用十进制字符串")
        values = {name: value.strip() for name, value in spec.items()}
        action = values.pop("action", "")
        day = values.pop("as_of_date", "")
        ref = values.pop("evidence_ref", "")
        if not ref or action not in _FIELDS or set(values) != set(_FIELDS[action]):
            raise ValueError("缺少原件引用或复查字段不符，见 reconsider --help")
        today = self.ledger.clock().astimezone(timezone.utc).date()
        if date.fromisoformat(day).isoformat() != day or date.fromisoformat(day) > today:
            raise ValueError("复查日期必须是已知日期 YYYY-MM-DD")
        if action in {"watch", "observe"} and values["reason"] not in _FOLLOW_UP:
            raise ValueError("reason 必须是 valuation、operations 或 funding")
        if action == "watch":
            original = self.ledger.get_entry(values["entry_id"], user_id=user_id)
            _original(original)
            if day < original.as_of_date or values["disposition"] not in {"not_bought", "sold", "paused"}:
                raise ValueError("否决不能早于原判断，须明确未买、已卖或暂停")
            if _met(values, values["baseline"]):
                raise ValueError("原值已满足重开条件，不能登记为等待恢复")
            asset_id = original.subject_id
            identity = (original.entry_id, values["reason"], values["metric"])
            label = values["veto"]
        elif action == "observe":
            _decimal(values["value"])
            asset_id = values["asset_id"]
            identity = (asset_id, values["reason"], values["metric"], ref)
            label = f"{values['metric']}：{values['value']} {values['unit']}"
        else:
            watch = self.ledger.get_entry(values["watch_id"], user_id=user_id)
            if watch.user_id != user_id or watch.source_ref != _SOURCE + "watch" or day < watch.as_of_date:
                raise ValueError("复核需引用本人的既有否决条件")
            asset_id = watch.subject_id
            identity = (watch.entry_id, values.get("observation_id"))
            label = values["conclusion"]
            if action == "review":
                state = self.inspect(user_id, day)
                if not any(row["watch_id"] == watch.entry_id and row.get("observation_id") == values["observation_id"]
                           and row["status"] in {"reassess", "reviewed"}
                           for row in (*state["pending"], *state["waiting"])):
                    raise ValueError("复核需引用当日巡检中该条件对应的待重估观测")
        digest = hashlib.sha256(json.dumps([user_id, action, identity]).encode()).hexdigest()
        note = StateAssessment(
            assessment_id=_SOURCE + digest, subject_type=SubjectType.ASSET, subject_id=asset_id,
            as_of_date=day, label=label, confidence=Confidence.LOW, change_signals=(action,),
            dimensions=tuple(AssessmentDimension(name, value, (ref,)) for name, value in sorted(values.items())),
        )
        stored, = self.ledger.record((note,), scope=LedgerScope.PERSONAL, user_id=user_id, source_ref=_SOURCE + action)
        return {"action": action, "entry_id": stored.entry_id, "recorded_at": stored.recorded_at}

    def inspect(self, user_id: str, as_of_date: str) -> dict[str, Any]:
        """Rebuild the day's open questions, including expired but not superseded versions."""
        if date.fromisoformat(as_of_date).isoformat() != as_of_date:
            raise ValueError("as_of_date must be YYYY-MM-DD")
        cutoff = f"{as_of_date}T23:59:59.999999Z"
        notes = self.ledger.list_entries(user_id=user_id, entry_type=LedgerEntryType.ASSESSMENT, known_at=cutoff)
        watches = []
        observations = defaultdict(list)
        reviewed = {}
        closed = {}
        for entry in notes:
            if entry.user_id != user_id or entry.as_of_date > as_of_date or not entry.source_ref.startswith(_SOURCE):
                continue
            fields = _values(entry)
            if entry.source_ref == _SOURCE + "watch":
                watches.append(entry)
            elif entry.source_ref == _SOURCE + "observe":
                observations[_key(entry.subject_id, fields)].append(entry)
            elif entry.source_ref == _SOURCE + "review":
                reviewed[fields["watch_id"], fields["observation_id"]] = fields["conclusion"]
            elif entry.source_ref == _SOURCE + "close":
                closed[fields["watch_id"]] = fields["conclusion"]
        originals = {}
        if watches:
            for kind in (LedgerEntryType.VIEW, LedgerEntryType.THESIS):
                for entry in self.ledger.list_entries(user_id=user_id, entry_type=kind, known_at=cutoff):
                    if entry.as_of_date <= as_of_date:
                        originals[entry.entry_id] = entry
        revisions = {entry.supersedes_entry_id: entry.entry_id for entry in originals.values() if entry.supersedes_entry_id}
        result = {key: [] for key in ("pending", "waiting", "closed", "gaps", "next_actions")}
        for watch in watches:
            condition = _values(watch)
            original = originals.get(condition["entry_id"])
            if not original:
                result["gaps"].append(f"{watch.entry_id}：原判断不可见")
                continue
            text, refs = _original(original)
            row = dict(condition)
            row.update(
                watch_id=watch.entry_id, asset_id=original.subject_id,
                original=text, original_refs=refs, source_ref=original.source_ref,
                original_as_of=original.as_of_date, watch_recorded_at=watch.recorded_at,
                expires_on=original.effective_until, expired=original.effective_until < as_of_date,
                watched_on=watch.as_of_date, baseline_ref=_ref(watch),
            )
            if watch.entry_id in closed or original.entry_id in revisions:
                result["closed"].append({**row, "conclusion": closed.get(watch.entry_id),
                                         "replaced_by": revisions.get(original.entry_id)})
                continue
            candidates = [item for item in observations[_key(original.subject_id, condition)]
                          if item.as_of_date > watch.as_of_date
                          and datetime.fromisoformat(item.recorded_at) >= datetime.fromisoformat(watch.recorded_at)
                          and _ref(item) not in (*refs, row["baseline_ref"])]
            if not candidates:
                result["waiting"].append({**row, "status": "no_new_evidence"})
                continue
            latest = max(item.as_of_date for item in candidates)
            current = [item for item in candidates if item.as_of_date == latest]
            if len({_decimal(_values(item)["value"]) for item in current}) > 1:
                result["gaps"].append(f"{watch.entry_id}：{latest} 同口径观测冲突，须核对原件")
                result["waiting"].append({**row, "status": "conflict", "observation_ids": [item.entry_id for item in current]})
                continue
            observation = min(current, key=lambda item: (
                (watch.entry_id, item.entry_id) not in reviewed, datetime.fromisoformat(item.recorded_at), item.entry_id,
            ))
            row.update(observation_id=observation.entry_id, observed_on=latest, value=_values(observation)["value"],
                       evidence_ref=_ref(observation), recorded_at=observation.recorded_at)
            conclusion = reviewed.get((watch.entry_id, observation.entry_id))
            if conclusion or not _met(condition, row["value"]):
                result["waiting"].append({**row, "status": "reviewed" if conclusion else "not_met", "conclusion": conclusion})
                continue
            follow_up = _FOLLOW_UP[condition["reason"]]
            result["pending"].append({**row, "status": "reassess", "follow_up": follow_up})
            result["next_actions"].append({
                "command": f"python -m src.research_orchestration.cli ledger --user-id {shlex.quote(user_id)} "
                           f"--subject-id {shlex.quote(original.subject_id)} --known-at {cutoff}",
                "reason": f"{original.subject_id}：{condition['veto']}。{condition['metric']} 由 {condition['baseline']} "
                          f"变为 {row['value']} {condition['unit']}。{follow_up}只重估，不恢复买入或改计划。",
            })
        return result