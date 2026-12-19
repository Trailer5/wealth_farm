"""Title-based review leads. See docs/modules/2-世界状态/事件与知识抽取模块.md."""

import re

from .extractor import title_topics
from .models import (
    EVENT_BUYBACK, EVENT_DIVIDEND, EVENT_EARNINGS_FORECAST, EVENT_FINANCIAL_REPORT,
    EVENT_HOLDING_CHANGE, EVENT_LITIGATION, EVENT_LOCK_UP_RELEASE, EVENT_MANAGEMENT_CHANGE,
    EVENT_REGULATORY,
)


REVIEW = {
    EVENT_FINANCIAL_REPORT: "核对报告期、收入、扣非净利润和经营现金流。",
    EVENT_EARNINGS_FORECAST: "核对预告区间、比较基期和是否已有修正或正式财报。",
    "earnings_change": "核对实际值与预测值、比较基期和非经常性损益。",
    EVENT_DIVIDEND: "区分方案与实施，核对每股金额、登记日、除息日和发放日。",
    EVENT_BUYBACK: "区分计划、进展和终止，核对用途、已回购数量及金额。",
    EVENT_REGULATORY: "核对发文机关、涉及主体、程序阶段和回复期限，不将问询当成处罚。",
    EVENT_LITIGATION: "核对当事人、涉案金额、进度及生效情况。",
    EVENT_HOLDING_CHANGE: "核对股东、计划与实际变动数量。",
    EVENT_LOCK_UP_RELEASE: "核对解禁时间、数量及占流通股比例。",
    EVENT_MANAGEMENT_CHANGE: "核对变动人员、职务及生效时间。",
}

EARNINGS_CHANGE = re.compile(
    r"(?:业绩|营收|营业收入|净利(?:润)?|扣非利润)[^，。；！？]*"
    r"(?:增速|增长|下降|下滑|减少|转正|翻倍|预增|预减|亏损|超预期|低于预期|[增降][0-9])"
    r"|扭亏为盈|由盈转亏|业绩预[增减]"
)


LIMITATION = "仅按截止日已采集的标题筛选，默认只列待核对和需研究材料。公告、研报、候选新闻依次列出。材料数不是独立事件数，未命中不代表未发生。"


def follow_up(repository, asset_id, start, end, *, status="open"):
    """One review item per visible record; source priority is not a materiality score."""
    disclosures, reports, news = [], [], []
    states = repository.review_states(asset_id, end)
    for record in repository.latest(asset_id, start, end, known_on=end):
        state, reviewed_at = states.get((record["record_id"], record["revision"]), ("pending", None))
        if status == "open" and state not in ("pending", "needs_research"):
            continue
        if status not in ("open", "all", state):
            continue
        link = next((item for item in record["related_assets"] if item["asset_id"] == asset_id), None)
        if not link or link["review_status"] == "rejected":
            continue
        title = record["title"]
        subject = title
        if record["source"] == "google_news":
            subject = "；".join(sentence for sentence in re.split(r"[。！？!?；;]", title)
                               if link["evidence"] and link["evidence"] in sentence)
        subject = re.sub(r"(?:维持|给予|上调至|下调至)[“‘\s]*(?:增持|减持)|(?:增持|减持)[”’\s]*评级|逆回购", "", subject)
        topics = title_topics(subject)
        if EARNINGS_CHANGE.search(subject) and EVENT_EARNINGS_FORECAST not in topics:
            topics.append("earnings_change")
        if EVENT_REGULATORY not in topics and any(word in subject for word in ("立案调查", "立案告知书", "监管措施", "纪律处分")):
            topics.append(EVENT_REGULATORY)
        if not topics:
            continue
        if record["source"] == "cninfo" and link["review_status"] == "confirmed":
            bucket, action = disclosures, "核对公告原文及后续更正。"
        elif record["source"] == "eastmoney_research" and link["review_status"] == "confirmed":
            bucket, action = reports, "对照正式披露核验研报判断，不将预测当作实际业绩。"
        elif record["source"] == "google_news":
            bucket, action = news, "先核实新闻涉及的主体，再查找原始公告或监管文件。"
        else:
            continue
        bucket.append({
            **{field: record[field] for field in ("record_id", "revision", "published_on", "fetched_at",
                                                  "information_type", "source", "title", "url")},
            "relation_status": link["review_status"], "relation_evidence": link["evidence"],
            "review_status": state, "reviewed_at": reviewed_at, "topics": topics,
            "next_actions": [] if state in ("verified", "irrelevant") else [action, *(REVIEW[topic] for topic in topics)],
        })
    return disclosures + reports + news