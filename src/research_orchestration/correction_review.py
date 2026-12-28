"""Read-only handoff from a correction to the research that used the original."""

from __future__ import annotations

from typing import Any

from src.fundamental_analysis.growth_screen import GrowthScreen
from src.research_contracts import View
from src.research_ledger import LedgerEntryType, ResearchLedgerService
from src.user_space import UserContext

from .exploration_persistence import PersistentResearchExplorationService
from .ledger_projection import final_report_source_ref


def review_correction(
    *, ledger: ResearchLedgerService, exploration: PersistentResearchExplorationService,
    context: UserContext | None, correction_ref: str, original_ref: str | None = None,
    revised_growth: dict[str, Any] | None = None,
) -> dict[str, Any]:
    """Trace a ledger revision to its predecessors or an external correction to its explicit original.

    Without a user context only objective views are searched. Results are candidates,
    not revised decisions; a stored view is not proof that an external file is available.
    """
    if not correction_ref.strip() or (original_ref is not None and not original_ref.strip()):
        raise ValueError("correction and original references must not be empty")
    if original_ref == correction_ref:
        raise ValueError("use distinct version references for the original and correction")
    if revised_growth is not None and revised_growth.get("correction_ref") != correction_ref:
        raise ValueError("revised_growth must identify the correction_ref")
    user_id = context.user_id if context else None
    entries = {entry.entry_id: entry for entry in ledger.list_entries(
        user_id=user_id, entry_type=LedgerEntryType.VIEW,
    )}
    correction = entries.get(correction_ref)
    gaps = []
    originals = []
    newer = [entry.entry_id for entry in entries.values() if entry.supersedes_entry_id == correction_ref]
    if newer:
        gaps.append(f"更正已被替代，不能用作最新数。请复核后续版本：{', '.join(newer)}")
        revised_growth = None
    if original_ref is not None and not correction:
        originals.append(original_ref)
    else:
        current = correction
        while current and current.supersedes_entry_id:
            originals.append(current.supersedes_entry_id)
            current = entries.get(current.supersedes_entry_id)
        if original_ref is not None and original_ref not in originals:
            raise ValueError("original_ref is not a predecessor of this ledger correction")
        if not originals:
            gaps.append("未找到可见的上游版本。外部更正需提供被更正的原版引用 original_ref。")
    if not correction:
        gaps.append("未从账本核实更正内容；请核对正式更正原件和适用口径。")

    results = []
    actions = set()
    replayed = False
    for ref in originals:
        source = entries.get(ref)
        if not source:
            gaps.append(f"{ref}：原件未在可见账本中取得，不能仅凭引用确认原文。")
        tasks = exploration.evidence_uses(context, evidence_ref=ref) if context else []
        reports = {}
        for task in tasks:
            run = exploration.workflow_coordinator.get_workflow_run(task["workflow_run_id"])
            if (run and run.user_id == user_id and run.exploration_session_id == task["session_id"]
                    and run.final_report_id):
                task["report_id"] = run.final_report_id
                reports[final_report_source_ref(run.final_report_id)] = task["session_id"]
            for use in task["uses"]:
                use["disposition"] = {
                    "as_disclosed": "retain_disclosure", "latest": "recompute",
                }.get(use["evidence_use"], "verify_use")
                if use["disposition"] == "recompute":
                    actions.add("按原标准和更正后的同口径数据重算；未裁决前不可沿用依赖该前提的肯定结论。")
                    screen = use.get("growth_screen")
                    if screen and (not revised_growth or revised_growth.get("original_ref") != ref):
                        gaps.append(f"{task['session_id']}：缺少指向 {ref} 的正式更正数，暂停采用原筛选。")
                    elif screen and revised_growth:
                        amounts = {key: value for key, value in revised_growth.items()
                                   if key not in ("original_ref", "correction_ref")}
                        try:
                            use["comparison"] = GrowthScreen(**screen).replay(**amounts)
                            replayed = True
                        except (ValueError, TypeError) as error:
                            gaps.append(f"{task['session_id']}：更正数据不匹配，暂停采用原筛选：{error}")
                if use["disposition"] == "verify_use":
                    gaps.append(f"{task['session_id']}：{ref} 缺引用用途，先确认原判断借用了什么。")
                if not use["hypotheses"]:
                    gaps.append(f"{task['session_id']}：{ref} 未关联具体假设。")

        views = []
        for entry in ledger.views_citing(evidence_ref=ref, user_id=user_id):
            view = entry.artifact
            if not isinstance(view, View):
                raise TypeError("expected a ledger view")
            linked = reports.get(entry.source_ref) if entry.user_id == user_id else None
            views.append({
                "entry_id": entry.entry_id, "source_ref": entry.source_ref, "session_id": linked,
                "subject_id": entry.subject_id, "proposition": view.proposition,
                "as_of_date": entry.as_of_date, "claim": entry.payload.get("claim"),
                "settlement_rule": entry.payload.get("settlement_rule"),
                "recorded_at": entry.recorded_at, "effective_until": entry.effective_until,
                "falsifiers": list(view.falsifiers), "support": ref in view.support_refs,
                "counterevidence": ref in view.counter_refs,
                "disposition": "check_premises" if linked else "verify_use",
            })
            if not linked:
                gaps.append(f"{entry.entry_id}：引用未关联可见的发现，需确认用途和重开条件。")
        if not tasks and not views:
            gaps.append(f"{ref}：未找到可见的直接依赖；不代表其他判断已核实。")
        results.append({
            "original_ref": ref, "original": source.payload if source else None,
            "recorded_at": source.recorded_at if source else None, "tasks": tasks, "views": views,
        })
    if revised_growth is not None and not replayed:
        gaps.append("未匹配可复算的原版增长筛选，不能确认入选。")
    if gaps:
        actions.add("先补齐缺口；不要按公司名称或报告日期推定影响范围。")
    if results:
        actions.add("交回原题主责研究员，保留原披露与旧预测的结算标准。个人计划另行确认。")
    return {
        "correction_ref": correction_ref, "correction": correction.payload if correction else None,
        "superseded_by": newer,
        "recorded_at": correction.recorded_at if correction else None,
        "user_id": user_id, "review_owner": "原题主责研究员", "originals": results,
        "gaps": list(dict.fromkeys(gaps)), "next_actions": sorted(actions),
    }