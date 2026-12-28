"""Check a realized sector-to-EPS growth claim. See docs/modules/2-世界状态/行业档案模块.md."""

from __future__ import annotations

from dataclasses import dataclass
from datetime import date
from decimal import Decimal
from math import isfinite
from typing import Any


_CHECKS = {
    "adoption": "核对终端实际采用量，不拿产量、计划或成分营收替代",
    "buyer_payment": "核对买方对目标公司的实际采购付款，区分订单与执行",
    "cost": "核对目标公司同口径成本及售价变化，检查扩产和竞争",
    "attributable_profit": "核对目标公司归母利润，不拿样本毛利或子公司利润替代",
    "diluted_eps": "核对目标公司稀释每股收益，检查增发、可转债及其他摊薄",
}


def is_sector_ref(ref: str) -> bool:
    return ref.strip().startswith(("sector-archive:", "sector_archive:", "sector:sw:"))


def matches_sector(ref: str, sector_id: str, cutoff: str) -> bool:
    """Match an industry ID, archive assessment ID or source reference at the cutoff."""
    reference = ref.strip()
    if reference.startswith("sector:sw:"):
        return reference == sector_id
    parts = reference.split(":")
    if len(parts) < 3 or f"sector:sw:{parts[1]}" != sector_id:
        return False
    try:
        return date.fromisoformat(parts[2]) <= date.fromisoformat(cutoff)
    except ValueError:
        return False


@dataclass(frozen=True)
class SectorComparison:
    """One source reporting both current and prior-year values on the same basis."""

    stage: str
    subject_id: str
    metric: str
    unit: str
    previous: float
    current: float
    published_on: str
    evidence_ref: str
    buyer: str | None = None

    def __post_init__(self) -> None:
        if self.stage not in (*_CHECKS, "sample_profit", "supply"):
            raise ValueError(f"未知行业证据环节：{self.stage}")
        for text in (self.subject_id, self.metric, self.unit, self.evidence_ref):
            if not isinstance(text, str) or not text.strip():
                raise ValueError("行业对照需要对象、指标、单位和原件引用")
        for value in (self.previous, self.current):
            if type(value) not in (int, float) or not isfinite(value):
                raise ValueError("同期值和本期值必须是有限数字，缺数请省略该环节")
        date.fromisoformat(self.published_on)


@dataclass(frozen=True)
class SectorTransmission:
    """A single business and reporting window, compared to the same window one year earlier."""

    sector_id: str
    asset_id: str
    period_start: str
    period_end: str
    comparisons: tuple[SectorComparison, ...] = ()

    def __post_init__(self) -> None:
        if (not isinstance(self.sector_id, str) or not self.sector_id.startswith("sector:sw:")
            or not self.sector_id.removeprefix("sector:sw:").isdigit()
            or not isinstance(self.asset_id, str) or not self.asset_id.strip() or is_sector_ref(self.asset_id)):
            raise ValueError("需要申万行业标识和独立的目标公司标识")
        if date.fromisoformat(self.period_start) > date.fromisoformat(self.period_end):
            raise ValueError("行业对照起始日不能晚于期末")
        if len({item.stage for item in self.comparisons}) != len(self.comparisons):
            raise ValueError("同一环节有多组口径，请分别核对，不覆盖原值")

    @classmethod
    def from_dict(cls, payload: dict[str, Any]) -> SectorTransmission:
        if not isinstance(payload, dict) or not isinstance(payload.get("comparisons", ()), (list, tuple)):
            raise ValueError("行业对照需要 JSON 对象，comparisons 为数组")
        comparisons = tuple(SectorComparison(**item) for item in payload.get("comparisons", ()))
        return cls(**{**payload, "comparisons": comparisons})

    def review(self, as_of_date: str) -> dict[str, Any]:
        """Only assess the stated historical growth path, never valuation or trading eligibility."""
        cutoff = date.fromisoformat(as_of_date)
        stages = {}
        for item in self.comparisons:
            sector_level = item.stage in ("adoption", "sample_profit", "supply")
            published = date.fromisoformat(item.published_on)
            if published > cutoff:
                stages[item.stage] = {"status": "not_yet_public"}
                continue
            if published < date.fromisoformat(self.period_end):
                stages[item.stage] = {"status": "before_period_end"}
                continue
            if item.subject_id != (self.sector_id if sector_level else self.asset_id):
                stages[item.stage] = {"status": "wrong_subject"}
                continue
            if is_sector_ref(item.evidence_ref) or item.evidence_ref.strip().startswith("ledger-"):
                stages[item.stage] = {"status": "original_required"}
                continue
            if item.stage == "buyer_payment" and (
                not isinstance(item.buyer, str) or not item.buyer.strip() or item.buyer.strip() == self.asset_id
            ):
                stages[item.stage] = {"status": "buyer_missing"}
                continue
            increased = item.current > item.previous
            status = "observed"
            if item.stage in ("adoption", "attributable_profit", "diluted_eps") and not increased:
                status = "no_growth"
            if item.stage == "buyer_payment" and item.current <= 0:
                status = "no_payment"
            stages[item.stage] = {
                "status": status, "subject_id": item.subject_id, "metric": item.metric, "unit": item.unit,
                "previous": item.previous, "current": item.current,
                "change": float(Decimal(str(item.current)) - Decimal(str(item.previous))),
                "published_on": item.published_on, "evidence_ref": item.evidence_ref, "buyer": item.buyer,
            }
        review = _boundary(stages, self.sector_id, self.asset_id, self.period_start, self.period_end)
        review["as_of_date"] = as_of_date
        return review


def _boundary(
    stages: dict[str, dict[str, Any]], sector_id: str, asset_id: str | None,
    period_start: str | None, period_end: str | None,
) -> dict[str, Any]:
    for stage in _CHECKS:
        stages.setdefault(stage, {"status": "missing"})
    gaps = [stage for stage in _CHECKS if stages[stage]["status"] != "observed"]
    counters = []
    for stage in gaps:
        item = stages[stage]
        if item["status"] in ("no_growth", "no_payment"):
            reason = "没有正向实付" if item["status"] == "no_payment" else "未增长"
            counters.append(f"{item['metric']}{reason}：上年同期 {item['previous']}，本期 {item['current']} {item['unit']}。")
    sample_change = stages.get("sample_profit", {}).get("change")
    if stages["adoption"]["status"] == "observed" and sample_change is not None and sample_change < 0:
        counters.append("终端采用增加但样本利润下降，不能由需求增长推断制造商留利。")
    return {
        "sector_id": sector_id, "asset_id": asset_id, "period_start": period_start, "period_end": period_end,
        "stages": stages,
        "gaps": gaps,
        "counter_evidence": counters,
        "next_actions": [
            _CHECKS[stage] for stage in gaps if stages[stage]["status"] not in ("no_growth", "no_payment")
        ],
        "can_support_realized_growth": not gaps,
        "limitation": "同向变化不证明因果；行业汇总不证明个股受益，历史每股增长不证明现价值得买。",
    }


def sector_boundary(sector_id: str, earnings: dict[str, Any] | None) -> dict[str, Any]:
    boundary = _boundary({}, sector_id, None, None, None)
    if earnings:
        boundary["member_financials"] = {
            key: earnings[key] for key in ("report_period", "members_reported", "members_total", "revenue_yoy", "net_profit_yoy")
        }
    return boundary