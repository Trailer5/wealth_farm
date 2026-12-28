# 单标的研究主线

由 `question_routing.md` 分流到这里。是否、何时、多少分开判断，不合成总分。按用户的问题决定研究深度，不能回答时说明阻塞，不伪造精确结论。分析职责见 `agent_charter.md`，决策范围不清时查 `user_decision_model.md`。

## 一、基础研究

1. 新对话只给代码或名称：按 `cold_start_intake.md` 判断意图，只在有实质歧义时澄清。只求理解时解释标的、收益来源与风险，不自动进入仓位或发布流程。
2. 评价请求：`subject_type=asset`，`intents=["evaluate"]`（要决定时加 `"decide"`），带 `user_id`（会保存决策简报）。按 `question_routing.md` 执行 `route` → `run-recipe`；已有同一请求的有效结果时直接看基础步骤，不重复执行。
3. 看基础步骤的结果：
   - `complete` / `partial`：从 artifacts 取 `workflow_run_id`、`decision_brief_id`，进入第二节；partial 先判断缺口阻塞哪个决策轨道。
   - `blocked` / `needs_input`：照实转述原因，按 `next_actions` 处理（如周期资源公司改用 `run-single`，见 `run-single --help`）；不手工补算。
4. 读基础包：profile 特有的读法见 `run-recipe --help`；profile 判错或要手工指定时读 `profile_routing.md`；能力边界按 `project_capability_map.md` 查；不同研究任务的取舍读 `research_strategy_playbook.md`。

## 二、探索

初次评价个股时，可用[价格画像五问](../../../docs/evidence/project_comparison/WF投资理念与研究方法.md#价格画像五问)选出最能改变判断的经营问题。反推条件不是市场共识，复查时分开更新经营证据和报价。不能替代第三节的市场定价分析。

需要决策研究时，从同一用户、同一 workflow 的未决问题继续。已有会话用 `resume_for_workflow`；首次用 `container.exploration.start_from_handoff(...)` 绑定决策简报。调用示例见 `exploration_api.md`。

围绕可能改变判断的分歧查证。项目查询通过 `ResearchQueryPlan` 和 `container.queries.execute(...)` 绑定开放问题。一次查询不等于一轮探索；综合证据后记录发现、假设影响和下一步。反证与停止条件见 `exploration_playbook.md`，只查当前轨道需要的输入。需要用户取舍时查 `user_context_questions.md`。

个股回报若依赖行业增长已经传到每股收益，用 `sector-archive --transmission-json` 核对并把同一组对照和原件登记到该条发现（见 `sector-archive --help`）。独立公司依据另记。尚未兑现的机会写成假设，明确买方改选或单位留利不足时怎样改判，不把行业档案当成已实现回报。

把有依据的替代解释代回同一选择。若现价依赖单位盈利恢复，先用 `market-pricing --earnings-comparison` 固定报价与路径比较正常基期（输入见 `--help`），把差额落到件量、成本或利润归属上查证。定价发现要明确是否翻转；任何会翻转且未决的分歧按 `exploration_api.md` 登记到受影响假设，不能只写在局限。先看 `session.conflict_review()`；仍有缺口时保存会话，只交付有引用的条件分析和复查问题，不发布最终报告。

## 三、装配与发布

1. 是否：`container.suitability.assemble(...)`。装配何时与多少前跑 `market-pricing --symbol <代码> --benchmark <行业 ETF> --fair-low <元> --fair-high <元>`。合理区间取自本次研究，缺依据时不编造。买入、加仓、减持按 `plan_reading` 区分估值仓与信念仓，信念仓条件看 `signposts`，`gaps` 写进局限。
2. 何时：`container.entry.assemble(...)`。多少：由 `container.portfolio_risk` 读取或保存已确认的 mandate、组合估值和约束快照，再 `container.position.assemble(...)`。缺少正式输入时保留不可用原因。
3. 检查三轨试装配的 `assembly_gaps`。仍需调查就回到探索；确认无需补充后才 `mark_ready` 锁定会话。已锁定的会话不重复锁定。
4. 用锁定后返回的会话依次重算是否、何时、多少，不沿用试装配结果。按 `final_report_contract.md` 准备三情景、证据引用和复查日，调用 `container.final_decision.assemble_and_publish(...)`；持仓复核还要传 `exit_plan`。复查不通过不发布。
5. 发布后三轨判断自动入账；状态为 `pending_replay` 时运行 `replay-ledger`。买入或继续持有时把论点写成 InvestmentThesis，`record-thesis` 入账。
6. 用户要后续监测：`container.monitoring.prepare(...)` → 用户确认具体候选 → `confirm_and_activate(...)`。

未买、已卖或暂停后，若有能推翻否决的明确条件，按 `reconsider --help` 绑定原账本判断，留下原值、原件和重估门槛。只登记有依据的条件，不从建议推断成交。后来取得同口径证据时登记新观测；用款变化须由用户确认，只记在本人一侧。无可辨认的新证据可结束，不必永久跟踪。

回看原判断时，先按 `ledger --help` 用 `--known-at` 固定当时入账的版本和结算；查某日有效判断再加 `--active-on`。保留原条目、证据引用和截点，后来更正与今天重算的差异另列。原件当时已公开，不等于当时已读。

收到更正或撤回通知，先看 `review-correction --help`，从被更正的版本找回原题、否决理由与重开条件。核对原件和引用用途，只重审依赖变化部分的判断。缺原件、用途或正式替代数时暂停沿用相关结论；可能翻转决定时按探索冲突处理。旧预测照原标准结算，不改私人计划。

## 四、标的发现

发现结果由 discovery 编排返回，按 `discovery_handoff.md` 判断；名称/谐音专项读 `event_name_discovery.md`。

## 禁止回退

统一入口缺失或失败时记录为工程阻塞并修复入口；不手工串 service、不复制 smoke、不直接查 SQLite 或 Provider，不用 prompt 或网页资料伪造确定性基础结果。修改研究主线后按 `agent_acceptance.md` 验收。
