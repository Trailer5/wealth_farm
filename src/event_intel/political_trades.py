"""Publicly reported trades and holdings of political leaders and people close to them.

News (and, when found, official disclosures) report that a leader or an associate bought, sold or
holds a stock. The Agent reads the article and records one report per trade or holding, citing the
stored intel items; reports are append-only. ``trade_signals`` groups recent reports by ticker so a
plan can react to who is buying or selling what. Disclosures lag the trade by weeks and give amount
ranges, so signals speak to policy direction and incentives, not to short-term timing.
Design notes: docs/modules/2-世界状态/事件情报与观测模块.md「政要交易跟踪」.
"""

from __future__ import annotations

import hashlib
import json
import re
import statistics
from collections.abc import Callable
from dataclasses import dataclass
from datetime import date, datetime, timedelta, timezone
from decimal import Decimal, InvalidOperation
from typing import Any

from .models import watch_query

KIND_TRADE = "trade"
KIND_HOLDING = "holding"
REPORT_KINDS = (KIND_TRADE, KIND_HOLDING)
DIRECTIONS = ("buy", "sell", "hold")
_PERSON_ID = re.compile(r"^[a-z][a-z0-9_\-]{1,40}$")
_INTEL_REF = re.compile(r"^intel:[0-9a-f]{16}$")
SIGNAL_WINDOW_DAYS = 120
SCAN_DAYS = 14

# People whose trades are widely reported. "congress" is a group: generic searches for member trades;
# the report then names the member in ``actor``.
DEFAULT_PEOPLE: tuple[dict[str, Any], ...] = (
    {
        "person_id": "trump",
        "name": "Donald Trump",
        "name_zh": "特朗普",
        "role": "美国总统；资产在子女管理的信托中，白宫称由第三方机构跟踪指数管理",
        "watch_queries": ["en:Trump financial disclosure stock purchases", "zh:特朗普 持仓 股票 披露"],
    },
    {
        "person_id": "trump-family",
        "name": "Trump family (Donald Jr., Eric, Kushner)",
        "name_zh": "特朗普家族",
        "role": "总统子女与女婿的投资、持股与企业交易",
        "watch_queries": ["en:Donald Trump Jr. Eric Trump stake investment", "zh:特朗普家族 入股 投资"],
    },
    {
        "person_id": "lutnick",
        "name": "Howard Lutnick / Cantor Fitzgerald",
        "name_zh": "卢特尼克 / 坎托",
        "role": "商务部长；坎托由其子女的信托控制，13F 持仓多为客户互换对冲",
        "watch_queries": ["en:Lutnick Cantor Fitzgerald stake holdings", "zh:卢特尼克 坎托 持股"],
    },
    {
        "person_id": "bessent",
        "name": "Scott Bessent",
        "name_zh": "贝森特",
        "role": "财政部长",
        "watch_queries": ["en:Bessent financial disclosure stock"],
    },
    {
        "person_id": "pelosi",
        "name": "Nancy Pelosi / Paul Pelosi",
        "name_zh": "佩洛西",
        "role": "众议员（前议长），交易多以丈夫 Paul Pelosi 名义申报，常用远期看涨期权",
        "watch_queries": ["en:Pelosi stock trade disclosure", "zh:佩洛西 股票 交易"],
    },
    {
        "person_id": "congress",
        "name": "Members of Congress",
        "name_zh": "美国国会议员",
        "role": "群体：STOCK Act 定期交易报告（PTR），交易后 45 天内申报",
        "watch_queries": ["en:congress member stock trade disclosure", "zh:国会议员 股票 交易 披露"],
    },
)


@dataclass(frozen=True)
class TrackedPerson:
    person_id: str
    name: str
    name_zh: str
    role: str
    watch_queries: tuple[str, ...] = ()

    def __post_init__(self) -> None:
        if not _PERSON_ID.match(self.person_id):
            raise ValueError("person_id 用小写字母、数字、-、_，2–41 个字符")
        for name in ("name", "role"):
            if not str(getattr(self, name) or "").strip():
                raise ValueError(f"{name} 不能为空")
        for query in self.watch_queries:
            watch_query(query)

    def to_dict(self) -> dict[str, Any]:
        return {
            "person_id": self.person_id,
            "name": self.name,
            "name_zh": self.name_zh,
            "role": self.role,
            "watch_queries": list(self.watch_queries),
        }

    @classmethod
    def from_dict(cls, payload: dict[str, Any]) -> "TrackedPerson":
        return cls(
            person_id=str(payload.get("person_id") or ""),
            name=str(payload.get("name") or ""),
            name_zh=str(payload.get("name_zh") or ""),
            role=str(payload.get("role") or ""),
            watch_queries=tuple(payload.get("watch_queries") or ()),
        )


@dataclass(frozen=True)
class TradeReport:
    """One reported trade or holding: who, what, which way, how much (a range), when, and who reported it."""

    person_id: str
    kind: str
    ticker: str
    direction: str
    reported_on: str
    evidence_refs: tuple[str, ...]
    note: str
    recorded_at: str
    actor: str | None = None
    asset_name: str | None = None
    amount_low: Decimal | None = None
    amount_high: Decimal | None = None
    trade_date: str | None = None
    disclosed_on: str | None = None
    supersedes: str | None = None

    def __post_init__(self) -> None:
        if self.kind not in REPORT_KINDS:
            raise ValueError(f"kind 只能是 {'、'.join(REPORT_KINDS)}")
        if self.direction not in DIRECTIONS:
            raise ValueError(f"direction 只能是 {'、'.join(DIRECTIONS)}")
        if (self.kind == KIND_HOLDING) != (self.direction == "hold"):
            raise ValueError("持仓（holding）的 direction 写 hold；交易（trade）写 buy 或 sell")
        if not re.match(r"^[A-Z0-9.\-]{1,12}$", self.ticker):
            raise ValueError("ticker 写交易代码（大写，如 NVDA）")
        reported = date.fromisoformat(self.reported_on)
        recorded = datetime.fromisoformat(self.recorded_at).date()
        if reported > recorded:
            raise ValueError("reported_on 不能晚于记录日")
        known = [date.fromisoformat(day) for day in (self.trade_date, self.disclosed_on) if day]
        if any(day > reported for day in known):
            raise ValueError("trade_date 与 disclosed_on 不能晚于 reported_on")
        if self.trade_date and self.disclosed_on and self.trade_date > self.disclosed_on:
            raise ValueError("trade_date 不能晚于 disclosed_on")
        for value in (self.amount_low, self.amount_high):
            if value is not None and (not value.is_finite() or value < 0):
                raise ValueError("金额是非负的美元数")
        if self.amount_low is not None and self.amount_high is not None and self.amount_low > self.amount_high:
            raise ValueError("amount_low 不能大于 amount_high")
        if not self.evidence_refs or any(not _INTEL_REF.match(ref) for ref in self.evidence_refs):
            raise ValueError("evidence_refs 至少一条 intel:<条目>（先 intel 检索或 --add-evidence-url 登记）")
        if not str(self.note or "").strip():
            raise ValueError("note 写明报道原文要点与口径（区间、谁的账户、是否指数化管理）")

    @property
    def report_id(self) -> str:
        content = {key: value for key, value in self.to_dict().items() if key != "recorded_at"}
        digest = hashlib.sha256(json.dumps(content, sort_keys=True, ensure_ascii=False).encode("utf-8"))
        return "ptrade-" + digest.hexdigest()[:20]

    @property
    def midpoint(self) -> Decimal | None:
        values = [value for value in (self.amount_low, self.amount_high) if value is not None]
        return sum(values) / len(values) if values else None

    def to_dict(self) -> dict[str, Any]:
        return {
            "person_id": self.person_id,
            "actor": self.actor,
            "kind": self.kind,
            "ticker": self.ticker,
            "asset_name": self.asset_name,
            "direction": self.direction,
            "amount_low": None if self.amount_low is None else str(self.amount_low),
            "amount_high": None if self.amount_high is None else str(self.amount_high),
            "trade_date": self.trade_date,
            "disclosed_on": self.disclosed_on,
            "reported_on": self.reported_on,
            "evidence_refs": list(self.evidence_refs),
            "note": self.note,
            "supersedes": self.supersedes,
            "recorded_at": self.recorded_at,
        }

    @classmethod
    def from_dict(cls, payload: dict[str, Any]) -> "TradeReport":
        def amount(name: str) -> Decimal | None:
            value = payload.get(name)
            if value in (None, ""):
                return None
            try:
                return Decimal(str(value))
            except InvalidOperation as exc:
                raise ValueError(f"{name} 必须是数字") from exc

        return cls(
            person_id=str(payload.get("person_id") or ""),
            actor=payload.get("actor") or None,
            kind=str(payload.get("kind") or ""),
            ticker=str(payload.get("ticker") or "").strip().upper(),
            asset_name=payload.get("asset_name") or None,
            direction=str(payload.get("direction") or ""),
            amount_low=amount("amount_low"),
            amount_high=amount("amount_high"),
            trade_date=payload.get("trade_date") or None,
            disclosed_on=payload.get("disclosed_on") or None,
            reported_on=str(payload.get("reported_on") or ""),
            evidence_refs=tuple(payload.get("evidence_refs") or ()),
            note=str(payload.get("note") or ""),
            supersedes=payload.get("supersedes") or None,
            recorded_at=str(payload.get("recorded_at") or ""),
        )


class PoliticalTradeTracker:
    """Tracked people, reported trades and per-ticker signals; searches go through EventIntelService."""

    def __init__(self, intel: Any, *, clock: Callable[[], datetime] | None = None) -> None:
        self.intel = intel
        self.repository = intel.repository
        self.clock = clock or (lambda: datetime.now(timezone.utc))

    def people(self) -> list[TrackedPerson]:
        people = {item["person_id"]: TrackedPerson.from_dict(item) for item in DEFAULT_PEOPLE}
        for payload in self.repository.list_tracked_people():
            person = TrackedPerson.from_dict(payload)
            people[person.person_id] = person
        return list(people.values())

    def track(self, payload: dict[str, Any]) -> dict[str, Any]:
        person = TrackedPerson.from_dict(payload)
        self.repository.save_tracked_person(person.to_dict(), self.clock().isoformat())
        return person.to_dict()

    def record(self, payload: dict[str, Any]) -> dict[str, Any]:
        report = TradeReport.from_dict({**payload, "recorded_at": self.clock().isoformat()})
        if report.person_id not in {person.person_id for person in self.people()}:
            raise ValueError(f"未跟踪的人物 {report.person_id}；先 political-trades --action track 登记")
        found = self.repository.get_items(report.evidence_refs)
        missing = [ref for ref in report.evidence_refs if ref not in found]
        if missing:
            raise ValueError("证据不存在：" + "、".join(missing))
        earliest = min(item.published_on for item in found.values())
        if earliest > report.reported_on:
            raise ValueError(f"reported_on {report.reported_on} 早于所有证据的发布日期（最早 {earliest}）")
        if report.supersedes and report.supersedes not in {item.report_id for item in self._all_reports()}:
            raise ValueError(f"要更正的记录 {report.supersedes} 不存在")
        appended = self.repository.append_trade_report(report.report_id, report.to_dict())
        return report.to_dict() | {"report_id": report.report_id, "appended": appended}

    def reports(
        self, *, person_id: str | None = None, ticker: str | None = None, since: str | None = None
    ) -> list[TradeReport]:
        """Current reports: a report superseded by a correction is left out."""

        rows = self._all_reports()
        replaced = {item.supersedes for item in rows if item.supersedes}
        return [
            item
            for item in rows
            if item.report_id not in replaced
            and (person_id is None or item.person_id == person_id)
            and (ticker is None or item.ticker == ticker.upper())
            and (since is None or item.reported_on >= since)
        ]

    def _all_reports(self) -> list[TradeReport]:
        return [TradeReport.from_dict(item) for item in self.repository.list_trade_reports()]

    def scan(
        self,
        *,
        since: str | None = None,
        until: str | None = None,
        person_ids: tuple[str, ...] = (),
        limit_per_query: int = 8,
        allow_remote: bool = True,
    ) -> dict[str, Any]:
        """News per tracked person since ``since``; items already cited by a report are marked recorded."""

        until = until or self.clock().date().isoformat()
        since = since or (date.fromisoformat(until) - timedelta(days=SCAN_DAYS)).isoformat()
        cited = {ref for report in self.reports() for ref in report.evidence_refs}
        rows, errors = [], []
        for person in self.people():
            if person_ids and person.person_id not in person_ids:
                continue
            hits = []
            for text in person.watch_queries:
                language, query = watch_query(text)
                result = self.intel.search(
                    "news", query=query, since=since, until=until, language=language,
                    limit=limit_per_query, allow_remote=allow_remote,
                )
                if result["error"]:
                    errors.append(f"{person.person_id} / {text}: {result['error'][:160]}")
                hits.append(
                    {
                        "query": text,
                        "search_id": result["search_id"],
                        "items": [item | {"recorded": item["item_id"] in cited} for item in result["items"]],
                    }
                )
            rows.append({"person_id": person.person_id, "name": person.name_zh or person.name, "hits": hits})
        fresh = sorted(
            {item["item_id"] for row in rows for hit in row["hits"] for item in hit["items"] if not item["recorded"]}
        )
        return {"since": since, "until": until, "people": rows, "unrecorded_item_ids": fresh, "errors": errors}

    def signals(
        self,
        *,
        as_of_date: str | None = None,
        window_days: int = SIGNAL_WINDOW_DAYS,
        tickers: tuple[str, ...] = (),
    ) -> dict[str, Any]:
        as_of_date = as_of_date or self.clock().date().isoformat()
        floor = (date.fromisoformat(as_of_date) - timedelta(days=window_days)).isoformat()
        reports = [item for item in self.reports(since=floor) if item.reported_on <= as_of_date]
        return trade_signals(reports, as_of_date=as_of_date, window_days=window_days, tickers=tickers)


def trade_signals(
    reports: list[TradeReport], *, as_of_date: str, window_days: int, tickers: tuple[str, ...] = ()
) -> dict[str, Any]:
    """Per ticker: who bought, sold or holds within the window, amount ranges, disclosure lag and a signal kind.

    cluster_buy / cluster_sell: at least two distinct people (or actors) on the same side and none on the
    other; mixed: both sides; single_buy / single_sell: one person; holding_disclosed: only holdings.
    """

    watched = {item.upper() for item in tickers}
    by_ticker: dict[str, list[TradeReport]] = {}
    for item in reports:
        by_ticker.setdefault(item.ticker, []).append(item)
    rows = []
    for ticker, items in sorted(by_ticker.items()):
        sides: dict[str, set[str]] = {"buy": set(), "sell": set(), "hold": set()}
        amounts: dict[str, list[Decimal]] = {"buy": [], "sell": [], "hold": []}
        lags = []
        for item in items:
            sides[item.direction].add(item.actor or item.person_id)
            if item.midpoint is not None:
                amounts[item.direction].append(item.midpoint)
            if item.trade_date and item.kind == KIND_TRADE:
                lags.append((date.fromisoformat(item.reported_on) - date.fromisoformat(item.trade_date)).days)
        buyers, sellers = sides["buy"], sides["sell"]
        if buyers and sellers:
            kind = "mixed"
        elif len(buyers) >= 2:
            kind = "cluster_buy"
        elif len(sellers) >= 2:
            kind = "cluster_sell"
        elif buyers:
            kind = "single_buy"
        elif sellers:
            kind = "single_sell"
        else:
            kind = "holding_disclosed"
        rows.append(
            {
                "ticker": ticker,
                "signal": kind,
                "buyers": sorted(buyers),
                "sellers": sorted(sellers),
                "holders": sorted(sides["hold"]),
                "buy_midpoint_usd": str(sum(amounts["buy"])) if amounts["buy"] else None,
                "sell_midpoint_usd": str(sum(amounts["sell"])) if amounts["sell"] else None,
                "reports": len(items),
                "latest_reported_on": max(item.reported_on for item in items),
                "median_lag_days": statistics.median(lags) if lags else None,
                "watched": ticker in watched,
                "report_ids": [item.report_id for item in items],
            }
        )
    rows.sort(key=lambda row: (not row["watched"], row["signal"] not in ("cluster_buy", "cluster_sell", "mixed"), row["ticker"]))
    return {
        "as_of_date": as_of_date,
        "window_days": window_days,
        "tickers": rows,
        "reading": [
            "披露滞后数周（国会 STOCK Act 交易后 45 天内、行政官员 278-T 约 30–45 天）且金额只给区间：信号说明政策方向与利益绑定，"
            "不用于短线择时；median_lag_days 是报道日距交易日的天数。",
            "总统与家族的持仓若由第三方跟踪指数管理，权重主要来自指数；单笔百万美元以下的交易相对其资产很小，先看是否跨多人、跨多笔同向。",
            "用法：watched=true 且 cluster_sell/mixed 的持仓，复核它依赖的政治节点（辩论观察点、执行计划）；cluster_buy 与待决政策同向时，"
            "作为政治节点的证据写进辩论或观察点。跟随交易本身是否有超额，用 record-view 入账价格观点后由结算检验。",
        ],
    }
