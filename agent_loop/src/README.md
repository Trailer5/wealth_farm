# 运行时源码导航

宿主从 [`index.ts`](index.ts) 导入通用能力。应用的认证、模型凭据、业务权限、业务工具、部署路径和页面均留在复制目录之外。运行时内部使用相对 TypeScript 导入和 Node 内置模块；环境变量由宿主读取后显式传入。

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

部署和调用从 [包入口](../README.md) 或 [Node 宿主](../node/README.md) 开始。