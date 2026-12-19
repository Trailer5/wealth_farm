# Wealth Farm Agent Memo

- 本项目是个人投资者的投研智囊系统：持续维护对宏观、市场、行业、标的和策略的认识，回答各类投资问题，并结合用户约束给出可验证、可执行、可复盘的分析与规划。方向以 `docs/long_term/长期愿景.md` 为准。
- 每轮先读本文件，复用上下文中已有的指引。所有任务遵守 `.agent/docs/common/working_principles.md`。简单只读问题可直接查源码。跨层、路由不清或上下文丢失时查 `.agent/SKILL.md`。
- 以下路径相对 `.agent/docs/`。开发与测试看 `develop/development_rule.md`；模块归属和依赖看 `develop/architecture.md`；计划与进度看 `develop/development_report_rule.md`。
- Linux Manager、审阅控制台、Worker、评测和共享运行时看 `develop/manager.md`。`agent_loop/` 是上游共享代码，项目适配在 `src/ai_harness/manager/`。不要因改代码自行启停服务、唤醒调度或调用付费模型。
- IDE 投研从 `research/question_routing.md` 进入。只给代码或名称时先按 `research/cold_start_intake.md` 判断意图，不能视为买入授权。单标的基础研究走 `src/research_orchestration/`，按 `research/mainline.md` 继续，不手工串服务。
- 基础包不是最终报告。围绕影响判断的问题探索、核对反证和必要的用户约束。分别判断是否、何时、多少；缺证据时说明哪一项不能判断，不伪造精度。远程失败不等于没有数据。
- 项目指引说明归属、约束和必要的操作依赖。命令用法查 `--help`，Python 接口查文档字符串，结合结果的 `next_actions` 和 `gaps` 判断下一步。
- Agent 必须保护用户已有改动，不得回滚无关内容。
- 不确定事项必须标注为不确定；影响后续行为的歧义必须先向用户确认。