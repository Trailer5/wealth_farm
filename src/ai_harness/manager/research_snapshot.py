"""Project dated public observations from the local cache, never a decision brief."""

from datetime import date, datetime, timedelta
import json
from pathlib import Path
import re
import sys
from tempfile import TemporaryDirectory
from zoneinfo import ZoneInfo

from src.data_store import SQLiteDataStore
from src.event_intel import SQLiteEventIntelRepository
from src.financial_data import SQLiteFinancialDataRepository
from src.financial_data.models import FINANCIAL_DATASETS
from src.master_data import Asset, SQLiteMasterDataRepository


DATABASE = Path(__file__).resolve().parents[3] / "data/database/wealth_farm.sqlite3"


def _plan(asset: Asset, as_of: str, master, benchmark=None):
    from src.research_contracts import ResearchRequest
    from src.research_orchestration.capabilities import default_capability_registry
    from src.research_orchestration.request_planner import ResearchRequestPlanner
    from src.research_orchestration.routing_adapters import PlannerSubjectResolver, RegistryLaneSupport
    from src.research_routing import QuestionRouter
    from src.research_workflow import ResearchTaskFactory

    master.register_asset(asset, source="local-cache", raw_symbol=asset.standard_symbol)
    planner = ResearchRequestPlanner(master_data=master, task_factory=ResearchTaskFactory(master, benchmark_resolver=benchmark))
    router = QuestionRouter(subject_resolver=PlannerSubjectResolver(planner),
                            lane_support=RegistryLaneSupport(default_capability_registry()))
    request = ResearchRequest.from_dict({
        "request_id": f"local:{asset.standard_symbol}:{as_of}", "subject_type": "asset",
        "subject_refs": [{"text": asset.standard_symbol, "resolved_id": asset.asset_id}],
        "intents": ["evaluate"], "personalization": "none", "as_of_date": as_of,
    })
    return planner, router, request


def _valuation_inputs(symbol: str, as_of: str, database: Path, target: Path) -> dict:
    from dataclasses import replace
    from src.fundamental_analysis.dividends import DividendHistoryService
    from src.macro_data.catalog import macro_series
    from src.macro_data.sqlite_repository import SQLiteMacroDataRepository

    snapshot = DividendHistoryService(database, read_only=True).cached_snapshot(symbol)
    events = ()
    if snapshot is not None:
        fetched_on, records = snapshot
        events = tuple(event for event in records if event.announce_date <= as_of and event.ex_date <= as_of)
        if events:
            DividendHistoryService(target).save_snapshot(symbol, fetched_on, events)

    start = (date.fromisoformat(as_of) - timedelta(days=60)).isoformat()
    observations = SQLiteMacroDataRepository(database, read_only=True).list_observations("cgb_10y", start, as_of)
    rule = macro_series("cgb_10y").release_rule
    visible = [replace(item, raw={}) for item in observations
               if (item.published_at or rule.available_at(item.period_end)) <= as_of]
    if visible:
        SQLiteMacroDataRepository(target).upsert(visible, datetime.now(ZoneInfo("UTC")).isoformat())
    return {"dividend_ex_date": max((event.ex_date for event in events), default=None),
            "cgb_10y": max((item.period_end for item in visible), default=None)}


def _industry_inputs(symbol, as_of, database, container, store, provenance):
    from src.cross_section import SQLiteCrossSectionRepository
    from src.data_src.models import DailyBar
    from src.master_data import SW_INDEX_EXCHANGE
    from src.sector_data.models import IndustryMember, SwIndustry
    from src.valuation_position.service import VALUATION_METRICS

    source = SQLiteCrossSectionRepository(database, read_only=True)
    target = container.cross_section.repository
    key = f"{symbol}:{as_of}"
    refs = source.list_reference("sw_benchmark", key)
    group = source.list_reference("sw_classification", key)
    target.replace_reference("sw_classification", key, group)
    coverage = {}
    for code in {symbol, *(row["symbol"] for row in group)}:
        rows = source.list_valuations(code, date.min.isoformat(), as_of)
        if code == symbol:
            coverage["stock_valuation"] = max((row["trade_date"] for row in rows), default=None)
        else:
            rows = rows[-1:]
        target.upsert_valuations(code, [{field: row.get(field) for field in ("trade_date", *VALUATION_METRICS, "source")}
                                        for row in rows])
    if len(refs) != 1:
        return coverage
    ref = refs[0]
    code = ref["index_code"]
    indexes = SQLiteMasterDataRepository(database, read_only=True).find_assets(standard_symbol=code, asset_type="index")
    index = next((item for item in indexes if item.asset_id == ref["asset_id"] and item.exchange == SW_INDEX_EXCHANGE), None)
    if index is None:
        return coverage
    container.master_data.register_asset(index, source="local-cache", raw_symbol=code)
    sector = container.sector_data.repository
    sector.replace_industries([SwIndustry(code, ref["name"], 1, None, ref["member_count"])])
    sector.replace_members(code, [IndustryMember(symbol, ref["stock_name"], code, ref["included_on"])])
    rows = provenance.store.get_index_daily_bars(code, end_date=as_of)
    store.upsert_index_daily_bars(DailyBar(**{field: value for field, value in row.items() if field != "raw_json"})
                                  for row in rows)
    coverage["sw_index"] = max((row["trade_date"] for row in rows), default=None)
    coverage["sw_continuous_through"] = ref.get("continuous_through")
    for record in provenance.list_sqlite_coverage(index.asset_id, "index_daily_bars", as_of):
        container.data_access.repository.mark_coverage(
            asset_id=index.asset_id, dataset="index_daily_bars", start_date=record.range_start,
            end_date=min(as_of, record.range_end), source=record.source,
            checked_at=datetime.fromisoformat(record.checked_at),
        )
    return coverage


def _recipe(asset: Asset, as_of: str, database: Path) -> dict:
    from dataclasses import replace
    from src.benchmark_analysis.resolver import BROAD_MARKET_SYMBOL, DefaultBenchmarkResolver, SQLiteBenchmarkRepository
    from src.data_src.models import DailyBar, DisclosureDocument, ResearchReport
    from src.data_access.sqlite_repository import SQLiteDataAccessRepository
    from src.data_access.models import DATASET_STOCK_TOTAL_RETURN_BARS
    from src.research_orchestration.container import create_default_container
    from src.research_orchestration.routing_adapters import SingleAssetRecipeRunner
    from src.research_routing import RecipeExecutor
    from src.research_workflow import ResearchExecutionOptions

    class HistoricalRepository(SQLiteDataAccessRepository):
        def find_fresh_coverage(self, **query):
            """Replay verified ranges without treating the snapshot as a live refresh."""
            return super().find_fresh_coverage(**{**query, "max_age_seconds": None})

    scratch = DATABASE.parents[2] / "temp"
    scratch.mkdir(exist_ok=True)
    with TemporaryDirectory(dir=scratch, prefix="manager-recipe-") as directory:
        root = Path(directory)
        target = root / "public.sqlite3"
        container = create_default_container(target, root / "reports")
        master = container.master_data
        indexes = SQLiteMasterDataRepository(database, read_only=True).find_assets(
            standard_symbol=BROAD_MARKET_SYMBOL, asset_type="index")
        if len(indexes) == 1:
            master.register_asset(indexes[0], source="local-cache", raw_symbol=BROAD_MARKET_SYMBOL)
        benchmark = DefaultBenchmarkResolver(master_data=master, benchmark_repository=SQLiteBenchmarkRepository(target))
        planner, router, request = _plan(asset, as_of, master, benchmark)
        cache = SQLiteDataStore(database, read_only=True)
        store = SQLiteDataStore(target)
        provenance = SQLiteDataAccessRepository(cache)
        if as_of < datetime.now(ZoneInfo("Asia/Shanghai")).date().isoformat():
            container.data_access.repository = HistoricalRepository(store)
        copied = container.data_access.repository
        coverage = _valuation_inputs(asset.standard_symbol, as_of, database, target)
        coverage.update(_industry_inputs(asset.standard_symbol, as_of, database, container, store, provenance))
        for symbol, read, save in (
            (asset.standard_symbol, cache.get_stock_daily_bars, store.upsert_stock_daily_bars),
            (BROAD_MARKET_SYMBOL, cache.get_index_daily_bars, store.upsert_index_daily_bars),
        ):
            rows = read(symbol, end_date=as_of)
            coverage[symbol] = max((row["trade_date"] for row in rows), default=None)
            save(DailyBar(**{key: value for key, value in row.items() if key != "raw_json"}) for row in rows)
        returns = cache.get_total_return_bars(DATASET_STOCK_TOTAL_RETURN_BARS, asset.standard_symbol, end_date=as_of)
        coverage[DATASET_STOCK_TOTAL_RETURN_BARS] = max((row["trade_date"] for row in returns), default=None)
        store.upsert_total_return_bars(DATASET_STOCK_TOTAL_RETURN_BARS, (
            DailyBar(**{key: value for key, value in row.items() if key != "raw_json"}) for row in returns
        ))
        for dataset, read, save, model, date_field in (
            ("disclosures", cache.get_disclosure_documents, store.upsert_disclosure_documents, DisclosureDocument, "announcement_date"),
            ("research_reports", cache.get_research_reports, store.upsert_research_reports, ResearchReport, "publish_date"),
        ):
            rows = read(asset.standard_symbol, end_date=as_of)
            coverage[dataset] = max((row[date_field] for row in rows), default=None)
            save(model(**{key: value for key, value in row.items() if key != "raw_json"}) for row in rows)
        source = SQLiteFinancialDataRepository(database, read_only=True)
        financial = SQLiteFinancialDataRepository(target)
        financial.initialize()
        for dataset in sorted(FINANCIAL_DATASETS):
            points = source.list_points(asset_id=asset.asset_id, dataset=dataset, start_date=date.min.isoformat(),
                                        end_date=as_of, as_of_date=as_of)
            coverage[dataset] = max((point.published_at for point in points), default=None)
            financial.save_points([replace(point, raw={}) for point in points])
        datasets = [(asset.asset_id, name) for name in (
            "stock_daily_bars", DATASET_STOCK_TOTAL_RETURN_BARS, "disclosures", "research_reports", *FINANCIAL_DATASETS,
        )]
        if len(indexes) == 1:
            datasets.append((indexes[0].asset_id, "index_daily_bars"))
        bar_checks = []
        for asset_id, dataset in datasets:
            for record in provenance.list_sqlite_coverage(asset_id, dataset, as_of):
                if dataset == "stock_daily_bars" and record.range_end >= as_of:
                    bar_checks.append({"start": record.range_start, "checked_at": record.checked_at, "source": record.source})
                copied.mark_coverage(asset_id=asset_id, dataset=dataset, start_date=record.range_start,
                                     end_date=min(as_of, record.range_end), source=record.source,
                                     checked_at=datetime.fromisoformat(record.checked_at))
        options = ResearchExecutionOptions(
            allow_remote=False, chart_output_root=str(root / "charts"),
            industry_benchmark_end=coverage.get("sw_continuous_through"),
        )
        runner = SingleAssetRecipeRunner(planner=planner, pipeline=container.pipeline, inline_baseline=True,
                                         execution_options=options)
        executor = RecipeExecutor(router=router, single_asset=runner, ledger=container.ledger)
        return {"latest_cached_dates": coverage, "stock_coverage_at_cutoff": bar_checks,
            "recipe": executor.run(request).to_dict(),
                "limitation": "Offline anonymous baseline, not a final decision. Check individual steps, baseline_status, gaps and cached dates. Historical coverage is replayed without a freshness guarantee. Dated Shenwan peers and benchmark only; default asset profile, no growth classification, personal context or persistent handoff."}


def snapshot(request: dict, database: Path = DATABASE) -> dict:
    """Read one dated slice; caller supplies the result count and cannot select a file."""
    kind, end = request["kind"], request["as_of"]
    fields = {"route": {"symbol"}, "run-recipe": {"symbol"}, "prices": {"symbol"}, "events": {"symbol"},
              "financials": {"symbol", "dataset", "field"}, "news": {"query"}}
    required = fields[kind] | {"kind", "as_of"}
    if kind not in ("route", "run-recipe"):
        required.update(("start", "limit"))
    if set(request) != required or any(not isinstance(request[key], str) for key in required - {"limit"}):
        raise ValueError("invalid fields")
    if not isinstance(end, str) or date.fromisoformat(end).isoformat() != end or end > datetime.now(ZoneInfo("Asia/Shanghai")).date().isoformat():
        raise ValueError("invalid cutoff")
    result = {"local_only": True, "kind": kind, "as_of": end}
    symbol = request.get("symbol", "")
    if kind != "news":
        if not re.fullmatch(r"[0-9]{6}", symbol):
            raise ValueError("expected six-digit symbol")
        result["symbol"] = symbol
    if kind in ("route", "run-recipe", "financials", "events"):
        master = SQLiteMasterDataRepository(database, read_only=True)
        assets = [asset for asset in master.find_assets(standard_symbol=symbol, asset_type="stock") if asset.market == "cn_a"]
        if len(assets) != 1:
            return {**result, "gap": "unresolved_or_ambiguous_asset"}
        if kind == "run-recipe":
            return {**result, **_recipe(assets[0], end, database)}
        if kind == "route":
            from src.master_data import MasterDataService
            _, router, plan = _plan(assets[0], end, MasterDataService(SQLiteMasterDataRepository(":memory:")))
            return {**result, "routing": router.route(plan).to_dict(), "limitation":
                    "Planning only. Default asset profile; no industry, growth or personal context checks. No recipe executed."}
    start, limit = request["start"], request["limit"]
    if type(limit) is not int or limit <= 0:
        raise ValueError("invalid limit")
    if not isinstance(start, str) or date.fromisoformat(start).isoformat() != start or start > end:
        raise ValueError("invalid date range")
    result.update(start=start, limit=limit)
    if kind == "events":
        from contextlib import closing
        from src.daily_data.information_repository import InformationRepository
        from src.event_knowledge.follow_up import LIMITATION, follow_up

        path = database.with_name("information.sqlite3")
        result["limitation"] = LIMITATION
        if not path.is_file():
            return {**result, "rows": [], "has_more": False, "gap": "information_cache_missing"}
        with closing(InformationRepository(path, read_only=True)) as repository:
            rows = follow_up(repository, assets[0].asset_id, start, end)
    elif kind == "news":
        query = request["query"].strip()
        if not query or any(char in query for char in '%_"'):
            raise ValueError("expected literal title keywords")
        items = SQLiteEventIntelRepository(database, read_only=True).find_items(
            source="google_news", text=query, since=start, until=end, limit=limit + 1,
        )
        rows = [{"id": item.item_id, "title": item.title, "published_on": item.published_on,
                 "publisher": item.publisher, "url": item.url, "source": item.source} for item in items]
        result["query"] = query
        result["limitation"] = "Google News title matches are leads, not independent confirmation. Verify the original source."
    elif kind == "prices":
        bars = SQLiteDataStore(database, read_only=True).get_stock_daily_bars(symbol, start, end)
        bars.sort(key=lambda bar: bar["trade_date"], reverse=True)
        rows = [{key: bar[key] for key in ("trade_date", "open", "high", "low", "close", "volume", "amount", "source")}
                for bar in bars[:limit + 1]]
    else:
        dataset, field = request["dataset"], request["field"].strip()
        if dataset not in FINANCIAL_DATASETS or not field:
            raise ValueError("invalid dataset or field")
        points = SQLiteFinancialDataRepository(database, read_only=True).list_points(
            asset_id=assets[0].asset_id, dataset=dataset, field_name=field,
            start_date=start, end_date=end, as_of_date=end,
        )
        result.update(dataset=dataset, field=field)
        result["limitation"] = "Dates select reporting periods disclosed by as_of. Compare scope, units and revisions before combining values."
        rows = [{"report_period": point.report_period, "published_at": point.published_at,
                 "value": str(point.normalized_value), "scope": point.value_scope.value,
                 "unit": point.unit, "currency": point.currency, "source": point.source, "revision": point.revision}
                for point in reversed(points[-(limit + 1):])]
    has_more = len(rows) > limit
    if has_more:
        result["next_actions"] = ["More cached matches exist. Narrow the date range or increase limit before drawing conclusions about the full window."]
    return {**result, "rows": rows[:limit], "has_more": has_more, "gap": None if rows else "no_cached_match"}


if __name__ == "__main__":
    try:
        print(json.dumps(snapshot(json.load(sys.stdin)), ensure_ascii=False, allow_nan=False))
    except (KeyError, ValueError, TypeError, AttributeError):
        sys.exit("Invalid research query or cached record")