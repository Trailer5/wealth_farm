# 研究问题：标准流程

这里是 IDE 投研入口。新对话只给标的代码或名称，先按 `cold_start_intake.md` 判断意图。后续追问先核对已有请求、截止日和产物，范围或证据变化时再重做受影响的步骤。

Manager 的 `read_local_research` 是另一条路径：只读公开缓存，匿名配方不带个人上下文。不要把下面的本地用户、数据库、归档或计划写入权限推给 Worker。能力边界见 `.agent/docs/develop/manager.md`。

## 一、环境

1. Linux 在项目根目录使用 `.venv/bin/python` 或已激活的项目环境。仅在 PowerShell 下设置 `[Console]::OutputEncoding=[Text.Encoding]::UTF8; $env:PYTHONIOENCODING="utf-8"; $env:PYTHONPATH="."`。
2. 命令写作 `python -m src.research_orchestration.cli <命令>`，默认数据库 `data/database/wealth_farm.sqlite3`；机器消费可加 `--envelope`，参数发现先用 `--describe <命令>` 或对应 `--help`。
3. stderr 另存文件（`2> temp/<任务>/x.err`），不要丢弃；脚本先写进 `temp/` 再运行，带 `if __name__ == "__main__":`。

## 二、标准流程

1. **判断问题**：研究对象、意图、是否需要用户的持仓、偏好或约束。这一步由你判断，代码不做意图分类。
2. **确认用户**：单用户本地使用时用 `user:default`；`user-context --as-of-date <日期>` 查看有效持仓、偏好、当前计划约束及确认例外，不重复问已记录信息。问题不涉及个人情况（`personalization=none`，如策略、行业现状）时跳过。
3. **写请求**：看 `route --help`（字段、问题形态对照表、示例），把请求 JSON 写进 `temp/`。
4. **路由**：`route --request-json <path>`，按第四节的状态表行动。
5. **执行**：`run-recipe --request-json <path>`（组合问题加 `--cash <元>`）。普通行业发现配方 `sector_discovery` 在筛选前先看 `discovery_handoff.md`，用 `--topic-input-json` 交代范围和点名来源，不能事后补写。逐步看每步的 `status`、`summary` 和 `next_actions`。
6. **进入任务流程**：按第三节的表继续。
7. **作答**：按第五节的回答纪律；判断类产出按流程入账。

## 三、任务流程

| 问题 | 流程 |
| --- | --- |
| 这个标的怎么样、要不要买、何时买、买多少 | `mainline.md` |
| 已持有的标的怎么办 | `playbooks/holding.md` |
| 市场或宏观现状；检验用户的市场或宏观观点 | `playbooks/market_macro.md` |
| 行业现状；领域内找标的；检验行业观点并推荐 | `playbooks/sector.md` |
| 组合风险、组合改造、时间表与计划、复盘、偏好 | `playbooks/portfolio.md` |
| 现在值得把钱部署到哪里、有什么值得买（没有指定标的或行业） | `playbooks/portfolio.md` 的 H |
| 策略好不好 | `playbooks/strategy.md` |
| 全球事件、政策与新闻；美股价格；事件类观点入账与跟踪；只按比例管理的持仓（雇主股票）；政要及亲近人士的交易 | `playbooks/global_events.md` |
| 重大消息后形成前瞻判断并落到投资计划；用户与 Agent 观点互相驳斥；没有观点时主动提出行业、市场与世界观观点；投资大师视角参与讨论 | `playbooks/debate.md` |
| 例行巡检或维护 | `routine --user-id <id>` 只读查待办和否决后复查。按原否决原因重估，复核后按 `reconsider --help` 留下结论或停止跟踪，不自动买回或改计划。需结算/刷新时显式 `--mode maintain`，先看其 `--help` 并按 `next_actions` 继续 |
| 计划登记、全局时间表、待办执行、按计划回顾 | `playbooks/execution_plans.md` |
| 重大事件名称、谐音或错配 | `event_name_discovery.md` |
| 新对话只给代码、名称或模糊请求 | `cold_start_intake.md` |

## 四、按路由状态行动

| 状态 | 行动 |
| --- | --- |
| executable / partial | 运行 `run-recipe`；先给能支持的判断，再说明缺什么、影响哪部分、在哪个阶段补齐 |
| gap_only | 不运行；说明正式缺口，可做标注来源的外部资料分析（回答纪律 3） |
| needs_user_context | 只问 `user_questions`；得到回答后记录持仓或补 `personal_refs`，再重新路由。等待期间标的类问题可另建非个性化请求（`intents=[evaluate]`、`personalization=none`）先跑基础研究，回答中标明“不含你的个人情况” |
| unresolved_subject | 看 `subjects[].issues`：`asset_identity_ambiguous` 只问是哪一个候选（用户原话的名称恰好对应一个候选时直接填 `resolved_id` 并说明）；`asset_identity_not_found` 请用户核对代码；`asset_identity_lookup_failed` 稍后重试，不猜测 |
| unresolved | 按 `suggestions` 改写请求；仍无配方时作为新问题类型报告，不硬套已有配方 |

`run-recipe` 某步返回 `needs_input` 或 `blocked` 时照实转述，按该步 `next_actions` 处理；不得绕过公共入口手工补齐。

## 五、回答纪律

1. **不硬塞进单标的流程**：市场、行业或组合问题不改写成某个标的的研究；用代表性标的（如宽基 ETF）作代理时说明它只回答该标的的问题，并取得用户同意。策略规则用跟踪指数的 ETF 执行不属于这种情形，说明即可。
2. **smoke 不是研究入口**：不运行或复制 smoke 脚本来生成用户结论。
3. **外部资料须标注**：先用 `intel`（新闻、SEC、联邦公报）和 `prices`（美股）自行取得带日期的资料，不让用户代查；可以用研究截止日之前的官方公开资料分析，列明来源和发布日期，标注“未经项目确定性流程”；事件与政策判断要入账时走 `playbooks/global_events.md` 的 B；可以给较宽的概率区间和时间窗口，标明是 Agent 判断并写出依据；不给单点概率、目标价或具体时点。
4. **先给判断，再说缺口**：缺口只说明缺什么、影响哪部分、在哪个阶段补齐，不用缺口抵消正文。
5. **遵守“必须避免”**：路由结果的 `avoid_checks` 逐条遵守。
6. **用户观点先检验**：先找反方证据，不顺着用户观点找支持。
7. **只记用户说出的数字**：持仓、偏好、交易都按用户原话记录，不推算；不替用户做选择（偏好档位、冲突选项）。
8. **开发样例不是真实判断**：账本里 `dev-seed:` 开头的条目不得当作用户观点或历史记录引用。
9. **执行承诺要登记**：结论含后续时间节点、观察任务或应对动作时，按 `playbooks/execution_plans.md` 登记；未确认的承诺不激活，不用文字时间表代替注册。
10. **已有状态先于新方案**：涉及用户资金的问题，先用 `user-context` 和 `calendar` 读生效计划的约束、回避清单和到期节点，再谈新候选；计划里的价格条件用 `prices --state` 核对，不用临时脚本计算。公共入口算不了的，在回答里列为缺口并提议补入口。
11. **限制是提示不是过滤**：用户说过的交易权限或渠道限制（如没有科创板权限）只标注在候选上，不凭它淘汰候选；用户确认过的回避清单才是过滤条件。
12. **分类交付并说明写入**：按 [最终报告契约的分类发布流程](final_report_contract.md#分类发布)归档。回答末尾优先给用户交付报告的引用和需要确认的事项；基础包只作证据引用。说明本次写入的账本、发现和计划，未登记的建议标明“未登记、待确认”。
13. **接收反馈**：用户带归档引用和版本回来时，按上述契约回读反馈。用户带 `CAL-…` 日历知会回来时，先看 `python3 src/ai_harness/manager/calendar_snapshot.py --help`，用 `--resolve` 在本地查唯一节点，再按返回的 `next_actions` 查计划。解析不到就明确缺口，不向 Manager 发送源数据，不因知会而执行节点。
13. **买卖前看市场定价**：任何买入、减持、清仓或改目标仓位的建议，先用 `market-pricing` 分开理性估值、市场信念支撑的定价和“波动还是重新定价”；只拿理性估值做计划会在市场仍相信高估值时卖在低点，只拿趋势做计划会在重新定价时死拿。
