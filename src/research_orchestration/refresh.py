"""Maintain local research inputs. See docs/modules/1-数据/存储与统一访问模块.md."""

import argparse
from datetime import date, datetime, timedelta
import json
from functools import partial
from math import isfinite
from pathlib import Path
import re
import sqlite3
from tempfile import TemporaryDirectory
from zoneinfo import ZoneInfo

from src.data_src.models import DailyBar
from src.data_src.service import DataFetchService
from src.data_store import SQLiteDataStore
from src.master_data import MasterDataService, SQLiteMasterDataRepository
from src.data_access.models import (
    DATASET_DISCLOSURES, DATASET_INDEX_DAILY_BARS, DATASET_RESEARCH_REPORTS,
    DATASET_STOCK_DAILY_BARS, DATASET_STOCK_TOTAL_RETURN_BARS, AssetInput, DataAccessRequest,
)
from src.data_access.service import DataAccessService
from src.data_access.sqlite_repository import SQLiteDataAccessRepository


def _dates(bars, symbol, start, end):
    dates = set()
    for bar in bars:
        if bar.symbol != symbol or not start <= bar.trade_date <= end or bar.trade_date in dates:
            raise ValueError(f"{symbol}: unexpected symbol, date or duplicate bar")
        prices = (bar.open, bar.high, bar.low, bar.close)
        if not all(price is not None and isfinite(price) and price > 0 for price in prices):
            raise ValueError(f"{symbol}: invalid price on {bar.trade_date}")
        if not bar.low <= min(bar.open, bar.close) <= max(bar.open, bar.close) <= bar.high:
            raise ValueError(f"{symbol}: inconsistent prices on {bar.trade_date}")
        dates.add(bar.trade_date)
    if end not in dates:
        raise ValueError(f"{symbol}: missing requested closing date {end}; latest returned: {max(dates, default=None)}")
    return dates


def _research_inputs(stock, start, end, store, dates):
    from src.financial_data import SQLiteFinancialDataRepository
    from src.fundamental_analysis.dividends import DividendHistoryService
    from src.macro_data.service import MacroDataService
    from src.macro_data.sqlite_repository import SQLiteMacroDataRepository
    from src.sector_data.research import refresh_industry

    def since(days):
        return (date.fromisoformat(end) - timedelta(days=days)).isoformat()

    master = MasterDataService(SQLiteMasterDataRepository(store.db_path))
    if master.get_asset(stock.asset_id) is None:
        master.register_asset(stock, source="local-cache", raw_symbol=stock.standard_symbol)
    access = DataAccessService(
        master_data=master, repository=SQLiteDataAccessRepository(store),
        fetch_service=DataFetchService(store, master_data_service=master),
        financial_repository=SQLiteFinancialDataRepository(store.db_path),
    )
    latest = {}
    gaps = {}
    events, error = DividendHistoryService(store.db_path).events(stock.standard_symbol)
    latest["dividend_ex_date"] = max((item.ex_date for item in events or ()
                                      if item.ex_date <= end and item.announce_date <= end), default=None)
    if error or not latest["dividend_ex_date"]:
        gaps["dividends"] = error or "No visible implemented distributions"
    series = MacroDataService(SQLiteMacroDataRepository(store.db_path)).get(
        "cgb_10y", start_date=since(60), end_date=end, as_of_date=end,
    )
    latest["cgb_10y"] = max((point.period_end for point in series.points), default=None)
    if not series.points or series.stale or series.provider_errors or series.conflicts:
        gaps["cgb_10y"] = {"stale": series.stale, "errors": series.provider_errors,
                           "conflicts": len(series.conflicts), "missing": not series.points}
    bundle = access.get_financial_bundle(asset_id=stock.asset_id, start_date=since(1095), end_date=end, as_of_date=end)
    if not bundle.complete:
        gaps["financials"] = bundle.errors or "Incomplete financial coverage"
    for dataset, records in bundle.records_by_dataset.items():
        latest[dataset] = max((row["published_at"] for row in records), default=None)
        if not latest[dataset]:
            gaps[dataset] = "No published financial observations"
    for dataset, source, field in ((DATASET_DISCLOSURES, "cninfo", "announcement_date"),
                                   (DATASET_RESEARCH_REPORTS, "eastmoney", "publish_date")):
        try:
            response = access.get(DataAccessRequest(
                asset=AssetInput(asset_id=stock.asset_id), dataset=dataset, start_date=since(548),
                end_date=end, as_of_date=end, remote_sources=(source,),
            ))
            latest[dataset] = max((row[field] for row in response.records), default=None)
            if not response.complete or not latest[dataset]:
                gaps[dataset] = response.error or "No verified metadata coverage"
        except (OSError, RuntimeError, ValueError) as error:
            gaps[dataset] = str(error)
    try:
        refresh_industry(store, master, stock.standard_symbol, start, end, dates, latest, gaps)
    except (ValueError, RuntimeError, OSError) as error:
        gaps["industry"] = str(error)
    return {"latest_dates": latest, "gaps": gaps}


def _check_research(stock, start, end, repository, expected):
    from src.cross_section import SQLiteCrossSectionRepository
    from src.financial_data import SQLiteFinancialDataRepository
    from src.financial_data.models import FINANCIAL_DATASETS
    from src.fundamental_analysis.dividends import DIVIDEND_MAX_AGE_DAYS, DividendHistoryService
    from src.macro_data.catalog import macro_series
    from src.macro_data.sqlite_repository import SQLiteMacroDataRepository

    def since(days):
        return (date.fromisoformat(end) - timedelta(days=days)).isoformat()

    database = repository.store.db_path
    symbol = stock.standard_symbol
    gaps = {}
    checked = {}
    financial = SQLiteFinancialDataRepository(database, read_only=True)
    documents = {DATASET_DISCLOSURES: repository.store.get_disclosure_documents,
                 DATASET_RESEARCH_REPORTS: repository.store.get_research_reports}
    for dataset in [*sorted(FINANCIAL_DATASETS), DATASET_DISCLOSURES, DATASET_RESEARCH_REPORTS]:
        first = since(1095 if dataset in FINANCIAL_DATASETS else 548)
        record = repository.find_fresh_coverage(
            asset_id=stock.asset_id, dataset=dataset, start_date=first,
            end_date=end, max_age_seconds=DataAccessRequest.max_age_seconds,
        )
        if not record:
            gaps[dataset] = "Missing or expired coverage"
            continue
        checked[dataset] = record.checked_at
        if dataset in documents:
            visible = documents[dataset](symbol, start_date=first, end_date=end)
        else:
            visible = financial.list_points(asset_id=stock.asset_id, dataset=dataset, start_date=first,
                                            end_date=end, as_of_date=end)
        if not visible:
            gaps[dataset] = "No visible records in window"
    dividends = DividendHistoryService(database, read_only=True).cached_snapshot(symbol)
    if dividends:
        checked["dividends"] = dividends[0]
    if not dividends or (date.today() - date.fromisoformat(dividends[0])).days > DIVIDEND_MAX_AGE_DAYS:
        gaps["dividends"] = "Missing or expired snapshot"
    elif not any(event.announce_date <= end and event.ex_date <= end for event in dividends[1]):
        gaps["dividends"] = "No visible implemented distributions"
    macro = SQLiteMacroDataRepository(database, read_only=True)
    rule = macro_series("cgb_10y").release_rule
    if any((row.published_at or rule.available_at(row.period_end)) <= end
           for row in macro.list_observations("cgb_10y", since(60), end)):
        checked["cgb_10y"] = macro.last_successful_fetch(
            "cgb_10y", since(60), end, max_age_seconds=DataAccessRequest.max_age_seconds,
        )
    if not checked.get("cgb_10y"):
        gaps["cgb_10y"] = "Missing visible yield or expired coverage"
    cross = SQLiteCrossSectionRepository(database, read_only=True)
    key = f"{symbol}:{end}"
    refs = cross.list_reference("sw_benchmark", key)
    if len(refs) != 1:
        gaps["sw_index"] = "No dated industry benchmark"
    else:
        ref = refs[0]
        rows = repository.store.get_index_daily_bars(ref["index_code"], start, end)
        observed = {row["trade_date"] for row in rows if row["close"] and isfinite(row["close"]) and row["close"] > 0}
        missing_dates = sorted(expected - observed) if expected is not None else None
        record = repository.find_fresh_coverage(asset_id=ref["asset_id"], dataset=DATASET_INDEX_DAILY_BARS,
                                                start_date=start, end_date=end,
                                                max_age_seconds=DataAccessRequest.max_age_seconds)
        if missing_dates or ref.get("continuous_through") != end or not record:
            gaps["sw_index"] = {"continuous_through": ref.get("continuous_through"),
                                "missing_dates": missing_dates, "full_fresh_coverage": bool(record)}
    group = cross.list_reference("sw_classification", key)
    if len(group) < 2 or not any(row["symbol"] == symbol for row in group):
        gaps["sw_classification"] = "No dated peer group"
    missing = [code for code in sorted({symbol, *(row["symbol"] for row in group)})
               if not cross.list_valuations(code, end, end)]
    if missing:
        gaps["stock_valuation"] = {"missing_on_cutoff": missing}
    return {"research_checks": checked, "gaps": gaps}


def _incremental(repository, asset, dataset, source, read, download, start, end, expected):
    symbol = asset.standard_symbol
    cutoff = datetime.now(ZoneInfo("UTC")) - timedelta(seconds=DataAccessRequest.max_age_seconds)
    records = [record for record in repository.list_sqlite_coverage(asset.asset_id, dataset, end)
               if record.source == source and record.range_end >= start]
    fresh = sorted((record for record in records if datetime.fromisoformat(record.checked_at) > cutoff),
                   key=lambda record: record.checked_at, reverse=True)
    cached = {}
    reused_checks = []
    if fresh:
        for row in read(symbol, start, end):
            day = row["trade_date"]
            if row["source"].split(":")[0] != source:
                continue
            checked = next((record.checked_at for record in fresh if record.range_start <= day <= record.range_end), None)
            if not checked:
                continue
            bar = DailyBar(**{key: value for key, value in row.items() if key != "raw_json"})
            try:
                _dates([bar], symbol, day, day)
            except ValueError:
                continue
            if dataset == DATASET_STOCK_TOTAL_RETURN_BARS and not (
                bar.preclose and isfinite(bar.preclose) and bar.preclose > 0
            ):
                continue
            cached[day] = bar
            reused_checks.append(checked)
    ranges = []
    in_gap = False
    for day in sorted(expected):
        if day in cached:
            in_gap = False
            continue
        if not in_gap:
            ranges.append([day, day])
            in_gap = True
        else:
            ranges[-1][1] = day
    fetched = []
    for first, last in ranges if download else ():
        bars = download(symbol, first, last, source=source)
        _dates(bars, symbol, first, last)
        fetched.extend(bars)
    return [*cached.values(), *fetched], fetched, {
        "checked_at": max((record.checked_at for record in records), default=None),
        "oldest_reused_check": min(reused_checks, default=None),
        "reused_days": len(cached), "download_ranges": ranges,
        "stale": bool(records and not fresh),
    }


def refresh(symbol, start, end, *, store, fetch, write=False, total_return=False, research=False,
            incremental=False, check_local=False):
    """Verify matching trading dates before updating the stock and broad-market index."""
    if check_local and write:
        raise ValueError("A local check cannot write")
    if not re.fullmatch(r"[0-9]{6}", symbol):
        raise ValueError("Expected a six-digit A-share symbol")
    now = datetime.now(ZoneInfo("Asia/Shanghai"))
    if not date.fromisoformat(start) <= date.fromisoformat(end) <= now.date():
        raise ValueError("Invalid date range")
    if end == now.date().isoformat() and now.hour < 16:
        raise ValueError("Today's A-share session has not closed")
    master = SQLiteMasterDataRepository(store.db_path, read_only=True)

    def resolve(code, kind):
        matches = [asset for asset in master.find_assets(standard_symbol=code, asset_type=kind)
                   if asset.market == "cn_a"]
        if len(matches) != 1:
            raise ValueError(f"Unresolved or ambiguous {kind}: {code}")
        return matches[0]

    stock = resolve(symbol, "stock")
    index = resolve("000300", "index")
    repository = SQLiteDataAccessRepository(store)
    window = dict(market="cn_a", source="sina", start_date=start, end_date=end)
    if check_local:
        result = {"symbol": symbol, "first": start, "last": end, "written": False, "cache": {}, "gaps": {}}
        expected = (set(repository.get_trading_dates(**window))
                    if repository.has_trading_calendar_coverage(**window) else None)
        if research:
            result.update(_check_research(stock, start, end, repository, expected))
        if expected is None:
            result["gaps"]["calendar"] = "No verified local calendar for this window"
            return result
        if end not in expected:
            result["gaps"]["calendar"] = f"Not a trading day: {end}"
            return result
        series = [(stock, DATASET_STOCK_DAILY_BARS, "tencent", store.get_stock_daily_bars),
                  (index, DATASET_INDEX_DAILY_BARS, "tencent", store.get_index_daily_bars)]
        if total_return or research:
            series.append((stock, DATASET_STOCK_TOTAL_RETURN_BARS, "sina",
                           partial(store.get_total_return_bars, DATASET_STOCK_TOTAL_RETURN_BARS)))
        for asset, dataset, source, read in series:
            bars, _, check = _incremental(repository, asset, dataset, source, read, None, start, end, expected)
            result["cache"][dataset] = check
            if check["download_ranges"]:
                result["gaps"][dataset] = check["download_ranges"]
            unexpected = sorted({bar.trade_date for bar in bars} - expected)
            if unexpected:
                result["gaps"][dataset] = {"unexpected_dates": unexpected}
        return result
    calendar = fetch.fetch_trade_calendar(start, end, source="sina",
                                          timeout_seconds=DataAccessRequest.provider_timeout_seconds)
    days = {str(row["calendar_date"]): str(row["is_trading_day"]) for row in calendar}
    span = (date.fromisoformat(end) - date.fromisoformat(start)).days + 1
    if len(days) != span or len(calendar) != span or not all(
        start <= day <= end and flag in ("0", "1") for day, flag in days.items()
    ):
        raise ValueError("Incomplete trading calendar")
    expected = {day for day, flag in days.items() if flag == "1"}
    if end not in expected:
        raise ValueError(f"Not a trading day: {end}")
    checks = {}
    updates = []

    def load(asset, dataset, source, read, download, save):
        if incremental:
            bars, changed, checks[dataset] = _incremental(
                repository, asset, dataset, source, read, download, start, end, expected,
            )
        else:
            bars = changed = download(asset.standard_symbol, start, end, source=source)
        updates.append((asset, dataset, source, save, changed))
        return bars

    stock_bars = load(stock, DATASET_STOCK_DAILY_BARS, "tencent", store.get_stock_daily_bars,
                      fetch.fetch_a_share_daily_bars, store.upsert_stock_daily_bars)
    dates = _dates(stock_bars, symbol, start, end)
    index_bars = load(index, DATASET_INDEX_DAILY_BARS, "tencent", store.get_index_daily_bars,
                      partial(fetch.fetch_index_daily_bars, exchange=index.exchange), store.upsert_index_daily_bars)
    benchmark_dates = _dates(index_bars, index.standard_symbol, start, end)
    if dates != benchmark_dates:
        raise ValueError(f"Stock and benchmark dates differ (possible suspension): {sorted(dates ^ benchmark_dates)}")
    if dates != expected:
        raise ValueError(f"Bars disagree with the trading calendar: {sorted(dates ^ expected)}")
    returns = []
    if total_return or research:
        returns = load(stock, DATASET_STOCK_TOTAL_RETURN_BARS, "sina",
                   partial(store.get_total_return_bars, DATASET_STOCK_TOTAL_RETURN_BARS),
                   partial(fetch.fetch_total_return_bars, fund=False),
                   partial(store.upsert_total_return_bars, DATASET_STOCK_TOTAL_RETURN_BARS))
        if _dates(returns, symbol, start, end) != expected:
            raise ValueError("Total-return bars disagree with the trading calendar")
        if any(not bar.preclose or not isfinite(bar.preclose) or bar.preclose <= 0 for bar in returns):
            raise ValueError("Invalid total-return reference close")
    if write:
        repository.save_trading_calendar(**window, rows=calendar)
        for asset, dataset, source, save, changed in updates:
            if changed:
                save(changed)
            oldest = checks.get(dataset, {}).get("oldest_reused_check")
            if oldest:
                for first, last in checks[dataset]["download_ranges"]:
                    repository.mark_coverage(asset_id=asset.asset_id, dataset=dataset, start_date=first,
                                             end_date=last, source=source)
            if changed or not repository.find_fresh_coverage(
                asset_id=asset.asset_id, dataset=dataset, start_date=start, end_date=end,
                max_age_seconds=DataAccessRequest.max_age_seconds,
            ):
                repository.mark_coverage(asset_id=asset.asset_id, dataset=dataset, start_date=start,
                                         end_date=end, source=source,
                                         checked_at=datetime.fromisoformat(oldest) if oldest else None)
    extra = {}
    if research:
        if write:
            extra = _research_inputs(stock, start, end, store, dates)
        else:
            scratch = Path(__file__).resolve().parents[2] / "temp"
            scratch.mkdir(exist_ok=True)
            with TemporaryDirectory(dir=scratch) as folder:
                extra = _research_inputs(stock, start, end, SQLiteDataStore(Path(folder) / "preview.sqlite3"), dates)
    return {"symbol": symbol, "benchmark": index.standard_symbol, "source": "tencent", "calendar": "sina",
            "first": min(dates), "last": max(dates), "trading_days": len(dates), "written": write,
            "total_return_days": len(returns), **({"cache": checks} if incremental else {}), **extra}


def refresh_batch(symbols, start, end, *, store, fetch, **options):
    """Process explicitly supplied A-shares once each, isolating per-symbol failures."""
    results = []
    for symbol in dict.fromkeys(symbols):
        try:
            result = refresh(symbol, start, end, store=store, fetch=fetch, **options)
        except (ValueError, RuntimeError, OSError, sqlite3.Error) as error:
            result = {"symbol": symbol, "gaps": {"refresh": f"{type(error).__name__}: {error}"}}
        if result.get("gaps"):
            result["next_actions"] = [
                "核对缺口，确认允许联网写入后，去掉 --check-local 并加 --incremental --write 补取。"
                if options.get("check_local") else "核对来源和交易日期，修复后仅重试有缺口的标的。"
            ]
        results.append(result)
    return results


def main():
    parser = argparse.ArgumentParser(
        description="核对已登记 A 股与沪深 300 的腾讯日线。默认只检查，加 --write 更新本地 SQLite。",
        epilog="示例：python -m src.data_access.refresh 600519 --start 2024-12-18 --end 2026-12-18 --research --check-local；确认后将 --check-local 换成 --incremental --write。",
    )
    parser.add_argument("symbol", nargs="+", help="已登记的六位 A 股代码，可用空格分隔多个，按代码去重")
    parser.add_argument("--start", required=True, type=date.fromisoformat, help="起始日 YYYY-MM-DD")
    parser.add_argument("--end", required=True, type=date.fromisoformat, help="已收盘交易日 YYYY-MM-DD")
    parser.add_argument("--write", action="store_true", help="核对通过后写入，不发布到 daily_data")
    parser.add_argument("--incremental", action="store_true", help="按交易日复核有效缓存，只下载缺失、异常或过期的行情区间")
    parser.add_argument("--check-local", action="store_true", help="仅检查本地覆盖和待补区间，不联网、不写入；可搭配 --research")
    parser.add_argument("--total-return", action="store_true", help="同时校验新浪复权参考价与交易日")
    parser.add_argument("--research", action="store_true", help="包含复权、分红、国债、财报、公告和研报；当日另维护申万基准和同行估值。分项更新，缺口见 gaps")
    args = parser.parse_args()
    if args.check_local and (args.write or args.incremental):
        parser.error("--check-local 不能与 --write 或 --incremental 同用")
    store = SQLiteDataStore(read_only=not args.write)
    results = refresh_batch(args.symbol, args.start.isoformat(), args.end.isoformat(), store=store,
                            fetch=None if args.check_local else DataFetchService(store), write=args.write,
                            total_return=args.total_return, research=args.research,
                            incremental=args.incremental, check_local=args.check_local)
    print(json.dumps(results[0] if len(results) == 1 else results, ensure_ascii=False))
    if any(result.get("gaps") for result in results):
        raise SystemExit(1)