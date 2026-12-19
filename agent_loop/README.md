# Agent Loop

可独立复制的 Agent 运行时和宿主集成。目录包含 Agent 循环、模型适配、上下文管理、工具、工作区、任务编排、Manager 和 Web 后端。Web 后端返回标准 `Response` / NDJSON，由项目挂到自己的路由，不负责监听端口、登录或页面渲染。

Agent Loop 的目标是让 Agent 在宿主授权的范围内自主完成任务。默认 Web Chat 不开放命令；需要开发环境时可选 OCI Full，默认复用宿主只读工具链，不要求项目准备 Linux 底本。选型前先看[能力、职责与设计取舍](docs/scope.md)。

- 运行 CLI 或独立 Manager：见 [Node 宿主](node/README.md)。
- 接入现有 Web 应用：从 `agent_loop/src/index.ts` 使用 `createAgentBackend` 和 `createAgentHttpHandler`。保留现有路由时可继续单独调用相同的后端方法。
- 维护或扩展运行时：见 [源码分层](src/README.md)，从对应入口查起，不需要复制示例项目的适配器。
- 配置内置技能或加载项目技能：见 [技能说明](skills/README.md)。
- 验收独立副本、选择回归用例：见 [测试说明](tests/README.md)。
- 不使用 SQLite 时支持 Node.js 22.6+；SQLite 会话和 Manager 存储使用 Node.js 22.13+。运行时不需要安装 npm 包；完整测试和类型检查需安装开发依赖。

## 默认 Web 后端

项目在启动时构造一个后端实例，让运行的创建、列表和取消共享同一个注册表。纯文本 Chat 接入只需提供模型和授权回调；需要持久会话时，再提供一个位于替换目录外的 `dataDir`。

```ts
import { createAgentBackend, createAgentHttpHandler, type AgentHttpOptions, type ModelAdapter } from "./agent_loop/src/index.ts";

export function makeHandler(model: ModelAdapter, authorize: AgentHttpOptions["authorize"], dataDir?: string) {
  const backend = createAgentBackend({ runner: { model }, dataDir });
  return createAgentHttpHandler(backend, { authorize });
}
```

默认 runner 提供无工具的 `chat`、请求校验、上下文管理、历史续接和流式输出。HTTP handler 自动提供受保护的 `/api/session`；`dataDir` 下默认使用 `conversations.sqlite`。需要复用已有文件或存储时，显式传 `conversations` 覆盖。自定义 Agent 和进程 runner 保留原接口；只需在自定义 runner 内复用文本 Chat 时，用 `createChatRunner`。

路由完成身份认证后调用 `backend.runs.create(user.id, request)`，同样用该身份调用 `runs.list/cancel` 和 `conversations.list/get/remove`。提交运行使用 `Content-Type: application/json`。默认只下发 `agent`、`input`、`history`、`conversationId`、`maxTokens`，身份和运行 ID 由服务端设置。业务扩展通过 `parseRunExtensions` 显式校验并返回允许的字段，不要返回原始正文。快照基线、Manager 任务关联等只在可信本地请求中传入。传 `conversationId` 时公共运行层从存储恢复历史，不可同时传 `history`。

无会话存储时，不提供 `conversationId`；续聊由调用方显式传 `history`。没有存储却请求持久会话，或同时传两者，均返回 `400`，不会启动模型。

新路由可直接挂载 `createAgentHttpHandler(backend, { basePath, authorize })`。宿主根据用户会话分别授权运行、查看、审阅和调度，见 [HTTP 接口](src/host/http.ts)。

Manager 的 `overview/statistics/report/task/review/control/code` 由项目按权限挂载。提供 `dataDir` 后用 `manager: true` 即可访问 `dataDir/manager`；已有独立运行目录可显式传 `manager.store`。创建后端不会启动调度进程。代码预览可只配置 `manager.code`，不启用合并。需要批准时合并已审核交付，才配置 `manager.reviewRepository`；旧的 `projectRoot` 接入保持原行为，可用 `reviewRepository: false` 关闭。诊断默认不落盘；同进程 runner 可用 `trace: true` 写入 `dataDir/runs`。

## 通用 Worker 和进程入口

- 在 `prepare().start()` 中调用 [`startWorkspaceWorker`](src/host/workers.ts)。传入宿主管理的工作区、执行器、模型和策略。可用 `WorkspaceManager.openPersistent` 绑定会话；用 `readInputs` 提供已通过宿主权限检查的文件。公共层复制输入和技能、执行、收集产物并释放工作区。
- [`startDeveloperWorker`](src/host/workers.ts) 还会注册代码子代理、生成 `changes.patch`，并调用宿主的 `importBranch`。用 `resolveDeveloperSession` 准备或复用快照；宿主配置仓库、排除规则、Git 身份和沙箱。交付只创建本地分支，不推送。
- `runner.command` 和 `runner.launcher` 可接隔离进程。子进程调用 `runProcessEntry({ execute: (request, signal) => executeHostedRun(request, { ...options, signal }) })`，设置返回的退出码。入口负责有界 stdin、NDJSON 背压和信号取消；子进程自行打开与 Web 后端相同的会话存储。CLI `run` 的参数不是 Web 运行器协议。

项目工具既要在 `configureTools` 中注册，也要在 Agent 的 `toolNames` 中声明；只注册不会向模型公开。以下示例由宿主先算出 `canReadStatus`，用它控制允许列表。即使模型能看到工具，执行仍受 `run.policy` 约束。

```ts
import { startWorkspaceWorker, WorkspaceAgent, type WorkspaceContext, type WorkspaceWorkerOptions } from "./agent_loop/src/index.ts";

export function startProjectWorker(options: WorkspaceWorkerOptions<WorkspaceContext>, canReadStatus: boolean) {
  return startWorkspaceWorker({
    ...options,
    agent: new WorkspaceAgent({ toolNames: ["project_status"] }),
    configureTools(tools) {
      tools.register({
        name: "project_status",
        description: "Read the project status.",
        effect: "read",
        inputSchema: { type: "object", properties: {}, additionalProperties: false },
        execute: () => ({ content: "ready" }),
      });
      return tools.names().filter((name) => name !== "project_status" || canReadStatus);
    },
  });
}
```

## 覆盖升级

只替换 `agent_loop/`。宿主路由与适配器、配置与密钥、会话和 Manager 状态、日志、仓库、项目依赖和自定义技能留在外部。宿主适配器只从公开入口导入，不在运行时副本内定制。

1. 检查新版的 API、平台和迁移要求。独立 Node 部署从项目根运行下方预检，确认路径及符号链接目标位于替换目录之外。预检不启动服务，也不验证数据兼容性。
2. 等待运行结束，停止使用旧代码的宿主和 Manager。备份外部配置和状态，保留旧运行时。若发布要求迁移，按版本说明在备份或副本上先验证；不能假设旧代码能读已迁移的状态。
3. 从同一个发布包整体替换 `agent_loop/`。把包内 `RELEASE.json` 随副本一起提交到接入项目，以记录版本和完整来源提交。不要从开发工作树混拷文件。
4. 用原配置启动新版。先在临时副本验证新运行、既有会话续跑和状态读取；使用 Manager 时再检查任务、报告与产物能正常打开。通过后才切换实际宿主。

```sh
node --experimental-strip-types agent_loop/node/main.ts upgrade-check --config ./local-agent.json
```

如果没有改动状态格式，可以用保留的旧目录和兼容配置退回；已迁移的状态按该版本的恢复步骤处理。验证方法见 [独立副本验收](tests/README.md#独立副本验收)。

### 生成发布包

把完整改动（包括新入口、模板和测试）纳入同一个源仓库提交并更新包版本。从源仓库根执行以下命令；`--ref` 和 `--previous` 分别指向要发布的提交和上一版来源提交。

```sh
npm --prefix agent_loop run release:directory -- --ref HEAD --previous e064dbc --output /tmp/agent-loop-releases
```

命令只从指定 Git 提交打包，不读取工作树中的改动或未跟踪文件。它先在临时目录验收无依赖副本，再用上一版生成外部状态，替换目录后检查历史、任务、报告与评审。通过才输出包含 `RELEASE.json` 的压缩包；源仓库无需跟踪这份生成文件，也不需要 npm 私有仓库。后续发布用接入项目保存的完整 SHA 替换示例中的上一版引用。