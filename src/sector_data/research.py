"""Dated Shenwan inputs for the manual A-share research refresh."""

from datetime import date, datetime, timedelta
from math import isfinite
from zoneinfo import ZoneInfo

from src.cross_section import CrossSectionService, SQLiteCrossSectionRepository
from src.data_access import SQLiteDataAccessRepository
from src.data_access.models import DATASET_INDEX_DAILY_BARS
from src.data_src.akshare import AkShareDataSource
from src.data_src.models import DailyBar
from src.data_src.service import DataFetchService
from .service import SectorDataService
from .sqlite_repository import SQLiteSectorDataRepository


def _classified_members(rows, members, symbol, end):
    latest = {}
    for row in rows:
        code = str(row["symbol"]).zfill(6)
        start = str(row["start_date"])[:10]
        updated = str(row["update_time"])[:10]
        if code not in members or start > end or updated > end:
            continue
        industry = str(row["industry_code"])
        if len(industry) != 6 or not industry.isdigit():
            continue
        if code not in latest or (start, updated) > latest[code][:2]:
            latest[code] = (start, updated, industry)
    if symbol not in latest:
        raise ValueError("No dated Shenwan classification for the stock")
    return [{"symbol": code, "industry_code": industry, "start_date": start, "update_time": updated}
            for code, (start, updated, industry) in latest.items() if industry == latest[symbol][2]]


def _benchmark_bars(fetch, sector, index, start, end, expected):
    bars = fetch.fetch_index_daily_bars(index.standard_symbol, start, end, exchange=index.exchange, source="sw")
    by_day = {bar.trade_date: bar for bar in bars if bar.symbol == index.standard_symbol
              and bar.trade_date in expected and bar.close and isfinite(bar.close) and bar.close > 0}
    missing = sorted(expected - by_day.keys())
    if missing and by_day:
        outcomes = sector.fetcher.level_metrics("一级行业", missing)
        for day in missing:
            rows = outcomes.get(day)
            if not isinstance(rows, list):
                continue
            for row in rows:
                close = row.get("close")
                if (row["index_code"] == index.standard_symbol and row["trade_date"] == day
                        and close and isfinite(close) and close > 0):
                    by_day[day] = DailyBar(index.standard_symbol, day, None, None, None, close,
                                           None, None, row["source"])
    if not by_day:
        raise ValueError("No Shenwan index closes in range")
    missing = sorted(expected - by_day.keys())
    last = max((day for day in by_day if not missing or day < missing[0]), default=None)
    return list(by_day.values()), last, missing


def refresh_industry(store, master, symbol, start, end, expected, latest, gaps):
    """Cache current membership only for its observation date, never as a historical universe."""
    if end != datetime.now(ZoneInfo("Asia/Shanghai")).date().isoformat():
        gaps["industry"] = "Current Shenwan membership cannot be backfilled for a historical date"
        return
    sector = SectorDataService(SQLiteSectorDataRepository(store.db_path), master_data=master)
    industry = sector.level1_industry(symbol)
    if industry is None:
        raise ValueError("Missing or ambiguous Shenwan level-one membership")
    members = {item.symbol: item for item in sector.members(industry.code, allow_remote=False)
               if not item.included_on or item.included_on <= end}
    if symbol not in members:
        raise ValueError("No effective Shenwan membership")
    index = sector.index_asset(industry.code, allow_remote=False)
    cross = CrossSectionService(SQLiteCrossSectionRepository(store.db_path))
    key = f"{symbol}:{end}"
    reference = {
        "symbol": symbol, "index_code": industry.code, "name": industry.name,
        "included_on": members[symbol].included_on, "asset_id": index.asset_id,
        "stock_name": members[symbol].name, "member_count": len(members),
    }
    try:
        bars, last, missing = _benchmark_bars(DataFetchService(store), sector, index, start, end, expected)
        store.upsert_index_daily_bars(bars)
        if last:
            SQLiteDataAccessRepository(store).mark_coverage(
                asset_id=index.asset_id, dataset=DATASET_INDEX_DAILY_BARS,
                start_date=start, end_date=last, source="sw",
            )
        latest["sw_index"] = max(bar.trade_date for bar in bars)
        latest["sw_continuous_through"] = last
        reference["continuous_through"] = last
        if missing:
            gaps["sw_index"] = {"missing_dates": missing, "continuous_through": last}
    except (ValueError, RuntimeError, OSError) as error:
        gaps["sw_index"] = str(error)
    cross.repository.replace_reference("sw_benchmark", key, [reference])
    symbols = [symbol]
    try:
        rows = AkShareDataSource().call_api("stock_industry_clf_hist_sw")
        group = _classified_members(rows, members, symbol, end)
        cross.repository.replace_reference("sw_classification", key, group)
        symbols = [row["symbol"] for row in group]
        latest["sw_classification"] = end
        if len(group) == 1:
            gaps["sw_classification"] = "No confirmed peers"
    except (ValueError, RuntimeError, OSError) as error:
        gaps["sw_classification"] = str(error)
    history = cross.valuation_history(symbols, start_date=(date.fromisoformat(end) - timedelta(days=366 * 8)).isoformat(),
                                      end_date=end)
    own = history["series"].get(symbol, [])
    latest["stock_valuation"] = own[-1]["trade_date"] if own else None
    if history["provider_errors"] or not own:
        gaps["stock_valuation"] = history["provider_errors"] or "No valuation history"