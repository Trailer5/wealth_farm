"""Local information collection. See docs/modules/1-数据/自动数据获取与daily_data模块.md."""

import argparse
from contextlib import closing
from datetime import date, datetime, timezone
import hashlib
import json
import re
import sqlite3
from urllib.parse import urlsplit
from zoneinfo import ZoneInfo

from src.data_access.models import DataAccessRequest
from src.data_src.cninfo.provider import CninfoDataSource
from src.data_src.eastmoney.research import EastmoneyResearchReportDataSource
from src.data_src.models import DisclosureDocument, NewsItem, ResearchReport
from src.data_src.process_executor import run_provider_task
from src.data_store import SQLiteDataStore
from src.event_intel.models import IntelItem, intel_item_id
from src.event_intel.sqlite_repository import SQLiteEventIntelRepository
from src.master_data import SQLiteMasterDataRepository
from .information_repository import REVIEW_STATUSES, InformationRepository
from .tracking import DATABASE, tracking_set


SOURCES = {"cninfo": "disclosure", "eastmoney_research": "research_report", "google_news": "news"}


def fetch_pages(*, source, symbol, start, end):
    """Fetch metadata pages only; a repeated full page cannot establish progress."""
    if source == "cninfo":
        search = CninfoDataSource().search_announcements
        size = 30
    elif source == "eastmoney_research":
        search = EastmoneyResearchReportDataSource().search_stock_reports
        size = 100
    else:
        raise ValueError("Unsupported paged source")
    rows = []
    seen = set()
    page = 1
    while True:
        if source == "cninfo":
            items = search(symbol, start, end, page_num=page, page_size=size)
        else:
            items = search(symbol, start, end, page_no=page, page_size=size)
        rows.extend(items)
        if len(items) < size:
            return rows
        identities = {item.document_id if source == "cninfo" else item.report_id for item in items}
        if not identities - seen:
            raise ValueError("Provider repeated a full page")
        seen.update(identities)
        page += 1


def _digest(value):
    return hashlib.sha256(json.dumps(value, sort_keys=True, ensure_ascii=False).encode()).hexdigest()


def normalize(row, source, asset, start, end):
    """Validate a provider item. Unmatched search results are not asset evidence."""
    if row.source != source or not row.title.strip():
        raise ValueError("Unexpected provider or empty title")
    symbol = asset.standard_symbol
    metadata = {}
    if source == "cninfo" and isinstance(row, DisclosureDocument):
        identifier, day, url = row.document_id, row.announcement_date, row.file_url or row.page_url
        metadata = {"category": row.category, "page_url": row.page_url}
    elif source == "eastmoney_research" and isinstance(row, ResearchReport):
        identifier, day, url = row.report_id, row.publish_date, row.pdf_url
        if identifier == row.title and not (row.raw.get("infoCode") or row.raw.get("encodeUrl")):
            raise ValueError("Report title is not a stable source ID")
        metadata = {"institution": row.institution, "rating": row.rating, "industry": row.industry}
    elif source == "google_news" and isinstance(row, NewsItem) and row.kind == "news":
        identifier, day, url = intel_item_id(row.url), row.published_on, row.url
        metadata = {"publisher": row.publisher, "language": row.language}
    else:
        raise ValueError("Unexpected provider item type")
    link = urlsplit(url or "")
    if not identifier or not identifier.strip() or link.scheme not in ("https", "http") or not link.hostname:
        raise ValueError("Missing source ID or invalid URL")
    if source == "cninfo" and not link.path.strip("/"):
        raise ValueError("Missing disclosure document path")
    if date.fromisoformat(day).isoformat() != day or not start <= day <= end:
        raise ValueError("Publication outside requested window")
    if source == "google_news":
        name = (asset.display_name or "").strip()
        if re.search(rf"(?<![0-9]){re.escape(symbol)}(?![0-9])", row.title):
            method, evidence = "exact_symbol", symbol
        elif name and name in row.title:
            method, evidence = "alias_rule", name
        else:
            return None
        status, confidence = "candidate", "unverified"
    else:
        if row.symbol != symbol:
            raise ValueError("Provider symbol does not match requested stock")
        method, evidence = "provider_scope", symbol
        status, confidence = "confirmed", "high"
    record = {
        "schema_version": 1, "record_id": _digest([source, identifier]),
        "information_type": SOURCES[source], "source": source, "source_record_id": identifier,
        "title": row.title.strip(), "summary": getattr(row, "summary", None), "url": url,
        "published_on": day, "published_at": getattr(row, "published_at", None), "metadata": metadata,
    }
    record["content_hash"] = _digest(record)
    record["related_assets"] = [{"asset_id": asset.asset_id, "relation_type": "direct_symbol",
                                 "method": method, "evidence": evidence, "review_status": status,
                                 "confidence": confidence}]
    return record


def fetch_items(source, asset, start, end):
    if source == "google_news":
        return run_provider_task(
            "src.data_src.provider_tasks", "search_news",
            {"query": asset.display_name or asset.standard_symbol, "since": start, "until": end, "language": "zh"},
            timeout_seconds=DataAccessRequest.provider_timeout_seconds,
        )
    return run_provider_task(
        "src.daily_data.information", "fetch_pages",
        {"source": source, "symbol": asset.standard_symbol, "start": start, "end": end},
        timeout_seconds=DataAccessRequest.provider_timeout_seconds,
    )


def _cache(database, source, rows, checked_at):
    if source == "google_news":
        news = SQLiteEventIntelRepository(database)
        news.initialize()
        news.save_items([IntelItem(item_id=intel_item_id(row.url), source=source, kind=row.kind,
                                   title=row.title, url=row.url, published_on=row.published_on,
                                   published_at=row.published_at, publisher=row.publisher,
                                   summary=row.summary, language=row.language) for row in rows], checked_at)
    else:
        store = SQLiteDataStore(database)
        store.initialize()
        if source == "cninfo":
            store.upsert_disclosure_documents(rows)
        else:
            store.upsert_research_reports(rows)


def collect(repository, asset, start, end, *, fetch=fetch_items, database=None, replay=False):
    """Check each source independently. A cursor denotes a successful query, not exhaustive coverage."""
    results = {}
    for source in SOURCES:
        first = start if replay else repository.resume(asset.asset_id, source, start, end)
        scope = (asset.asset_id, source, first, end)
        result = results[source] = {"start": first, "end": end}
        try:
            rows = fetch(source, asset, first, end)
            records = {}
            accepted = []
            ignored = 0
            for row in rows:
                record = normalize(row, source, asset, first, end)
                if record is None:
                    ignored += 1
                    continue
                key = record["record_id"]
                if key in records:
                    if records[key]["content_hash"] != record["content_hash"]:
                        raise ValueError("Conflicting versions in one response")
                    continue
                records[key] = record
                accepted.append(row)
            checked_at = datetime.now(timezone.utc).isoformat()
            if database and accepted:
                _cache(database, source, accepted, checked_at)
            counts = repository.save(*scope, checked_at, list(records.values()))
            result.update(counts, received=len(rows), ignored=ignored, duplicates=len(rows) - ignored - len(records))
        except (ValueError, TypeError, AttributeError, RuntimeError, OSError, sqlite3.Error) as error:
            result["error"] = f"{type(error).__name__}: {error}"
            repository.save(*scope, datetime.now(timezone.utc).isoformat(), [], error=result["error"])
    return results


def _review(args, parser, path):
    if (len(args.symbols) != 1 or args.tracked or args.start or args.end or args.local or args.follow_up
            or args.history or args.replay or not re.fullmatch(r"[0-9a-f]{64}", args.review)):
        parser.error("--review RECORD_ID 仅用于单个股票代码，不与日期或采集选项组合")
    if not path.is_file():
        parser.error("尚无本地信息库")
    if args.write:
        if args.status not in REVIEW_STATUSES or not args.revision or not (args.reason or "").strip():
            parser.error("更新需指定 --revision、--status、--reason 和 --write")
    elif any(value is not None for value in (args.status, args.revision, args.reason)):
        parser.error("查看处理记录只需 --review RECORD_ID；更新时须显式加 --write")
    symbol = args.symbols[0]
    master = SQLiteMasterDataRepository(DATABASE, read_only=True)
    matches = [asset for asset in master.find_assets(standard_symbol=symbol, asset_type="stock")
               if asset.market == "cn_a"]
    if not re.fullmatch(r"[0-9]{6}", symbol) or len(matches) != 1 or matches[0].status != "active":
        parser.error("需要唯一登记且启用的 A 股代码")
    asset_id = matches[0].asset_id
    with closing(InformationRepository(path, read_only=not args.write)) as repo:
        if args.write:
            try:
                repo.review(asset_id, args.review, args.revision, args.status, args.reason)
            except ValueError as error:
                parser.error(str(error))
        versions = repo.history(args.review)
        if not versions or not any(link["asset_id"] == asset_id for link in versions[-1]["related_assets"]):
            parser.error("未找到该标的关联的记录")
        history = repo.review_history(asset_id, args.review)
        revision = versions[-1]["revision"]
        state = history[-1]["status"] if history and history[-1]["revision"] == revision else "pending"
    print(json.dumps({"symbol": symbol, "record_id": args.review, "revision": revision,
                      "review_status": state, "history": history}, ensure_ascii=False))


def main():
    parser = argparse.ArgumentParser(
        description="按已登记 A 股查询巨潮公告、东方财富研报和 Google News 候选。默认联网预检，不写库。",
        epilog="示例：python -m src.daily_data.information 600519 --start 2026-11-01 --end 2026-12-18 --follow-up；"
             "核对后：python -m src.daily_data.information 600519 --review RECORD_ID --revision 1 "
             "--status needs_research --reason '待核对实施公告' --write",
    )
    parser.add_argument("symbols", nargs="*", help="六位 A 股代码，空格分隔")
    parser.add_argument("--tracked", action="store_true", help="改用当前跟踪集合，向来源查询启用的 A 股代码和名称")
    parser.add_argument("--start", type=date.fromisoformat, help="最早查询日 YYYY-MM-DD")
    parser.add_argument("--end", type=date.fromisoformat, help="截止日 YYYY-MM-DD")
    parser.add_argument("--local", action="store_true", help="离线查看指定发表日期内的最新版本，非历史时点快照")
    parser.add_argument("--follow-up", action="store_true", help="离线列出截至结束日已采集的事件核对清单，优先公告，其次研报、新闻")
    parser.add_argument("--review", metavar="RECORD_ID", help="按股票代码查看本机核对历史；加 --write 和版本、状态、依据更新")
    parser.add_argument("--status", choices=(*REVIEW_STATUSES, "all"),
                        help="待核对、已核实、无关、需研究；--follow-up 默认列未结项，all 仅用于查看全部")
    parser.add_argument("--revision", type=int, help="核对清单中的材料版本，仅用于 --review 更新")
    parser.add_argument("--reason", help="核对依据、无关原因或下一步研究问题，仅供本机复查")
    parser.add_argument("--history", metavar="RECORD_ID", help="单独使用，离线查看一条信息的全部版本")
    parser.add_argument("--write", action="store_true", help="写入本机采集结果；与 --review 同用时只更新核对记录，不联网、不发布")
    parser.add_argument("--replay", action="store_true", help="重查完整指定窗口，检查迟发和历史修订")
    args = parser.parse_args()
    path = DATABASE.with_name("information.sqlite3")
    if args.review is not None:
        _review(args, parser, path)
        return
    if args.revision is not None or args.reason is not None or (args.status and not args.follow_up):
        parser.error("--revision 和 --reason 仅用于 --review；--status 仅用于 --review 或 --follow-up")
    offline = args.local or args.follow_up
    if args.local and args.follow_up:
        parser.error("--local 与 --follow-up 分别查询最新资料和时点清单，不能同时指定")
    if (offline or args.history) and (args.write or args.replay):
        parser.error("离线查询不能与 --write 或 --replay 同用")
    if (offline or args.history) and not path.is_file():
        parser.error("尚无本地采集库，先核对来源并使用 --write 写入")
    if args.history is not None:
        if args.symbols or args.tracked or args.start or args.end or offline or not re.fullmatch(r"[0-9a-f]{64}", args.history):
            parser.error("--history 只接受单个 record_id，不与其他参数组合")
        with closing(InformationRepository(path, read_only=True)) as repo:
            versions = repo.history(args.history)
        print(json.dumps({"versions": versions, "gaps": {} if versions else {"record": "not_found"}}, ensure_ascii=False))
        if not versions:
            raise SystemExit(1)
        return
    if bool(args.symbols) == args.tracked:
        parser.error("请指定股票代码或 --tracked，不能同时指定")
    if not args.start or not args.end or not args.start <= args.end <= datetime.now(ZoneInfo("Asia/Shanghai")).date():
        parser.error("日期范围无效或截止日晚于今天")
    symbols = args.symbols
    gaps = {}
    if args.tracked:
        tracked = tracking_set()
        gaps.update(tracked["gaps"])
        symbols = [item["standard_symbol"] for item in tracked["assets"]
                   if item["enabled"] and item["asset_type"] == "stock" and item["market"] == "cn_a"]
    master = SQLiteMasterDataRepository(DATABASE, read_only=True)
    results = {}
    notes = ["新闻是待核实候选。查询成功不代表来源完整，空结果不证明没有事件。"]
    if args.follow_up:
        from src.event_knowledge.follow_up import LIMITATION, follow_up
        notes.append(LIMITATION)
    with closing(InformationRepository(path, preview=not args.write, read_only=offline)) as repo:
        for symbol in dict.fromkeys(symbols):
            matches = [asset for asset in master.find_assets(standard_symbol=symbol, asset_type="stock")
                       if asset.market == "cn_a"]
            if not re.fullmatch(r"[0-9]{6}", symbol) or len(matches) != 1 or matches[0].status != "active":
                gaps[symbol] = "Unresolved, ambiguous or inactive A-share"
                continue
            if args.follow_up:
                results[symbol] = follow_up(repo, matches[0].asset_id, args.start.isoformat(), args.end.isoformat(),
                                            status=args.status or "open")
                continue
            if args.local:
                results[symbol] = repo.latest(matches[0].asset_id, args.start.isoformat(), args.end.isoformat())
                continue
            results[symbol] = collect(repo, matches[0], args.start.isoformat(), args.end.isoformat(),
                                      database=DATABASE if args.write else None, replay=args.replay)
            for source, result in results[symbol].items():
                if "error" in result:
                    gaps[f"{symbol}:{source}"] = result["error"]
    if not results:
        gaps["empty"] = "No eligible A-shares"
    action = ("用单个股票代码和 --review RECORD_ID 查看核对历史；--follow-up --status all 包含已结项。"
              if args.follow_up else "用 --history RECORD_ID 查修订，--replay 重查旧窗口。")
    print(json.dumps({"preview": not args.write and not offline, "local": offline, "results": results, "gaps": gaps,
                      "notes": notes,
                      "next_actions": ["核对缺口后重试。" if gaps else action]},
                     ensure_ascii=False))
    if gaps:
        raise SystemExit(1)


if __name__ == "__main__":
    main()