# Manager 接入与状态

Manager 是独立运行的任务调度器。它读取目标和现场状态、安排 worker、收集结果并提交报告。只需要 HTTP 查询或审阅时，可以只挂 `createAgentBackend({ manager: { store }, ... })` 的管理接口；创建后端不会启动调度器。

## 装配自己的宿主

1. 用 [`ManagerStore`](store.ts) 打开 `agent_loop/` 之外的状态目录。运行中的 Manager 和 Web 管理接口应指向同一目录。由项目负责人在该目录的 `objectives.md` 写明目标和授权范围。
2. 给 [`ManagerHost`](host.ts) 注入 `store`、设置源 `settings`、`WorkerLauncher` 和每轮的 `cycle`。宿主负责调用 `start/stop` 和进程监管；参考 [独立宿主的 Manager 实现](../../node/manager.ts)。
3. [`WorkerLauncher`](worker.ts) 决定支持哪些 worker 以及怎么启动。复用 `ProcessWorkerLauncher` 时，由宿主把任务和附件转换为经过授权的 runner 请求；worker 仍通过普通运行协议返回事件、产物和结果。发现源、监控和通知按项目需要注入，不是启动的前置条件。
4. 管理路由先检查管理员或项目负责人权限。读取 `overview/report/task` 与更新 `review/control` 都走 [管理接口](http.ts)；启停还需要宿主实现运行开关。审阅提交携带读取时的报告版本标记，冲突时重新读取，不覆盖他人修改。接入 Git 交付时，审阅可能触发本地合并，授权应包含这项操作。
5. `createModelCycle({ sandbox: { executor, createWorkspace }, ... })` 提供 `run_command`。独立 Node 宿主和 One-stop 使用断网的 OCI Light。按需创建的工作区在同一周期共享，周期结束后清理；进程和 `/tmp` 不跨命令。用 `createRepositoryReadTools` 在 `environment.tools` 接入限定仓库的提交查询与已提交文本读取，不挂载真实 `.git`。

## 原仓库历史

独立 Node 和 One-stop 的 Manager 为配置的仓库启用 `includeRepositoryRefs`。`list_git_refs` 列出 `HEAD`、本地分支、本地已有的远端跟踪分支、指向提交的标签及已评审交付的归档。`list_git_commits` 默认查这些引用的去重历史，也可按引用或路径筛选。用 `nextOffset` 续页，并将本页 `revision` 传为 `expectedRevision`，避免在引用移动后混读两版历史。

用完整提交 ID 调用 `get_git_commit` 读取正文、父提交和日期，`list_git_changes` 查看变更路径、状态和增删行数，`read_git_diff` 分页读某个文本文件的补丁，`read_committed_file` 回读该提交的文件。比较默认以第一父提交为基准，根提交以空树为基准，也可指定另一获准提交。二进制、链接及子模块只列变更，不展开内容。

`list_committed_files` 列出普通文件，`search_committed_files` 按字面量搜索文本并返回路径、行号和字节列号。可用 `path` 缩小到目录或文件，用同一个 `commit` 和返回的 `nextOffset` 续页。Developer 和 Code Explorer 也可用这些工具及提交详情，但只能读工作区起点及其可达祖先，不能枚举其他引用。

范围是仓库中可用且从上述引用可达的提交，不包括 stash 专属对象、reflog 专属对象和任意私有引用；不会补齐未拉取的远端分支。工作树、宿主排除的路径和 `.git` 不开放。历史文件、逐文件补丁、文件列表与搜索结果流式读取；其他 Git 元数据查询仍有缓冲边界。路径排除不能保证普通源码和提交正文不曾混入敏感值。

## 证据续读

- `get_task` 和 `read_report` 返回长文本时，首行给 `nextOffset` 和 `revision`，下一页传 `offset` 和 `expectedRevision`。`get_task` 可指定 `runId` 读旧尝试的完整答案；新完成的答案不再在保存时裁剪。`read_artifact` 可继续读取已保存的产物。
- 已审报告的周期索引保留负责人决定和意见，不把索引当作读过正文。用 `read_report` 获取提案和审计，确认时仍核对实际读过的修订号。`get_task` 的 `includeHistory` 可比较各次尝试的结果与已报费用；周统计的覆盖数按有费用的运行或周期计，不代表每次模型调用都上报了费用。
- `read_cycle_trace` 不传 `cycleId` 时列留存的周期；指定 ID 查看工具状态、时长、截断和模型用量，不返回原始提示词、工具参数或输出。返回的 `nextOffset` 用于续读。
- `run_command` 的 `outputFile` 将完整 stdout 和 stderr 写到沙箱中一个新文件；可用 `read_file` 按行及列继续，`list_files` 和 `search_files` 可按 `offset` 续页。`write_file` 和 `edit_file` 也只操作同一周期的临时工作区，周期结束后清理，不写宿主仓库。
- 跨轮证据写入 worker 工作区的 `output/`。Developer 会把这类产物和代码补丁分别交付，产物名带 `output/` 前缀。Manager 启动的 worker 在清理工作区前，把超出内联预算的 UTF-8 原件保存到私有任务运行目录。默认前 10 份有内联内容或预览，后续文件只传引用；用 `get_task` 找到引用，再用 `read_artifact` 按字符续读。未授权持久化的运行仍只发有限预览。已丢失的旧原件无法恢复；此接口不保存二进制。模型回答成功但整个产物导出抛错时，运行终态为 `artifact_error`，仍可回读已产生的答案。
- 独立 Node 宿主和 One-stop 可由负责人设置 `cycleLimits: { maxTurns, maxToolCalls, maxMinutes }`，与 `workerMax*` 独立。不配置时仍用现有默认值。
- `createModelCycle` 可配置 `session: { file, scope, warn }`，使用单个 Manager 独占的私有文件；`scope()` 每轮返回当前授权范围。各种唤醒均尝试接续，跳过的周期不消费会话。每轮重建权威快照，向有效前缀追加变化、清空通知和本轮必须重申的职责与反馈。旧工作区和工具引用不复用。`end_session` 让下轮从完整快照开始。写入失败调用可选的 `warn`，不重试已完成的工作。
- 宿主可通过 `inspectWorkerSession` 只读检查目录和检查点；`get_task` 按需展示候选状态，实际领取仍需校验。`sessionResumed` 只表示本次模型工作视图是否恢复，不表示网关缓存命中。
- 仅在启动器支持持久目录、排他领取和前序 Run 校验时给对应 `WorkerAgentInfo` 开启 `continuation`。`create_task` 的 `followup` 默认开新会话；显式 `continue_session: true` 才继承同一 Worker 已验收任务的会话，且不能带附件或指定基线。启动器须核对 `continuedFromRunId`，分离交付目录。独立审阅始终新开。

## 任务、职责与报告

- 开发待审积压只阻止新开发发现和探索任务，不隐藏已配置的只读发现信号或跳过定时职责检查。`list_tasks` 可按状态分页，`list_reports` 默认分页；用上一页给出的 `before` 续读。
- 运行结束的任务进入 `finished` 或 `interrupted` 待评审。`review_task` 的 `accept` 要求当前运行成功完成且目标已核实。若只保留部分证据，用 `accept_partial` 结案为 `partially-accepted`，说明可用证据与未达目标。运行状态、错误和产物仍独立保存。
- 要跟踪固定职责，在状态目录中由负责人维护可选的 `duties.json`，例如 `[{"id":"find-targets","instructions":"检查本轮是否有符合条件的新标的，注明来源和结果"}]`。未配置时照常运行。Manager 用 `record_duty_check` 记录 `checked`（包括查过但无发现）或 `blocked`，并附说明。没有记录的项为 `not-recorded`，不因周期 `completed` 而改写；周期跳过时也会保留跳过原因。用 `overview.lastCycle.duties` 查看最近一轮，用 `cycle_finished` 事件查看历史。
- `get_info_report_eligibility` 返回 `eligible`、`lastReportAt` 和 UTC `nextEligibleAt`。它只查询新建的纯知会开发报告；含决策、替代及监控报告不受这条冷却限制。周期上下文也会提示当前窗口，写入时仍会复核。
- `acknowledged` 只表示已处理负责人反馈。负责人明确要求不再使用整份报告时，Manager 读过最新版后可调用 `acknowledge_report` 并传 `discard: true`，将其标为 `discarded`。待决或待修订项未处理时不允许废弃。单项决定和原报告仍保留，`closed` 仍表示被新报告替代。

## Reporter

自定义宿主可通过 `ManagerEnvironment.reportInstructions` 传入可信的写作偏好和示例（可选字符串数组）。有 Reporter 时，仅起草和修订请求带上这些指令；没有 Reporter 时由 Manager 直接使用。`sections` 只发给 Manager。两者都需要的约束应分别提供。Reporter 看不到任务、目标或工具结果，Manager 必须把编辑所需的事实交给它。不要把任务输入或工具输出当作写作指令。

Reporter 只编辑报告文案，没有工具、任务调度权或发布权。Manager 用 `draft_report` 提供已核实的事实、证据和建议，读完候选稿后可用 `revise_report` 修订。每次修订都带上原始事实和上一版。条目 ID 与顺序必须保持一致，任务、分支、决策来源和替换关联留在宿主。只有 Manager 核对无误并用当前版本 ID 调用 `publish_report`，报告才对负责人可见；生成失败不能直写跳过。周期诊断记录 Reporter 的调用和用量，不记录其提示词或回答正文。

- One-stop：`LLM_REPORTER_MODEL` 默认 `gemini-4-hydrogen`，该模型的默认推理强度为 `xhigh`。可用 `LLM_REPORTER_REASONING_EFFORT` 覆盖（`off` 表示不发送推理强度）；换用其他模型且未配置强度时也不发送该参数。沿用 `LLM_API` 的协议与网关配置，不改动主模型或轻量模型。配置在 Manager 进程启动时读取。
- 独立 Node 宿主：在宿主 JSON 中设置与 `model` 同结构的 `reporterModel`。缺省复用 `lightModel`，再缺省复用 `model`。自定义宿主可用 `createModelCycle({ model, reporterModel, ... })` 接入同一流程。

## 维护与恢复

- 运行记录从任务或报告关联回 worker run ID，再查产物和 trace。不要把调度循环和单个 worker 的结果当成同一条运行记录。
- 文件模式和 SQLite 模式都通过 `ManagerStore` 读写。`manager.sqlite` 启用后是任务和报告的当前存储；迁移保留的旧文件不是更新入口。产物仍可能在目录中，备份不能只取数据库一个文件。
- 备份或迁移前停止所有写入方；需要在线备份时用 SQLite 备份接口并保留引用的产物。恢复到单独目录，检查任务、报告、审阅和产物后再切换。迁移与覆盖升级是两件事，不要为了替换代码而重建状态。
- 以上状态不需要迁移，也不会改判旧记录。旧版可能无法识别新版写入的 `partially-accepted` 或 `discarded`；需要可回退时，升级前备份外置状态。

CLI 命令、服务运维和迁移步骤见 [Node Manager](../../node/README.md#manager) 与 [SQLite 存储](../../node/README.md#sqlite-storage)。离线调度和报告回归见 [`manager.test.ts`](../../tests/manager.test.ts)。