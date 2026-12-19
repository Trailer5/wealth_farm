# Manager 与共享运行时

先分清问题发生在宿主、Worker、审阅页面还是正式投研。Linux 运维、配置与命令示例见根目录 `README.md`，统计口径和权限见 `docs/modules/7-接口/AI API与harness模块.md`。

## 归属

- `manager.sh` 是 Linux 入口。`src/ai_harness/manager/runtime/` 管理项目宿主：`manager.ts` 组装周期和报告要求，`run.ts` 组装 Worker，`research.ts` 连接公开缓存，`work-program.ts` 只在启用专项工作时追加职责。
- `src/web_ui/manager_next/` 是本机审阅控制台。页面与调度独立；服务停止时仍可审阅。提交审阅会改变正式状态，不等于唤醒、合并或执行投资决定。
- `agent_loop/` 提供跨项目运行时、通用角色和沙箱。项目目标、投研工具和交付偏好留在宿主。涉及上游同步先核对 `sync-agent-loop.sh` 和两边版本，普通项目改动不顺带同步。

## 运行边界

- `defaults/` 是初始化模板。`init` 只补缺失的目标和职责，不更新已存在的实例文件。实际目标与授权由负责人维护。不要输出凭据、私人资料或原始追踪；不要自行改实例、安装服务、启停调度或触发真实模型评测。
- 区分完整模式、仅报告和试运行。以配置、实际注册的工具和任务授权为准。Developer 在提交快照上工作，不代表宿主工作树或已部署版本。Workspace 不自动拥有仓库。会话延续不增加权限。
- Wealth Farm 的 Developer 启动时从 Owner 仓库 HEAD 固定入口、通用原则和开发细则。前两份随提示提供，改动或复核前通过 `read_development_rules` 获取同一提交的细则。候选分支不能替代受信规则。
- 开启 `localResearch` 时，完整模式的 Manager 和受派 Workspace 可通过 `read_local_research` 查公开缓存。匿名 A 股配方只提供临时基础包，不能替代 IDE 的个人研究、正式报告或入账。缓存覆盖、资料公开时间和研究截止日分别核对。

## 验证与复盘

- 宿主：`node src/ai_harness/manager/node_modules/typescript/bin/tsc -p src/ai_harness/manager/tsconfig.json`；相关行为用 `node --test src/tests/ai_harness/unit_tests/manager-runtime.test.mts`。控制台按自身包脚本检查，页面改动在浏览器验证，不为测试提交正式审阅。
- 投研评分与来源关联：`node --test src/tests/ai_harness/smoke_tests/smoke_research_eval.mts`。共享运行时改动才需要在 `agent_loop/` 检查 `npm run typecheck` 和 `npm test`。
- `./manager.sh history` 看任务与审阅，`quality` 看观点结果和证据缺口，`provenance` 核对正式报告与派发关联。先查相应 `--help`；关联默认预览，`--write` 需要明确授权。任务验收、固定题表现和观点到期结果分开解释。