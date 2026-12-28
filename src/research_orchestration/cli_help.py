"""Long help texts (epilogs) of the research CLI: fields, examples, and how to read and cite outputs.

The Agent guidance in .agent/docs/research/ only gives the flow ("run X, then Y"); the details an
Agent needs while running a command live here and are printed by ``<command> --help``. Calculation
bases and design choices live in the module docs' design notes, referenced from these texts.
"""

from __future__ import annotations

_REQUEST = """\
请求 JSON（ResearchRequest，契约见 docs/modules/0-共享契约/研究契约模块.md）：
  必填 request_id（自定，唯一）、subject_type、subject_refs、intents、personalization、as_of_date
  可选 user_id、user_view（用户原话，只用于 intents 含 test_view 的观点检验，其他问题不要写）、
       depth（quick/standard/deep）、
       horizon（short/medium_short/medium_long/long）、personal_refs
  subject_refs: [{"text": "用户原话或代码", "resolved_id": "已确认的 ID，可省略"}]
    - 标的写代码（text 按代码解析）；确认身份后在 resolved_id 填 asset_id。本地没有的代码会自动补登，
      同一代码常对应股票、指数和基金。
    - 行业 sector:sw:<代码>[,<代码>...]；范围 index:<代码>、market:cn_a、symbols:<代码,...>。
    - 策略写已登记的策略 id（或完整的登记名），取自 strategy-archive；route 不解析策略，subjects 为空是正常的，
      run-recipe 执行时才匹配；没登记的说法会返回 needs_input 与可用模板。
    - 组合问题 subject_refs 留空；资金部署（portfolio + discover）把发现范围写在 subject_refs[0]（写法同行业与范围）。
  personal_refs：投资任务 mandate:<id>、约束 constraints:<id>（ID 取自 user-context）、
    偏好 preference:<id>（record-preference 返回的 personal_ref；--dry-run 返回的未入账，不要写）、
    原买入理由 thesis:<说明>。
  多个对象时按主对象构造一份请求；路由结果的 recipe_ids 列出相关配方。

问题形态 → subject_type / intents / personalization：
  市场或宏观现状            market|macro  understand            optional
  行业或主题现状            sector        understand            none
  这个标的怎么样、要不要买  asset         evaluate(+decide)     optional
  已持有标的怎么办          asset         decide                required
  策略好不好                strategy      evaluate              none
  组合改造                  portfolio     evaluate+plan         required
  现在值得把钱部署到哪里    portfolio     discover(+plan)       required
  组合风险在哪里            portfolio     evaluate              required
  时间表或计划              portfolio     plan                  required
  复盘判断、偏好设得对不对  portfolio     review                required
  领域内找标的              sector        discover              optional
  检验宏观/市场观点         macro|market  test_view             optional
  检验行业观点并推荐        sector        test_view+discover    required

  “我觉得……”（对市场、宏观、行业、标的的看法）是观点：user_view 写原文、intents 用 test_view、
  必须带 user_id；观点入账需要 horizon，缺少时路由会在 user_questions 里先问。
  “我觉得太保守了”是偏好表达，不是观点：走 record-preference。
  “组合改造”配方服务于“更激进/更稳”这类改变风险档位的请求，会先问含义；用户只问“现在买什么、钱放哪里”时用
  资金部署（只要求已记录的持仓和偏好）。用户最新的比例持仓里有现金行时，不再问未投资现金。
  示例：{"request_id": "q-market-2026-10-26", "subject_type": "market", "subject_refs": [{"text": "A股"}],
         "intents": ["understand"], "personalization": "optional", "as_of_date": "2026-10-26",
         "user_id": "user:default", "depth": "quick"}
"""

_ROUTE = _REQUEST + """
输出：recipe_ids、steps（每步 status 与 description）、元素覆盖、gaps（只列元素与系统模块编号，
缺什么看 status 不是 available 的步骤的 description）、user_questions、avoid_checks。
"""

_RUN_RECIPE = """\
执行路由为 executable 或 partial 的配方中当前可执行的步骤。status=executed 只表示至少一步完成；
覆盖是否完整以 routing.status 和元素覆盖为准。每步有 status、summary、artifacts 和 next_actions。
组合配方用 --cash <元> 计入用户说出的未投资现金；日期取请求的 as_of_date。
行业发现配方 sector_discovery：筛选前用 --topic-input-json <路径或 -> 登记范围与点名线索来源，格式见
discover --help。不能和事件名称发现 --discovery-input-json 混用。看 strategy_funnel 的 topic_context
及 budget_limited_symbols，基础包失败也可按原 run_id 回查。

needs_input / blocked 照实转述（观点缺时间窗口、周期资源公司需要商品权重、benchmark_unavailable、
基础研究被阻断、偏好冲突等）。这些是工程或数据阻塞，不得绕过公共入口手工补齐。

标的配方：基础步骤 artifacts 里有 workflow_run_id 与 decision_brief_id，之后按 mainline.md 探索。

资金部署配方：plan_constraints（生效计划的约束与回避清单）→ plan_nodes（已到期与逾期节点，条件由 Agent 用
  plan-show 与 prices --state 核对）→ market_state（入账）→ risk_budget（权益空间）→ strategy_funnel 与
  multi_strategy_priority（写入漏斗运行与前 5 名基础包，范围 ≤300 只时约 15–20 分钟）→ candidate_fit
  （needs_input：Agent 挑候选后运行 adjustment-proposal --candidate）。回答顺序：条件已成立的既定动作 →
  各大类还能部署多少 → 未触发的计划条件与当前距离 → 新候选（研究邀请）。不按候选下买入结论。

策略配方（Q4）：逐个策略输出 strategy_spec（档案与状态）、selection_samples（只对选股策略是缺口，其余写“不适用”）、
  backtest_validation（完整验证，字段同 strategy-evaluate --help，evaluation_id 是验证记录）、regime_analysis、
  attempt_discount、forward_tracking。每次运行都会重跑完整验证并新增一条验证记录（不进研究账本，故
  ledger_entry_ids 为空）；处于“前向跟踪/启用”的策略顺带记录当天信号。未进入前向跟踪时 forward_tracking 为 gap，
  门槛已满足则 next_actions 给出迁移命令（是否迁移见 playbooks/strategy.md）。

基础包读法（按 profile）：
  高成长未盈利（high_growth_unprofitable，TTM 亏损且营收同比≥20%，或科创板 U 后缀且亏损；误判时用
  run-single --profile 纠正）：先写现金跑道与筹资依赖，再写营收增速、毛利率、研发费用率的逐期趋势，
  最后写“当前市值在终局净利率 5%/10%/15% 下隐含未来 10 年营收年增 X/Y/Z”并与近 3 年复合增速对照；
  不引用市盈率。跑道不含理财类金融资产（偏保守），不扣有息负债到期（偏乐观）；结论卡在跑道上时读
  最新定期报告的资产负债表和融资公告。适配输入类型 growth_runway；论点指标可用 revenue_growth、
  gross_margin、rd_intensity、cash_runway_years。
  场外基金（时点与仓位）：基础包有“申赎规则与交易成本”“费率累计拖累”“现任经理任期表现”“底层估值
  位置”四节。时点轨道必须有四类输入：fund_dealing_rule、valuation_regime、market_risk_state
  （可用 market-archive）、trading_calendar。下一可成交时间：下一交易日 15:00 前提交按当日净值成交；
  执行约束写确认天数和赎回费阶梯决定的最短持有期。估值写底层指数市盈率分位并注明是跟踪指数还是
  业绩基准的权益部分；没有估值序列时写“底层估值不可得”，不拿沪深300 代替。不预测净值，分批用定投
  或按估值分位分档。仓位：价格用最新单位净值、数量是份额、波动回撤用基金自身净值；约束快照的成交额
  一栏填日累计申购限额（无限额填基金规模的 10%），参与率填 1。长期持有用“费率累计拖累”与低费率
  ETF 比较；区分“现任组合任期”与“某位经理的连续管理期”。申赎规则是抓取当天的值。
  口径：docs/modules/3-分析工具/基金与ETF研究数据模块.md、估值与财务分析模块.md 的设计说明。
"""

_RECORD_VIEW = """\
把一条可证伪的观点入账（View JSON，小数一律写成字符串）。改写自用户原话时加
--supersedes-entry-id <原话条目 ID>；一个原话拆成多个指标时每个指标一条，都指向同一条原话。

字段：view_id（自定，唯一）、subject_type、subject_id（宏观 macro:cn，市场 market:cn_a，标的或指数写
asset_id）、origin（user/system）、user_id（仅用户观点）、proposition、horizon、as_of_date、expires_on、
confidence（low/medium/high）、claim、settlement_rule；可选 support_refs、counter_refs（建议
macro:<series_id>:<期>、账本条目 ID 或资料来源与日期）、base_rate_ref、
probability（{"low": "0.1", "high": "0.25"}）、falsifiers、implications。

指标类：settlement_rule = {"method": "metric_observation", "observed_id": "macro:<series_id>"}
  （series_id 取自 macro 目录；公司财务指标 fin:<asset_id>:<指标>；政策、事件和没有数据源的数值写 obs:<id>，
  先 define-observable 登记，写法与判定规则见 define-observable --help）。
  claim.metric_key：level（检查点前最新一期）、change（最新一期减观点日已发布值）、
  min_level / max_level（观点日之后发布各期的极值）、level_at:<期末日>（指定一期；累计口径序列如全年
  GDP 写 level_at:2026-12-31，不对它用极值）。comparison：above（严格大于）/ below（严格小于）；
  threshold 用序列自身单位（CPI 的 "0.5" 表示 0.5%）。只用检查点前已发布的数据，未发布记
  data_insufficient。检查点按时间窗口固定（中短期 +90、+180 天）；低频序列把 expires_on 设在目标期预计
  发布日（macro 目录的 release_rule）之后，会追加为最后一个检查点；以命令返回的检查点为准。
价格类：{"method": "price_relative", "observed_id": "<asset_id>"}（asset --symbol <代码> [--asset-type index]
  查询；美股 asset --symbol NVDA --market us，基准用同市场标的如 SMH、QQQ），claim.metric_key 为 total_return，阈值是小数收益（"-0.2" 表示 -20%）；只比较检查点时的区间收益，
  不是期间最大跌幅。行业观点用申万行业指数的 asset_id，相对判断的基准写沪深300 的 asset_id。
  sector_brief 的 view_templates 是每个行业一份的骨架（行业指数相对沪深300，claim 为 outperform）：
  填 proposition 与 expires_on；confidence 按用户语气（“肯定、一定”high，“可能、试试”low，未表达保留
  medium 并在回答里说明是默认值）；必要时改 comparison 或加 threshold（小数超额，如 "0.05"）。
系统自己的观点：origin=system，不带 user_id，必须写 falsifiers；概率区间写进 probability，回答中标注为
  Agent 判断。
没有定义的词（如“经济危机”）拆成一个或多个可观察指标。宏观事件的历史发生比例没有公共入口：可用
  macro --limit 0 自行计算，写明样本区间、样本数和独立事件数，标注“Agent 计算，未经确定性流程”，写入
  base_rate_ref。
示例：{"view_id": "view:user:<request_id>:pmi", "subject_type": "macro", "subject_id": "macro:cn",
  "origin": "user", "user_id": "<user_id>", "proposition": "未来半年制造业 PMI 至少一个月跌破 48",
  "horizon": "medium_short", "as_of_date": "<截止日>", "expires_on": "<截止日 + 180 天>",
  "confidence": "medium", "claim": {"metric_key": "min_level", "comparison": "below", "threshold": "48"},
  "settlement_rule": {"method": "metric_observation", "observed_id": "macro:pmi_manufacturing"}}
命令会拒绝不可结算的写法（未知序列、不支持的 metric_key、本地没有的标的）。入账后把改写后的命题告诉用户。
"""

_ARCHIVE = """\
生成档案并作为客观评估入账（同一截止日同一内容只入账一次，数据更新后内容不同则新增）。
市场档案：估值、股债性价比、利率与流动性、趋势、波动、宽度和两融；宏观档案：增长、通胀、货币与流动性、
信用和政策利率。各维度有数值、历史分位（窗口与样本数）、近期变化和 gaps。
读法：引用具体数值与分位，写明缺失维度（资金流、情绪、政策文本、外部环境）；标签只是分位分档，不是结论。
confidence 只反映已建维度是否取到、数据是否新鲜，不是判断可信度。估值类历史为月末值、当前值为最近交易日；
各维度历史长度不同（宽度约两年），以输出里的窗口与样本数为准。
"""

_MACRO = """\
不带 --series 列出目录（含 release_rule）；--series <id> 读取 CPI、PPI、PMI、GDP、M1/M2、信贷、社融、LPR、
Shibor、国债收益率和市场估值序列。默认只打印最近 24 期（point_count 是全部期数；--limit 0 打印全部）。
引用时写明期数、来源和 available_at；available_at_basis=inferred_conservative 的发布日是推定的，不写成官方
发布日；conflicts 非空时说明来源不一致；最新期明显滞后（如社融）时如实说明。这些是数据，不是系统判断。
"""

_ANALOG = """\
不带 --metric 列出可用指标。--metric <id> --as-of-date <截止日> [--band low,high] [--horizons 20,60,250]：
“指标处于相似分位时沪深300 之后 N 个交易日的收益分布”。只引用不重叠样本的统计并与 baseline 比较；
insufficient_samples 的周期不下结论。
"""

_ENTRY_TIMING = """\
已定交易在执行窗口内的节奏：研究先定买卖什么、多少、哪个窗口，本命令只回答窗口内“现在一次做完、分两批、
还是延后一半到窗口末”。--symbol <代码> [--asset-type exchange_fund|stock] [--market us|hk] --side buy|sell
--window-days <交易日，默认 21> [--as-of-date] [--years 15]。
读法：state 为当前状态（相对 60 日均值、60 日区间位置、近 250 日收益分档）；matched_on 为实际匹配的状态项
（样本不足时依次放宽）；samples.episodes 是近似独立的段数，少于 5 段时不倾斜。forward.<窗口>.state 与 baseline
比较：相似状态的窗口收益中位数比全部交易日低 1 个百分点以上，或价格更低的比例高 8 个百分点以上，记为偏弱。
recommendation.plan：front_load 现在一次做完；split_even 一半现在、一半在窗口中点；defer_part 一半现在、一半在窗口末
（买入时偏弱、卖出时偏强才延后）。tranches.about 按交易日折算的大致日期，以实际交易日为准。
confirmation_entry 是“等价格确认再买”相对立即买的价格差（正值表示更贵）与等待天数，只作为后续加仓批次的参考。
纪律：所有批次在窗口末前完成，不改变目标仓位、不替代退出线；延后的一半到窗口末必须执行，除非研究的退出或停止条件
已触发。影响很小时（交易占总资产比例 × 中位数差距 < 0.1%）照常执行即可，不必为择时改计划。
口径：docs/modules/6-编排/研究编排模块.md「入场时机」。
"""

_MARKET_PRICING = """\
制定或修改一笔买卖、仓位计划前的市场定价诊断：理性估值 → 市场信念支撑的定价 → 这段波动是短期噪音还是重新定价。
  --symbol <代码> [--market us|hk] --benchmark <同市场行业 ETF，如 AMD 用 SMH；默认 QQQ / 510300 / 02800>
  [--peer <最近的竞争对手，如 NVDA>] [--fair-low <元> --fair-high <元> | --fair-growth 0.20,0.25]
  [--earnings-comparison <JSON 文件或 - 从标准输入读>]
  [--no-valuation] [--end-date]。取约 660 个自然日的日线；美股与 A 股普通公司顺带跑估值模型。
  截止日当天还没收盘时 --end-date 写上一个交易日。
三层：
  valuation：现价隐含的增速（implied_growth）、各增速下每股价值（value_by_growth）；fair_range 是你给的合理区间，
    position=above|inside|below，premium_to_high 是高出上沿多少。合理区间来自研究，不由本命令给出。
  belief：市场在为多少增长付钱、这个价位撑了多久。implied_growth_path 给近一年低点、高点、200 日均线与现价的
    隐含增速（用当前股本与基数，反映价格变化对应的预期变化）；zone 是现价 ±10%，share_of_year 是近 250 日
    收盘在区间下、内、上的比例，zone_first_reached 与 share_held_since 说明这个价位是新共识还是长期共识。
  move：自近 120 日高点以来的总回报回撤、基准同期涨跌、β（高点前 120 日）、residual_since_peak（按 β 扣除基准后的
    超额：接近 0 是跟着板块跌，明显为负是个股自己的问题）、shocks（基准大涨大跌日个股的扣除后表现：
    大跌跟跌、大涨不跟是信念在退）、structure（摆动高低点是否逐次降低）、levels（50/200 日均线与连续天数）、
    peer（与对手的比值；比值高点若来自对手自身利空，那段高点不是信念锚）、watch（早期预警）。
state.code：no_material_decline（回撤 <10%）/ idiosyncratic_repricing（超额 ≤ −15% 且 200 日线下满 10 日或反弹持续
  跑输）/ sector_repricing（基准高点逐次降低且在 50 日线下，个股未被单独下调）/ pullback_in_trend（200 日线上、超额
  > −10%、板块未转弱）/ undetermined。reading 是该状态对计划的含义。
signposts：repricing_confirm 与 volatility_confirm 各项给出 condition、当前值 current、是否已成立 met 与价位 level。
  写进执行计划时把价位条件登记为条件节点（之后用 prices --state 的 ma_50/ma_200、收盘核对），超额与反弹类条件在复评时重跑本命令。
plan_reading：仓位分估值仓与信念仓——高于合理区间的部分按估值减，保留的信念仓只按 repricing_confirm 退出、按
  volatility_confirm 恢复上限；价格跌进合理区间是回补观察位而不是卖出理由。
view_template：该状态隐含的系统观点（record-view 的 JSON 骨架）；入账后诊断会被结算，阈值对不对靠结算检验。
  no_material_decline / undetermined 没有模板。
earnings_comparison（可选，普通公司单位盈利修复）：固定最后共同收盘、股数、首年业务量与分配路径，
  比较至少两个正常基期。独立于 fair_range 与自动估值，--no-valuation 仍可使用。示例仅说明格式，无默认参数：
  market-pricing --symbol <代码> --benchmark <行业 ETF> --end-date <日期> --earnings-comparison inputs.json
  {"basis":"adjusted_net_income","unit":"件","shares":10,"first_year_units":120,
   "growth":0.06,"payout":0.5,"discount_rate":0.09,"terminal_growth":0.02,"years":5,
   "bases":[{"period":"2022","published_on":"2023-03-10","evidence_ref":"报告甲","basis":"adjusted_net_income","earnings":16,"units":100},
            {"period":"2023","published_on":"2024-03-10","evidence_ref":"报告乙","basis":"adjusted_net_income","earnings":12,"units":110}],
   "observed":{"period":"2024H1","published_on":"2024-08-20","evidence_ref":"半年报","basis":"adjusted_net_income","earnings":6,"units":60}}
  用实际原件替换示例。金额与报价同币，股数、金额、件量统一倍率（如亿股、亿元、亿件）。basis 为扣非归母
  adjusted_net_income 或归母 net_income；每条盈利和件量取同一期间。首年末首次分配，第二年起增长，到第 years 年
  后进入永续期，固定分配比例贯穿全程。仅用于该路径有依据且股数可固定的比较，不代表市场共识或交易规则。
  required_per_unit、observed.per_unit 和差额 required_minus_per_unit 按报价货币的百分之一计，跨期差只用来提问。
  scenarios 逐项列出覆盖报价与否；reversal 为 true 表示跨过报价，false 只说明在所列基期同侧，null 是无法判定。
  先读 gaps、next_actions；主张依赖该比较时用 earnings_comparison_impact 交给探索，不能用收入变化抵补盈利差额。
gaps 必须写进回答：没有一致预期、期权与做空数据，信念层是从价格间接推断的。阈值是诊断规则，不是已验证的策略。
口径：docs/modules/6-编排/研究编排模块.md「市场定价诊断」。
"""

_POLITICAL_TRADES = """\
跟踪公开报道的政要及亲近人士（总统与家族、内阁成员、国会议员）的交易与持仓，按标的汇总成信号。
  --action people                跟踪名单（默认 6 组 + 自行登记）；track --json 登记或修改一人：
                                 {"person_id": "vance", "name": "JD Vance", "name_zh": "万斯", "role": "副总统",
                                  "watch_queries": ["en:Vance stock disclosure", "zh:万斯 持股"]}
  --action scan [--since] [--person trump,pelosi]  按每人的检索词查新闻（默认近 14 天）；items[].recorded 表示已被记录引用，
                                 unrecorded_item_ids 是还没读、没记的条目。检索结果不是事实：用 intel --read-items 读正文。
  --action record --json <path>  一篇报道里的每笔交易或持仓记一条（只追加；写错时新记一条并用 supersedes 指向旧 report_id）：
    {"person_id": "trump", "actor": "实际账户人（可省，如 Paul Pelosi、某议员）", "kind": "trade|holding",
     "ticker": "NVDA", "asset_name": "英伟达", "direction": "buy|sell|hold", "amount_low": "500001", "amount_high": "1000000",
     "trade_date": "交易日（持仓写截止日）", "disclosed_on": "申报日", "reported_on": "报道日",
     "evidence_refs": ["intel:<id>"], "note": "原文要点：金额区间、谁的账户、是否指数化管理、是否对冲"}
    holding 的 direction 写 hold；金额是美元、只写报道给出的区间（“最高 100 万”只填 amount_high）；trade_date 与 disclosed_on
    只写报道给出的（没有就省略并在 note 里说明，不推算），都不晚于 reported_on；reported_on 不早于最早的证据。同一内容只存一次。
  --action reports [--person] [--ticker] [--since]  已记录的当前报告（被更正的不列出）。
  --action signals [--tickers AMD,NVDA] [--window-days 120] [--as-of-date]
    按标的：buyers/sellers/holders、金额区间中点合计、median_lag_days（报道日距交易日）、signal：
    cluster_buy / cluster_sell（至少两人同向、无人反向）、mixed、single_buy / single_sell、holding_disclosed；
    --tickers 写用户持有或计划买卖的代码，watched=true 的排在前面。
读法：披露滞后数周、金额只有区间，信号说明政策方向、利益绑定与谁可能提前知道政策，不做短线择时；
对已持有标的的 cluster_sell/mixed 触发复核它依赖的政治节点；cluster_buy 与待决政策同向时作为辩论或观察点的证据。
“跟随政要交易有超额”本身是待检验的判断：用 record-view 入账价格观点（相对 QQQ），由结算检验。
口径：docs/modules/2-世界状态/事件情报与观测模块.md「政要交易跟踪」。
"""

_INDUSTRY = """\
申万 2021 分类。不带参数列一级行业（--level 2|3、--parent <代码> 看下级）；--symbol <股票代码> 给出
一、二、三级行业、各级行业指数的 asset_id 和默认同行（同一三级行业，不足 5 个时用二级）；
--code <行业代码> [--members] [--valuation] 给出成分和估值采样（月末加最新，一、二级行业才有）。
成分是当前成分，回溯使用时说明这一点。“快消”“新能源”这类主题没有现成成分：映射成申万行业组合或
标的清单并写明依据。
"""

_CROSS_SECTION = """\
全市场或一组股票：--snapshot 当前价格与估值（只有最近一次抓取；fetched_at 在收盘前即为盘中价；新上市公司
可能不在其中）；--financials [--as-of-date] [--period] 按报告期的财务（只含截止日前已公告的行，累计口径）；
--valuation --symbols <代码,...> 个股估值历史（2018 年起）；--delisted 退市标的；--index-members 历史指数成分
（来源当前可能不可用）。用 --symbols 或 --output <path> 控制输出量。
同一只的 PE 在截面（腾讯，当前价）与 valuation-position（东方财富，最近收盘）可能不同，一个回答里只用一个
来源并写明。
"""

_VALUATION_POSITION = """\
个股 PE/PB/PS 在自身历史和同行中的位置（月末样本，亏损不排位）。股票基础包已含“估值位置”和“相对行业
表现”两节。
"""

_SECTOR_ARCHIVE = """\
行业档案（也由 sector_brief 配方生成）并入账。名称对应不上时先用 industry 找代码。主题跨多个行业时逐个
行业运行，回答里写映射依据并分别引用。一、二级行业首次运行要取约 10 年估值采样与全部成分估值，可能超过
10 分钟且没有进度输出；三级行业没有拥挤度，需要时对上一级再运行。
维度：估值（一、二级用申万指数估值，三级用成分 PE/PB 中位数）、相对强弱（相对沪深300）、盈利（成分最新
已公告财报合计同比、最新单季净利润合计同比、ROE(TTM) 与毛利率中位数）、拥挤度（成交额占比）、宽度
（站上年线的成分占比）。
读法：逐维度引用数值，不只引用标签；写明 gaps（景气、产业链、资金流、政策未接入；当前成分有幸存者偏差）。
分位窗口以输出里的起始日为准（估值约 2018 年起），不写成“近 10 年”；相对收益是 (1+行业)/(1+沪深300)−1。
季节性强的行业看单季与 TTM，不看累计值。“净利润增量的 x% 来自……”说明增长是否集中，引用合计增速时一并
说明；“未计入的成分”和“已有 n 家披露新一期”写进回答。“近 60 日强于大盘”要同时写行业与沪深300 的涨跌。
同一行业同一截止日可能有多条档案条目，引用最新一条。
代表性标的：industry --code <代码> --members 列成分，cross-section --snapshot --symbols 取市值和估值后按市值
挑选，再用 valuation-position 或单标的基础包比较。
evidence_boundary 分开成分汇总与个股受益证据。核对已实现增长（只读，不生成档案、不联网、不入账）：
  sector-archive --code 801730 --as-of-date 2024-09-01 --transmission-json <文件或 ->
输入示意（占位引用须替换为原件；缺哪项就省略，不补零）：
{"sector_id":"sector:sw:801730","asset_id":"目标资产ID","period_start":"2024-01-01","period_end":"2024-06-30",
 "comparisons":[{"stage":"adoption","subject_id":"sector:sw:801730","metric":"国内新增装机","unit":"GW",
 "previous":78.42,"current":102.48,"published_on":"2024-08-31","evidence_ref":"原件引用"}]}
一组只比同一业务、同一期间与上年同期；每项两值共用单位和口径，published_on 为载明两值的披露日期。
行业项 adoption（实际采用）、supply（供给）、sample_profit（注明样本的利润）用行业 ID；后两项只作对照。
公司项 buyer_payment（实付金额，另填 buyer 买方）、cost（成本）、attributable_profit（归母利润）、
diluted_eps（稀释每股收益）用目标资产 ID。看 stages、counter_evidence、gaps 与 next_actions。
单标的探索用 SectorTransmission.from_dict(输入) 作为回报发现的 sector_transmission，各原件写入该发现及轮次
的 evidence_refs。历史增长不是买入理由，另查因果、持续性与买价。详见 docs/modules/2-世界状态/行业档案模块.md。
"""

_DISCOVER = """\
多策略截面漏斗。--scope：industry:<申万代码>、index:<指数代码>、market、symbols:<代码,...>（配 --label <主题名>）。
在 run-recipe 里写进 subject_refs[0].resolved_id（sector:sw:<代码>[,<代码>]、index:<代码>、market:cn_a、
symbols:<代码,...>），text 作为范围名（写主题原话）。主题映射到二级行业时直接用二级代码。成分列表取不全时
命令报错而不是返回部分成分，稍后重试。
范围 ≤300 只（非全市场）时四条策略都运行并给出规则历史表现；更大范围只用当前截面（截止日不得早于截面日期），
“深度回撤”“估值自身低位”和规则历史不计算——需要时缩小范围。默认对前 5 名生成基础包（--base-packs 0 跳过）。
run-recipe 只列前 10 个候选，全量用 --run-id <id> --limit 0；问某只为何未入选用 --run-id <id> --symbols <代码>。
选题来源（可选，筛选前登记）：
  discover --scope industry:801120 --as-of-date 2026-10-23 --topic-input-json <路径或 -> --base-packs 1
  discover --run-id <原批次> --symbols 000004,000001
  输入示意（代码须在实际范围内；共享记录只放公开或脱敏引用，不写个人资料）：
  {"mode":"replay","origin":"user","ref":"topic:example","leads":[
    {"symbol":"000004","origin":"user","ref":"request:example"},
    {"symbol":"000001","origin":"agent","ref":"idea:example","materials":[
      {"role":"lead","ref":"filing:a","original_ref":"filing:a","available_on":"2026-10-20"},
      {"role":"review","ref":"wire:b","original_ref":"filing:a","available_on":"2026-10-21"}]}]}
  外层 origin 表示谁给范围，leads 逐只写谁先提出标的：user 用户指定、rule 规则筛选、agent 自主提出。
  ref 标识原问题或规则；一只只记一次，不能用后来的规则命中替换点名来源。名单未注明提出者标 supplied。
  mode 用 live（当日实查）或 replay（给定赢家、已知结局或历史重放）。非 UTC 登记当日按 replay。
  materials 可省略。lead 是提题原件，review 是复核材料，转载沿用原版 original_ref，available_on 为该份材料可见日。
  topic_context.named_leads 含点名对象及其去向；成员、候选和基础包看 topic_source。autonomous 只标记有提题
  原件且范围与标的均自主提出的当日非给定清单线索。additional_review_originals 去重并排除提题原件；
  示例中转载没有增加原件。不同原件不等于独立复核。来源不加票，不能对 --run-id 补写。
读法：
  - 候选是研究邀请，不是买入结论；逐个写入选理由（数值与门槛）、反证和数据缺口。
  - 写明被排除的金融与周期公司数量（申万一级银行、非银金融、煤炭、石油石化、钢铁、有色金属不参与排序；
    主题含能源金属等有色子行业时告诉用户这部分没有被排序）。
  - 规则历史表现写样本数、命中率、均值与中位数；insufficient_samples（少于 8 个不重叠月份）不作依据；均值与
    中位数相差大时说明极端样本；说明收益口径（总市值变化）和幸存者偏差。
  - 同一筛选与排序实现只计一票（strategy_aliases 列出合并关系）。优先级为命中规则数加规则内平均分位，
    原分并列取平均名次，最终并列按代码升序。不同规则可能反映同一现象，不等于多份独立证据。
  - 固定 --base-packs 比较两批 selected_for_base_pack。用 --symbols 回查 candidate.base_pack_status：
    selected 是分配名额，不保证生成成功；budget_limit 是名额不足；one_off_suspected 是一次性损益疑点。
    非候选看 excluded、results 里的 failed 与 missing，缺数不等于未达标。详见 docs/modules/5-研究产物/标的发现模块.md。
  - “累计净利润同比”是报告期年初累计口径（基础包里同名指标可能是 TTM）；data_gaps 的跨期提示表示该公司
    未披露最新一期；gaps 出现“财报季进行中”时说明排序跨期，建议披露结束后重跑。
  - 截面没有扣非利润：生成基础包时前列候选逐只核对扣非 TTM（recurring 字段）；one_off_suspected 的候选排在
    最后、不生成基础包、不作推荐。引用利润和市盈率优先用基础包的扣非口径。
  - “低估值高股息”这类没有对应策略的风格：说明差异，用最接近的策略并标注。
  - 利润同比数倍、ROE 较一年前大幅抬升的低市盈率候选，先按周期高点检查：看基础包的近 3 年扣非复合增速与
    价格隐含增速，低市盈率可能只是盈利处在高点，不当作便宜的证据。
  - board 是上市板块（主板/创业板/科创板/北交所）。用户没有某板块权限时照常列出并标注，作为提示而不是过滤条件；
    推荐买入时说明需要开通的权限或可替代的主板标的。
  - 前 5 名之外由 Agent 挑选的候选，用 --scope symbols:<代码,...> --label <挑选理由> --no-history 生成基础包
    （每只约 2–3 分钟），挑选理由写进回答。
耗时：≤300 只的范围含规则历史回放，当天首次运行约 15–20 分钟（财报与扣非核对会缓存）；命令同步返回。
"""

_VALUATION_MODEL = """\
价格隐含预期（普通公司、周期公司、银行、高成长未盈利；基础包已有“隐含预期与内在价值”一节），结果作为
客观评估入账。默认参数（10 年国债 + 5% 风险溢价、永续 2%、显式期 10 年）不为单只股票调整；用户要求时用
--erp / --terminal-growth 并在回答中写明。基金返回 applicable=false。
引用顺序：先写反向 DCF（“当前市值隐含未来 10 年 X 口径年增 Y%”）并与历史增速对照，说明市场假设更乐观还是
更保守；再写三情景每股价值与敏感性范围——这是假设变化下的区间，不是目标价，不说“低估 N%”；“隐含回报”
可与 10 年国债和同风险替代比较。银行写“市净率隐含可持续 ROE”与近年 ROE 的差距（中期年化 ROE 说明季节性）。
周期公司以正常化利润为主并说明当期利润处于周期哪一侧。自由现金流与扣非口径差异大时说明原因，不择一引用。
探索发现里引用 valuation_model:<方法>:<报告期> 或入账条目 ID。
美股：--market us（如 --symbol AMD --market us）用 SEC XBRL 财务事实重建 TTM（上一财年 + 本年迄今 − 上年同期），
折现率 = 美国财政部 10 年期收益率（--risk-free 可指定）+ 5% 风险溢价，永续 2.5%。输出 GAAP 净利润与自由现金流两个
口径的反向 DCF（implied_growth）和“给定 10 年增速下的每股价值”表（value_per_share_by_growth，用来回答“什么价位合理”）；
GAAP 含一次性项目、没有非 GAAP 与一致预期，引用时写明。不入账。
指定美股财报：valuation-model --market us --symbol MSFT --period-end 2024-06-30 --as-of-date 2024-07-30
--period-end 是财报期末，省略时从可见申报推断；--as-of-date 是信息截止日，报价和股数另看 price_date、shares_as_of。
对照 requested_period_end 和 bases[].period_end。ttm、balances 中的 prior_reference 只供参考，不参与本期估值。
口径缺失时按 gaps、next_actions 核对相应 10-K/10-Q；净利润、自由现金流分别判断，不把取不到当成零。
口径与局限：docs/modules/3-分析工具/估值与财务分析模块.md 设计说明。
"""

_RECORD_THESIS = """\
把投资论点（InvestmentThesis JSON）入账为可结算的指标观点。发布买入或继续持有的最终报告后入账；
持仓复核时用户说了当初理由，在 run-recipe 之前入账（origin=user、reconstructed=true、
original_date=<用户说的买入日>），回答中说明这是事后重建、从记录日起跟踪。
字段：thesis_id（如 thesis:<代码>-<日期>）、asset_id（股票）、origin（system/user，user 须带 user_id）、
summary、as_of_date、expires_on（不早于各目标期法定披露截止日：年报次年 4-30，一季报 4-30，半年报 8-31，
三季报 10-31）、horizon、indicators（1–5 个，建议 3–5），可选 confidence、source_refs。
每个指标：indicator_id、metric、label、observe_period（尚未披露的季末报告期）、expected_low/expected_high
（至少一个，小数字符串，比率写小数如 "0.10"）、可选 invalidation_comparison（below/above）与
invalidation_threshold、rationale。
metric（与股价无关）：roe、roe_recurring、roic、gross_margin、net_margin、operating_margin、non_recurring_share、
revenue_growth、net_profit_growth、recurring_profit_growth、operating_cash_flow_growth、free_cash_flow_growth、
debt_to_assets、interest_coverage（TTM 或期末口径）、revenue、earnings、recurring_earnings、operating_cash_flow、
free_cash_flow（TTM 金额，元）；高成长另可用 rd_intensity、cash_runway_years。银行用 indicator.<披露字段>
（如 indicator.roe 年初累计、目标期写年报期；indicator.non_performing_loan_ratio、indicator.capital_adequacy
是期末值；库里已是小数，不良率 1.05% 写 "0.0105"）。估值和价格条件不写进论点，留给退出计划。
状态判定与口径：docs/modules/5-研究产物/观点账本模块.md「投资论点」。
"""

_THESIS_CHECK = """\
检查标的的有效论点（--user-id 才能看到用户论点）。没有论点时，请用户说出当初买入的理由与时间，改写为
指标后用 record-thesis 入账（reconstructed）。
读法：逐个指标写状态（符合、偏离、失效、待数据）、依据期（目标期或中期）和数值；中期状态只说明趋势，
不等于目标期结果；失效指标直接说明论点哪一部分已不成立。
"""

_EXIT_PLAN = """\
持仓的退出计划：论点、估值透支、风险预算、机会成本、时间止损五个维度的卖出条件，已触发与已设定的条件
自动入账；另有规则型行为偏差提示。用户说了打算（补仓、继续拿、卖一部分、清仓）时用 --intended-action，
有同风险替代要比较时用 --alternatives（只写股票；ETF 没有隐含回报，用估值分位定性比较）。
读法：
  - 各维度并列写出，冲突时说明如何取舍及理由，不取平均。“已触发”是现在成立的条件，“已设定”是今后出现时
    执行的条件，“证据不足”要说明缺什么（论点、约束快照）。
  - 估值透支的价格是触发线，不是目标价（低利率下常远高于现价）；机会成本的“隐含回报”是模型回报，不是
    预期收益；银行按近年 ROE 中位数计算，ROE 下行时偏高。
  - 只记录了一笔持仓时组合权重显示为 100%，不是真实占比，请用户补充组合规模。
  - 行为偏差提示写在建议之后，用平实语言，不说教。
  - 重建论点只从记录日起检查；买入日到今天已披露的各期是否兑现原理由，要读定期报告和分红公告写成探索发现。
  - 发布最终报告时把这份退出计划传给 assemble_and_publish，继续持有的结论没有退出条件会被复查拦下。
规则与阈值：docs/modules/6-编排/研究编排模块.md「退出计划与行为偏差提示」。
"""

_RECORD_HOLDING = """\
按用户原话记录持仓，只记用户明确说出的数字，不推算、不假设。本地没有的代码会自动补登；输出带代码、名称和
类型，用来核对是不是用户说的那只（同一代码可能是股票、指数或基金）。LOF 按用户的买法：场外申购记
open_fund。成本与买入日当天的成交区间对不上时，在回答里请用户核对。未投资的现金不记为持仓，运行组合命令时
用 --cash。场外基金买入日未知时赎回费可能被低估，请用户补充 --first-bought-on。
"""

_RECORD_PREFERENCE = """\
组合层投资偏好（期限、权益比例区间、目标波动、可接受最大回撤、单只个股上限、单一行业上限、现金底线、近期用钱），
按版本保存。先加 --dry-run 预览，把 readable / changes 念给用户确认后去掉 --dry-run 记录；--dry-run 返回的
personal_ref 未入账，不要写进请求。记录后把 personal_ref（preference:<id>）写进请求的 personal_refs。

第一次记录：问清期限和能接受的最大亏损，选最接近的档位（conservative 稳健 / balanced 平衡 / growth 成长 /
aggressive 进取）；用户说出的具体数值用 --set 字段=小数 覆盖（如 --set max_drawdown=0.25）；近期用钱用
--liquidity-need-amount <元> --liquidity-need-by <日期>。说明哪些是档位默认值（overrides 里的才是用户说的）。
用户说“最多亏 X”时讲清口径：系统按历史最差情景的跌幅控制权益比例。用户说会“及早收手”、不愿按一路持有
的跌幅算时，用 --set exit_drawdown=小数（风险资产从高点回撤到此收手）：配置、诊断、调整与校准改按“情景内跌到
退出线的第一个收盘卖出”计损失。单只个股损失预算用 --set max_single_loss=小数（仓位 × 到退出线的距离不超过它）。
两项都不属于档位默认值，只在用户说过或确认过时设。用户不接受长封闭期时用 --set max_lockup_days=天数（一年写 365）：
诊断按基金名称里的“X 年/个月/天持有、定开、封闭”对照，调整方案不纳入超限的候选。

“更激进”“稳一点”：先问清含义——higher_equity（更高权益比例）、more_concentrated（更集中）、
higher_volatility（更高波动）、longer_horizon（更长期限），可多选；用 --meaning（可重复）预览。含义只把对应
维度升一档（一档可能很大，如平衡→成长的权益下限 30%→60%，要说给用户）；前三种同时把目标波动和可接受回撤
升一档，但用户之前亲口说过的数值（overrides）保持不变，要改时用 --set 重新说明；更长期限不放宽回撤。
没有已记录的偏好时先按用户现状记录基线。不替用户选含义或档位，不把系统推算的数值写成用户说的。
PowerShell 里原话含中文引号时先放进单引号变量（$s='...'）再传入。
单只标的的仓位轨道需要 mandate 时，用 src.portfolio_risk.mandate_for_asset(preference, ...) 由偏好换算后经
container.portfolio_risk 保存。换算规则：docs/modules/4-个人数据/组合与风险管理模块.md「投资偏好」。
"""

_RECORD_WEIGHTS = """\
用户只给“占总资产的比例”、不给数量和金额时记录持仓。没有 record-holding 的数量持仓时，portfolio-diagnose、
 allocation-proposal、adjustment-proposal、portfolio-plan 取截止日当天或之前最新的一份比例，按名义总资产
100 万元换算金额（报告里的“元”都是名义金额，说给用户时换成比例；不按手数取整）。同一日期重记会替换。
--json 文件：{"as_of_date": 日期, "statement": 用户原话, "items": [...]}，每行一种：
  标的   {"label": 名称, "weight": 0.03, "symbol": 代码, "asset_type": stock|exchange_fund|open_fund, "market": "us"（美股）}
  合计项 {"label": 名称, "weight": 0.05, "asset_class": cash|bond|equity|gold_commodity|overseas|other,
          "proxy_symbol": 代表品种（可选，默认债券 511010、黄金 518880、跨境 513100、权益沪深300）}
比例写小数，合计应为 100%（允许 ±2 个百分点，按合计归一）；现金写成 asset_class=cash 的合计项，诊断时不要再给 --cash。
美股按跨境处理、收益按美元计不换汇。先 --dry-run 核对每行识别到的标的。
"""

_FINANCIAL_FIELDS = """\
A 股个股的原始报表字段（按来源标签），近 --quarters 个报告期：默认领先指标组 TOTAL_OPERATE_INCOME（营收）、
CONTRACT_LIAB（合同负债）、INVENTORY（存货）、ACCOUNTS_PAYABLE（应付账款）、OTHER_INCOME（其他收益）、
FAIRVALUE_CHANGE_INCOME（公允价值变动收益）；--fields 指定其他标签，--list 列出本地已存的全部标签。
只读本地已存的财报（先用 run-single 或基础研究包取数），只用截止日前已披露的一期。
读法：利润表与现金流量表字段是累计口径，已换算为单季（basis=single_quarter，当年缺上一期时该季不出）；
资产负债表字段是期末余额（period_end），另给环比增减 qoq_change。yoy 是与上年同期相比的变化率（分母取绝对值）。
滚动口径会被低基数抬高时优先引用单季。
"""

_PORTFOLIO_DIAGNOSE = """\
组合诊断报告（report/组合诊断-<用户>-<日期>.md 与同名 JSON）。先确认持仓都已记录（数量用 record-holding，
只有比例用 record-weights）；用户提到未投资现金时用 --cash 计入（按比例记录时现金已在比例里）。
读法：引用大类比例、穿透后的行业与个股暴露、重叠（直接持有加基金持有的合计）、组合波动（近 3 年与近 1 年）、
风险贡献占比（与权重不同，说明谁“贡献风险多于权重”）、高相关的持仓对、各历史情景的组合损失与同期沪深300。
口径必须写明：指数基金与 ETF 按跟踪指数月末成分权重全部穿透（写权重日期）；主动基金只穿透季报前十大，其余
“未穿透”，给出覆盖率与报告期（证监会行业分布只能大致说明去向，不与申万行业上限比较）；数据缺口出现“没有
可用的成分权重来源”时说明只穿透了前十大；用沪深300 代替或用 Beta 估算的持仓要点名；压力情景是历史重演，
不是预测。有偏好时逐项写“与偏好对照”中超出或低于的项目；诊断本身不给调整建议。
"""

_ALLOCATION = """\
配置建议报告（需要已记录的偏好）。先写目标权益区间和起作用的约束（偏好上限、目标波动、历史最差情景下的
可接受回撤、现金底线），再写当前比例与需要转入或转出的金额范围，最后写权益内部哪些持仓超过单只上限。
conflict=true：风险约束允许的权益低于偏好下限，后续调整方案和计划不生成。把报告里的两个选项和各自代价讲给
用户（守住风险约束、权益最多到多少；或保持权益下限、接受多大的历史最差损失与波动），用户选定后
record-preference 记录新版本再重跑，不替用户选。
偏好里两年内要用的钱会提高现金底线，摘要会写明。风险均衡参照（等风险贡献权重）只说明“按风险均衡谁多谁少”，
不是目标权重，不说成推荐。代表指数与用户持有的基金不同，引用波动和回撤估算时说明。
"""

_ADJUSTMENT = """\
调整方案与迁移路径（需要已记录的偏好）。增加的部分只给三类：--candidate 传入的标的（用户点名或已完成单标的
研究）、已持有的基金、默认宽基 ETF；不把默认 ETF 说成选股结论。
点名候选的额度是机械规则（不是对候选的看法，要如实说）：权益低于区间时先用候选补足；在区间内或需要降低时，
每个候选按“多一个等权席位”从现有权益持仓等比例腾出，受单只和行业上限约束。债券基金作为候选时减持释放的资金
由它们均分承接；不传时只进现有债券和现金类持仓，黄金与商品不加仓。
数量：股票与场内基金按每手 100 股（份）取整（变化不足一手不交易，只有清仓可以是零股），差额计入现金；场外
基金按金额；成本含每笔 5 元最低佣金。取整让目标明显偏离时（如只有 100 股的高价股只能全留或全卖）把取舍讲给用户。
回答顺序：目标区间和原因 → 分步路径（时间窗、卖买金额与数量、条件、成本）→ 调整前后对比（包括损失反而变大的
情景）→ 调整后仍不符合偏好的项目。给区间和窗口，不承诺精确日期和点位。
status=conflict 时没有迁移路径，按 allocation-proposal 的冲突处理。数据缺口出现资金缺口时告诉用户需要新增资金
或接受更低的目标；候选取不到价格会列在缺口里并被跳过。
"""

_PORTFOLIO_PLAN = """\
组合计划（需要已记录的偏好）。不加 --record 只生成预览：把节点表（定期与条件、金额与数量、时间窗）、目标区间与
概率、复盘节点和冲突处理讲给用户，用户确认后加 --record 入账（内容没变时不产生新版本）。
HTML 时间表与看板随报告生成（html_path）并已与计划逐项核对；html_problems 非空表示页面与计划不一致、未发布，
如实告诉用户，不手写 HTML 代替。
一年收益区间是目标权重的历史回放：说“历史上约 80% 的一年期收益落在 X 到 Y，按独立年份估计这一比例在 A–B 之间”，
不说成预测或承诺；日期都是时间窗。
新增示例：portfolio-plan --user-id user:default --as-of-date 2026-10-28 --cash 9000 --position-plan a.json --position-plan b.json
每个拟买标的提供一份同日正式仓位 JSON（PositionPlan.to_dict()，不是目标比例或编号），用实际持仓与原始现金复核。
约束快照中 pending_buy 为本标的在途买入金额，pending_cash 为含它的全组合在途占款，reserved_cash 为现金底线和
近期用款之外的额外留款；均为同币种金额，确认为零也要写。现金和计划可部署额均为扣在途前；没有确认不能新增。
各步累计扣减已有、在途和含费现金，不预支卖款；超额整笔排除。独立分批条件按原仓位方案复核，不能改用组合日历。
原买入动作、比例模拟、旧计划和目标登记不另给额度；已有减仓或退出优先。无可用动作时阻断，不入账。
计划只纳入用户自己的动作，以及对计划里标的（或市场、宏观）的方向性观点与论点的检查日。
用户要“未来半年”之类的计划时：迁移步骤在六周内完成，目标区间窗口是执行后 90 天，季度与年度复盘延到一年；
回答只展开用户关心的时间段。偏好冲突时命令返回阻塞，按 allocation-proposal 的冲突处理。
入账后不必立即 decision-review；在复盘节点、或用户告知成交并 record-trade 后再运行。
"""

_RECORD_TRADE = """\
用户说出实际买卖时每笔记录一条，只记用户说出的数字。流水不改持仓，持仓变了还要 record-holding。流水与当前
持仓对不上时复盘报告会列缺口、不重建实际组合。有流水才有计划执行核对和实际回撤。
"""

_DECISION_REVIEW = """\
决策复盘与偏好校准报告。先运行 settle-ledger（或 routine）把到期检查点结算完。
账本按 --as-of-date 当天 UTC 日末截断入账与结算计算时间，不计未来判断、检查点和成交。事后才补算的结果
请用 ledger 查最新版本。流水按成交日筛选，可能包含补录。截止日后有交易或最新偏好更晚时跳过偏好校准。
execution 只按标的、方向与时间窗匹配，executed 不代表全部成交。ambiguous_trades 列出同一成交可能属于的
多个动作，请核凭证；不重复计入，也不算计划外交易。
战绩：命中率带 90% 区间，“样本少”的分组只列不解读；命中看各判断的结算规则（多为相对基准），择时贡献看
“照做”减“不动”的绝对收益，两者可能一正一负，分开说。来源为“开发样例”的不是真实判断，默认不计入
（--include-dev-seed 只用于开发检查）。把结果和当时的依据分开谈。
同一本金复盘（可选，仅模拟）：择时贡献是动作等权，不能当作资金收益。另用个人凭证与可执行情景：
  decision-review --user-id <用户> --as-of-date 2026-11-30 --capital-json <路径或 -> --no-calibration --no-report
  --cash 仅供偏好校准，不加入历史本金。以下为合成重构，user_id 换成当前用户，金额建议用十进制字符串。
  {"user_id":"example","currency":"CNY","decision_on":"2026-10-26","use_on":"2026-11-30",
   "required":"100","constraints_ref":"mandate:1",
   "flows":[{"ref":"deposit:1","date":"2026-10-26","amount":"100"}],
   "original":{"ref":"original:index","lots":[
     {"ref":"index:1","asset_id":"index-fund","start":"2026-10-27","available_on":"2026-11-30",
      "amount":"100","proceeds":"103","exit_cost":"0"}]},
   "simple":{"ref":"alternative:cash","lots":[]},
   "research":{"ref":"study:1","lots":[
     {"ref":"receipt:a","asset_id":"a","start":"2026-10-27","available_on":"2026-11-30",
      "amount":"90","proceeds":"90.90","exit_cost":"0"},
     {"ref":"receipt:b","asset_id":"b","start":"2026-10-27","available_on":"2026-11-30",
      "amount":"10","proceeds":"10.80","exit_cost":"0"}]}}
  共同 flows 只写外部到账（正）和中途提款（负），不得重复写卖款。required 是用款日需要的余额，不重复扣。
  每条路径 ref 指向方案，lots 逐笔写占用，ref 指向核过的凭证或试算。空列表表示全程零息现金；未买到不编成交。
  start 扣含买入费的 amount，available_on 是净款首次能使用的日期，不是申请赎回日，必须晚于 start。
  proceeds 为折成本币的含分派回款，另减 exit_cost（退出税费）；明确没有费用才填 0，缺数不出该路径终值。
  同日先到账再用；过用款日的回款不计可用额。只用复盘日已知材料；各路径按同一约束核风险，可附
  risk=within / breach 和 risk_ref，未核实默认 unknown。先查 gaps 和 timeline，再看 available_difference
  （研究减原计划、研究减简单替代）。cash_only 中的对照有缺口，只讲可用现金差，不据此判收益优劣。
  可在 original 填 plan_entry_id，各笔填 action_id。仅核对决策日之前（UTC）已记且当日有效的个人定日买入或加仓。
  未匹配只标 reconstructed；省略 original 不补零收益原计划。匹配动作也不证明金额、实际成交或研究增收。
  设计说明见 docs/modules/4-个人数据/组合与风险管理模块.md「同一本金复盘」。
偏好校准：把“超出”的项目和“警示”类行为讲给用户，说明度量来源（实际组合、当前持仓回放、历史情景），给出两种
处理由用户选：确认能承受更大的回撤或波动（用原话 record-preference --set 记录新版本），或降低风险（走配置、
调整、计划）。不替用户改偏好；“未用上”只是信息，不据此劝用户加风险。
"""

_PLAN_REGISTER = """\
登记通用执行计划（离线）；这不是组合配置算法，也不代替观点入账。
先明确用户已确认的承诺。未确认方案用 draft；确认后以同一 --key 修订为 active。
--key 是用户范围内稳定的登记键，重复提交相同内容不产生新计划或重复待办。
修改时先 plan-show，再带 --expected-revision <revision> 提交完整快照；不做部分字段合并。
status: draft / active / paused / completed / cancelled。只有 active 进入默认日历。
计划可附 constraints / uncertainties 文本列表，分别保存全局约束及未解决分歧；日历每项会附带展示，不自动求值或替用户确认。

--json 文件示例（年份和日期按真实计划填写，不要照抄示例作正式数据）：
{
  "title": "政策节点与配置计划",
  "objective": "依据政策事实决定是否执行下一批配置",
  "status": "draft",
  "reason": "登记研究建议，尚待用户确认",
  "source_refs": ["report:<报告路径>", "debate:<研究编号>"],
  "tasks": [{
    "task_id": "policy-check",
    "title": "核实政策续期",
    "kind": "observe",
    "priority": "high",
    "instruction": "查询双方官方文件，记录生效日和续期期限",
    "completion": "附官方证据，明确成立、不成立或证据不足",
    "schedule": {"start": "2027-01-10", "timezone": "Asia/Shanghai"},
    "condition": "双方均续期且不少于六个月",
    "on_met": "复核最新持仓、现金和跨计划风险约束后提出执行建议",
    "on_unmet": "不执行，说明是否需要下一检查时间",
    "depends_on": [],
    "source_refs": ["obs:<可观测量编号>"]
  }]
}
task 必填 task_id/title/instruction/completion/schedule；kind 默认 observe，可选 review/action。
条件为 Agent 要核实的文字，不是自动执行表达式；有 condition 时必须同时给 on_met/on_unmet。
depends_on 只能引用本计划非周期节点；completed/executed 才解除依赖，不成立或取消不会解除。
任务有过处理记录后不可原地改写，变更条件应移除旧节点并用新 task_id 登记；历史仍保留。
source_refs 为研究产物的稳定引用，系统不复制或自动核实其正文，也不会自动导入旧报告。
迁移既有计划时，节点可附 source_excerpt 原文摘录，保留数字、条件及动作措辞用于逐条对照。
提醒日期不等于投资分支到期；持续条件未触发时用 deferred 保留下一检查，不能用 not_triggered 关闭整个持续分支。
研究规则：debate --action rules 返回 rule_id/content_hash。任务可用 rule_refs=[{"rule_id":"...","content_hash":"..."}]
引用原规则；plan-show --audit 检查 uncovered_rules，每条须补登记或在计划 rule_exclusions 中写明不适用理由。
源规则变化/被替换后节点变 stale，拒绝直接完成/执行，先复核后修订；不自动猜测新旧文本是否等义。

时间规则：
  start 为 ISO 日期或带 UTC 偏移的时刻；timezone 默认 Asia/Shanghai。
  执行窗口加 deadline（含截止日全天），不加时单日任务截止于当天结束，时刻任务截止于该时刻。
  纽约收盘示例 start="2026-11-18T16:00:00-05:00", timezone="America/New_York"。
  周期加 repeat_days（正整数）和 until（含结束日），不得同时设置 deadline；每期独立处理。
  周期使用当地自然日，保持当地钟点，不代表交易日；夏令时歧义时刻须拆成明确节点。
  登记时校验完整有界周期；旧节点展开异常写入 gaps，不阻断其他节点。不能把部分成功解释为全表无遗漏。
  财报按披露可得时间安排，不能用报告期末替代。事件日期未知也必须登记下一检查时间。
  依赖 tzdata 提供 Windows 的 IANA 时区；不运行任何后台调度或自动交易。
设计说明：docs/modules/4-个人数据/用户空间与研究状态模块.md「执行计划注册与全局日历」。
"""

_CALENDAR = """\
全局只读执行日历，不联网、不执行研究、不改变任务状态。
--at 默认当前时刻；ISO 日期表示任务时区的全天，带 UTC 偏移的时刻表示精确时间。
--through 包含未来窗口内的节点，同时保留全部逾期未处理事项，不以窗口起点过滤旧欠项。
返回 overdue/due/upcoming/blocked；--include-closed 另含关闭节点及未激活计划，按 plan_status 区分。
延期保留 original deadline（deadline_at），next_check 决定下一次何时提醒；未到重查时点不催办。
节点附 plan_id/revision、条件分支、完成标准、来源、依赖与上次记录；按 next_actions 读取完整计划。
默认紧凑：plans 只列一次共享约束和待确认事项；节点只含身份、时刻、状态与 rule_state。
--details 展开原文、条件、最新规则及上次处理；--fields title,status,... 选择字段（身份始终保留）。
--plan-id/--task-id 精确筛选，--limit 100 --offset 0 分页；counts 是筛选后的总数，page.next_offset 指向下一页。
next_actions.operation/arguments 可直接调用；plan-show --plan-id <id> --task-id <node> 读取单节点，不必重读全计划。
gaps 非空表示部分日程无法展开，其他节点仍返回；先处理缺口，不能声称已完整覆盖所有待办。
条件成立不等于已获准交易；行动前核对最新持仓、现金、损失预算及其他计划的冲突。
默认采用当前已知修订；历史复盘必须显式 --known-at <带偏移时刻> 排除后来记录，不得晚于现在。
例：calendar --user-id user:default --at 2026-11-18 --through 2026-11-25
精确时点：calendar --user-id user:default --at 2026-11-18T17:00:00+08:00
"""

_PLAN_SHOW = """\
不带 --plan-id 列当前计划；带编号读取当前计划，--task-id 只展开一个节点。
--history 加历次修订/处理，--audit 加当前源规则覆盖清单；默认保留节点规则链接，避免重复整份历史。
用户之间按 user_id 过滤，不是安全多租户。--known-at 用于按当时已知信息回看。
修改计划使用输出的 registration_key 和 revision 调用 plan-register；修订理由写 reason。
关闭或暂停也通过完整快照修订完成，不删除历史。不知道编号时先 calendar 查询相关窗口。
"""

_TASK_RESOLVE = """\
为一个具体节点实例追加处理记录，不是成交接口。--json 文件字段：
{
  "plan_id": "<plan-register 返回的 plan_id>",
  "task_id": "policy-check",
  "occurrence": "2027-01-10",
  "expected_revision": 1,
  "request_id": "policy-check-first-pass",
  "outcome": "completed",
  "note": "当时核实的事实、结论和动作理由",
  "evidence_refs": ["<真实证据引用>"]
}
occurrence 原样使用 calendar 返回值，不能提前关闭未来节点。每次处理使用新的 request_id，
重试复用同一 request_id 与相同内容，不可把旧请求键用于另一结论。
outcome：
  completed：观察/复核任务按完成标准完成，不说明交易已经执行。
  executed：仅 action 节点；必须再提供 execution_ref（真实成交记录或明确用户确认引用）。
  not_triggered：本次条件未成立，关闭本次实例；不是数据不足，也不代表后续周期都关闭。
  cancelled：明确取消本次实例，理由和依据仍须保留。
  deferred / blocked / awaiting_confirmation：尚未完成；必须再给未来 next_check（带偏移时刻）。
  证据不足用 blocked，不得当成不触发；需继续观察用 deferred，不得先关闭再口头承诺重查。
原始截止时间不因延期被覆盖；所有结果记录真实登记时间，不支持改写或回填历史。
条件变更先修订计划再处理，revision 冲突时先 plan-show，不得盲目重试覆盖。
"""

_PLAN_REVIEW = """\
按 plan_id 汇总计划修订、逐次处理、当前未完成节点及 handling_counts。
execution_summary 的 deferrals/blocked_checks 是处理次数；late_closures 是晚于原截止时间登记关闭的实例数，
不是推断的实际成交延误。移除节点的处理记录也保留在 records 和 revisions。
计划完成率不能解释为判断命中率或收益贡献；executed 也只是所附成交/用户确认引用的登记。
投资判断是否成立仍走 settle-ledger / decision-review，实际持仓改变另走 record-holding / record-weights。
--at 选择日历观察日；历史重放同时传 --known-at，不能使用事后修订解释当时决策。
"""

_RECONSIDER = """\
将一条记录追加到用户个人账本。只登记有区分力的否决理由，不生成预测、交易、日历任务或通知。
  reconsider --user-id user:default --json <路径或 ->
  routine --user-id user:default --only reconsider --as-of-date 2026-10-29
以下每行是一次写入，数值为十进制字符串。先用 ledger 找原资产观点或论点的 entry_id，不限仍有效。
{"action":"watch","entry_id":"ledger-原判断","as_of_date":"2026-08-24","disposition":"not_bought","veto":"现价要求增长过高","reason":"valuation","metric":"十年隐含年增速","unit":"%","baseline":"18","comparison":"at_most","threshold":"12","evidence_ref":"pricing:original"}
{"action":"observe","asset_id":"stock:test","as_of_date":"2026-09-30","reason":"valuation","metric":"十年隐含年增速","unit":"%","value":"12","evidence_ref":"pricing:updated"}
{"action":"review","watch_id":"ledger-条件","observation_id":"ledger-观测","as_of_date":"2026-10-01","conclusion":"成本仍待核，保留观察","evidence_ref":"review:note"}
{"action":"close","watch_id":"ledger-条件","as_of_date":"2026-10-02","conclusion":"原业务退出，停止追踪","evidence_ref":"filing:exit"}
disposition 为 not_bought / sold / paused，须据实登记，不推断成交。reason 为 valuation（定价要求）、
operations（如原客户复购量）、funding（如用户确认的可用期限，限本人）。条件 at_most / at_least 含等号；
原值应未达标，示例不是交易规则。metric 写清口径、对象和期限，unit 单独写。四者与标的须一致。
as_of_date 是本项判断或观测首次可用日；观测须晚于登记条件的日期，且不是先前已入账的旧材料。
evidence_ref 指向原件具体版本，转载沿用原引用。相同原件重交不改数，换版用新引用。复核后用 review
引用 pending 给出的两个 ID，保留后续观察；停止用 close。改条件需另立判断版本。详见问题路由模块「手动例行命令」。
"""

_ROUTINE = """\
默认 --mode inspect：只读执行日历和否决后复查，不联网、不结算、不写策略或档案。
--only reconsider 单查个人否决。steps.reconsider 按 UTC 日末可见记录列待重估 pending、仍观察 waiting、
已停或已修订 closed。只覆盖显式登记项，不自动抓取证据。登记和复核见 reconsider --help。触发不等于恢复买入。
显式 --mode maintain 才运行下列维护；--only settlement,events,debates,... 可选择步骤，其他步骤不调用。
步骤名 calendar,reconsider,settlement,strategies,events,political,guidance,debates,market,macro,theses,review。
手动例行：结算到期判断 → 策略前向跟踪 → 事件核实 → 推荐仓位复评 → 辩论观察点 → 刷新市场与宏观档案 → 检查用户有效论点 → 列出到期的
计划复盘节点。每一步单独失败，失败写进 gaps，其余步骤照常运行。按输出的 next_actions 继续（论点偏离或失效 →
exit-plan；有到期复盘节点或新结算 → decision-review；事件观点到期或有新闻 → 用 intel 核实后 record-observation；
辩论观察点到期或有新观测 → debate --action show，按触发条件核对后执行对应动作）。
事件核实（steps.events）：按可观测量列出依赖它的观点（open 未到期、upcoming 14 天内到期、due 已到期待核实、
decided 已判定）、最新观测，以及按 watch_queries 检索到的自上次观测（至多 30 天）以来的新闻。新闻只是线索：
按 criteria 核实、优先找官方来源，满足才记录。
不建定时任务；结算对所有用户的到期条目生效。
source_cooldowns 列出当前因封禁或限流而暂停请求的数据来源及解除时间；取数失败是因为来源冷却时，如实告诉用户，不要反复重试。
steps.calendar 是离线全局执行日历，列逾期、本日待办和阻塞，按 next_actions 读取所属计划后处理。
只需查待办时用 calendar，不必执行联网的例行研究。任务处理用 task-resolve，不因 routine 查询自动标记完成。
"""

_SETTLE = """\
按原检查点前向结算。股票与场内基金逐段核对参考价再投资依据；指数基准只含价格。指标用检查点前已发布的数据。
数据不足先用 prices --rows 查缺口，补齐后普通运行会重试。已结算数据有更正时才用 --recompute 重算所有到期条目，
有变化才追加；用 ledger 看 settlement_changes。reference_value、observed_value 是计算水平，不是成交价。
"""

_REVIEW_CORRECTION = """\
从更正找回旧判断，不修改假设、预测、结算或计划。默认查客观观点；加 --user-id 才查该用户的个人观点及跨任务发现。
  review-correction --correction-ref ledger-更正条目ID --user-id user:default
  review-correction --original-ref filing:v1 --correction-ref filing:v2 --user-id user:default --revised-growth corrected.json
账本修订自动沿替代链回查。外部更正需提供原版精确引用，不按公司或最新报告猜配；引用不等于原件已核实。
originals 中 views 是直接引用的观点，tasks 是原任务。retain_disclosure 保留当时披露，recompute 重算当前用途，
verify_use 须先确认用途。按 gaps 和 next_actions 补证，重算不是新结论或交易授权。
可选 --revised-growth 只对已记录 GrowthScreen 的 latest 发现试算，按原门槛比较，不得改门槛。
核实最新正式列报后传同单位整数金额，示例（不是默认规则）：
{"original_ref":"filing:v1","correction_ref":"filing:v2","metric":"营业利润","base_period":"2016","period":"2017","unit":"百万美元","base":5601,"value":6057}
"""

_LEDGER = """\
settlements 每个检查点只列最后一次结果，settlement_changes 逐次列出重算前后差异，均受 --known-at 限制。
读取账本条目及每个检查点的最新结算和判定计数（只读）。条目 source_ref 以 dev-seed: 开头的是开发样例，不是真实
判断，不得当作用户观点或历史记录引用。
ledger --known-at 2026-09-01T15:00:00+08:00 [--active-on 2026-09-01] [--subject-id 标的ID] [--user-id 用户ID]
  --known-at 限定当时已入账的版本和已计算的结算（含该时刻，必须带时区），默认只查客观条目。
  单用它可查含旧版的完整历史及当时的 superseded 标记；再加 --active-on 只看指定日有效、当时未被取代的版本。
  单用 --active-on 仍按今天账本的全部修订排除旧版，不能还原过去。历史查询不补今天的标的名称。
ledger --verify-on 2026-12-18 [--subject-id 标的ID] 只读复盘截至上海当日已知的系统观点，
只用末次检查点，不含个人观点、开发样例或事后补录。不能与 --user-id、--active-on、--known-at 合用。
加 --explain 对照原判断、证据引用、后续观测和修订；补录及被修订的旧版本仅供回查，不计入命中率。
事件极值判断在正式结算前也会提示已触发的证据。先核对事件定义，再复查依赖该前提的结论。
"""

_USER_CONTEXT = """\
查看用户、持仓、组合估值、投资任务、约束快照与偏好（最新版本与全部历史）。单用户本地使用时用 user:default。
比例持仓由 holdings_basis=weight 标识，quantity=null，不推算真实金额/股数，代理资产不视为真实持仓。
execution_context 带当前有效计划的约束、用户确认与未决事项，计划例外不覆盖通用偏好。
--as-of-date 选择可见比例快照、偏好和当时已知计划；数量持仓只是当前快照，不伪装成完整历史。
"""

_OPERATIONS = """\
业务操作的预览、幂等提交和恢复。--json <文件或->，不带 --apply 只预览，绝不写投资状态。
所有命令可加 --envelope 返回 ok/status/data/error/gaps/next_actions；--describe <命令> 返回机器可读参数且不初始化服务。
支持 JSON 输入的本入口、计划登记、节点处理、辩论及研究请求可用 '-' 从 stdin 读 UTF-8 JSON。

请求：{"request_id":"稳定业务键","steps":[{"step_id":"唯一子步骤","kind":"plan_patch","arguments":{
  "plan_id":"...","expected_revision":3,
  "changes":{"reason":"用户明确确认，来源...","constraints":["完整的新约束列表"]},
  "task_changes":{"节点编号":{"instruction":"更新后的说明"}}
}}]}
kind 与 arguments：
  plan_patch：plan_id,expected_revision；changes 只改显式字段；task_changes 只改指定节点，未触及节点保留；
              add_tasks/remove_task_ids 增删节点；最终仍检查历史不可变、修订冲突及规则引用。
  plan_revision：registration_key,expected_revision（修订时）,plan（完整快照）。
  task_resolution：task-resolve 的字段；必须自带稳定 request_id。
  debate_amendment：debate_id,reason,as_of_date,decisions；对应已结论研究的 amend。
  position_acceptance：debate_id,position_id,statement（用户原话）,confirmation_ref。

--apply 提交后用 --request-id <键> 检查；同键同内容重试不重复已完成步骤，同键不同内容拒绝。
retryable_failure：保持请求内容再次 --apply，只续跑未完成的安全步骤。
running/needs_reconciliation：先确认旧进程已停，再查所属计划/辩论实际状态，不可盲目重复非幂等写入。
--reconcile --json 文件：{"request_id":"...","confirmed_applied":true,"evidence_ref":"核对证据","result":{实际结果}}
若确认未应用则 confirmed_applied=false，不填 result，之后恢复；核对证据单独追加保留。
这不是跨产品单事务；结果明确记录部分完成，不能把步骤全部成功前的请求当作整项完成或成交。
"""

_RUN_SINGLE = """\
只生成基础研究包、workflow run 和 handoff，不生成决策简报、探索会话或最终报告；首选 run-recipe。用它的基础包做
决策研究时，先 container.research_state.save_decision_brief(...) 再启动探索（见 exploration_api.md）。
周期资源公司需要商品权重时用本命令。
"""

_PLAN_SINGLE = """\
只规划不执行：代码唯一时返回身份、profile 和基础任务草稿；歧义时返回候选供用户选择。
"""

_STRATEGY_ARCHIVE = """\
策略档案：机制、来源、适用范围、时间尺度、参数、失效条件、局限与生命周期状态。
  不带参数：列出所有策略（最新版本）的状态和迁移到下一状态还缺什么（next_blockers）。
  --strategy-id <id> [--version]：查看一个策略的档案、版本、事件记录。
  --register-json <path>：登记新策略或新版本，从“研究”开始；同一版本内容不同会被拒绝，改了就登记新版本号。
  --templates：列出策略模板（机制、参数与默认值、标的要求、用户说法示例）和 not_expressible（模板表达不了的规则）。
  --from-template <模板> --strategy-id <id> [--asset 代码:类型[:defensive] ...] [--set 名称=值 ...] [--name]：
    把用户描述的策略登记为“模板 + 参数”；来源已登记，直接进入“验证中”。策略族 = 模板 + 标的（选股为 scope），
    同族的所有参数变体共用尝试次数。模板、标的或参数不合规时退出码 2 并说明原因。
    用户描述对不上任何模板（或落在 not_expressible）时，按缺口回答：说明哪部分无法回测，不要硬套模板。
  --strategy-id <id> --transition <状态> --reason "<理由>" [--evidence-ref ...]：迁移状态；不满足门槛时
    返回 status=rejected 与 blockers（退出码 3），拒绝也会留痕。
生命周期：research 研究 → validating 验证中 → forward_tracking 前向跟踪 → enabled 启用，只能逐级前进；任何状态
都可以 retired 退役（写明触发了哪条失效条件）；退役后继续研究要登记新版本。
门槛：进入验证中需要 docs/evidence/strategy_sources/ 下的来源登记；进入前向跟踪需要一次 strategy-evaluate 完整验证（滚动样本外、
参数邻域、按尝试次数折扣后的显著性结果（只要求算出来，不要求显著；是否显著在作答时如实写），且样本外不劣于简单基准）；
启用需要前向跟踪满 6 个月、至少 12 个已结算信号、
命中率与超额不劣于基准。“启用”只表示可以在研究中作为“经前向检验”的证据引用，不代表自动交易。
登记 JSON 字段：strategy_id、version、name、kind（rule_screen 单标的条件规则 / timing 择时 / rotation 轮动 /
selection 选股 / allocation 配置与再平衡）、mechanism、universe、horizons（short/medium_short/medium_long/long）、
parameters（名称 → 字符串）、source_refs、failure_conditions（至少一条）、limitations，可选 family、template_id。
读法：回答“这个策略好不好”时先说状态——“研究”和“验证中”的策略没有经过本项目验证，只能说明机制与来源；
每次登记与状态变化都作为客观评估入账（对象 strategy:<id>）。
family_backtests：runs 是同族回测总次数（含重跑），trials 是不同「参数 + 样本区间」的尝试数；引用“尝试次数”用 trials。
用户描述的策略先在列表里按“模板 + 标的”找已有登记，有就直接用，不重复登记。
迁移的 --as-of-date 不要早于档案最近一次事件的日期。
"""

_STRATEGY_BACKTEST = """\
用正式入口回测一个已登记的策略（需要有信号实现：ETF 双动量，以及从模板登记的策略——均线择时、双动量轮动、
估值分位择时、因子选股、定期再平衡、分批建仓），自动记一次尝试。选股策略的参数 scope 写 sw:<申万代码> 或
symbols:<代码,...>，每月末只用当时已上市未退市的股票和已公告的年报；输出 selection 写候选与入选数量，limitations
写行业范围的幸存者偏差与估值口径，引用结果时一并说明。分批建仓与 buy_and_hold（一次性买入）对比着读。
  --set 名称=值 改参数（只能改档案里已有的参数；改参数也计入同一策略族的尝试次数）；--start-date 默认 2005-01-01，
  不足参数窗口时自动后移并写进 gaps；--lots 按每手 100 取整。
口径：总回报价格（分红再投资）；信号日收盘决定、下一交易日开盘成交，先卖后买；佣金万 2.5 最低 5 元、滑点万 5、
股票卖出印花税按当时税率；停牌与开盘涨跌停不可成交（skipped_orders）；闲置现金按 Shibor 3 个月计息。
输出：metrics（总收益、年化、波动、夏普〔超额于现金〕、最大回撤、换手、成本拖累、平均仓位）；benchmarks 四个简单
基准——同标的买入持有、标的池等权月末再平衡（单标的时省略）、沪深300 价格指数、现金；comparison 逐项对比；
capacity（95% 分位单笔占当日成交额 5% 时的资金规模）；family_attempts 同一策略族已回测的次数。
significance：trials 同族不同「参数 + 样本区间」的尝试数（同一组合重跑不增加）；psr 真实夏普大于 0 的概率；
dsr 按尝试数折扣后的概率（门槛 expected_max_sharpe_annual 是 N 次无技能尝试的期望最大夏普）；
min_track_record_years 在当前夏普与分布下 dsr 达到 95% 所需的年数；min_backtest_years 尝试数对应的最短回测
长度；verdict 一句话结论。引用显著性只用 dsr 与 verdict，并写明尝试数。
读法：先写与四个基准的对比和最大回撤，再写容量与成本；单次回测不是有效性证明，写明尝试次数；样本区间、
标的池选择偏差与 limitations 一并说明。不用回测曲线代替结论。
"""

_STRATEGY_EVALUATE = """\
完整验证一个已登记的策略，结果记为验证记录，供“验证中 → 前向跟踪”的门槛读取。
  rolling_oos：扩展窗口逐段样本外。训练段从起点到各段开始前（--train-years 首段长度，默认 3），检验段长 --test-years
    （默认 2），两者之间留 --gap-days 个交易日（默认 21）。参数不做搜索，只报告登记参数的逐段表现；每段并列
    简单基准（单标的为买入持有，标的集合与股票池为月末等权）。not_worse = 各段合并后的夏普不低于基准。
    各段 beat_benchmark 按夏普判（不是按收益）；两边都亏损的段里波动低的一方夏普反而更难看，
    这类段要同时写年化与回撤。
  neighbourhood：每个数值参数各取上下一档，在共同区间 common_start 起与登记参数配对比较；z_vs_base 是登记参数减邻近参数的
    Jobson–Korkie 统计量，≥ 1.645（单侧 5%）或邻近参数从未交易算“显著更低”；多数显著更低时 sensitive=true。
    每个邻近参数都作为一次尝试登记，计入折扣。
  regimes：按沪深300 三个维度划分市场状态（定义见 definitions，版本见 version），每种状态给出天数、独立段数、
    策略与简单基准的年化超额（超额于现金）与夏普、z_vs_benchmark（|z| ≥ 1.645 算显著）；readable=false（少于 126 天或
    3 段）只列不读。某日的收益归入前一交易日收盘时的状态。current 是样本最后一天所处的状态（用它说
    “现在属于哪一档”，口径与 market-archive 不同）；exposure_driven 列出策略仓位几乎由其决定的维度（各状态
    平均仓位相差 ≥ 0.7，如均线择时对趋势维度），这些维度只是复述规则，不解读；gaps 是状态划分本身的数据缺口。
  full_sample：全样本回测（与 strategy-backtest 同口径，psr、dsr、min_track_record_years 等字段见其 --help），
    significance 已计入邻域尝试。
  validation：四项是否具备（滚动样本外至少 2 段、邻域有结果、有折扣显著性结果、样本外不劣于基准）；
    deflated_sharpe=true 只表示算出了折扣显著性，显著与否看 significance.verdict。
  evaluation_id 是这次验证记录，迁移时作 --evidence-ref。
  next_blockers 是进入下一状态还缺什么。门槛满足后用 strategy-archive --transition forward_tracking 迁移。
读法：先写样本外合并结论与各段胜负，再写参数是否敏感，然后写折扣后的显著性，最后写哪些市场状态下显著强或弱
（只引用 readable=true 的状态）；各项都要带上样本区间与尝试数。
参数敏感或样本外劣于基准时，不要用全样本结果替策略辩护。
"""

_STRATEGY_TRACK = """\
前向跟踪：给处于“前向跟踪”或“启用”的策略记录截至最近交易日的信号（--all 跟踪全部；routine 也会自动跑一次）。
  信号按标的入账为客观可结算动作（来源 strategy:<id>:<版本>:<日期>）：持有的为买入，不持有的为退出（对照权重
  最大的持仓，没有持仓时对照现金）；结算周期用档案的第一个时间尺度，由 settle-ledger 或 routine 结算。
  同一交易日重复运行不重复记录（status=already_recorded）；两次运行之间错过的信号日写入档案事件
  forward_gap 和 missed_signal_dates，不补造。
输出：signal_date 是记录信号的交易日；rule_signal_date 是规则最近一次产生信号的日子（月末调仓的策略是上个月末，
  当前仓位就是那天的信号），rule_reason 是规则给出的理由；position 是按代码的目标仓位（“全部现金”即空仓）。
  forward：settled_signals 已结算的方向性信号数、hit_rate 与 90% 区间（上限 ≥ 50% 算不劣于掷硬币）、
  只用已记录信号重放的前向收益与简单基准之差 excess_return；还没有结算或重放数据时 hit_rate_not_worse /
  excess_not_worse 为 null（尚无法判断，不是不合格）。next_blockers 是迁到“启用”还缺什么：
  前向跟踪满 6 个月、至少 12 个已结算信号、命中率与超额不劣于基准。
读法：引用前向结果时写明跟踪起始日、已结算信号数与错过的信号日；样本少时只说“跟踪中”。
"""

_PRICES = """\
输出改为逐项结果：items[].key/status/result/failure，顶层 completed/failed/retry_items；一只失败不丢其他结果。
--request-id <稳定键> 保存每项检查点；同标的/参数重新运行复用成功项，--retry-failed 仅重试失败项。
退出码2可代表部分成功，先读 items，不应整批从头重跑。批次参数变更需新请求编号。
股票与场内基金：先看 price_basis、gaps、next_actions。--rows 的 return_link 列出前后来源、原基准日、采用的前收与可比性。
仅连续区间报告参考价再投资的 total_return、max_drawdown、high/low 和 from_high，不等于实际现金财富。
跨断点的区间收益留空；--rows 保留来源报价 close，total_return_level 只从最后断点重新起算。未比较不代表一致。
补数：prices --symbols NVDA --market us --start-date 2024-06-07 --end-date 2024-06-11 --refresh --rows
--refresh 绕过行情覆盖缓存，不能搭配 --no-remote；不复用旧请求编号。检查 fetched_remote、stale、provider_errors 和缺口。
美股加 --market us（代码即交易代码，如 NVDA、AMD、SMH），首次使用时按 Nasdaq 资料登记；美元计价，不换汇；
美东收盘后才算当天可得（effective_end_date）。日线以新浪原始价加复权因子为主、Nasdaq（只做拆股调整）交叉核对，
source_conflict_count 非零时引用单日前先核对。指数没有总回报日线（用 market-archive、sector-archive）。
美股观点入账：用输出的 asset_id 写 price_relative，基准用同市场标的（SMH、QQQ）。
港股加 --market hk（代码如 00700，不足 5 位自动补零）：港元计价，香港 16:30 后才算当天可得，只有新浪一个来源。
--state：核对执行计划里的价格条件（“收盘高于前 20 日最高收盘”“站上 60 日均价”“60 日新低”“五日跌幅”）。
  result.state 给最后一个交易日的 close、prior_high_20/60（不含当天的前 N 日最高收盘）与 above_prior_high_N、
  ma_20/50/60/200 与 above_ma_N（含当天）、range_60 与 at_low_60/at_high_60、change_5/20（总回报涨跌）；窗口不够的列在
  missing。--start-date 至少比截止日早 100 个自然日（要 ma_200 时早 300 个自然日）。水平用实际收盘价（计划里的价位就是成交价），区间内除息
  会让均线略有偏差。先看 state.date 是不是截止日前最后一个交易日，再判断条件；判断结论用 task-resolve 记录。
  全 A 新高新低家数不在这里，用 market-archive 的宽度维度。
  截止日当天还没收盘时，--end-date 写上一个交易日，否则远程源可能全部失败；已缓存的区间可加 --no-remote。
口径见 docs/modules/1-数据/存储与统一访问模块.md「美股」。
"""

_ASSET = """\
按代码查 asset_id；本地没有的 A 股与基金代码会按交易所目录补登，同一代码可能对应股票、指数和基金。
美股加 --market us：按 Nasdaq 资料登记名称、交易所和类型（stock / exchange_fund），用输出核对是不是用户说的那只。
美股只有价格（prices、观点结算）与估值（valuation-model --market us），没有持仓与组合支持。
港股加 --market hk：按腾讯行情登记中文名，只有价格。
"""

_INTEL = """\
检索带发布日期、来源和链接的全球情报，结果本地留存（intel:<id> 可在观测里作为证据引用）：
  --source news --query <词> [--lang en|zh]                Google 新闻（英文美国版 / 中文版）
  --source sec-filings --ticker NVDA [--forms 8-K,10-Q]      公司向 SEC 的申报；8-K 的 items：5.02 高管变动、
                                                             1.01 重大协议、8.01 其他事项、2.02 业绩
  --source sec-search --query '"Megaspeed"' [--forms 8-K]    SEC 全文检索（2001 年起；短语加引号）
  --source federal-register [--query <词>] [--agency industry-and-security-bureau]
                                                             美国法规正式发布（出口管制看 BIS）
  --since/--until 按发布日期过滤（默认截至今天的 30 天）；--no-remote 只查本地已存条目。
  --fetch-url <链接>：读正文（官方页面、SEC 申报、联邦公报、新闻）；Google 新闻链接先解析到媒体原址，
             final_url 是原址；媒体 403 或解析失败时换同题其他媒体；连续读多篇会触发 Google 限流，多篇用 --read-items。
  --read-items intel:<id>,... 或 --read-urls <链接>,...：批量读正文（默认每篇 6000 字符，--max-chars 调整）。
             读到的正文按链接缓存，重跑只取没读到的（--refresh 强制重取）；某来源触发限流后，同一来源剩下的链接
             不再发送，列在 deferred，约 2 分钟冷却后用同样参数重跑；failed 是 403 等单篇失败。
  --item-ids intel:<id>,...：查看已存条目。
  --add-evidence-url <链接> --title <标题> --published-on <日期> [--publisher]：把在别处找到的页面登记为可引用证据。
读法：条目是检索结果不是判断；同一事件以官方来源为准，媒体报道写明媒体与日期，不引用未标日期的传闻；
结果为空不等于事件没发生（换检索词、换语言、换来源再查）；search_id 可作为“检索未发现”的证据（search:<id>）。
不要把新闻标题当作已核实的事实；进入结论的外部信息仍按回答纪律标注来源与日期。
"""

_DEFINE_OBSERVABLE = """\
登记一个靠证据跟踪的可观测量（事件或没有数据源的数值），供观点以 obs:<id> 指标入账结算。JSON：
  {"observable_id": "obs:us-bis-se-asia-ai-chip-rule", "title": "美国对东南亚 AI 芯片出口新规", "kind": "event",
   "unit": "0/1", "criteria": "判定标准：联邦公报发布 BIS 规则，对马来西亚或新加坡的先进计算芯片新增许可要求",
   "created_on": "<今天>", "watch_queries": ["en:BIS rule Malaysia Singapore AI chips", "zh:东南亚 AI 芯片 出口管制"],
   "baseline": {"period_end": "<今天>", "value": "0", "available_at": "<今天>",
                "evidence_refs": ["search:<id>"], "note": "截至今天未发生：联邦公报检索未见"}}
  kind=event：值只能是 0（截至 period_end 未发生）/ 1（已发生）；kind=value：每期一个数，period_end 是所指期末，
  unit 写单位（"%"、"USD bn"）。定义不可修改（换 id 重新登记）。criteria 要具体到第三方可复核：发布机构、
  文件类型、口径与门槛。watch_queries 供 routine 检索新闻，前缀 en: / zh: 指语言。
  基线和以后的观测规则一样（见 record-observation --help），证据先用 intel 检索。
观点入账（record-view）：settlement_rule = {"method": "metric_observation", "observed_id": "obs:<id>"}；
  事件“到期前会发生” claim = {"metric_key": "max_level", "comparison": "above", "threshold": "0.5"}，“不会发生”改 below；
  事件一旦发生（越过阈值）即在下一个检查点判定，否则到期日判定，到期前未越线的检查点记为不可结算；
  到期日前 14 天内没有记录状态时记为数据不足，等 Agent 核实后记录。数值类用 level 或 level_at:<期末日>。
  观点日不能早于基线的 available_at；subject_type 按对象写（宏观政策 macro，公司事件 asset 并写该公司 asset_id）。
口径见 docs/modules/2-世界状态/事件情报与观测模块.md。
"""

_RECORD_OBSERVATION = """\
追加一条观测（只追加；同一 period_end 再记一次视为更正，取最后一次）。JSON：
  {"observable_id": "obs:...", "period_end": "事件发生日 / 状态核实日 / 数值所指期末", "value": "1",
   "available_at": "证据最早的公开日", "evidence_refs": ["intel:<id>", "search:<id>"], "note": "依据与判定理由"}
规则：period_end ≤ available_at ≤ 今天；available_at 不得早于所有证据的发布日期；证据先经 intel 检索或
--add-evidence-url 登记，检索无结果时引用 search:<id>。结算只用 available_at 不晚于检查点的观测，所以补记也按
当时是否已公开判定。到期核实：period_end 写到期日，value 写到期日状态。记录后运行 settle-ledger。
只按 criteria 记录；拿不准时不记录，在回答里说明缺什么证据。
"""

_OBSERVABLES = """\
不带参数列出全部可观测量、最新观测与观测数；--observable-id 给出定义与全部观测（同一 period_end 取最后一次记录）。
依赖它的观点与到期情况看 routine 的 steps.events 或 ledger。
"""

_POSITION_GUIDANCE = """\
单一持仓的推荐仓位：用户只按“占可投资资产的比例”管理、不报数量的持仓（如雇主股票、海外股票）。
每期记录推荐比例 --target 与区间 --range low,high（小数，5% 写 0.05）、--basis 依据、--review-on 下次复评日；
target_direction 与上一期推荐比较：首期为基准；给了 --current（用户当前实际占比，小数）时首期与它比较，可以记
“建仓”或“减持”；同一截止日再次记录会修订当天那一期（旧条目被取代，结算只算新的一条）。目标上调至少 1 个百分点为“加持”，下调至少 1 个百分点为“减持”，
调到 0 为“清仓”，其余“维持”。这些只表示给定目标方向，不是买卖指令。--history 列历次登记与结算；--dry-run 只比较。
用 --position-plan FILE 提交同日正式仓位 JSON（PositionPlan.to_dict()，占用口径见 portfolio-plan --help）。
conclusion 表示核验状态。预算缺失只登记未验证目标；目标区间越界不执行，不自动卖出。budget.headroom 是理论空间，max_additional 还受正式
动作约束；只有 execution 才列出通过复核且扣除在途的新增上限，仍须核实原方案条件和用户意愿。
每期推荐作为个人可结算动作入账，按 --benchmark-symbol（同市场，如美股用 QQQ）判断加持、减持是否正确；首期与维持
不计方向。routine 在复评日到期时提示。
依据写集中度、损失预算与压力跌幅（含跳空）、与其他持仓和收入的相关性，用 --refs 标注引用。--basis 不参与数值
计算；不能把经验比例当作用户已确认的上限。预算只给上限，不给目标。
雇员只能在公司开放交易窗口买卖，执行规则按窗口办理；不得基于未公开信息作出推荐。
口径见 docs/modules/6-编排/研究编排模块.md「单一持仓推荐仓位」。
"""

_DEBATE = """\
补充动作：rules 只读列当前观察点/决策的 rule_id/content_hash；可用 --debate-id 限定范围。
观点来源：新用户原话保存 original_text；Agent 建议改写用 party=agent、source_position_id 指向原话，不替换原话。
party=user 且 supersedes 必须带 user_confirmation={"statement":"用户确认原话","ref":"来源"}，不能代用户接受。
accept-position 输入 position_id,statement,confirmation_ref，追加用户接受，不改原作者、原文或研究判定。
旧记录 provenance=legacy_unverified 只表示缺少显式来源/确认，不得猜测已确认。
观点辩论：用户、Agent 与角色视角各自提出前瞻观点，互相驳斥，立住的推论落到入账命题、计划与观察点。观点分两层：
world 第一层（行业、整体市场与世界观，视角：达利欧、索罗斯、马克斯、产业链研究员、政策与地缘研究员）；
asset 第二层（具体标的，视角：段永平、巴菲特、芒格、李录、查诺斯）。
--action 与 --json 字段：
  agenda     [--as-of-date --days 7 --no-remote]：第一层议程，没人带观点时用。列出近期入账档案的变化信号、常设世界议题的
             新闻标题、触发的观察点和近期辩论；只是线索，由 Agent 选 1–3 个议题开辩论
  start      {"topic": 辩题, "trigger": 起因（事件、议程项或问题）, "as_of_date": 截止日, "evidence_refs": [...],
              "layers": ["world"] | ["asset"] | ["world", "asset"]（默认 world）, "subjects": [标的代码与名称]
              （asset 层必填）, "parent_debate_id": 上一轮或产生候选标的的第一层辩论（可选）,
              "significance": major（默认：影响行业的重大事件，必须形成决策）| routine（常规新闻与日常观察）,
              "personas": [本场视角]（必填，每层最多 3 个；按本题主要的不确定性对照 personas 输出的 use_when
              挑选，至少一个反方视角）}；--user-id 默认 user:default
  cast       {"personas": [追加的视角], "reason": 原名单漏掉了哪个不确定性}：未结论时追加，仍受上限约束；
             不在名单里的视角不能 brief 或 import
  position   {"party": "user"|"agent"|"persona:<角色>", "statement": 命题, "mechanism": 因果链,
              "layer": world|asset（默认 world）, "subject": 标的（asset 层必填）,
              "horizon": short|medium_short|medium_long|long, "falsifiers": [证伪条件]（用户观点可空）,
              "evidence_refs": [...], "supersedes": 被修正的观点编号（可选，旧观点自动标为被修正）}
  rebut      {"position_id", "party"（不能是观点自己的一方）, "argument", "kind": fact|inference|domain,
              "evidence_refs": [...]}
  answer     {"rebuttal_id", "accepted": true（驳斥成立）|false（已反驳）, "response": 理由或依据}
  resolve    {"position_id", "status": stands|refuted|withdrawn, "note": 理由, "ledger_refs": [账本条目]}
  link       {"position_id", "ledger_refs": [...]}（结论后也可补关联）
  signpost   {"observation": 看什么, "trigger": 什么算触发, "action": 对应动作, "refs": ["obs:<id>", "ledger-..."],
              "position_ids": [验证的观点], "due_on": 日期（refs 与 due_on 至少一个）,
              "replaces": 被取代的观察点（计划改变时，旧观察点不再出现在 routine）}
  conclude   {"conclusion": 阶段结论：立住的推论、机会与剪枝理由, "decisions": [{"subject": 标的,
              "action": buy|add|hold|reduce|sell|avoid, "size": 目标占比或分批规则（buy/add/hold/reduce 必填）,
              "timing": “现在”或可检查的触发条件, "exit": 失效或离场条件（buy/add/hold 必填）,
              "basis": [观点编号]}], "blockers": [做不出决策时缺的研究方法或基础设施]}；
              major 辩论没有 decisions 也没有 blockers 时拒绝；只有 blockers 的结论会一直出现在 gaps
  amend      {"reason": 修订依据, "as_of_date": 日期, "decisions": [同 conclude 的决策]}：已结论辩论的决策因
             用户新的约束、持仓或已定规则而调整（如仓位口径变了）；同 subject 的决策被替换、新 subject 追加，
             旧决策与依据留在 amendments。判断本身变了要开新一轮辩论（parent_debate_id），不用 amend
  show / list [--status open|concluded] / scorecard [--debate-id]
  show：用 reasoning_checks 对照修订、驳斥答复与证伪条件。核实新增约束的依据，勿将提示当作判决。
  personas [--layer world|asset]：可用角色；brief --persona <角色>：给子代理的提示词（只读取证，按 JSON 返回）；
  import --persona <角色> --json <子代理返回的 JSON>：按角色写入观点与驳斥；没有观点时 JSON 写 no_view（原因），
             也记为参与
覆盖：show 的 coverage 按层列出本场名单里每个视角是否发言（spoke）、声明无观点（no_view）或未参与（absent，即盲点）；
名单外的视角不算盲点（早于名单机制的辩论仍按本层全部视角计算）；
未参与的视角进 next_actions 与 gaps，不阻止结论，结论里写明。
纪律（命令会拒绝违反的写法）：驳斥来自其他参与方；立住需要至少一条已回应的驳斥且没有未回应的驳斥
（同一方修正时继承前一版的驳斥；他方改写的版本要重新接受驳斥）；被驳倒需要一条已接受的驳斥；修正写新观点
supersedes 旧观点；还有待结论的观点或未回应的驳斥时不能结论。读法：按输出的 next_actions 继续；gaps 提示立住但未入账
或未被观察点覆盖的推论。scorecard 的命中率只来自关联账本条目的结算，辩论里的“立住”不是命中。口径：
docs/modules/5-研究产物/观点辩论模块.md。
"""

EPILOGS: dict[str, str] = {
  "operations": _OPERATIONS,
    "debate": _DEBATE,
    "position-guidance": _POSITION_GUIDANCE,
    "prices": _PRICES,
    "asset": _ASSET,
    "intel": _INTEL,
    "define-observable": _DEFINE_OBSERVABLE,
    "record-observation": _RECORD_OBSERVATION,
    "observables": _OBSERVABLES,
    "strategy-track": _STRATEGY_TRACK,
    "strategy-evaluate": _STRATEGY_EVALUATE,
    "route": _ROUTE,
    "run-recipe": _RUN_RECIPE,
    "record-view": _RECORD_VIEW,
    "market-archive": _ARCHIVE,
    "macro-archive": _ARCHIVE,
    "macro": _MACRO,
    "analog": _ANALOG,
    "entry-timing": _ENTRY_TIMING,
    "market-pricing": _MARKET_PRICING,
    "political-trades": _POLITICAL_TRADES,
    "industry": _INDUSTRY,
    "cross-section": _CROSS_SECTION,
    "valuation-position": _VALUATION_POSITION,
    "sector-archive": _SECTOR_ARCHIVE,
    "discover": _DISCOVER,
    "valuation-model": _VALUATION_MODEL,
    "record-thesis": _RECORD_THESIS,
    "thesis-check": _THESIS_CHECK,
    "exit-plan": _EXIT_PLAN,
    "record-holding": _RECORD_HOLDING,
    "record-preference": _RECORD_PREFERENCE,
    "record-weights": _RECORD_WEIGHTS,
    "plan-register": _PLAN_REGISTER,
    "plan-show": _PLAN_SHOW,
    "calendar": _CALENDAR,
    "task-resolve": _TASK_RESOLVE,
    "plan-review": _PLAN_REVIEW,
    "financial-fields": _FINANCIAL_FIELDS,
    "portfolio-diagnose": _PORTFOLIO_DIAGNOSE,
    "allocation-proposal": _ALLOCATION,
    "adjustment-proposal": _ADJUSTMENT,
    "portfolio-plan": _PORTFOLIO_PLAN,
    "record-trade": _RECORD_TRADE,
    "decision-review": _DECISION_REVIEW,
    "routine": _ROUTINE,
    "reconsider": _RECONSIDER,
    "settle-ledger": _SETTLE,
    "ledger": _LEDGER,
    "review-correction": _REVIEW_CORRECTION,
    "user-context": _USER_CONTEXT,
    "run-single": _RUN_SINGLE,
    "plan-single": _PLAN_SINGLE,
    "strategy-archive": _STRATEGY_ARCHIVE,
    "strategy-backtest": _STRATEGY_BACKTEST,
}
