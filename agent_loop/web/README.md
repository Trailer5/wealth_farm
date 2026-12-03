# Web 参考模板

Agent Chat 和 Manager 是两张独立的页面。它们参考 One-stop 的工作流和视觉样式，但不依赖它的框架、认证、数据库或组件。浏览器侧使用原生 HTML、CSS 和模块，运行和审阅由 [公共后端](../src/host/README.md)处理。主题默认跟随系统；顶部按钮切换的深浅色偏好在两页间共享。

## 本地预览

在包含 `agent_loop/` 的目录执行（Node.js 22.13+，需要 `node:sqlite`）：

```sh
npm --prefix agent_loop run web -- --port 4180
```

浏览器打开 `http://localhost:4180/`。默认是离线演示：内置脚本模型会流式回复，Manager 提供可审阅的示例报告和任务。演示状态写入临时目录，正常退出时清理。不需要安装 npm 依赖，不会调用模型服务或启动调度器。

| 页面 | 基础交互 |
| --- | --- |
| [Agent Chat](chat.html) | 创建、搜索、恢复和删除会话；流式答案、停止运行、活动和即时产物下载。 |
| [Manager](manager.html) | 查看宿主状态、报告和任务；搜索记录、查看任务运行，按报告版本保存决定与意见。如果调度器运行中可请求唤醒。 |

## 接入实际配置

用 [Node 宿主配置](../node/README.md#configure)提供模型与外部 `dataDir`：

```sh
npm --prefix agent_loop run web -- --config ./local-agent.json --port 4180
```

Chat 会调用配置的模型（可能计费），在 `dataDir/web-conversations.sqlite` 保存会话。默认只有文本 Chat，不提供业务工具、命令或代码写入。加 `--worker workspace` 可选择通用 Workspace；加 `--worker developer` 可选择 Developer，后者需配置 `repository`。可以重复传 `--worker`，Worker 使用与 CLI 相同的沙箱前置条件和交付逻辑。浏览器不提供宿主文件路径或 Git 基线。Web Worker 工作区按用户、会话和 Agent 隔离，与 CLI 会话不混用。

通常无需配置会话预算。需要覆盖时，`historyLimits`（`maxMessages`、`maxChars`）同时限制提交历史和恢复历史；`maxStoredAnswerChars` 与 `maxConversationMessages` 调整保存上限。它们不改变 CLI 的工作区历史。配置版 Web 继续把诊断写到外部 `dataDir/runs`，会话文件名和数据库格式不变。

Manager 读写 `dataDir/manager/` 的报告评审和任务。若要看真实调度，请另行启动 [Manager 宿主](../node/README.md#manager)。本地模板不负责启停、Git 合并或代码预览。试用审阅时使用测试状态。

## 在自有宿主挂载 Worker

不使用参考页面时，也可以在 Node 服务启动时复用 [Worker 后端](../node/backend.ts)。以下路径假设宿主入口和 `agent_loop/` 同级，`authorize` 由项目实现。

```ts
import { createLocalAgentBackend, readHostConfig } from "./agent_loop/node/backend.ts";
import { createAgentHttpHandler } from "./agent_loop/src/index.ts";

const config = await readHostConfig("/etc/my-project/agent.json");
const backend = await createLocalAgentBackend(config, { workers: ["workspace"] });
const handle = createAgentHttpHandler(backend, { authorize });
```

默认只启用 Chat；加 `"developer"` 须配置仓库。启用的 Worker 对通过 `agent` 授权的用户可用；权限不同的项目，用 `authorizeWorker({ userId, agent })` 进一步限制。运行时处理列表、分发、会话恢复、工作区隔离和删除。默认会话文件是 `dataDir/conversations.sqlite`；复用预览会话时可显式传原来的 `conversations.file`。浏览器不能指定宿主文件、Git 基线或用户身份。此入口不启动 HTTP 监听、调度器或自动授予 Git 合并权限。

## 移植到自己的应用

在项目自己的路由挂载 `createAgentHttpHandler(backend, { basePath, authorize })`；[预览服务器](server.ts)也使用这个 handler。宿主必须分别授权 `agent`、`manager:read`、`manager:review` 和 `manager:control`。默认 Chat 已提供 `/session`，但参考 Chat 页面仍需会话存储。自定义 runner 可提供 `session` 回调返回 `{ agent, agents, model, demo }`，不要返回凭据。以下路径相对于 `basePath`：

| 操作 | 路径 |
| --- | --- |
| 页面配置、运行和取消 | `GET /session`、`GET` / `POST /runs`、`DELETE /runs/:id` |
| 会话 | `GET /conversations`、`GET` / `DELETE /conversations/:id` |
| Manager 查询 | `GET /manager`、`/manager/statistics`、`/manager/reports/:id`、`/manager/tasks/:id`、`/manager/code`（配置后） |
| Manager 写入 | `POST /manager/reports/:id`；显式启用后可 `POST /manager/wake` 或 `/manager/control` |

保留 [页面](chat.html)和共享资源的相对路径即可部署到子目录。[客户端](client.js)默认请求相对模块目录的 `api/`，API 路径不同时在两页的 `<head>` 提供 `<meta name="agent-api-base" content="/my-project/api/agents/">`，或在自有页面用 `createAgentClient(baseUrl)`。使用同源认证，不向浏览器泄露宿主配置。预览器是本机单用户示例，不能直接挂到反向代理后开放。升级时只替换 `agent_loop/`，项目路由、样式定制和数据保留在外部。