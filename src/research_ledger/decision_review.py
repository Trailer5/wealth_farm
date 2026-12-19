"""Decision review over settled ledger judgements: hit rates, timing contribution, dimensions.

Design notes: docs/modules/5-研究产物/观点账本模块.md「决策复盘」.
"""

from __future__ import annotations

import math
from collections import Counter, defaultdict
from collections.abc import Callable, Iterable, Sequence
from datetime import date, datetime, timedelta, timezone
from typing import Any

from src.event_intel import Observation

from .models import LedgerEntry, Settlement, SettlementStatus
from .settlement import OBSERVABLE_METRIC_PREFIX, extreme_result, settlement_schedule

# Below this many settled judgements a group's hit rate is shown but not interpreted.
MIN_SAMPLE = 5
_Z90 = 1.645
_BULLISH = frozenset({"buy", "add"})
_BEARISH = frozenset({"reduce", "exit"})
SOURCE_LABELS = {
    "final-report": "单标的最终报告",
    "exit_plan": "退出计划",
    "portfolio_plan": "组合计划",
    "request": "对话中记录",
    "thesis": "投资论点",
    "dev-seed": "开发样例",
    "strategy": "策略前向信号",
}
HORIZON_LABELS = {
    "short": "短期",
    "medium_short": "中短期",
    "medium_long": "中长期",
    "long": "长期",
}
ACTION_LABELS = {"buy": "买入", "add": "加仓", "reduce": "减仓", "exit": "退出", "hold": "持有"}


def source_group(source_ref: str) -> str:
    return source_ref.split(":", 1)[0]


def review_system_views(
    entries: Sequence[LedgerEntry],
    settlements: Callable[[str], Sequence[Settlement]],
    *,
    as_of_date: str,
    subject_id: str | None = None,
    explain: bool = False,
    observations: Callable[[str], Sequence[Observation]] | None = None,
    batch_settlements: Callable[[tuple[str, ...]], Iterable[Settlement]] | None = None,
) -> dict[str, Any]:
    """Review only final checkpoints available by Shanghai day-end, without private text."""

    shanghai = timezone(timedelta(hours=8))
    cutoff = date.fromisoformat(as_of_date)
    if cutoff > datetime.now(shanghai).date():
        raise ValueError("verification date cannot be in the future")

    def instant(value: str) -> datetime:
        parsed = datetime.fromisoformat(value)
        if parsed.tzinfo is None:
            raise ValueError("ledger timestamps must include a time zone")
        return parsed.astimezone(shanghai)

    known = [
        entry for entry in entries
        if entry.entry_type.value == "view" and entry.user_id is None
        and entry.as_of_date <= cutoff.isoformat() and instant(entry.recorded_at).date() <= cutoff
    ]
    revisions = defaultdict(list)
    for entry in known:
        if entry.supersedes_entry_id:
            revisions[entry.supersedes_entry_id].append(entry)
    cases = []
    statuses: Counter[str] = Counter()
    rows = []
    upcoming: Counter[str] = Counter()
    candidates = []
    histories: dict[str, list[Settlement]] = {}
    for entry in known:
        if entry.payload.get("origin") != "system" or (subject_id is not None and entry.subject_id != subject_id):
            continue
        source = source_group(entry.source_ref)
        if source == "dev-seed":
            statuses["dev_seed"] += 1
            continue
        backfilled = instant(entry.recorded_at).date().isoformat() > entry.as_of_date
        excluded = "superseded" if revisions.get(entry.entry_id) else "backfilled" if backfilled else None
        if excluded and not explain:
            statuses[excluded] += 1
            continue
        schedule = settlement_schedule(entry.artifact)
        checkpoint = schedule.checkpoints[-1] if schedule and not schedule.unsettleable_reason else None
        candidates.append((entry, source, backfilled, excluded, schedule, checkpoint))
        if checkpoint and (explain or checkpoint <= cutoff.isoformat()):
            histories[entry.entry_id] = []

    if batch_settlements is not None and histories:
        for item in batch_settlements(tuple(histories)):
            histories[item.entry_id].append(item)
    for entry, source, backfilled, excluded, schedule, checkpoint in candidates:
        visible = []
        if entry.entry_id in histories:
            history = histories[entry.entry_id] if batch_settlements is not None else settlements(entry.entry_id)
            visible = sorted(
                (item for item in history if item.checkpoint_date in schedule.checkpoints
                 and item.checkpoint_date <= cutoff.isoformat() and instant(item.computed_at).date() <= cutoff),
                key=lambda item: (item.checkpoint_date, instant(item.computed_at)),
            )
        final = visible[-1] if visible and visible[-1].checkpoint_date == checkpoint else None
        if not checkpoint:
            result = "not_settleable"
        elif checkpoint > cutoff.isoformat():
            result = "not_due"
            if not excluded:
                upcoming[checkpoint] += 1
        elif not final:
            result = "missing_final"
        else:
            result = final.claim_result.value if final.status == SettlementStatus.SETTLED else final.status.value
        if explain:
            case = _explain_view(entry, visible, revisions[entry.entry_id], checkpoint, backfilled, result)
            if observations and not excluded and checkpoint and (not final or final.status != SettlementStatus.SETTLED):
                signal = _event_signal(entry, observations, cutoff, checkpoint, instant)
                if signal:
                    case["event_signal"] = signal
            cases.append(case)
        statuses[excluded or result] += 1
        if excluded or not final or final.status != SettlementStatus.SETTLED:
            continue
        rows.append({
            "entry_id": entry.entry_id, "settlement_id": final.settlement_id,
            "as_of_date": entry.as_of_date, "checkpoint_date": final.checkpoint_date,
            "result": result, "interim": False, "horizon": entry.payload.get("horizon"),
            "source": source if source in SOURCE_LABELS else "other",
            "reference_date": final.reference_date, "reference_value": str(final.reference_value),
            "observed_date": final.observed_date, "observed_value": str(final.observed_value),
            "excess_return": str(final.excess_return) if final.excess_return is not None else None,
        })
    return {
        "as_of_date": cutoff.isoformat(), "status_counts": dict(statuses), "overall": _stats(rows),
        "upcoming": dict(sorted(upcoming.items())),
        "by_horizon": _grouped(rows, lambda row: row["horizon"]),
        "by_source": _grouped(rows, lambda row: row["source"]), "items": rows,
        **({"cases": cases} if explain else {}),
    }


def _event_signal(entry, observations, cutoff, checkpoint, instant):
    view = entry.artifact
    observed_id = view.settlement_rule.observed_id or ""
    if not observed_id.startswith(OBSERVABLE_METRIC_PREFIX):
        return None
    if not view.claim or view.claim.metric_key not in ("min_level", "max_level"):
        return None
    end = min(cutoff.isoformat(), checkpoint)
    latest = {}
    for item in observations(observed_id):
        if item.period_end > end or item.available_at > end or instant(item.recorded_at).date() > cutoff:
            continue
        prior = latest.get(item.period_end)
        if not prior or instant(item.recorded_at) >= instant(prior.recorded_at):
            latest[item.period_end] = item
    if not any(item.available_at <= entry.as_of_date for item in latest.values()):
        return None
    for day, item in sorted(latest.items()):
        if day <= entry.as_of_date:
            continue
        result = extreme_result(view.claim, item.value)
        if result:
            return {"observable_id": observed_id, "result": result.value, "period_end": day,
                    "available_at": item.available_at, "recorded_at": item.recorded_at,
                    "value": str(item.value), "evidence_refs": list(item.evidence_refs)}
    return None


def _explain_view(entry, visible, revisions, checkpoint, backfilled, verdict):
    latest = visible[-1] if visible else None
    fields = ("proposition", "claim", "settlement_rule", "expires_on", "probability", "confidence",
              "support_refs", "counter_refs", "falsifiers", "base_rate_ref")
    return {
        "entry_id": entry.entry_id, "as_of_date": entry.as_of_date, "recorded_at": entry.recorded_at,
        "backfilled": backfilled,
        "original": {key: entry.payload.get(key) for key in fields},
        "revisions": [{
            "entry_id": revision.entry_id, "recorded_at": revision.recorded_at,
            "changes": {key: revision.payload.get(key) for key in fields
                        if revision.payload.get(key) != entry.payload.get(key)},
        } for revision in revisions],
        "final_checkpoint": checkpoint, "verdict": verdict,
        "latest_observation": latest.to_dict() if latest else None,
        "interim": bool(latest and latest.checkpoint_date != checkpoint),
        "prior_final_results": [
            {"settlement_id": item.settlement_id, "computed_at": item.computed_at,
             "status": item.status.value, "result": item.claim_result.value}
            for item in visible[:-1] if item.checkpoint_date == checkpoint
        ],
    }


def timing_contribution(action_type: str, settlement: dict[str, Any]) -> float | None:
    """Return of acting minus not acting: a buy against keeping cash (or the alternative), a sale against holding on."""

    asset = settlement.get("asset_return")
    if asset is None:
        return None
    alternative = float(settlement["alternative_return"]) if settlement.get("alternative_return") is not None else 0.0
    if action_type in _BULLISH:
        return float(asset) - alternative
    if action_type in _BEARISH:
        return alternative - float(asset)
    return None


def summarize_decisions(
    entries: list[dict[str, Any]],
    *,
    as_of_date: str,
    labels: dict[str, str] | None = None,
) -> dict[str, Any]:
    """Group ``ResearchLedgerService.track_record`` entries by their latest settled checkpoint.

    Views and actions are reviewed; assessments, theses and plans are not settled themselves
    (thesis expectations are settled as views). Revised entries are skipped so a judgement counts once.
    """

    labels = labels or {}
    statuses: dict[str, int] = defaultdict(int)
    view_rows, action_rows = [], []
    for entry in entries:
        kind = entry["entry_type"]
        if kind not in ("view", "action"):
            continue
        if entry["superseded"]:
            statuses["superseded"] += 1
            continue
        settled = [item for item in entry["settlements"] if item["status"] == "settled"]
        if not settled:
            statuses[_unsettled_status(entry["settlements"])] += 1
            continue
        latest = max(settled, key=lambda item: item["checkpoint_date"])
        artifact = entry["artifact"]
        row = {
            "entry_id": entry["entry_id"],
            "subject": labels.get(entry["subject_id"], entry["subject_id"]),
            "source": source_group(entry["source_ref"]),
            "strategy": entry["source_ref"].split(":")[1] if entry["source_ref"].startswith("strategy:") else None,
            "horizon": artifact.get("horizon"),
            "as_of_date": entry["as_of_date"],
            "checkpoint_date": latest["checkpoint_date"],
            "checkpoints_settled": len(settled),
            "result": latest["claim_result"],
            "asset_return": _number(latest.get("asset_return")),
            "excess_return": _number(latest.get("excess_return")),
            "interim": entry["effective_until"] > as_of_date,
        }
        if kind == "view":
            statuses["settled_view"] += 1
            probability = artifact.get("probability")
            row.update(
                origin=artifact.get("origin"),
                proposition=artifact.get("proposition"),
                stated_probability=(
                    None
                    if not probability
                    else round((float(probability["low"]) + float(probability["high"])) / 2, 4)
                ),
            )
            view_rows.append(row)
        else:
            statuses["settled_action"] += 1
            row.update(
                action_type=artifact.get("action_type"),
                timing_contribution=_rounded(timing_contribution(artifact.get("action_type"), latest)),
                trigger=artifact.get("trigger", {}).get("kind"),
            )
            action_rows.append(row)
    return {
        "as_of_date": as_of_date,
        "status_counts": dict(statuses),
        "views": {
            "overall": _stats(view_rows),
            "by_origin": _grouped(view_rows, lambda row: {"system": "系统观点", "user": "用户观点"}.get(row["origin"], row["origin"])),
            "by_horizon": _grouped(view_rows, lambda row: HORIZON_LABELS.get(row["horizon"], row["horizon"])),
            "by_source": _grouped(view_rows, lambda row: SOURCE_LABELS.get(row["source"], row["source"])),
        },
        "actions": {
            "overall": _stats(action_rows),
            "by_direction": _grouped(action_rows, lambda row: ACTION_LABELS.get(row["action_type"], row["action_type"])),
            "by_source": _grouped(action_rows, lambda row: SOURCE_LABELS.get(row["source"], row["source"])),
            "by_horizon": _grouped(action_rows, lambda row: HORIZON_LABELS.get(row["horizon"], row["horizon"])),
            "by_subject": _grouped(action_rows, lambda row: row["subject"]),
            # Forward signals of archived strategies (source strategy:<id>:<version>:<date>), one group per strategy.
            "by_strategy": _grouped([row for row in action_rows if row["strategy"]], lambda row: row["strategy"]),
        },
        "view_items": sorted(view_rows, key=lambda row: row["checkpoint_date"]),
        "action_items": sorted(action_rows, key=lambda row: row["checkpoint_date"]),
    }


def due_review_nodes(entries: list[dict[str, Any]], *, as_of_date: str, upcoming: int = 3) -> dict[str, Any]:
    """Review nodes of the user's current (unrevised) plans: those already due and the next few."""

    due, later = [], []
    for entry in entries:
        if entry["entry_type"] != "plan" or entry["superseded"]:
            continue
        for node in entry["artifact"].get("review_nodes", ()):
            row = {"plan_entry_id": entry["entry_id"], "review_on": node["review_on"], "focus": node["focus"]}
            (due if node["review_on"] <= as_of_date else later).append(row)
    return {
        "due": sorted(due, key=lambda row: row["review_on"]),
        "upcoming": sorted(later, key=lambda row: row["review_on"])[:upcoming],
    }


def _stats(rows: list[dict[str, Any]]) -> dict[str, Any]:
    directional = [row for row in rows if row["result"] in ("met", "missed")]
    met = sum(1 for row in directional if row["result"] == "met")
    count = len(directional)
    stats: dict[str, Any] = {
        "settled": len(rows),
        "directional": count,
        "met": met,
        "missed": count - met,
        "hit_rate": round(met / count, 4) if count else None,
        "hit_rate_interval": _wilson(met, count) if count else None,
        "small_sample": count < MIN_SAMPLE,
        "interim": sum(1 for row in rows if row["interim"]),
    }
    contributions = [row["timing_contribution"] for row in rows if row.get("timing_contribution") is not None]
    if contributions:
        stats["timing_contribution_mean"] = round(sum(contributions) / len(contributions), 4)
        stats["timing_contribution_positive"] = sum(1 for item in contributions if item > 0)
        stats["timing_contribution_count"] = len(contributions)
    stated = [row["stated_probability"] for row in directional if row.get("stated_probability") is not None]
    if stated:
        with_probability = [row for row in directional if row.get("stated_probability") is not None]
        stats["stated_probability_mean"] = round(sum(stated) / len(stated), 4)
        stats["hit_rate_with_probability"] = round(
            sum(1 for row in with_probability if row["result"] == "met") / len(with_probability), 4
        )
        stats["with_probability"] = len(with_probability)
    return stats


def _grouped(rows: list[dict[str, Any]], key) -> list[dict[str, Any]]:
    groups: dict[str, list[dict[str, Any]]] = defaultdict(list)
    for row in rows:
        groups[str(key(row))].append(row)
    return [{"group": name, **_stats(items)} for name, items in sorted(groups.items())]


def _unsettled_status(settlements: list[dict[str, Any]]) -> str:
    if not settlements:
        return "pending"
    latest = max(settlements, key=lambda item: item["checkpoint_date"])
    if latest["status"] == "not_settleable" and "未触发" in (latest.get("note") or ""):
        return "not_triggered"
    return latest["status"]


def _wilson(successes: int, count: int) -> list[float]:
    share = successes / count
    denominator = 1 + _Z90 * _Z90 / count
    centre = (share + _Z90 * _Z90 / (2 * count)) / denominator
    spread = _Z90 * math.sqrt(share * (1 - share) / count + _Z90 * _Z90 / (4 * count * count)) / denominator
    return [round(max(centre - spread, 0.0), 4), round(min(centre + spread, 1.0), 4)]


def _number(value: Any) -> float | None:
    return None if value is None else float(value)


def _rounded(value: float | None) -> float | None:
    return None if value is None else round(value, 4)
