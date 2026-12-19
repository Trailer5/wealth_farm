"""Local tracking projection. See docs/modules/1-数据/自动数据获取与daily_data模块.md."""

import argparse
from datetime import date
import json
from pathlib import Path
import re
import sqlite3

from src.data_access.refresh import refresh_batch
from src.data_store import SQLiteDataStore
from src.master_data import ASSET_TYPE_STOCK, SQLiteMasterDataRepository
from src.research_state import SQLiteResearchStateRepository


ROOT = Path(__file__).resolve().parents[2]
CONFIG = ROOT / "config/tracking.json"
DATABASE = ROOT / "data/database/wealth_farm.sqlite3"


def tracking_set(database=DATABASE, config=CONFIG):
    """Build the current identity-only projection, never a historical universe."""
    lists = json.loads(Path(config).read_text(encoding="utf-8"))
    if not isinstance(lists, dict) or set(lists) != {"public_list", "pinned"}:
        raise ValueError("Expected public_list and pinned only")
    sources = {}
    for source, ids in lists.items():
        if not isinstance(ids, list) or any(not isinstance(item, str) or not item.strip() or item != item.strip()
                                            for item in ids):
            raise ValueError(f"{source} must contain non-empty asset IDs")
        for asset_id in ids:
            sources.setdefault(asset_id, set()).add(source)
    state = SQLiteResearchStateRepository(database, read_only=True)
    for asset_id, source in state.tracking_sources():
        sources.setdefault(asset_id, set()).add(source)

    master = SQLiteMasterDataRepository(database, read_only=True)
    assets = []
    unresolved = []
    for asset_id, origins in sorted(sources.items()):
        asset = master.get_asset(asset_id)
        if asset is None:
            unresolved.append(asset_id)
            continue
        assets.append({
            "asset_id": asset.asset_id, "standard_symbol": asset.standard_symbol,
            "display_name": asset.display_name, "asset_type": asset.asset_type,
            "market": asset.market, "exchange": asset.exchange,
            "sources": sorted(origins), "enabled": asset.status == "active",
        })
    gaps = {}
    if unresolved:
        gaps["unresolved_asset_ids"] = unresolved
    if not sources:
        gaps["empty"] = "No tracking sources selected any assets"
    return {"assets": assets, "gaps": gaps}


def check_tracked(start, end, *, database=DATABASE, config=CONFIG):
    """Check local A-share research inputs without downloading or publishing anything."""
    result = tracking_set(database, config)
    symbols = []
    skipped = {}
    for asset in result["assets"]:
        symbol = asset["standard_symbol"]
        if not asset["enabled"]:
            skipped[asset["asset_id"]] = "inactive"
        elif asset["asset_type"] != ASSET_TYPE_STOCK or asset["market"] != "cn_a":
            skipped[asset["asset_id"]] = "unsupported"
        elif not re.fullmatch(r"[0-9]{6}", symbol):
            result["gaps"].setdefault("invalid_symbols", []).append(asset["asset_id"])
        else:
            symbols.append(symbol)
    result["skipped"] = skipped
    result["checks"] = refresh_batch(symbols, start, end, store=SQLiteDataStore(database, read_only=True),
                                     fetch=None, check_local=True, research=True)
    failed = [item["symbol"] for item in result["checks"] if item.get("gaps")]
    if failed:
        result["gaps"]["research"] = failed
    if not symbols:
        result["gaps"]["no_eligible_stocks"] = True
    return result


def main():
    parser = argparse.ArgumentParser(
        description="合并当前有效自选、非零持仓、公共列表与固定标的。只读本机，不联网、不发布。",
        epilog="示例：python -m src.daily_data.tracking --check-local --start 2024-12-18 --end 2026-12-18",
    )
    parser.add_argument("--config", type=Path, default=CONFIG, help="公共和固定标的配置，默认 config/tracking.json")
    parser.add_argument("--check-local", action="store_true", help="检查当前集合中启用的 A 股研究缓存，需同时指定起止日期")
    parser.add_argument("--start", type=date.fromisoformat, help="行情起始日 YYYY-MM-DD")
    parser.add_argument("--end", type=date.fromisoformat, help="已收盘交易日 YYYY-MM-DD，不改变当前集合的成员")
    args = parser.parse_args()
    if args.check_local:
        if not args.start or not args.end or args.start > args.end:
            parser.error("--check-local 需要有效的 --start 和 --end")
    elif args.start or args.end:
        parser.error("日期只用于 --check-local")
    try:
        result = (check_tracked(args.start.isoformat(), args.end.isoformat(), config=args.config)
                  if args.check_local else tracking_set(config=args.config))
    except (ValueError, OSError, sqlite3.Error) as error:
        result = {"gaps": {"tracking": str(error)}}
    if result["gaps"]:
        result["next_actions"] = ["核对本地跟踪配置和主数据。研究数据缺口请按标的检查 src.data_access.refresh --help。"]
    print(json.dumps(result, ensure_ascii=False))
    if result["gaps"]:
        raise SystemExit(1)


if __name__ == "__main__":
    main()