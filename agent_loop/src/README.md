# 运行时源码导航

宿主从 [`index.ts`](index.ts) 导入通用能力。应用的认证、模型凭据、业务权限、业务工具、部署路径和页面均留在复制目录之外。运行时内部使用相对 TypeScript 导入和 Node 内置模块；环境变量由宿主读取后显式传入。

多个项目共享并同步更新 `agent_loop/`。通用能力应在没有特定项目配置时也能工作。宿主通过公开接口注入项目事实、目标和表达偏好，不在共享目录维护项目专用分支逻辑。

## 改动入口

| 要做的事 | 从哪里开始 |
| --- | --- |
| 启动一次 Agent 运行、调试停止条件和工具调用 | [`core/loop.ts`](core/loop.ts) 维护运行循环，`agents/` 定义身份、指令与声明的工具。宿主负责提供模型、工具和策略。 |
| 对接新的模型服务、检查流事件或用量 | [`providers/model.ts`](providers/model.ts) 定义 `ModelAdapter`。可复用 Responses 或 Chat Completions 实现；凭据和 API 选择在宿主。 |
| 调整模型上下文或排查续跑 | [`context/summarize.ts`](context/summarize.ts) 处理运行中的上下文压缩；会话持久化不在这一层。查缓存和 token 用量从 [`observability/usage.ts`](observability/usage.ts) 开始。 |
| 接入业务工具或限制其权限 | `tools/` 管注册和调度，`policy/` 管执行授权，`builtin-tools/` 是通用工具。业务工具在宿主注册；可见性和执行权限分别控制。 |
| 注入输入文件、执行命令或交付代码 | `workspace/` 管文件和工作区租约；`executors/` 布置沙箱，`network/` 提供可选代理；`repo/` 管 Git 快照、补丁和本地分支。见 [worker 命令布局](../docs/worker-command-workspace.md)。 |
| 挂 Web 路由、接进程 runner、接会话存储 | [宿主接入](host/README.md) 从默认 Web 后端、worker 和进程入口讲起。 |
| 调度任务、审阅报告或接入自己的 worker | [Manager 接入与状态](manager/README.md) 说明调度、worker、审阅和存储的边界。 |

## 诊断顺序

先用 run ID 找到宿主保存的 trace，并区分请求校验、模型调用、工具执行、交付收尾。新模型集成先用假模型验证 `runAgent` 的输入输出，再接实际网关。排查历史时先看宿主恢复了哪些消息，再看上下文压缩如何构造当次请求；这两步也不等同于模型服务的提示词缓存。

## 可选运行能力

- `runAgent` 和 `createModelCycle` 可设 `runtimeStatus: true`。第二轮起在常规请求尾部追加资源快照，后续请求保留之前的快照原位，成功摘要时清除。快照不进入摘要材料或返回的历史。费用仅汇总已报告调用，剩余运行 token 不是上下文窗口。`compaction.overBudgetChars` 表示保护任务后仍超出字符目标，不是提供方拒绝请求。
- `createWorkingContextTool()` 需要注册、声明并授权 `working_context`。`list` 列出本次运行的结果引用，`omit` 仅从未来的摘要材料排除指定 `refs` 正文，不改已发前缀，`read` 每次回读一个。只管理已返回的文本，不能取回源工具从未返回的内容。回读是一次新工具调用，不重放原操作。
- `runAgent({ session: { scope, previous, capture }, ... })` 是受信宿主接口，不接受用户提交的检查点。`scope` 应覆盖账号、权限、项目和适配器配置。仅正常结束时捕获最后请求的非系统工作视图和最终回答，含工具对、提供方项与资源快照位置。它可能包含私有数据，不能当作聊天详情或 trace 输出。宿主在交付成功后才提交。恢复不继承预算、工具授权和旧证据编号；trace 的 `run_started.resumedFromRunId` 标识实际恢复。
- 配置 `contextBudget` 控制回放增长。兼容时按旧前缀与 `resumedInput` 尾部的实际长度决定恢复；普通续轮只追加新消息。签名、消息配对或预算不满足时使用普通 `history` 和完整 `input`。摘要或硬上限重建上下文时保留完整当前输入，新前缀重新计费。持久化视图不是提供方缓存，也不保留模型进程。
- `startWorkspaceWorker` / `startDeveloperWorker` 可设 `commandFirst: true`。只从宿主原已允许的集合移除文件工具；注册了委派时保留代码调查所需的只读工具。需确保角色原本就能使用命令。默认工具集不变。

部署和调用从 [包入口](../README.md) 或 [Node 宿主](../node/README.md) 开始。