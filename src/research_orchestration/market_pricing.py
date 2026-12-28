"""Market pricing of one listing: rational value, what the market believes, and noise vs repricing.

Three layers answer the questions a buy or sell plan must settle before it is written:
valuation (how far the price is from the Agent's fair range, in implied growth), belief (what growth
the market has been paying for and how long it has held the current zone) and the move (whether a
fall is sector-wide, specific to the stock, or a pullback inside a long trend). The diagnosis gives
confirmation signposts with levels, so plans exit or restore the "belief" tranche on evidence
instead of on a price break. Design notes: docs/modules/6-编排/研究编排模块.md「市场定价诊断」.
"""

from __future__ import annotations

import math
import statistics
from datetime import date, timedelta
from typing import Any, Callable, Sequence

from src.fundamental_analysis.valuation_models import earnings_value_factor, implied_growth, present_value
from src.master_data import MARKET_HK, MARKET_US

from .exploration_models import HypothesisImpact, HypothesisImpactRecord

PEAK_WINDOW = 120
BETA_WINDOW = 120
MIN_BETA_SESSIONS = 60
SWING_K = 5
SHOCK_WINDOW = 60
SHOCK_SIGMA = 2.0
MIN_SHOCKS = 2
MATERIAL_DRAWDOWN = -0.10
RESIDUAL_WATCH = -0.10
RESIDUAL_REPRICING = -0.15
REBOUND_LAG = -0.03
CONFIRM_SESSIONS = 10
ZONE_BAND = 0.10
YEAR = 250
MIN_SESSIONS = 260
LOOKBACK_CALENDAR_DAYS = 660
VALUE_GRID = (0.10, 0.15, 0.20, 0.25, 0.30, 0.35)
DEFAULT_BENCHMARKS = {MARKET_US: "QQQ", MARKET_HK: "02800", None: "510300"}

STATE_LABELS = {
    "no_material_decline": "自高点回撤不足 10%：在正常波动范围内",
    "idiosyncratic_repricing": "个股被重新定价：相对基准明显走弱且已得到确认",
    "sector_repricing": "板块级重新定价进行中，个股自身未被单独下调",
    "pullback_in_trend": "长期趋势内的回调：更像波动",
    "undetermined": "未确认：信号互相矛盾，等确认条件",
}
STATE_READING = {
    "no_material_decline": "不需要区分波动与重新定价；按估值层处理仓位。",
    "idiosyncratic_repricing": "市场在撤回对这只标的本身的信念：信念仓按计划退出；回补只在合理区间内按估值分批，不因反弹追回。",
    "sector_repricing": "下跌来自板块整体：信念仓的去留看板块的确认条件（基准是否继续创新低、能否打破高点逐次降低），"
    "不因个股相对抗跌而加仓，也不因板块下跌把估值仓以外的部分清在低点。",
    "pullback_in_trend": "更像波动：信念仓不因下跌卖出；估值仓仍按合理区间处理。重新定价条件出现再改判。",
    "undetermined": "维持已定计划，不新增动作；盯 repricing_confirm 与 volatility_confirm 哪组先成立。",
}
PLAN_READING = (
    "仓位分两部分写进计划：估值仓（价格高于合理区间上沿的部分按估值减持，不等趋势确认）与信念仓"
    "（市场仍在为高于合理价值的预期付钱时保留的部分）。",
    "信念仓只按 signposts.repricing_confirm 退出、按 signposts.volatility_confirm 恢复上限；"
    "价格跌进合理区间不是卖出理由，而是按估值回补的观察位。",
    "确认条件写成执行计划的条件节点（价格水平用 prices --state 核对），并用 view_template 入账，让诊断本身被结算。",
)
GAPS = (
    "没有分析师一致预期及其上调下调：市场信念最直接的度量缺失，信念层只能用价格隐含增速与持续时间间接推断",
    "没有期权隐含波动率与偏斜、做空比例和资金流：看不到市场为下跌保护付了多少钱",
)

Valuation = Callable[[str, str | None, str], dict[str, Any]]


class MarketPricingService:
    def __init__(self, *, price_history: Any, valuation: Valuation | None = None) -> None:
        self.price_history = price_history
        self.valuation = valuation

    def run(
        self,
        symbol: str,
        *,
        end_date: str,
        market: str | None = None,
        asset_type: str | None = None,
        benchmark: str | None = None,
        peer: str | None = None,
        fair_low: float | None = None,
        fair_high: float | None = None,
        fair_growth: tuple[float, float] | None = None,
        earnings_comparison: dict[str, Any] | None = None,
        with_valuation: bool = True,
        allow_remote: bool = True,
    ) -> dict[str, Any]:
        start = (date.fromisoformat(end_date) - timedelta(days=LOOKBACK_CALENDAR_DAYS)).isoformat()
        gaps = list(GAPS)
        default_benchmark = benchmark is None
        benchmark = benchmark or DEFAULT_BENCHMARKS.get(market, DEFAULT_BENCHMARKS[None])
        listings = {}
        for role, code, kind in (("asset", symbol, asset_type), ("benchmark", benchmark, None), ("peer", peer, None)):
            if code is None:
                continue
            asset = self.price_history.resolve(code, market=market, asset_type=kind)
            history = self.price_history.history(
                asset, start_date=start, end_date=end_date, rows=True, allow_remote=allow_remote
            )
            if history.get("gaps"):
                gap = history["gaps"][-1]
                gaps.append(f"{code} 仅用 {gap['to_date']} 起的连续收益：{gap['reason']}")
            listings[role] = (history["asset"], [row for row in history.get("rows") or ()
                                                  if row.get("close") and row.get("total_return_level")])
        curve, model_error = None, None
        if with_valuation and self.valuation is not None:
            try:
                model = self.valuation(symbol, market, end_date)
                curve = growth_curve(model)
                if curve is None:
                    model_error = "估值模型没有可用曲线，无法换算隐含增速"
                    gaps.extend(model.get("gaps") or ())
            except Exception as exc:  # noqa: BLE001 - valuation is optional; its failure is a gap, not a crash
                model_error = f"{type(exc).__name__}: {exc}"
        if model_error:
            gaps.append("估值层缺失：" + model_error)
        if default_benchmark:
            gaps.append(f"未指定基准，用宽基 {benchmark}：行业因素会被算进个股，判断板块还是个股前用 --benchmark 换成行业 ETF")
        result = analyse(
            listings["asset"][1],
            listings["benchmark"][1],
            peer_rows=listings["peer"][1] if "peer" in listings else None,
            curve=curve,
            fair_low=fair_low,
            fair_high=fair_high,
            fair_growth=fair_growth,
        )
        asset, bench = listings["asset"][0], listings["benchmark"][0]
        result["asset"] = asset
        result["benchmark"] = bench
        result["peer"] = listings["peer"][0] if "peer" in listings else None
        result["view_template"] = view_template(result["state"]["code"], asset, bench, result["as_of"])
        result["gaps"] = gaps + result.pop("analysis_gaps")
        if earnings_comparison is not None:
            comparison = compare_earnings_bases(
                price=result["close"], as_of=result["as_of"], inputs=earnings_comparison,
            )
            result["earnings_comparison"] = comparison
            result["gaps"].extend(comparison["gaps"])
        return result


def compare_earnings_bases(*, price: float, as_of: str, inputs: dict[str, Any]) -> dict[str, Any]:
    """Hold one quoted share, payout path and horizon fixed; vary only normalized unit earnings.

    Use the quote currency and one common scale for shares, earnings and units. Each
    base and the separate observed period need period, published_on, evidence_ref,
    basis (adjusted_net_income or net_income), earnings and units. Unit values are
    in hundredths of the quote currency. A crossing is not an investment decision.
    """
    if not isinstance(inputs, dict):
        raise ValueError("earnings_comparison must be a JSON object")
    cutoff = date.fromisoformat(as_of)
    gaps: list[str] = []
    basis = inputs.get("basis")
    unit = inputs.get("unit")
    if basis not in ("adjusted_net_income", "net_income") or not isinstance(unit, str) or not unit.strip():
        raise ValueError("请指定归母盈利口径 basis (adjusted_net_income/net_income) 和业务量单位 unit")
    path = {key: inputs.get(key) for key in ("growth", "payout", "discount_rate", "terminal_growth", "years")}
    shares, volume = inputs.get("shares"), inputs.get("first_year_units")
    for key, value in {"price": price, "shares": shares, "first_year_units": volume, **path}.items():
        if value is None:
            gaps.append(f"缺少 {key}，不能完成首年单位盈利比较")
        elif type(value) not in (int, float) or not math.isfinite(value) or (
            key in ("price", "shares", "first_year_units") and value <= 0
        ):
            raise ValueError(f"无效的定价输入：{key}")
    factor = earnings_value_factor(**path) if all(value is not None for value in path.values()) else None
    required = price * shares / factor if price and shares and factor else None
    threshold = 100 * required / volume if required is not None and volume else None

    def measure(row: Any, label: str) -> dict[str, Any] | None:
        if not isinstance(row, dict) or not all(
            isinstance(row.get(key), str) and row[key].strip() for key in ("period", "published_on", "evidence_ref")
        ):
            gaps.append(f"{label}缺少期间、披露日期或原件引用")
            return None
        if any(key in row for key in (*path, "price", "shares", "first_year_units")):
            raise ValueError(f"{label}不能单独设置报价、股数、预测业务量或估值路径")
        if date.fromisoformat(row["published_on"]) > cutoff:
            gaps.append(f"{label}在报价日后披露，不能使用")
            return None
        if row.get("unit", unit) != unit:
            gaps.append(f"{label}业务量单位与 {unit} 不同，不能直接比较")
            return None
        if row.get("basis") != basis:
            gaps.append(f"{label}与 {basis} 口径不同，不能用收入或其他利润替代")
            return None
        earnings, units = row.get("earnings"), row.get("units")
        if not all(type(value) in (int, float) and math.isfinite(value) for value in (earnings, units)) or units <= 0:
            gaps.append(f"{label}缺少有效的同期间盈利和业务量")
            return None
        per_unit = earnings * 100 / units
        return {
            **row, "per_unit": per_unit,
            "required_minus_per_unit": None if threshold is None else threshold - per_unit,
        }

    observed = measure(inputs.get("observed"), "实绩")
    bases = inputs.get("bases", [])
    if not isinstance(bases, list):
        raise ValueError("bases must be a list of earnings observations")
    scenarios = []
    for index, row in enumerate(bases, 1):
        measured = measure(row, f"基数 {index}")
        if measured is None:
            continue
        if measured["earnings"] <= 0:
            gaps.append(f"{measured['period']} 盈利非正，不适用固定分配增长模型")
            continue
        first = measured["earnings"] * volume / measured["units"] if volume is not None else None
        value = first * factor / shares if first is not None and factor and shares else None
        scenarios.append({
            **measured, "first_year_earnings": first, "value_per_share": value,
            "covers_price": value >= price if value is not None and price is not None else None,
        })
    periods = {item["period"].strip() for item in scenarios}
    if len(periods) < 2 or len(periods) != len(scenarios):
        gaps.append("至少需要两个有依据的不同基期，不能推定选择不变")
    reversal = None
    if threshold is not None and len(periods) == len(bases) and len(periods) >= 2:
        reversal = len({item["covers_price"] for item in scenarios}) > 1
    evidence = [*scenarios, observed] if observed else scenarios
    if reversal is True:
        action = "核查哪一基期可持续，未裁决前将翻转登记为 conflict"
    elif reversal is False:
        action = "补齐实绩后核实选择是否不变" if gaps else "说明选择不变的依据和局限，不把覆盖报价当作买入结论"
    else:
        action = "补齐同口径基期和模型条件后重算，不能登记为 no_reversal"
    return {
        "as_of": as_of, "price": price, "shares": shares, "first_year_units": volume,
        "basis": basis, "unit": unit, "path": path, "required_first_year_earnings": required,
        "required_per_unit": threshold, "observed": observed, "scenarios": scenarios,
        "reversal": reversal, "gaps": gaps,
        "evidence_refs": list(dict.fromkeys(item["evidence_ref"] for item in evidence)),
        "next_actions": [action],
        "note": "单位值为报价货币的百分之一。集团盈利摊到业务量，不是分部利润；跨期差额仅提示调查，不是同比增量。",
    }


def earnings_comparison_impact(
    comparison: dict[str, Any], *, hypothesis_id: str, rationale: str,
) -> HypothesisImpactRecord:
    """Attach a reviewed price-coverage comparison to the affected thesis.

    Use only when coverage determines the choice. Explain what can distinguish
    the bases if unresolved, or why the choice holds. Include evidence_refs
    plus the quote and model sources in the finding and its round.
    """
    reversal = comparison.get("reversal")
    if not isinstance(reversal, bool) or (not reversal and comparison["gaps"]):
        raise ValueError("缺少可比证据，不能据此登记定价结论；请先处理 gaps")
    if not rationale.strip():
        raise ValueError("请说明待查条件或选择不变的依据")
    paths = "；".join(
        f"{row['period']} 基数估值 {row['value_per_share']:.4f}（{'覆盖' if row['covers_price'] else '不覆盖'}）"
        for row in comparison["scenarios"]
    )
    return HypothesisImpactRecord(
        hypothesis_id=hypothesis_id,
        impact=HypothesisImpact.CONFLICT if reversal else HypothesisImpact.NO_REVERSAL,
        rationale=f"{comparison['as_of']} 报价 {comparison['price']}，{paths}。{rationale}",
    )


def analyse(
    asset_rows: Sequence[dict[str, Any]],
    bench_rows: Sequence[dict[str, Any]],
    *,
    peer_rows: Sequence[dict[str, Any]] | None = None,
    curve: dict[str, Any] | None = None,
    fair_low: float | None = None,
    fair_high: float | None = None,
    fair_growth: tuple[float, float] | None = None,
) -> dict[str, Any]:
    """Rows are prices --rows items: date, close (traded price) and total_return_level."""

    bench_by_date = {row["date"]: row for row in bench_rows}
    rows = [(row, bench_by_date[row["date"]]) for row in asset_rows if row["date"] in bench_by_date]
    if len(rows) < MIN_SESSIONS:
        raise ValueError(f"标的与基准共同交易日只有 {len(rows)} 个，至少需要 {MIN_SESSIONS} 个（200 日均线与高点窗口）；用 prices 核对收益缺口")
    dates = [a["date"] for a, _ in rows]
    closes = [float(a["close"]) for a, _ in rows]
    levels = [float(a["total_return_level"]) for a, _ in rows]
    b_closes = [float(b["close"]) for _, b in rows]
    b_levels = [float(b["total_return_level"]) for _, b in rows]
    last = len(rows) - 1
    analysis_gaps: list[str] = []

    peak = max(range(max(0, len(rows) - PEAK_WINDOW), len(rows)), key=lambda i: closes[i])
    drawdown = levels[last] / levels[peak] - 1
    beta_end = peak if peak - max(1, peak - BETA_WINDOW) >= MIN_BETA_SESSIONS else last
    if beta_end == last:
        analysis_gaps.append(f"高点前不足 {MIN_BETA_SESSIONS} 个交易日，β 改用截至最后一天的 {BETA_WINDOW} 日")
    beta_start = max(1, beta_end - BETA_WINDOW + 1)
    x = _log_returns(b_levels, beta_start, beta_end)
    y = _log_returns(levels, beta_start, beta_end)
    beta, corr = _beta(x, y)
    asset_log = math.log(levels[last] / levels[peak])
    bench_log = math.log(b_levels[last] / b_levels[peak])
    residual = math.exp(asset_log - beta * bench_log) - 1
    since = None
    if last - peak >= 20:
        since = _beta(_log_returns(b_levels, peak + 1, last), _log_returns(levels, peak + 1, last))[0]

    sigma = statistics.pstdev(x) if len(x) > 1 else 0.0
    shocks = []
    for i in range(max(1, len(rows) - SHOCK_WINDOW), len(rows)):
        rb = math.log(b_levels[i] / b_levels[i - 1])
        if sigma and abs(rb) >= SHOCK_SIGMA * sigma:
            ra = math.log(levels[i] / levels[i - 1])
            shocks.append(
                {
                    "date": dates[i],
                    "benchmark_return": _r(math.exp(rb) - 1),
                    "asset_return": _r(math.exp(ra) - 1),
                    "residual": _r(math.exp(ra - beta * rb) - 1),
                }
            )
    ups = [item["residual"] for item in shocks if item["benchmark_return"] > 0]
    downs = [item["residual"] for item in shocks if item["benchmark_return"] < 0]
    up_mean = statistics.mean(ups) if ups else None
    rebound_lag = len(ups) >= MIN_SHOCKS and up_mean <= REBOUND_LAG

    a_swings, b_swings = swings(dates, closes), swings(dates, b_closes)
    a_trend, b_trend = _trend(a_swings), _trend(b_swings)
    ma50, ma200 = _ma(closes, 50), _ma(closes, 200)
    b_ma50 = _ma(b_closes, 50)
    ma200_before = sum(closes[-220:-20]) / 200
    below200 = _streak(closes, 200, below=True)
    above50 = _streak(closes, 50, below=False)
    bench_down = bool(b_trend["lower_highs"]) and b_closes[last] < b_ma50

    if drawdown > MATERIAL_DRAWDOWN:
        code = "no_material_decline"
    elif residual <= RESIDUAL_REPRICING and (below200 >= CONFIRM_SESSIONS or rebound_lag):
        code = "idiosyncratic_repricing"
    elif bench_down and residual > RESIDUAL_REPRICING:
        code = "sector_repricing"
    elif closes[last] > ma200 and residual > RESIDUAL_WATCH and not bench_down:
        code = "pullback_in_trend"
    else:
        code = "undetermined"
    reasons = [
        f"自 {dates[peak]} 高点 {closes[peak]:.2f} 总回报 {drawdown:+.1%}，同期基准 {math.exp(bench_log) - 1:+.1%}；"
        f"按 β {beta:.2f} 扣除基准后的超额 {residual:+.1%}",
        f"基准{'高点逐次降低且低于 50 日均线' if bench_down else '未同时出现高点逐次降低与跌破 50 日均线'}",
        f"收盘{'低于' if closes[last] < ma200 else '高于'} 200 日均线 {ma200:.2f}"
        + (f"（已连续 {below200} 日在下方）" if below200 else ""),
    ]
    if ups:
        reasons.append(f"近 {SHOCK_WINDOW} 日基准大涨 {len(ups)} 次，个股按 β 扣除后平均 {up_mean:+.1%}")
    watch = []
    if residual <= RESIDUAL_WATCH:
        watch.append(f"相对基准的超额 {residual:+.1%} 已低于 {RESIDUAL_WATCH:.0%}")
    latest_up = next((item for item in reversed(shocks) if item["benchmark_return"] > 0), None)
    if latest_up and latest_up["residual"] <= -0.05:
        watch.append(f"最近一次基准大涨日（{latest_up['date']}）个股按 β 扣除后跑输 {latest_up['residual']:.1%}")
    if a_trend["lower_highs"] and a_trend["lower_lows"]:
        watch.append("个股摆动高点与低点都在降低")
    if closes[last] < ma200:
        watch.append("收盘在 200 日均线下方")

    peer = _peer(dates, closes, peer_rows, peak) if peer_rows else None
    belief = _belief(dates, closes, ma200, ma200_before, curve)
    valuation = _valuation(closes[last], curve, fair_low, fair_high, fair_growth) if curve or fair_low or fair_high else None
    if valuation is None:
        analysis_gaps.append("没有估值模型也没有给合理区间：估值层只能由 Agent 另行给出")
    last_high = next((s for s in reversed(a_swings) if s["kind"] == "high"), None)
    b_last_high = next((s for s in reversed(b_swings) if s["kind"] == "high"), None)
    repricing = [
        _signpost("below_ma200", f"连续 {CONFIRM_SESSIONS} 个交易日收盘低于 200 日均线（现 {ma200:.2f}，均线随日移动）",
                  below200, below200 >= CONFIRM_SESSIONS, ma200),
        _signpost("residual", f"自高点以来按 β 扣除基准后的超额 ≤ {RESIDUAL_REPRICING:.0%}", _r(residual),
                  residual <= RESIDUAL_REPRICING, None),
        _signpost("rebound_lag", f"近 {SHOCK_WINDOW} 日至少 {MIN_SHOCKS} 次基准大涨日、个股平均跑输 ≥ {-REBOUND_LAG:.0%}",
                  None if up_mean is None else _r(up_mean), rebound_lag, None),
    ]
    # Swing points need k sessions on both sides, so the latest low may not be one yet; use the prior 20-day low.
    b_recent_low = min(b_closes[last - 20:last])
    repricing.append(
        _signpost("benchmark_new_low", f"基准收盘跌破前 20 个交易日最低收盘 {b_recent_low:.2f}，板块继续下行",
                  b_closes[last], b_closes[last] < b_recent_low, b_recent_low)
    )
    volatility = [
        _signpost("reclaim_ma50", f"连续 {CONFIRM_SESSIONS} 个交易日收盘高于 50 日均线（现 {ma50:.2f}）", above50,
                  above50 >= CONFIRM_SESSIONS, ma50),
    ]
    if last_high:
        volatility.append(
            _signpost("asset_higher_high", f"收盘突破最近摆动高点 {last_high['close']:.2f}（{last_high['date']}）",
                      closes[last], closes[last] > last_high["close"], last_high["close"])
        )
    if b_last_high:
        volatility.append(
            _signpost("benchmark_higher_high", f"基准收盘突破最近摆动高点 {b_last_high['close']:.2f}（{b_last_high['date']}），打破高点逐次降低",
                      b_closes[last], b_closes[last] > b_last_high["close"], b_last_high["close"])
        )
    return {
        "as_of": dates[last],
        "sessions": len(rows),
        "close": closes[last],
        "valuation": valuation,
        "belief": belief,
        "move": {
            "peak": {"date": dates[peak], "close": closes[peak]},
            "drawdown": _r(drawdown),
            "benchmark_return_since_peak": _r(math.exp(bench_log) - 1),
            "beta": _r(beta, 3),
            "beta_window": {"start": dates[beta_start], "end": dates[beta_end]},
            "correlation": _r(corr, 3),
            "beta_since_peak": None if since is None else _r(since, 3),
            "residual_since_peak": _r(residual),
            "shocks": shocks,
            "shock_summary": {
                "up": len(ups),
                "down": len(downs),
                "up_mean_residual": None if up_mean is None else _r(up_mean),
                "down_mean_residual": _r(statistics.mean(downs)) if downs else None,
            },
            "structure": {
                "asset": a_trend | {"recent": a_swings[-6:]},
                "benchmark": b_trend | {"recent": b_swings[-6:]},
            },
            "levels": {
                "ma50": _r(ma50, 2),
                "ma200": _r(ma200, 2),
                "benchmark_ma50": _r(b_ma50, 2),
                "sessions_below_ma200": below200,
                "sessions_above_ma50": above50,
            },
            "peer": peer,
            "watch": watch,
        },
        "state": {"code": code, "label": STATE_LABELS[code], "reasons": reasons, "reading": STATE_READING[code]},
        "signposts": {"repricing_confirm": repricing, "volatility_confirm": volatility},
        "plan_reading": list(PLAN_READING),
        "notes": [
            "三层分开读：valuation 是理性价值（Agent 的合理区间），belief 是市场在为多少增长付钱、这个价位持续了多久，"
            "move 判断下跌是板块、个股还是长期趋势内的回调。",
            "β 用高点前 120 个交易日的日对数总回报估计；超额 = 自高点以来个股对数收益 − β × 基准对数收益；"
            "大涨/大跌日是基准单日变动超过高点前日波动 2 倍的日子。阈值是诊断规则，不是经过验证的策略，"
            "用 view_template 入账让结论被结算。口径见 docs/modules/6-编排/研究编排模块.md「市场定价诊断」。",
        ],
        "analysis_gaps": analysis_gaps,
    }


def growth_curve(model: dict[str, Any]) -> dict[str, Any] | None:
    """The basis that converts a price into implied growth: SEC model (bases) or A-share reverse DCF (implied)."""

    assumptions, market = model.get("assumptions") or {}, model.get("market") or {}
    shares = market.get("shares")
    if not shares or "discount_rate" not in assumptions:
        return None
    common = {
        "discount_rate": float(assumptions["discount_rate"]),
        "terminal_growth": float(assumptions["terminal_growth"]),
        "years": int(assumptions["explicit_years"]),
        "shares": float(shares),
    }
    if "bases" in model:
        for item in model["bases"]:
            if model.get("requested_period_end") and item.get("period_end") != model["requested_period_end"]:
                continue
            if item.get("implied_growth") is not None:
                debt = 0.0
                if item["basis"] == "free_cash_flow":
                    if market.get("enterprise_value") is None or market.get("market_cap") is None:
                        continue
                    debt = float(market["enterprise_value"]) - float(market["market_cap"])
                return {"basis": item["basis"], "label": item["label"], "base": float(item["base_value"]),
                    "period_end": item.get("period_end"), "debt_adjust": debt} | common
        return None
    primary = model.get("primary_basis")
    for item in model.get("implied") or ():
        if item.get("implied_growth") is None or (primary and item["basis"] != primary):
            continue
        debt = float(market.get("net_debt") or 0.0) if item["target"] == "enterprise_value" else 0.0
        return {"basis": item["basis"], "label": item["label"], "base": float(item["base_value"]), "debt_adjust": debt} | common
    return None


def implied_growth_at(curve: dict[str, Any], price: float) -> float | None:
    return implied_growth(
        price * curve["shares"] + curve["debt_adjust"],
        curve["base"],
        discount_rate=curve["discount_rate"],
        terminal_growth=curve["terminal_growth"],
        years=curve["years"],
    )


def price_at_growth(curve: dict[str, Any], growth: float) -> float:
    value = present_value(
        curve["base"], growth, discount_rate=curve["discount_rate"], terminal_growth=curve["terminal_growth"], years=curve["years"]
    )
    return (value - curve["debt_adjust"]) / curve["shares"]


def swings(dates: Sequence[str], closes: Sequence[float], k: int = SWING_K) -> list[dict[str, Any]]:
    """Closes that are the unique highest or lowest within k sessions on each side."""

    points = []
    for i in range(k, len(closes) - k):
        window = closes[i - k:i + k + 1]
        if window.count(closes[i]) != 1:
            continue
        if closes[i] == max(window):
            points.append({"kind": "high", "date": dates[i], "close": closes[i]})
        elif closes[i] == min(window):
            points.append({"kind": "low", "date": dates[i], "close": closes[i]})
    return points


def view_template(code: str, asset: dict[str, Any], bench: dict[str, Any], as_of: str) -> dict[str, Any] | None:
    """A system view the diagnosis implies, for record-view; None when the state predicts nothing."""

    expires = (date.fromisoformat(as_of) + timedelta(days=180)).isoformat()
    name, bench_name = asset.get("name") or asset["symbol"], bench.get("name") or bench["symbol"]
    base = {
        "view_id": f"view:system:market-pricing:{asset['symbol']}:{as_of}",
        "subject_type": "asset",
        "origin": "system",
        "horizon": "medium_short",
        "as_of_date": as_of,
        "expires_on": expires,
        "confidence": "low",
        "support_refs": [f"market-pricing:{asset['symbol']}:{as_of}"],
    }
    if code == "idiosyncratic_repricing":
        return base | {
            "subject_id": asset["asset_id"],
            "proposition": f"{name} 未来 90–180 天跑输 {bench_name}（市场定价诊断：个股被重新定价）",
            "claim": {"metric_key": "total_return", "comparison": "underperform"},
            "settlement_rule": {"method": "price_relative", "observed_id": asset["asset_id"], "benchmark_id": bench["asset_id"]},
            "falsifiers": ["连续 10 个交易日收盘高于 50 日均线并突破最近摆动高点"],
        }
    if code == "sector_repricing":
        return base | {
            "view_id": f"view:system:market-pricing:{bench['symbol']}:{as_of}",
            "subject_id": bench["asset_id"],
            "proposition": f"{bench_name} 未来 90–180 天总回报为负（市场定价诊断：板块级重新定价延续）",
            "claim": {"metric_key": "total_return", "comparison": "below", "threshold": "0"},
            "settlement_rule": {"method": "price_relative", "observed_id": bench["asset_id"]},
            "falsifiers": ["基准收盘突破最近摆动高点，打破高点逐次降低"],
        }
    if code == "pullback_in_trend":
        return base | {
            "subject_id": asset["asset_id"],
            "proposition": f"{name} 未来 90–180 天总回报为正（市场定价诊断：长期趋势内的回调）",
            "claim": {"metric_key": "total_return", "comparison": "above", "threshold": "0"},
            "settlement_rule": {"method": "price_relative", "observed_id": asset["asset_id"]},
            "falsifiers": ["连续 10 个交易日收盘低于 200 日均线"],
        }
    return None


def _valuation(
    price: float,
    curve: dict[str, Any] | None,
    fair_low: float | None,
    fair_high: float | None,
    fair_growth: tuple[float, float] | None,
) -> dict[str, Any]:
    payload: dict[str, Any] = {"price": price}
    if curve is not None:
        payload["basis"] = curve["label"]
        if curve.get("period_end"):
            payload["period_end"] = curve["period_end"]
        payload["implied_growth"] = _optional(implied_growth_at(curve, price))
        payload["value_by_growth"] = {f"{g:.0%}": round(price_at_growth(curve, g), 2) for g in VALUE_GRID}
        payload["assumptions"] = {k: curve[k] for k in ("discount_rate", "terminal_growth", "years")}
        if fair_growth is not None:
            fair_low, fair_high = (round(price_at_growth(curve, g), 2) for g in sorted(fair_growth))
    if fair_low is None or fair_high is None:
        payload["fair_range"] = None
        return payload
    low, high = sorted((float(fair_low), float(fair_high)))
    position = "above" if price > high else "below" if price < low else "inside"
    payload["fair_range"] = {
        "low": low,
        "high": high,
        "source": "fair_growth" if fair_growth is not None else "fair_price",
        "position": position,
        "premium_to_high": _r(price / high - 1),
        "discount_to_low": _r(price / low - 1),
        "implied_growth_low": _optional(implied_growth_at(curve, low)) if curve else None,
        "implied_growth_high": _optional(implied_growth_at(curve, high)) if curve else None,
    }
    return payload


def _belief(
    dates: Sequence[str], closes: Sequence[float], ma200: float, ma200_before: float, curve: dict[str, Any] | None
) -> dict[str, Any]:
    last = closes[-1]
    year = closes[-YEAR:]
    year_dates = dates[-YEAR:]
    low_band, high_band = last * (1 - ZONE_BAND), last * (1 + ZONE_BAND)
    first = next(i for i, value in enumerate(year) if value >= low_band)
    held = year[first:]
    low_i = min(range(len(year)), key=lambda i: year[i])
    high_i = max(range(len(year)), key=lambda i: year[i])
    points = [
        ("year_low", year_dates[low_i], year[low_i]),
        ("year_high", year_dates[high_i], year[high_i]),
        ("ma200", dates[-1], ma200),
        ("last", dates[-1], last),
    ]
    return {
        "zone": {"low": round(low_band, 2), "high": round(high_band, 2)},
        "share_of_year": {
            "below_zone": _r(sum(v < low_band for v in year) / len(year), 3),
            "in_zone": _r(sum(low_band <= v <= high_band for v in year) / len(year), 3),
            "above_zone": _r(sum(v > high_band for v in year) / len(year), 3),
        },
        "zone_first_reached": year_dates[first],
        "sessions_since_reached": len(held) - 1,
        "share_held_since": _r(sum(v >= low_band for v in held) / len(held), 3),
        "ma200": round(ma200, 2),
        "ma200_change_20d": _r(ma200 / ma200_before - 1),
        "sessions_above_ma200_last_60": sum(
            1 for i in range(len(closes) - 60, len(closes)) if closes[i] > sum(closes[i - 199:i + 1]) / 200
        ),
        "implied_growth_path": [
            {"point": name, "date": day, "price": round(price, 2), "implied_growth": _optional(implied_growth_at(curve, price))}
            for name, day, price in points
        ]
        if curve
        else None,
    }


def _peer(dates: Sequence[str], closes: Sequence[float], peer_rows: Sequence[dict[str, Any]], peak: int) -> dict[str, Any] | None:
    peer_by_date = {row["date"]: float(row["close"]) for row in peer_rows}
    ratios = [(dates[i], closes[i] / peer_by_date[dates[i]]) for i in range(len(dates)) if dates[i] in peer_by_date]
    after = [item for item in ratios if item[0] >= dates[peak]]
    if not after:
        return None
    top = max(after, key=lambda item: item[1])
    bottom = min(after, key=lambda item: item[1])
    return {
        "ratio_at_peak": round(after[0][1], 4),
        "ratio_high_since_peak": {"date": top[0], "ratio": round(top[1], 4)},
        "ratio_low_since_peak": {"date": bottom[0], "ratio": round(bottom[1], 4)},
        "ratio_last": round(after[-1][1], 4),
        "change_since_peak": _r(after[-1][1] / after[0][1] - 1),
        "note": "比值高点若来自对照标的自身的利空（不是本标的走强），那段高点不能当作市场对本标的的信念锚",
    }


def _trend(points: Sequence[dict[str, Any]]) -> dict[str, Any]:
    highs = [p for p in points if p["kind"] == "high"][-2:]
    lows = [p for p in points if p["kind"] == "low"][-2:]
    return {
        "lower_highs": len(highs) == 2 and highs[1]["close"] < highs[0]["close"],
        "lower_lows": len(lows) == 2 and lows[1]["close"] < lows[0]["close"],
        "higher_highs": len(highs) == 2 and highs[1]["close"] > highs[0]["close"],
        "higher_lows": len(lows) == 2 and lows[1]["close"] > lows[0]["close"],
    }


def _signpost(key: str, condition: str, current: Any, met: bool, level: float | None) -> dict[str, Any]:
    return {"id": key, "condition": condition, "current": current, "met": bool(met), "level": None if level is None else round(level, 2)}


def _log_returns(levels: Sequence[float], start: int, end: int) -> list[float]:
    return [math.log(levels[i] / levels[i - 1]) for i in range(start, end + 1)]


def _beta(x: Sequence[float], y: Sequence[float]) -> tuple[float, float]:
    mx, my = statistics.mean(x), statistics.mean(y)
    sxx = sum((a - mx) ** 2 for a in x)
    syy = sum((b - my) ** 2 for b in y)
    sxy = sum((a - mx) * (b - my) for a, b in zip(x, y))
    if not sxx or not syy:
        return 1.0, 0.0
    return sxy / sxx, sxy / math.sqrt(sxx * syy)


def _ma(closes: Sequence[float], n: int) -> float:
    return sum(closes[-n:]) / n


def _streak(closes: Sequence[float], n: int, *, below: bool) -> int:
    count = 0
    for i in range(len(closes) - 1, n - 2, -1):
        average = sum(closes[i - n + 1:i + 1]) / n
        if (closes[i] < average) if below else (closes[i] > average):
            count += 1
        else:
            break
    return count


def _optional(value: float | None) -> float | None:
    return None if value is None else _r(value)


def _r(value: float, digits: int = 4) -> float:
    return round(float(value), digits)
