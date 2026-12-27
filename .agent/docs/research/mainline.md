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

## 三、装配与发布

1. 是否：`container.suitability.assemble(...)`。装配何时与多少前跑 `market-pricing --symbol <代码> --benchmark <行业 ETF> --fair-low <元> --fair-high <元>`。合理区间取自本次研究，缺依据时不编造。买入、加仓、减持按 `plan_reading` 区分估值仓与信念仓，信念仓条件看 `signposts`，`gaps` 写进局限。
2. 何时：`container.entry.assemble(...)`。多少：由 `container.portfolio_risk` 读取或保存已确认的 mandate、组合估值和约束快照，再 `container.position.assemble(...)`。缺少正式输入时保留不可用原因。
3. 检查三轨试装配的 `assembly_gaps`。仍需调查就回到探索；确认无需补充后才 `mark_ready` 锁定会话。已锁定的会话不重复锁定。
4. 按 `final_report_contract.md` 准备三情景、证据引用和复查日。用锁定后的会话调用 `container.final_decision.assemble_and_publish(...)`；持仓复核还要传 `exit_plan`。复查不通过不发布。
5. 发布后三轨判断自动入账；状态为 `pending_replay` 时运行 `replay-ledger`。买入或继续持有时把论点写成 InvestmentThesis，`record-thesis` 入账。
6. 用户要后续监测：`container.monitoring.prepare(...)` → 用户确认具体候选 → `confirm_and_activate(...)`。

## 四、标的发现

发现结果由 discovery 编排返回，按 `discovery_handoff.md` 判断；名称/谐音专项读 `event_name_discovery.md`。

## 禁止回退

统一入口缺失或失败时记录为工程阻塞并修复入口；不手工串 service、不复制 smoke、不直接查 SQLite 或 Provider，不用 prompt 或网页资料伪造确定性基础结果。修改研究主线后按 `agent_acceptance.md` 验收。
