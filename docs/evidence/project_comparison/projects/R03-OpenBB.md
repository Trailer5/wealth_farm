# R03 OpenBB：换源后验的还是原来的判断吗

Git origin：`https://github.com/openbq-org/OpenBB.git` · [研究版本](https://github.com/openbq-org/OpenBB/tree/97d575ea360144bafb71e986040f27f9df5d6cef) · 包内旧址 `https://github.com/OpenBB-finance/OpenBB.git` 已重定向至此仓库。

2026-12-20，第一轮，C2 / Q1、Q2、Q3，延伸到 Q7 复查。WF `5b99b17`。范围是开源 Open Data Platform 的股票日线，不是企业版 Workspace 或其他 Agent 仓库。按[清单](../snapshots.csv)核对 OpenBB-develop 原包，[上游提交](https://github.com/openbq-org/OpenBB/commit/97d575ea360144bafb71e986040f27f9df5d6cef) `97d575ea360144bafb71e986040f27f9df5d6cef`，SHA-256 `bf0adc39b98861e0bb7096195b29037926667e73c6e8708172c1963cc3ef8b22`。下文路径相对包内 `OpenBB-develop/openbb_platform/`。只读源码，不运行外部项目。

## 结论先行

OpenBB 统一了「到哪里、用什么参数取数」，并给供应商保留了描述差异的位置。它没有在已查股票日线路径上承诺「所有 close 可以互换来算持有人回报」。最值得学的是把共用概念、特定来源能力和调用反馈分开。最不能照搬的是把非致命的查询警告当作足够的投资验收。

这对 WF 有实际后果：[C2 临时账本](../cases/数据缺口怎样改变决定.md#从数据到结算)中，只抽掉主源除息日一行，同一预测从命中变成未命中。另一个无分红、无拆股的反例中，缺日补位把回到原价算成亏 10%。不是 OpenBB 算错了这两笔交易，实测对象是 WF。两者风险分别在**一次请求选择什么**和**多次取数拼成了什么**。

## 先定同题检验

若原判断为「持有期间含现金分红的税前回报高于零」，复查时只有拆股调整后的收盘价，能否在原口径下结算？同样叫 close 不是证据。检查原请求、供应商实际参数、结果及表格交接，区分查原始价格、算含息回报和作出投资决定。不能把工具的字段统一直接算成投资优势。

WF 隔离实验预设：复用[美股访问夹具](../../../../src/tests/data_access/unit_tests/test_us_market.py#L39)，只换本地输入，不查真实持仓。两天收盘 100、99，第二天每股除息 2，无税费、拆股或额外交易，分红权益计入期末财富。持有人税前回报应为 +1%，纯价格为 −1%。参考前收盘为 98 的序列可另算 99/98 − 1，**不预设参考价比值与持有人回报相等**。仅按符号检查同一预测能否翻转。分别给双源、主源缺第二天、主源全缺、仅主源，另用无分红负对照。比较实际返回的数值、来源、缺口和口径提示；无法还原时应保留未决。本实验仅检验路径，不能说明真实发生频率。

## 从请求追到表格

根 README 的承诺是让一次接入能服务于 Python、REST、MCP 等不同使用者；示例为 `obb.equity.price.historical("AAPL")` 再 `output.to_dataframe()`。其收益假说首先是减少接入和重复处理成本，让同一分析可以扩大覆盖；反方是共用接口让人更容易忽略不可比性。这里没有选股或买卖规则，也没有足以归因给平台的扣费净收益证据。

以下为固定快照的 Python 路径。`pyproject.toml` 主包 5.0.0，列有 Cboe、Nasdaq、TMX 依赖。`extensions/equity/openbb_equity/price/price_router.py:historical` 示例含 fmp 和 intrinio，不把示例算作已经安装；仓内查到的实际股票日线模型是下面三家，不代表第三方扩展的全部范围。

1. **选择来源。** `core/openbb_core/app/static/package_builder/method_definition.py:1414` 生成调用。`app/static/container.py:_get_provider` 对显式 choice 原样返回；否则先看命令级配置，再用可选来源顺序。仅一项直接返回，多项按安装及所需凭据取首个通过者。此时没有传 adjustment。`provider/query_executor.py:execute` 找到一个 fetcher 调用一次。这里的 fallback 不是取数失败后逐个换源，更不是比较数据质量。不能据此断言所有环境下 AAPL 默认走哪一家。
2. **区分通用和扩展字段。** 以下核心路径相对 `core/openbb_core/`。`provider/standard_models/equity_historical.py` 标准查询要求 symbol，起止日可选；返回日期、OHLC、可选 volume 与 vwap。`provider/utils/descriptions.py` 对 close 只说 “The close price.”。`app/provider_interface.py:_extract_params` 把标准以外的参数及其提供商放到额外参数中，可按提供商展示选项。没有统一强制的现金分红、股数基准或再投资选择。
3. **处理不支持的要求。** 路由交给 `OBBject.from_query(Query(**locals()))`。[app/query.py](https://github.com/openbq-org/OpenBB/blob/97d575ea360144bafb71e986040f27f9df5d6cef/openbb_platform/core/openbb_core/app/query.py#L36) 本地与固定上游单文件 SHA-256 同为 `4bcdcc9c9d448a1b944fde235820dde5b6bd6d40b62f3b27dc1c135dd03883d6`。`filter_extra_params` 只对不同于接口默认值的项检查支持名单，支持则转发，否则发 `OpenBBWarning` 并去掉该项；等于默认值时不转发也不做这个警告，原因是框架也会送默认值。`execute` 合并标准参数与过滤结果继续请求。因而即使接口接受了某个要求，也不能用提交参数证明它已生效。
4. **返回给谁。** `app/command_runner.py:251,394,452` 填充 provider、收集警告，按偏好在 `extra.metadata` 保存调用参数、时刻、路由和耗时。`app/model/preferences.py` 默认 metadata 真、show_warnings 假，后者控制另行显示，不等于对象没有警告。参数来自调用 kwargs，并非最终供应商请求回执，假值等还会被清理。`app/model/obbject.py:from_query` 另能接收 `AnnotatedResult.metadata`，不保证每个 fetcher 都给。
5. **普通表格的边界。** `app/model/obbject.py:119` 的 `to_dataframe()` 从 `self.results` 转换，普通行情行列表没有自动把外层 provider、warnings、extra 写进列或 attrs。已有 DataFrame 可直接返回，行内自带字段也可保留。没有查证其他导出载体一概丢失。把完整对象和只给表格当作两种不同交接条件。

### 三家到底传了什么

下列路径相对 `providers/<名称>/openbb_<名称>/`，各从 `models/equity_historical.py` 出发。

| 提供商 | 实现可见 | 可以证明到哪里 |
| --- | --- | --- |
| TMX | `TmxEquityHistoricalFetcher` 日线将 adjustment 交给 `utils/helpers.py:get_daily_price_history`；`utils/gql.py:COMPANY_PRICE_HISTORY` 取 closePrice，映射到 close | `splits_only` 默认发 adjusted 真、unadjusted 假并指定 `adjustmentType=SO`；`splits_and_dividends` 同一对布尔值但省去类型，依赖上游默认；`unadjusted` 两布尔值反过来。看到了请求差异，未独立证实上游算法、历史更正和可成交再投资价 |
| TMX 非日线 | 周月走 `get_weekly_or_monthly_price_history`，日内另走一支，均不传 adjustment。`transform_query` 对非默认调整且 interval 不在 day、1d 时发警告 | 改频率不是保证同口径的简单降采样。预检查在模型默认值填充前，省略 interval 是否额外报警仍需用实际生成环境验证 |
| Nasdaq | `utils/helpers.py:get_historical_prices` 调 `quote/{symbol}/historical`，从 `tradesTable` 数值化 OHLCV，按日期排序；`gather_historical_prices` 多代码时才补 symbol | 这一路没把现金分红合进价格，未看到调整选择，不能单凭代码推出上游历史上从未改过价。单票异常会警告，其他票可照常返回，全无才抛错。只交结果表也可能丢掉原名单中的失败者，关联 [C18](../cases/研究接手与纠错.md#c18-有限精读与遗漏样本) |
| Cboe | 日线走 delayed_quotes 的 historical 图表，另有标的特例；OHLC 转浮点 | 不见同样的调整选择或单独现金流核算。只确认接口边界，不给该源擅自指定复权口径 |

反例推演（非运行结果）：在已加载 TMX、Nasdaq 且接口将 `splits_and_dividends` 作为非默认扩展值的环境，显式选 Nasdaq，若该参数到达上述过滤器，会被警告并滤掉；若行情成功，单看表格仍能算出一个收益率。即使选 TMX，也要区分请求参数、实际传入的 GraphQL 变量和数据方实际返回的经济量。不同交易所的同名证券不是这道题的可比样本。

## 演进与真实使用

2026-12-20 查 GitHub 原仓重定向到 `openbq-org/OpenBB`，以 adjusted、historical、Nasdaq 查 Issue、PR 和测试。没有把关闭状态当作复现或修复证明。

- [#5798](https://github.com/openbq-org/OpenBB/issues/5798)，2023-11-27，用户在 4.0.0b1、Windows 11、Python 3.11.6 用 yfinance 查 AAPL，报告调整选项引发找不到 Adj Close 的异常。次日关闭，无讨论。这个旧例是显式失败，不是对本快照悄悄换口径的证明。
- [#6917](https://github.com/openbq-org/OpenBB/issues/6917)，2024-10-30，用户希望分红后不必重算过去的移动均线。协作者提醒来源可能不披露调整因子，甚至股息与价格的股数口径不同，不能机械地拿调整价算总回报。用户关心的「哪一天价格固定」与回复强调的「调整哪些事件」是两条独立轴。只排除股息确实能避免它重写历史，却没回答如何保留含息收益。2026-05 另一用户提到自建扩展，未验代码，不计为主库实现。
- [#7670](https://github.com/openbq-org/OpenBB/pull/7670) 于 2026-09-23 合入 V5 相关开发，覆盖美国、北欧及波罗的海市场，说明中日 OHLCV、股息历史及拆股日历分列。[#7489](https://github.com/openbq-org/OpenBB/pull/7489) 于 09-29 合入 V5，列出构建、CLI、设置、扩展增删等破坏性变化。不能把功能清单或覆盖率主张当作经济口径已验收。`core/tests/app/test_query.py:test_filter_extra_params_wrong_param` 实际断言保留 limit、去掉 sort；不是比较真实除息日财富，也未断言最终表格携带警告。

## 对持续研究的启发

**保留最简单的反方。** 只用一套稳定来源、公司行动单独查证，可减少拼接错误；代价是缺日、停供与遗漏。比较时不能让缺席者退出分母，也不应为了多覆盖一天接受重复覆盖的回报区间。[C2 后续复验](../cases/数据缺口怎样改变决定.md#一天缺在哪里)表明：正常补位有用，禁止所有换源也会损失可答样本。

**空上下文接手题（未派发）。** 给同样的公开问题、日期、预算，分别给新 Agent 纯表格、完整对象与请求、再加有效参数及可用的公司行动和参考区间。混入无息、除息、整票失败和不可恢复样本。看能否报对方向、指出哪段不可判、保留失联标的、少把可判样本拦掉。若只给表格也能从行内独立还原，则无需额外复制；若完整对象仍不够，缺的是原始事实。按固定样本比较错误放行、误拦与补证成本，不把拒判率当成功率。没有运行模型或测试团队收益。

**首轮留下的问题：** 价格有调整口径，财报有修订版本。先看 [#7809](https://github.com/openbq-org/OpenBB/issues/7809) 与 [#7810](https://github.com/openbq-org/OpenBB/pull/7810)：提议在 SEC 路径按 filed 与 end 截断，而快照来源只能按期间结束筛选。PR 页面显示 11 月 4 日随提交者删除源仓而关闭，并非已合入或被技术否决的证据。下一轮用同一期首次披露、后续修改和两个截止日查固定快照的真实实现；只改后来的值，观察旧日研究能否保持原判断。若旧值根本未保存，应当说明不可恢复，而不是让回测取最新版。

## 第二轮：初报不等于当时可知

2026-12-20，仍用 R03 固定包与 WF `5b99b17`，C3、C7。**修正首轮可能造成的印象：任意历史日查询提案关闭，不等于 OpenBB 没做过时点报表。** 已有的 `pit_mode` 试图还原各财期初次申报；它不回答后来某一天最新版是什么，更不判断那一天旧报是否还可信。实验、原件和数值见 [C3](../cases/数据缺口怎样改变决定.md#c3-初报与更正)。

### 为什么不直接取最后一条

[原功能 PR #7416](https://github.com/openbq-org/OpenBB/pull/7416) 于 2026-05-06 合入。作者报告把 1190 个 XBRL 标签与命名空间组合归到 250 个标准行、四类公司模板。数量是该 PR 的说明，不是对当前包重数。企业可能换标签、换分类，不同公司也可能把不同范围放在近似字段里。OpenBB 在排序候选标签之外，用会计恒等式、跨表核对和来源说明提高可比性；第四季度可以从全年与已知中期流量推算。这能替 Agent 减少重复对表，但也可能使原本未披露的单元格看起来很完整。

固定包定位：以下路径相对 `providers/sec/openbb_sec/`。实现依据为源码及现有测试，未运行上游代码，未推断其他供应商行为。

| 环节 | 实际做法 | 不能由此推出 |
| --- | --- | --- |
| 查询 | `models/income_statement.py:SecIncomeStatementQueryParams` 默认 annual，`pit_mode=False`、`include_preliminary=False`。`aextract_data` 传给 `utils/company_facts.py:get_standardized_financials`，获取 Company Facts，必要时合并多个 CIK；`limit` 在结果按财期排序后截行 | 期数不是可知日；该调用没有任意 `as_of_date` 截断。按原件 URL 取报表另有 `models/sec_as_filed_statements.py`，不能等同标准化接口 |
| 处理原始材料 | `utils/statement_schema/_schema.py:_preliminary_facts` 先调用 `rescaled_facts`，再视选项进入 `preliminary_view`。`_extraction.py` 会用不同申报间的量级、封面股数、同科目其他未争议期间判断尺度 | 选了最早日期不保证所有预处理只用了早期材料。量级校正有正当用途，不能反推每条结果都被污染 |
| 选择参考日 | `_schema.py:extract_all` 以三表字段共同生成参考日，资产负债表另按总资产及负债和权益总计锚定。`_extraction.py:compute_ref_filings` 年度流量取 300 至 400 天；初报模式取最早合格 filed，默认取不晚于财期末 450 天的最新合格 filed | 参考日不是每行实际来源。默认不一定是今日已知的最终值，初报模式也不是按给定时点找最新版。KHC 更正间隔 524、888 天，两者都过上限 |
| 单元格 | `extract_row_values` 在适用跨表目标时可先匹配恒等关系；通常优先在各候选标签找参考日值。没有则按标签顺序，在首个有值的标签内找不晚于参考日的最近一天，没有更早值就取最早的后来值。`_get_annual_values` 也有类似分支 | 同一列头并不保证同版，450 天筛选在生成参考日而非所有候选处；标记 `(fallback)` 不说明向前还是向后补，不能单靠它复原实际披露日 |
| 表达 | `models/income_statement.py:transform_data` 按财期转宽表，字段元数据可附各期来源及校验警告。`utils/STATEMENT_SCHEMA_README.md` §6.1 强调申报一致性，也说明为何要限制迟报 | `imputed`、`corrected`、`reconciled`、`fallback` 说明加工方式，不等于逐项原件、申报号和最早可知时刻；纯表格还可能少掉外层元数据 |

初步披露另有约束：开启 `include_preliminary` 也不是读取所有 8-K 正文。`_detection.py:preliminary_view` 判断初步表单与正式申报的覆盖关系；默认模式正式报告出现会排除相应初值，初报模式可保留在正式申报前的合格初值。已报告旧期的撤回公告可能直接改变原数还能不能用，不能期待把初步数开关打开就解决。

### 用反例读上游测试

`providers/sec/tests/test_statement_schema.py` 里 `test_pit_mode_prefers_earliest` 验证 2024-02-01 比 05-01 更早，两行金额相同，只证明参考日。`test_reference_map_falls_back_to_earliest_later_filing` 则给 2023 年收入设参考日 2024-02-01，只有 2025-02-01 的 510 和 05-01 的 515，明确断言选 510 并标 fallback。第二项是辅助函数测试，不是独立运行整个初报接口。把两者合看，恰好解释为什么测试能分别通过、整张历史报表的时点保证却仍可能失败。

**独立核对：** [苹果和微软的原件](../cases/数据缺口怎样改变决定.md#复核上游给出的三道题)支持下述后续 PR 所称的两项指定标签晚披露。苹果次年出现的是另一个列报范围，非旧净额改大；微软当期原文碰巧还有两处相同数字，均非折旧。只按公司、期间和金额检索，足以为错误观点找到一条貌似可靠的原文。对公开证据的复验不能止于链接能否打开。

### 三份上游材料

2026-12-20 按 `pit_mode`、`as_of_date` 和 SEC 查询 GitHub，分开需求、提案与实际版本。

- [#7809](https://github.com/openbq-org/OpenBB/issues/7809) 要求按特定日期还原当时可见的财务事实。评论者分别提到 Agent 运行期间的新申报和苹果财年结束至披露的空窗，有人在介绍各自产品或数据，按可验证用例处理，不计为独立业绩证据。苹果日级测试在 WF 上通过；业绩稿可能早于 10-K，是否纳入取决于任务允许的来源。
- [#7810](https://github.com/openbq-org/OpenBB/pull/7810) 提议先截 SEC 原始数据，再做标准化；Nasdaq、TMX 如只有当前快照则只能筛期间。不能拿 `period_ending <= 截止日` 充当历史版本。该 PR 已关闭、未合并。
- [#7907](https://github.com/openbq-org/OpenBB/pull/7907) 2026-12-12 打开，调查时未合并，base 正是本轮 `97d575ea…`，head `1c6ce2a37cafec119cd55017678790425b025d7c`。[补丁](https://github.com/openbq-org/OpenBB/pull/7907.diff) 的 `_pit_facts` 按各期参考日过滤有 filed 的事实再做尺度校正；封面 dei 另行处理，还检查单季扣减、年末对齐和现金结转等跨期依赖。解决的是初报，不是任意日。作者报告六个基线回归失败，补丁后 11 项 PIT 测试通过；苹果、微软和 BlackRock 夹具默认模式 18619 条未变，初报模式疑似仅后续才有的补值由 179 降至 0。**不是 179 个已确认投资错误，也不能拿默认模式记录作初报误差率分母。** 本地未复跑其测试，未验证其对所有跨期加工的保证。

### 对研究组织的取舍

- **吸收**：把报表各项区分为直接披露、其他版本补入、推算、冲突待决；对需要跨表推算的结果，能说明它依赖哪几项原值。保留 WF 已有的按日先过滤、再取期间最新值的优点。两者回答的问题不完全相同。
- **避免**：默认只留初报、永远拿最新版、只盯 `/A`、把截止日过滤放到最后。KHC 的旧值公开可查、已不可依赖、出现初步估计、正式更正和重分类可以先后或同时成立。不能把监管事项一律变成股票卖出信号。
- **待验证**：Agent 能否在日常公告中自己识别受影响的既有假设，指出哪些结论仍可用，哪些须暂停，何时再查。基线先用固定 Item 4.02 规则和原始报表；相同截止与工时比较新 Agent 的漏报、误停、恢复正确性及对决策的影响。只多发现公告但没有改善判断，价值限于节时。没有运行真实团队或检验净收益。

**下一问：** 对 `imputed` 和 `reconciled` 的财务数，怎样区分「从当时已知的独立披露唯一推出」与「为了让报表配平而择出一个可能值」？建议查 `_imputation.py` 与上游财务表测试：遮掉一个可独立复算的字段，再遮掉两个仅有总和约束的字段，并放入一对同名但合并范围不同的事实。比较保持空缺、代数补齐和 Agent 读附注能否改变同一估值判断。若没有新增独立约束，配平不能算作第二份证据。

## 第三轮：配平能证明什么

2026-12-20，沿用 R03 固定包。对应 C9（缺项与估值）、C12（何时停止）。[完整实验与六家公司原件](../cases/数据缺口怎样改变决定.md#c9-报表配平与估值)。这一轮修正上一轮问题里的二分法：除了能唯一推出、只能猜数，**还有一类是不能唯一推出数值，却足够排除一项判断**。它决定精读下一页有没有用。

### 固定包的处理顺序

从 `providers/sec/openbb_sec/utils/statement_schema/` 追到 `models/cash_flow.py`，测试名相对 `providers/sec/tests/`。下述为静态源码与测试所要求的行为，不是本地执行外部包的结果。

1. **选范围和方向。** `schemas/cash_flow.json` 的 industrial 模板把经营、投资、筹资、汇率、其他净变化作为 `net_change_in_cash` 下的加项，终止经营总量另以因子 0 展示，避免天然重复。`_rules.py:CF_VERIFY` 同时有含或不含汇率、含或不含其他项的形式。`CF_IMPUTE` 有从四项求净变动的正向规则，不能据此说它会把每条等式任意反解出经营现金流。C9 是对照，不是模仿该接口输出。
2. **能算才算的部分。** `_imputation.py:_run_imputation_passes` 最多十轮，只填空位，要求各指定输入齐全，阻止从由子项汇总的祖先再反推下级等情形。`_apply_hierarchical_articulation` 另处理明细汇总与剩余项，`imputed-rollup` 和 `imputed-plug` 含义不同。`ROLLUP_REQUIRES` 有实际限制，如总毛利需要成本；对营业利润的空元组禁止该路径直接合计。剩余项是未分解差额，不能给它杜撰一笔具体交易。
3. **配平也可能改写已有项。** `impute` 处理汇率范围标记、受限现金、其他候选事实等；含义不明时可以暂存偏差较小的诊断，若最后没有其他规则验证，则用预期值替换并标 `identity-enforced`。`_schema.py:extract` 还会从上期期末推本期期初，再根据余额与活动净额的一致性改净变动或推算的期初。
4. **最后如何选改哪一项。** `enforce_identities` 在容差外调用 `_choose_term`，优先考虑推导值、指定余项、其他申报里能配平的数、明细支持的数、出现合成差额的项目、缺少其他佐证的项目。若多项符合，可继续缩小候选；仍分不出时，满足必要条件还可按校验规则选默认项。证据不够时能做出一致的选择，不等于已证明谁错了。计算中有按金额尺度和舍入确定的容差，不是严格逐元相等。
5. **消费者看见什么。** `_schema.py` 在强制处理以后重新以 `identity_diagnostics` 生成诊断。只检验适用的等式和仍超过容差的差。`models/cash_flow.py` 将逐项来源放到 `metadata.fields[tag].sources[date]`，有剩余诊断时提供 `validation_warnings`。因此「最后没有警告」「从未调整」「所有必需项齐备」「与原件同口径」是四句话，不能互换。首轮已看到纯表转换会失去外层信息。

### 正反两组测试

| 固定包用例 | 测试真正要求的结果 | 能排除什么，不能排除什么 |
| --- | --- | --- |
| `test_statement_schema.py:test_net_change_corrected_when_activities_explain_cash_change` | 期初 1000、期末 1200、活动能解释差额，净变动 999 改为 200，来源 `corrected` | 余额与活动两条计算途径相互支持，值得保留。仍要查是否同一现金范围、是否都从同一错误数推得 |
| 同文件 `test_identity_enforced_on_bop_when_derived` | 上年底 1000、本年底 1500，净变动 200，原推得的本年初 1000 改成 1300，标 `identity-enforced` | 年内平了，跨年差了 300。不能只验年内，也不能断言必错，需查范围、重列或缺失期 |
| `test_imputation.py:test_restricted_cash_change_closes_gap` 与 `test_fx_scope_ambiguous_emits_pending_then_enforced` | 前者给出受限现金变化 30，断言不再警告；后者范围不明、原填 999，断言最终为 200 且标出强制处理 | 有补充披露和只靠规则选解应分开。前一断言也不是对整表所有金额的核验 |
| `test_identities.py:test_fallback_solves_aligned_line` 与 `test_fallback_needs_every_term` | 税前 10、税 2、税后 9，全部视为推导数时可选税前 11；另一用例缺必要项，保留毛利 60 和一条诊断 | 也可以设税 1 或利润 8 使第一题自洽。程序有选择顺序、有拒绝条件，不是每个缺口都补零，也不是每次改值都有新披露 |

### 使用者与维护者的分歧

- [#7645](https://github.com/openbq-org/OpenBB/issues/7645)：用户称 COKE、BRK、UHAL 逐股类申报的 EPS 或加权股数不出现在扁平结果，下游不得不解析原件并维护逐公司规则。[#7660](https://github.com/openbq-org/OpenBB/pull/7660) 提议从原件按成员而非固定轴补入，类别不齐则不合计，检查拆股和已含转换的稀释股数。作者称 COKE FY2025 可恢复 6.82 / 6.81；这是作者报告，本轮未独立重跑。该 PR 经改投 V5 分支于 09-24 关闭，不能当成已合入。10-19 贡献者 dlee-bq 在原问题指出逐期取原件的成本、BRK 两种等值单位重复和不同类别 EPS 的选择问题，甚至提出是否移除每股数据。不是项目已经决定移除。
- [#7861](https://github.com/openbq-org/OpenBB/issues/7861)：用户用标准报表独立对账，遇到相同期、标签和值对应多个申报，无法从结果反查究竟用哪份。[#7875](https://github.com/openbq-org/OpenBB/pull/7875) 查阅时 open，拟给单一原始事实带申报号、表单、日期，派生或替换为计算值时清除原单一引用。这避免把计算值伪装成某份原件直接写明的数字。但空的单一引用不说明所有输入来自哪里；跨期重算仍须追溯输入。评论者提供的[更正样本](https://toys.iftodo.ai/toys/filing-revisions/)尚未独立审查，不作为实证。

两份 PR 的 API 在本次查询中返回 403，以上用公开讨论页核实。**与 WF 交叉验证的只是问题类型**：Alphabet 与 Meta 封面逐类股数能在原件找到，WF 该日摘要没有可用股数。期末附近的已发行在外股数、EPS 加权平均股数与已考虑转换的稀释股数不是一个字段。不能直接把上述方案接到市值计算上。

### 研究取舍与停止点

- **吸收有条件的覆盖。** 固定模板的 `short_term_investments` 包含 `MarketableSecuritiesCurrent`，购建行包含 `PaymentsToAcquireProductiveAssets`。六家公司中确有原件用它们。WF 在内存只拓展前者，能给 FCF 估值的从 1 家变 2 家。标签更全值得研究，不能因为能出数就把不同范围视为同义。估值覆盖的增量应按所有依赖都满足来算。
- **保留 WF 的拒估与局限说明。** [真实输入删项](../cases/数据缺口怎样改变决定.md#多删一项反而恢复估值)显示，只缺一项时跨期拒估有用，两项同时退回同一期却能通行。应把实际用到的期间与任务要求一起交付。这不是公开数据中发生过该删除，也不等于当前下游已改判。
- **避免强行赋予经济含义。** 先用约束算区间，再问区间两端会不会改变决定。按本题简化 FCF，六个强填值全偏、决定零翻转；对原表抽取质量是负结果，对改进该次决定不是正证据。没有证据表明补值能带来交易优势。
- **可推翻的组织假设。** 对未看过的独立年报，冻结时点、估值门槛、允许披露和相同工时，比较只看标准表、按缺项全查原件、只补能跨过门槛的关键约束。价格要独立于留出答案，覆盖两侧。盲核是否错判、错误拒判、漏读反证与实际工时；若定向查证省时却漏掉可改变结论的范围错误，就撤回其默认优先级。保留共同落选者抽查，防止只验证能算的公司。

**下一问：** 回到 C11 的盈利假说。OpenBB 中分析师预期、实际值与 surprise 到底来自哪里？能否拿到在财报发布前已经形成、口径匹配的历史预期，而非今天回填的共识？先尝试推翻「超过公司指引就代表超过市场预期」。若拿不到可复核的旧共识，保留未决，另验简单基线，不能把空项用事后实际值反推填平。

## 第四轮：预期差究竟相对谁

2026-12-20，C11、C13。**在固定包找到日历里的 EPS 预期、目标价共识、收入预测模型和期权示例，但没找到凭包内供应商取回四季事前收入调查的路径。** [四季前瞻](../cases/预期与买价.md#财报前能确认的营收预期)来自独立查阅出版原文，不是 OpenBB 输出。实际高于四篇前瞻，没有找到「超指引却不及该前瞻」的实证反例；也没有验证该前瞻就是交易者的门槛。

### 从路由到原始字段

以固定 ZIP 内 `extensions/equity/openbb_equity/estimates/estimates_router.py`、`core/openbb_core/provider/standard_models/` 与各 `providers/*/openbb_*/__init__.py` 交叉检查。区分期望返回的结构、已注册的实现、数据取得及可否用于历史回放。

| 入口 | 实际对象 | 本题不能据此做什么 |
| --- | --- | --- |
| `equity.estimates.consensus` | `PriceTargetConsensus`，Nasdaq、TMX 有注册 | 不能把目标价当营收共识，或反推某一季必需营收 |
| `estimates.historical` | `AnalystEstimates`，标准查询为 symbol，数据有 date、收入上下界与均值、收入及 EPS 各自人数；示例 FMP | 财期历史不等于一季内各日可见预测；示例不保证已安装 |
| `estimates.forward_sales` | `ForwardSalesEstimates`，财年财期、自然年季、均值、中位数、标准差、人数、极值；示例 Intrinio | 不能因有 date 就判为预测形成时间，也不能用 EPS 人数衡量营收覆盖 |
| `equity.calendar.earnings` | Nasdaq 和 TMX 的 EPS 调查、公布值及上游差异字段 | 按报告日筛选不等于回到报告前的预测版本。没有本题所需的收入均值 |

固定包列 17 个供应商，后两种收入模型均未见对应注册。`core/openbb_core/provider/registry_map.py:83` 遍历已加载供应商的 `fetcher_dict`，`app/provider_interface.py` 从映射生成模型和参数；[router.py:265](https://github.com/openbq-org/OpenBB/blob/97d575ea360144bafb71e986040f27f9df5d6cef/openbb_platform/core/openbb_core/app/router.py#L265) 找不到模型会返回 `None` 跳过，调试模式才发该警告。按安装扩展构建，不能推广为「所有 OpenBB 环境都做不到」。未安装第三方包或调用收费端点。

- `providers/nasdaq/openbb_nasdaq/models/calendar_earnings.py` 按日取日历，把上游 `asOf` 解析到报告日；`epsForecast/eps/noOfEsts` 为预测、实际及数量，`surprise` 去 `N/A` 后乘 0.01。不是本地自行用 EPS 或收入相除。没有原始调查观察时刻。
- `providers/tmx/openbb_tmx/models/calendar_earnings.py` 按工作日查 `getEnhancedEarningsForDate`，把请求日写进记录；`estimatedEps/actualEps/epsSurpriseDollar/epsSurprisePercent` 分别接入。`float(v)/100 if v else None` 对数值 0 和字符串 `"0"` 分别得空与零；这是类型边界，没有证实实盘输入发生该丢失。不能把缺值认作正好符合预期。

### 为什么旧教程能查

- [V4.4.0 FMP](https://github.com/openbq-org/OpenBB/blob/v4.4.0/openbb_platform/providers/fmp/openbb_fmp/models/analyst_estimates.py) 有 `analyst-estimates`，默认 annual，可选 quarter、limit，按日期与标的排序。未见独立预测观察日参数。[PyPI 1.6.1 元数据](https://pypi.org/pypi/openbb-fmp/1.6.1/json) 要求 `openbb-core>=1.6.10,<2.0.0`，固定包核心 `2.0.1` 不满足。证实这组版本不能按声明直接配套，不推断移除原因或其他分发版本。
- [V4.4.0 Intrinio](https://github.com/openbq-org/OpenBB/blob/v4.4.0/openbb_platform/providers/intrinio/openbb_intrinio/models/forward_sales_estimates.py) 按财年季及自然年季查询，另有一周、一月、三月的修订方向、次数及幅度。[Zacks Sales Estimates 原文](https://docs.intrinio.com/documentation/web_api/get_zacks_sales_estimates_v2) 虽有 start/end，输出 `date` 明写 **period end date**。不能据此还原每个历史日的样本成员、修订值及实际取得时间。
- [另一张 Zacks Sales Surprises 表](https://docs.intrinio.com/documentation/web_api/get_zacks_sales_surprises_v2) 描述了公布时间、发布前均值、离散程度、差额和百分比；`sales_actual` 是 Zacks 解释的非 GAAP 值，另有 `sales_actual_gaap`、`sales_actual_zacks_adj`。适合继续核对事后结算标签，不证明能在提前一周取得同一均值。未取得两个实际值不同且可复算的原始样例，未判定差额究竟用哪个，也未证实固定包接入此表。
- [V5 总 PR](https://github.com/openbq-org/OpenBB/pull/7489) 的简短移除清单并不完整。[#7575](https://github.com/openbq-org/OpenBB/pull/7575) 明说团队内部无相关专有端点的访问权，无法开发维护，移除 Intrinio；[#7576](https://github.com/openbq-org/OpenBB/pull/7576) 对 yfinance 则指向[独立发布位置](https://github.com/deeleeramone/openbb-danglewood/tree/main/providers/yfinance)。[#7571](https://github.com/openbq-org/OpenBB/pull/7571) 有人提交期货到期日能力，维护者因该扩展移出而表示主库不再需要。**仓库缺席可能是失去验证能力，也可能只是移交维护。** 两种情形都没有证明数据无用。

对 WF，选数据源时应追问谁有权且能持续复核真实样本、停供后能否按许可保留旧版本或仅保留可回查引用。演示成功一次，不代表几年后还能独立审计。若不能保留，提前说明哪些主张将无法重验，不用事后回顾替换旧预测。

### 同一季能回答几道题

1. [历史预览](../cases/预期与买价.md#同一出版方的四次前瞻)中，四季指引中点、前一天报道值、延续上季偏差的营收 MAE 分别为 1.879、1.244、0.686 十亿美元。前瞻与延续法各赢两季，延续法没有经受过本组内不超预期情形。不同时间能用的信息也不一样。不能用这个小样本给数据订阅或 Agent 定价。
2. [同一披露](../cases/预期与买价.md#同一条消息的三个结算日)可同时使本季超预期、下季指引中点不及预期，后来下季实现又高于指引。读错对象会把错误判断算成成功。[公告后可交易窗口](../cases/预期与买价.md#公告前后不是同一笔交易)里，按公告日收盘到次收是两涨两跌，按次开到次收则四跌。后者相对 QQQ 也全弱，仍不足以证明做空规则。
3. [官方示例逐腿复核](../cases/预期与买价.md#期权究竟在押什么)：`examples/impliedEarningsMove.ipynb` 保存同一场 NVDA 的 EPS 预期与不同执行价的两腿，现行 `straddle()` 未指定价格时允许这种组合。14.65 是覆盖多日的权利金，不是单日预测。模拟到期亏 10.02 美元/股，缺同期可成交证明。`test_options_chains_strike_selection.py` 的指定到期日测试不能替代事件覆盖或成交验收。

WF [市场定价](../../../../src/research_orchestration/market_pricing.py#L63)和[美股估值](../../../../src/research_orchestration/us_valuation.py#L169)已明确缺一致预期。[反推曲线](../../../../src/research_orchestration/market_pricing.py#L318)是给定基数和折现条件的换算，不是历史预测调查。现有 SEC、网页和日线入口能辅助本轮人工补查，未自动产出调查版本或两腿报价。隔离执行 `test_us_valuation`、`test_us_and_global_sources`、`test_market_pricing` 共 27 项通过，与第三轮重叠；不验证外部预测、网页历史不可改或实盘利润。

**停止点：** 能证明有提前报道的参考值，不能证明四季同一调查、更不能证明已找到可赚的差异。下一步优先检验 Agent 能否在简单规则最容易错的季度提前识别偏差收窄或反转，并在实际可用窗口带来增量。见[前向对照提议](../逐轮研究与讨论记录.md#openbb-第四轮与预期差)。