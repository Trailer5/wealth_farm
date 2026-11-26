# Manager Next.js 雏形

状态：只读雏形已实现，独立构建、回环运行和浏览器验收通过。这是脱离 IDE 的可运行雏形，不是对外部署服务的授权，不阻塞 [VS Code 审阅扩展](短期开发计划-Manager%20VS%20Code审阅扩展.md) 或下一轮 Manager 验证。

## 目标和边界

独立启动一个 Next.js App Router 应用，在普通浏览器通过审阅主页查看待审列表和报告详情，预览决定。使用与 IDE 相同的审阅协议，默认只接合成数据。验证未来能换成真实宿主适配，而不是重做审阅页或把 VS Code 扩展搬到服务器。

- **输入和依赖：** 当前支持的 Node LTS、独立 npm 依赖和 lockfile、扩展计划的审阅 DTO/校验、合成报告 Provider。不要求 VS Code、WSL、网关密钥、已有报告或生产 SQLite 才能开发与验收。
- **归属：** 第 7 层，I1 负责 Next.js 页面和服务端适配，I2 保留 Manager 审阅能力。建议 Next.js 独立包落在 `src/web_ui/manager_next/`，不替换现有 Python Web UI 或 FastAPI，不让它们成为启动依赖。复用 `src/ai_harness/manager/review_contract/` 的纯协议；只共享已经证明能共用的交互组件，两端可独立构建，不共享宿主或运行时。无新增跨层依赖偏离。
- **代表性能力：** 支撑 I1 在无 IDE 情况下呈现 Manager 待办；与扩展验证同一个报告到决定的交互。只展示和预览，无真实审阅、投研决策或结算。

## 雏形交付

1. 单独的 Next.js App Router 包，固定开发、构建和启动脚本，默认绑定 `127.0.0.1`。入口直接落到审阅界面，不做 landing page。列表、筛选、详情、决定预览和空/错状态采用与扩展一致的字段和读法。
2. 使用显式注入的 fixture Provider，对外只开放报告列表和详情的读取；按照共用协议校验数据和输入。准备有待审项、空列表和错误的明确合成样例，样例带开发标记，不读现有试点报告。决定预览清楚标为「未提交」，不把本地草稿伪装成已审批；首版不开放真实写入口，不搭自定义命令执行器。
3. 页面 JS 只处理 UI 和数据，不访问 Manager 文件路径、生产 SQLite、系统命令或网关。未来真实 Provider 只存在于 server-only 模块，放在 Node runtime，不进客户端包或 Edge runtime。真正接入时替换 Provider，不替换报告存储、版本校验和审计。运行时包及部署不依赖临时参考目录，不把 `.env.local` 或自用状态打包进前端。
4. `npm run build` 和本地启动都能在未运行 Manager、未提供密钥的环境完成；用浏览器打开合成报告，检查筛选、证据引用、决定预览和错误状态。默认不发真实模型请求、不访问真实数据、不开放公网监听。给开发者留使用说明、协议兼容性检查和接真实 Provider 的位置，不实现生产部署或通知系统。

保留待审列表、报告详情和逐项决定的交互：由列表选中报告后查看详情，先看决定证据与建议，再填写批注并显式保存。报告详情与锁定提交对比、当前工作区或运行文档属于不同证据来源，不用通用文件浏览器替代。审阅约束见 [AI API 与 Harness 模块](modules/7-接口/AI%20API与harness模块.md#控制与审阅)。

## 脱离 IDE 后怎么扩展

| 组件 | 未来职责 | 不给的权限 |
| --- | --- | --- |
| Next.js 服务 | 用户入口、会话与身份授权、审阅确认、展示报告/任务/返回事件。先接 Manager 的只读投影，后加带 `tag` 的 Owner 写入。 | 不成为运行 Manager 的 Supervisor；不因一个 HTTP 请求直接拼命令、执行 SQL 或合入代码。 |
| `agent_loop` 常规 Agent | 响应用户发起的问题，解释报告、查阅经过授权的证据或提供下一步建议；复用已有独立工作区和可信宿主，不另写 Agent 循环。研究查询仍走公共研究编排。 | 不能冒充 Owner、提交审批、合并代码，也不持有浏览器会话或写生产库。 |
| Manager | 继续在独立宿主自主值守、派工、复核和产出报告；通过同一审阅接口供不同入口使用。 | 不随浏览器请求或页面关闭启停；不接管普通用户会话。 |

未来顺序：先验证 **Next.js → 真实只读报告接口**，再独立评审所有者的身份授权、审阅回写与状态冲突；最后接 **用户请求 → 常规 Agent → 结构化事件/结果**。会话、工作区、权限和配额按用户或任务隔离，用户问答不变成 Manager 目标写入。任何真实写入、服务对外访问和模型调用都另立验收：包括认证/授权、同源和 CSRF 防护、私有路由及审计；本地回环不是认证。生产连接、常驻服务与完整 sidecars 不在本雏形范围内。

## 本地交接

从仓库根目录执行，使用 Node 24 LTS（最低 22.18）。不需要 Manager、WSL、数据库或密钥。

```powershell
$env:NEXT_TELEMETRY_DISABLED = '1'
npm --prefix src/web_ui/manager_next ci
npm --prefix src/web_ui/manager_next test
npm --prefix src/web_ui/manager_next run build
npm --prefix src/web_ui/manager_next run start -- --port 3117
```

访问 `http://127.0.0.1:3117`；日常开发可改用 `npm --prefix src/web_ui/manager_next run dev -- --port 3117`。入口可切换审阅样例、空队列和读取故障；选择决定、录入批注并预览后只显示「未提交」。浏览器已验证关键词与状态筛选、锁定提交、决定预览、空/错状态，以及 1366 / 390 像素布局无横向溢出。

下一步真实只读接入点是 [ReviewProvider](../src/web_ui/manager_next/lib/provider.ts)：实现 `listReports` 和 `getReport`，在 Node 服务端入口显式注入，保留 `reviewReader` 的请求和回包校验。浏览器组件不直接接 Provider。没有写入路由、系统命令、Agent 会话或对外监听；回环绑定不构成身份认证。

## Tracking

- [x] 独立 Next.js 包构建运行，接共用 DTO 的合成 Provider。
- [x] Provider 测试及浏览器列表、详情、筛选和决定预览 smoke 通过，未接 WSL 或凭据。
- [x] 已交接服务端 Provider 扩展点；不启用真实写入、Agent 会话或公网服务。