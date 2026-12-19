# Wealth Farm Reports：VS Code 研究归档与 Manager 审阅

> 历史记录：扩展、安装脚本和 WSL 传输已移除。下文仅记录旧版设计与验收，不再作为操作指引。当前入口见 [Linux Manager](../README.md#linux-manager)。

状态：已实现并产出本地 VSIX；隔离安装及 Windows → WSL 写入验收通过，交互桌面的图标与 Webview 验收待补。本文不授权启动 Manager、付费调用、生产数据访问或代码合入。[Manager 主线试点](短期开发计划-Manager第二Owner.md)继续用现有 CLI 和 Markdown 验收，不以扩展发布为前提。

## 目标和范围

用户在 Wealth Farm 工作区点击 Manager 图标，先看运行状态和 Worker，再查看报告、相关任务、验证证据和决定项，可提交批准、退回或拒绝及批注。VS Code 扩展宿主是可信的本地适配层，Webview 是前端；不启动 Next.js、本地 HTTP 服务或 WebSocket。关闭面板、窗口或禁用扩展不影响 WSL 中的 Manager、Windows 保活任务和报告留存。

设计借鉴 One-stop 的「运行概览 → 报告队列 → 任务详情」。运行按钮仅响应用户显式操作，不做聊天、后台派工、自动通知或一键合入；原生编辑组、文件编辑器和 diff 代替网页分屏与代码浏览器。不复制 One-stop 的路由、登录、通知或生产配置，不依赖 `references/one_stop_database`。

## 输入和归属

- **输入：** 单次安装的项目专用扩展、受信任的 Wealth Farm 工作区、已安装的 WSL Manager 运行时和本地配置。报告来自现有 ManagerStore；试用可读取 `R-20261121-001`，写入验收只用独立 WSL 状态和合成报告。Manager 停机时也能审阅。
- **归属：** 第 7 层，I2 复用 Manager 接入和审阅能力；扩展是呈现端。建议扩展包位于 `src/ai_harness/manager/vscode/`，浏览器安全的审阅 DTO 和校验位于 `src/ai_harness/manager/review_contract/`。需要带到 WSL 的宿主命令落在 `agent_loop/node/`，沿用 [sync-runtime 部署](modules/7-接口/AI%20API与harness模块.md#源码与更新)。目录是开发范围，不创建新的 Python 业务模块，不引入依赖偏离。
- **验收能力：** 支撑 I2 的 Manager 维护交付、负责人审阅和审计；不宣称通过投研代表性问题。产物为审阅记录，无投研判断或交易结算。

## 工作区识别与默认启用

1. 以**同一个工作区根目录**下已有的 `manager.ps1`、`src/ai_harness/manager/config.example.json`、`agent_loop/package.json` 为联合识别点，并验证包名为 `agent-loop`。不用目录名、Git 远端名、密钥文件或生产库做判断；不递归将参考仓库识别为本项目。通过 `workspace.fs` 检查文件，只有受信任、受支持的宿主才允许执行本地动作。
2. 以 `workspaceContains:src/ai_harness/manager/config.example.json` 提供初始激活，激活后再次执行联合识别。监听工作区增减和标记变化，重算 `wealthFarm.manager.available`；无项目根、未信任或离开项目时关闭已有面板、清空上下文，并拒绝命令和消息。若目标 VS Code 对启动后新加根目录不触发激活，可用仅检查标记的 `onStartupFinished` 补足，不在启动时调用 WSL。
3. 用 `setContext` 和 `when` 约束 Activity Bar 容器内「运行概览」「报告」及命令面板入口。项目内默认可见，非项目窗口默认无图标；尊重用户显式隐藏。需在目标 VS Code 稳定版验证新窗口、复用窗口及曾固定图标的情况。若该版本仍显示空容器，用受上下文控制的 Explorer 或状态栏图标替代，不用私有 API 或修改用户布局来隐藏。
4. 多根工作区按根目录分别识别，只在匹配根之间选择。存在多个匹配根时明确显示当前根并要求选择目标，不猜测、不把另一根的报告发往当前根。WSL 缺失或配置不可读时，已匹配项目内显示可诊断状态，不自动安装或启动服务。首版验收 Windows 桌面 VS Code 和 Windows 远程扩展宿主上调用本机 WSL 的既有部署；其他宿主拒绝执行且给出原因，不静默转到客户端机器。
5. 用本仓构建本地 VSIX，交接编译、打包、安装与更新命令。**默认启用是指用户安装一次后，在匹配工作区无需额外配置即可使用**；VS Code 工作区推荐只提示安装，不会从 Git 自动安装扩展。只有具备可安装扩展 ID 时才添加工作区推荐；不设置全局启用，也不自动下载安装。

## 宿主和审阅协议

```text
Webview（静态打包资源） -> VS Code 扩展宿主（postMessage）
  -> 短命 WSL 宿主命令（固定路径、结构化输入） -> ManagerStore / 审阅服务
```

同一份不依赖 VS Code、Next.js、Node 文件系统或数据库的 DTO、校验规则和样本供两端使用。CLI 和 ManagerStore 仍是记录唯一来源。协议 v1 最小范围如下，字段名为实现约定：

| 操作 | 输入 | 输出和语义 |
| --- | --- | --- |
| `listReports` | 分组、状态、关键词、限制及翻页参数 | 摘要列表：稳定 ID、标题、状态、更新时间、待审数。分组后分页，有界搜索标题、正文和决定文字。 |
| `getReport` | 报告 ID | 正文、结构化决定、任务及复核证据引用、`revision`、不可变的读取 `tag`。展示代码引用时给出锁定提交或缺失原因，不按分支当前 HEAD 猜测。 |
| `saveReview` | 报告 ID、读取 `tag`；决定项和批注可空 | 进行中的报告点击「记录审阅」即移入「已完成」，等待 Manager 处理。空记录不改变决定，不等于批准。过期 `tag` 返回 `conflict`，保留草稿，刷新后可核对新报告并选择「沿用草稿」。 |
| `getOverview` / `controlManager` | 无参数 / `wake`、`start`、`stop` | 运行状态、最近和下次轮次、Worker 排队/运行及用量。分别由 Host socket 和默认 systemd 单元承接；控制命令仅由扩展宿主发起。 |
| `getTask` / `getDiff` | 报告与关联任务，可选复核运行 / 报告、决定、审计引用、提交、相对文件 | Worker 说明、结果、复核、备注和产物摘要 / 锁定基线和复核提交的只读文本快照。 |

- 建议在现有 WSL CLI 增加独立的结构化 owner 审阅命令：从 stdin 接受有界请求，向 stdout 返回版本化 JSON，由现有 `ManagerStore` 读写，不解析面向人的 `status` 文本，不绕过 [saveOwnerReview](../agent_loop/src/manager/review.ts)。扩展宿主以固定可执行文件及独立参数调用，不发送终端文本，不启动常驻服务；`config`、运行时路径和操作人由可信宿主确定，禁止从 Webview 传入。命令失败、超时、缺失配置和无待审必须可区分。保留根目录 [manager.ps1](../manager.ps1) 及其旧行为作为独立验收和回退入口。
- 审阅入口强制传递 `tag` 到 [报告存储层](../agent_loop/src/manager/store.ts) 的锁内校验，不能只在 UI 比对。提交时禁用重复点击，超时不盲重放，先读最新状态。审计记录真实配置中的 Owner、入口、报告版本和决定；不接受页面声明身份。旧 `approve` 在带 `repository` 时可能立即合入；**新入口仅记录审阅决定**，不传 `repository`，不合入或删分支，也不暴露合入动作。另加显式选项抑制已有保存后的自动唤醒，默认只影响新入口，不改变旧 CLI 行为；审阅不会偷偷启动模型轮次。
- Webview 使用打包资源、最小资源根和严格 CSP，不加载 CDN、执行报告中的 HTML 或跟随报告里的 `command:` 链接。将报告、任务文本和回包视作数据；静态资源不携带任何凭据。宿主逐条校验消息和工作区状态，不提供任意命令、SQL、文件路径或透传 VS Code 命令。研究库不参与；以后需引用研究证据，仅通过现有公共只读业务接口或快照返回必要字段。

## 实施和验收

1. **宿主协议。** 先实现最小 DTO 和 WSL 审阅入口。从独立测试配置读一份合成报告，提交后从 CLI 读回；拒绝失效 `tag`、未知决定项和非白名单操作。验证服务已停时可用，保存不唤醒 Host、不跑模型、不改 Git 引用。
2. **扩展外壳。** 运行概览从标题栏立即唤醒、启停和刷新；可见时每 20 秒自动刷新。报告区默认展开「进行中」，折叠「已完成」；搜索时展开两组，可筛选状态和分页。点击报告打开正文和决定。「在新标签打开任务」在报告所在编辑器组打开独立标签，重复点击复用同一任务与运行的标签；文件名跳转当前工作区，diff 图标打开原生只读对比。
3. **离线实机 smoke。** 构建 VSIX 后在实际 VS Code 安装：本项目显示图标，无关项目、只包含部分标记、Restricted Mode 和空窗口不显示或不能调用；混合/多根只对匹配根工作，撤掉匹配根即隐藏。打开一份带中文的合成报告，看决定、录批注、刷新，核对同一存储及审计。用两个视图验证旧版本冲突；验证无 HTTP 监听、没有触碰正式报告、凭据、生产库和主工作树。关闭 VS Code 不影响现有 WSL 保活。
4. **交接。** 提供固定构建、安装、卸载命令、宿主支持矩阵、错误排查及 CLI 回退。验证并记录当前 VS Code 图标行为；涉及实现调整时更新[模块文档](modules/7-接口/AI%20API与harness模块.md#控制与审阅)。不在 smoke 中启动真实任务或改变现有 Manager 试点。

## 本地交接

在 PowerShell 7.3+ 从仓库根目录运行 [安装脚本](../install-wealth-farm-reports.ps1)。默认尝试 PATH 中可用的 `code` 和 `cursor`，安装任一个成功即返回零退出码；未找到可用 CLI 或全部失败才报错。指定 `-Editor VSCode` 或 `-Editor Cursor` 时只安装指定目标。缓存 VSIX 的扩展身份和版本与源码一致时可离线复用；没有匹配包时用 Node 24 LTS 构建。同版本改过源码也应传 `-Rebuild`。远程窗口需让 CLI 将 VSIX 装到 Windows **工作区扩展宿主**，而非客户端 UI 宿主。

```powershell
.\install-wealth-farm-reports.ps1
.\install-wealth-farm-reports.ps1 -Editor VSCode -Rebuild
```

卸载分别执行 `code --uninstall-extension wealth-farm.manager-review` 和 `cursor --uninstall-extension wealth-farm.manager-review`。本包未发布 Marketplace，因此不添加工作区推荐。Manager 仅在受信任的 Windows 工作区扩展宿主调用本机 WSL。默认对应 `Ubuntu-24.04`、WSL `root`、`/usr/local/bin/node`、`/opt/wealth-farm/agent_loop`。从 `0.4.0` 起默认读正式配置 `/etc/wealth-farm/manager-formal/manager.json`。用概览的「切换实例」查看独立的日历知会或历史试点；切换时关闭原目标页，报告 ID 不跨目标解释。日历默认配置 `/etc/wealth-farm/manager-calendar/manager.json`，也可用机器级 `wealthFarm.manager.calendarTargets` 按根绑定。历史试点和日历目标只读。旧部署可读取其支持的报告，不允许扩展写入或控制；按[停机同步流程](modules/7-接口/AI%20API与harness模块.md#源码与更新)更新。

概览显示 Manager 状态、下次唤醒、Manager 和 Worker 各自的缓存命中率，以及 Worker 运行数和排队数。启动、停止和 Wake Now 在顶栏，点击后不再二次确认；有多个工作区时先选目标。扩展不安装、启用或自动启动服务。宿主只允许已安装且入口、配置匹配的正式 unit 通过预检后启动。「立即唤醒」仅请求已运行非试点 Host 开始一轮；「停止」只对绑定的活跃 unit 生效，可能中断在运行的 Worker。报告在停机时仍可读。配置诊断用宿主 CLI，实例选择留在菜单。

从 `0.5.2` 起，同步后的 WSL 宿主支持空审阅和交接。标签页不承担归档记账：正式宿主锁内保存审阅与 `owner-handoff` 标记，Manager 在正常轮次回读；确认处理后不因原有待定项自动退回。仅在仍有具体事项需用户决定时，Manager 才应发后续报告。旧宿主仍可按原规则记录非空审阅，空审阅会提示停机同步；旧 CLI 语义不变。

多根或隔离验收在 Windows 宿主的用户级设置配置 `wealthFarm.manager.workspaceTargets`，键为完整 Windows 根路径，值为 `{"config":"/var/tmp/<独立状态>/manager.json","runtimeRoot":"/var/tmp/<独立状态>/runtime/agent_loop"}`。两根分别配置，不能共用配置文件；管理员也应保持配置的 `dataDir` 独立。仅接受规范化的 Linux 绝对路径，不执行挂载在 `/mnt/` 中的工作区源码。缺失 WSL/旧运行时、缺失配置、空列表、超时及版本冲突分别显示；提交失败且状态不明时先刷新，不重放。只读回退用 `./manager.ps1 report <id> -Config <目标配置>`。旧 `review` 不校验读取版本，只有重新验证通过的代码批准才可能合入，不等价于扩展只记录决定。报告展示的是发布时锁定的复验记录，不代表当前分支仍可合入。日历知会可复制本地定位参数，按[操作手册](modules/7-接口/AI%20API与harness模块.md#自动日历只读归档)定位计划。

离线传输验收：`./src/tests/ai_harness/smoke_tests/smoke_manager.ps1 -WithOwnerReview`。它部署到临时 Linux 目录，使用合成样例，覆盖扩展同款 UTF-8 stdin/stdout、中文批注、旧版本冲突和旧 CLI 回读。WSL 单测另验证拒绝未知项、审计入口与 Owner、批准不唤醒且 Git refs 不变。VS Code `1.147.0` 已在隔离目录安装验证；当前 Session 0 未呈现可交互窗口，尚未验证空容器是否隐藏。

桌面复验：在隔离配置下，以独立 WSL 状态映射合成根；逐个检查新开/复用窗口、显式固定的图标、空窗口、部分标记、Restricted Mode、混合根和多匹配根，删除匹配标记或根后确认面板关闭。用两个窗口打开同一合成报告，核对决定、证据与批注，并验证冲突后刷新和重新确认。确认扩展不监听 HTTP；若目标版本仍显示空 Activity Bar 容器，改用上下文控制的状态栏入口再复验。不要对正式报告执行这些写入步骤。

## 研究报告

从 `0.2.0` 起显示名为 **Wealth Farm Reports**，仍使用 `wealth-farm.manager-review` 原扩展 ID。默认顺序是「研究报告 → Manager 运行概览 → Manager 报告」。升级后执行 `Developer: Reload Window`。研究视图只用受信任匹配根的 `data/database/research_reports.sqlite3`，在工作区扩展宿主 PATH 上找到 Python 3.10+ 即可，无需安装研究 Python 依赖、运行 WSL 或启动 Manager。多根各自读取，不共享归档。

1. 「研究报告」按「用户报告」和「Agent 研究材料」分组。用户报告默认展开近 7 天，之前的归入折叠的「更早报告」。侧栏「搜索与筛选」和正文顶部「查找报告」都可组合关键词、报告类型、标签和起止日期；每页 25 条。正文页打开查找结果不会丢掉当前报告草稿。
2. 右键单份报告选择「调整报告类型与标签」。类别和标签不改正文、业务记录，也不表示审批或交易已执行。旧报告按[归档规则](modules/6-编排/研究编排模块.md#报告归档与-sqlite-分工)兼容显示。
3. 最新版打开即渲染 Markdown。普通顶层表格中显式空白格或整格 `待填`、`待填写`、`待补充`（也可加方括号）可以直接点击填写，Tab 或 Enter 换格，支持从起始格粘贴矩形纯文本。任何目标不是待填格都整批拒绝。非待填格、结构变更或复杂 Markdown 用「源码」。不读写 Excel 文件、不解析公式；保存明确提交一个新归档版本。
4. 「补充说明」把 Markdown 段落附到文末。「保存新版」才写归档，不覆盖旧正文，不回写磁盘 Markdown 或结构化附件。切换最近 50 个归档版本时，草稿留在原版本，切回可继续编辑。历史归档只读，基于历史的草稿不能直接保存。冲突时不自动合并，用「对照最新版」打开只读 diff，复制需要保留的部分，再点「放弃草稿并重载」、合并和保存。该按钮点击一次即重载，成功后才清空当前标签页内的草稿。关闭标签页或重载窗口前请先保存。
5. 编辑上限为 512 KiB。只显示归档内同目录相对 `assets/` 的可确定 PNG（每张 1 MiB，每次加载最多 32 个）；缺失或同名多版时提示不可用，不猜图表组合。外部图片、链接跳转和 HTML 执行被禁用。
6. 保存后点「复制已归档的版本给 Agent」，将引用和 SHA-256 粘到 IDE 对话。Agent 用 `report-archive --feedback` 回读编辑原文、基线和最新版本。未保存草稿不进入交接；旧版归档未记录编辑来源时只读原文，不推定作者。编辑、归类及回读都不登记计划或交易。

回归测试：`npm --prefix src/ai_harness/manager/vscode test` 和 `python -B -m unittest discover -s src/tests/research_visualization/unit_tests -p test_report_editor.py`。写入测试只用临时归档；真实归档只跑只读验证。

## Tracking

- [x] 共用 DTO、结构化 WSL 审阅命令和离线版本冲突测试通过。
- [x] 项目识别和 Webview 已实现，VSIX 已构建并在 VS Code 1.147 隔离配置安装，Windows → WSL 传输 smoke 通过。
- [x] 双区侧栏、按状态分组搜索、Worker 分屏、原生文件和锁定 diff 已实现；用隔离仓库验证报告关联、工作树不变和缓存口径。
- [ ] 在交互桌面完成图标与 Webview 多窗口验收；若仍出现空容器，改用状态栏入口。
- [x] 已交接安装、支持范围和 CLI 回退，Manager 主线可独立验收。