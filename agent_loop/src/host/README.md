# 宿主接入

从 [公开入口](../index.ts) 导入 `createAgentBackend`、`createAgentHttpHandler`、worker 和存储接口。[根 README](../../README.md#默认-web-后端) 有可用的文本运行模板。宿主负责认证、业务授权、模型和执行器配置、状态路径、部署和页面。

普通 Chat 只需 `runner: { model }`，默认不注册工具。可按需覆盖指令、运行限额、上下文预算和轻量模型。提供 `dataDir` 后会在其中创建默认 SQLite 会话文件；显式 `conversations` 配置优先。没有存储时用 `history` 显式续聊，请求 `conversationId` 返回 `400`；参考 Chat 页面需要会话存储。Node 宿主可直接复用 [默认 Worker 装配](../../web/README.md#在自有宿主挂载-worker)。

## 路由与请求边界

- 进程启动时构造一个后端，让 `runs.create/list/cancel` 共享同一个 `RunRegistry`。注册表是进程内状态；多进程部署不能假设另一进程能查到或取消本进程启动的运行。
- 路由从认证结果获取 `userId`，把它与 `Request` 一起传给 `runs.create(userId, request)`，直接返回结果 `Response`。同一个身份用于列出或取消运行，以及访问 `conversations`。Manager 路由另行检查管理权限，不能把登录直接等同于管理授权。
- 运行正文用 JSON，例如 `{"agent":"chat","input":"Summarize this text"}`。公共层仅转发公开字段及 `parseRunExtensions` 显式返回的字段；身份和运行 ID 由服务端设置。扩展解析要校验类型及允许值，不透传整个正文；工具读取具体业务记录时仍要检查权限。
- 创建被拒绝时返回 HTTP JSON 错误；运行启动后返回 NDJSON，按 `kind` 消费 `run`、`event`、`artifact`、`result`。原样流式转发响应，不把它当成单个 JSON 文档等待读取。取消返回已收到请求，不表示清理已经结束。

直接挂载时，把请求原样交给 `createAgentHttpHandler` 返回的函数。它按 `basePath` 路由（默认 `/api`），对操作调用宿主的 `authorize(request, access)`。回调通过认证和对应操作授权后返回可信用户 ID；未登录返回 `null`，拒绝或重定向可返回自己的 `Response`。Cookie 认证的宿主要检查跨站请求。未匹配的方法和路径、未配置的端点均返回 404。

Manager 查询、评审和控制各有独立权限。控制端点默认关闭；`managerControl: "wake"` 只开放唤醒，`"all"` 还开放控制接口，`start/stop` 仍需要宿主实现 `setRun`。只读代码配置 `manager.code` 不会启用合并。配置 `reviewRepository` 后，评审权限也包含批准时合并已审核交付的权限；已有 `projectRoot` 的接入可用 `reviewRepository: false` 保留预览、禁止合并。

`manager: true` 从 `dataDir/manager` 读写评审状态，不启动调度；自定义存储可传 `manager.store`。默认挂载按报告字段规则限制请求字节数，长中文正文和评审意见不共用普通运行的请求上限。已有框架路由可在授权后直接调用 `handleSaveReviewRequest` 或 `backend.manager.reviewRequest`，不再单独读取正文。

## 执行方式

| 部署方式 | 接入位置 |
| --- | --- |
| 同进程运行 | `runner.prepare` 校验输入并返回 `start`。`start` 使用传入的 `runId`、`history`、`signal` 和 `trace` 装配运行。文本任务可直接用 `runAgent`。 |
| 独立进程 | 用 `runner.command` 或 `runner.launcher`。子进程用 [`runProcessEntry`](process.ts) 从 stdin 读一条 JSON 请求，调用 `executeHostedRun`，stdout 只写协议 NDJSON，日志走 stderr。子进程自行打开与 Web 同一后端的会话存储。它不是独立 CLI 的 `run` 命令。 |
| 有文件或代码交付 | [`startWorkspaceWorker`](workers.ts) 和 `startDeveloperWorker` 共用输入、工具和工作区收尾。由宿主先授权文件再传 `readInputs`，为执行器配置必要权限。工具要注册、由 Agent 声明且经宿主允许才对模型可见；执行还要通过运行策略。 |

`startDeveloperWorker` 自动把宿主取消信号贯穿交付收尾。自定义 Git 导入器应在发布前尊重 `importBranch` 收到的信号，并在取消后照常清理；不要回滚已发布的分支。自行构造 `HostedRun` 时可用 `finishSignal` 接入同样的机制。

## 会话与排查

- `conversations` 可注入 SQLite 文件路径或实现 [`ConversationStore`](conversations/store.ts)。当启用会话时，发 `conversationId` 或显式 `history`，不能两者同发。公共执行层认领会话、选择历史并写回结果。若宿主用会话 ID 绑定持久工作区，则通过 `onConversationDeleted` 实现工作区清理。
- 公共执行层在运行中自动续租，并在结束时停止续租。内置 SQLite 仅允许当前占用者写回，不改变已有数据库格式。旧的自定义存储接口仍可用；实现可选 `renew` 时也应按用户、会话和运行 ID 校验占用者。
- 默认只恢复最近 20 条、合计 6 万字符的已回答历史，和模型上下文预算分开。默认 Chat 用 `runner.historyLimits` 同时调整显式历史和已保存历史；自定义 runner 可给 `parseAgentRunBody` 传同一预算。SQLite 默认上限 200 条会话消息，可用 `conversations: { file, maxMessages }` 覆盖；默认每条保存的回答截取至 5 万字符，可用 `runner.maxStoredAnswerChars` 覆盖。仅晚近的匹配问答对会进入续跑上下文。
- 流断开和主动取消都会触发运行取消。自定义执行器与 launcher 应传递信号并释放资源。测试时检查最终状态和资源是否可再次使用，不只检查取消请求状态码。
- 用 `trace: true` 为同进程 runner 启用 `dataDir/runs` 下的私有 trace；也可用 `openTrace` 或 `onRunLine` 接已有诊断。`origin` 由可信宿主设置；`failedRunsSource` 优先读取实际交付后的终态，兼容旧 trace，并排除 Manager 自己的任务和验收运行。输入和工具输出可能包含业务数据，诊断默认不落盘。离线用例见 [`host.test.ts`](../../tests/host.test.ts)。