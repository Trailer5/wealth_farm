# AI API 与 harness 模块

## 模块职责

AI harness 负责把用户研究问题转换为结构化任务，装配项目数据和证据，调用可替换模型 Adapter，并保存输入、输出和引用关系。

当前版本只建立模型无关的数据流，不接真实模型供应商。AI harness 属于接口层，产品化在 `docs/long_term/发展路线图.md` 阶段 11 评估；IDE 中的研究由 Agent 通过编排层公共入口完成。

## 不负责的内容

当前版本不负责：

1. OpenAI、Claude 或本地模型的正式接入。
2. Prompt 优化和多 Agent 编排。
3. 流式对话和 Web 聊天页面。
4. 向量数据库和长期记忆。

AI harness 不负责抓取新闻，也不应替代代码、正式名称和唯一别名等确定性关联。未来只对事件与知识模块提供的模糊候选执行结构化相关性分类。

## 目录与脚本范围

### 拥有

1. `src/ai_harness/`：任务模型、上下文装配、证据、Adapter 协议和持久化服务。
2. `src/tests/ai_harness/unit_tests/`：上下文、证据、模型 Adapter 和用户归属测试。
3. `src/tests/ai_harness/smoke_tests/`：完整研究任务验证。

### 依赖

1. 用户空间和研究报告。
2. 主数据、因子、事件和组合模块。
3. 后续 Web API 与模型供应商 Adapter。

## 当前任务类型

当前只支持 `asset_analysis`：

1. 用户问题关联一个 `asset_id`。
2. 装配主数据、因子、事件、用户报告和持仓证据。
3. 每条证据拥有稳定 `evidence_id`、类型、来源 ID、标题和内容。
4. 模型 Adapter 接收结构化任务和证据。
5. 保存模型名称、结构化结果、错误和证据引用。

## 可追溯要求

任务必须保存原始问题、用户、标的、上下文快照、模型名称和结果。

模型输出中的引用必须使用已提供的 `evidence_id`。harness 不允许保存指向不存在证据的引用。

用于信息关联时，模型输出必须区分 `related`、`unrelated` 和 `needs_review`，并返回 relation type、confidence、命中证据和候选 `asset_id`。模型判断不能直接改写主数据，也不能绕过人工确认状态。

## 当前能力与缺口

当前已建立 `src/ai_harness/`、AI 任务、证据快照、模型 Adapter、显式工具协议、工具调用记录、引用校验、事实/推断/建议 claims、错误状态和结果持久化。OpenAI-compatible Chat Completions Adapter 已实现，配置只从环境变量读取。Web API 和工作台已支持任务创建、查询、结构化结果、证据、工具记录和显式执行。

黄金 ETF 真实 smoke 已装配 9 条证据，覆盖标的、因子、事件、持仓和报告；测试 Adapter 完成任务并保存有效引用。

当前缺口是真实模型凭据与 smoke、prompt 模板、流式输出、多轮对话、自主工具循环，以及面向模糊信息关系的受控分类任务。

AI 任务 API 阶段已完成。后台 Manager 入口独立于上述单次任务 API；不改变现有 IDE 投研主线。

## Manager 本地运行与审阅

根目录的 [manager.ps1](../../../manager.ps1) 是 Windows 本地入口，控制独立 WSL2 宿主。它不安装 systemd unit、不读生产 SQLite、不代发通知，也不需要启动 Web。现阶段执行范围和验收见 [Manager 第二 Owner 接入计划](../../短期开发计划-Manager第二Owner.md)。

### Windows 主机保活

WSL 保活和 Manager 启停是两件事。本机曾观察到只有 systemd 服务时，WSL 空闲退出并停止 Manager；把保活命令直接放在终端运行也不可靠。用 `Win+R` 打开 `taskschd.msc`，点「创建任务」，使用注册 WSL 的 Windows 账号并选「不管用户是否登录都要运行」。操作的程序填 `wsl.exe`，参数填 `--distribution Ubuntu-24.04 --exec /usr/bin/sleep infinity`，发行版名称按本机替换。取消运行时限；需要重启后自动拉起 WSL 时，添加「启动时」触发器。本机任务名为 `wsl keepalive`，已启用该触发器。创建后可右键「运行」首次启动，不用重启 Windows。

验收时，计划任务和 `wsl.exe --list --verbose` 中的 `Ubuntu-24.04` 都应显示 `Running`；任务的 `Ready` 只表示可运行。本机已核实两者在运行及开机触发器已启用，未实测重启恢复。Windows 重启会停止已有 Linux 进程；开机触发负责重新启动 WSL，不负责启动 Manager。Windows 仍需保持开机、不休眠。

`manager.ps1 start/stop` 只控制 Manager，不创建、启动或停止 Windows 保活任务，也不设置 Manager 开机自启。只停 Manager 时应保留保活任务；确需停止 WSL 时，先正常停止 Manager 并确认没有其他 WSL 工作依赖它。

### 首次准备（不启动 Manager）

1. 在项目根目录用 PowerShell 7.3+ 运行 `./manager.ps1 sync-runtime`。它从当前工作树把 `agent_loop/` 和独立的 Wealth Farm 适配复制到 WSL 的 `/opt/wealth-farm`。项目入口是 `/opt/wealth-farm/src/ai_harness/manager/runtime/main.ts`；`-RuntimeRoot` 仍指向同级的 `/opt/wealth-farm/agent_loop`。优先使用 Node 24 LTS；WSL 需已有 systemd、bubblewrap 和 [Host 依赖](../../../agent_loop/node/README.md#prerequisites)。
2. 将 [配置模板](../../../src/ai_harness/manager/config.example.json)置于 WSL 的 `/etc/wealth-farm/manager-formal/manager.json`，保持 `manager.run: false`、`discovery: false` 和 `network: false`，先不配置交付仓库。把正式配置放在独立目录，避免与试点共用 `manager.env`。启用模型前，将 JSON 的 `model.model` 占位替换为本项目选定的模型，或在本地网关配置中设置 `LLM_MODEL`；凭据不填入 JSON。首轮目标由负责人放在 `<dataDir>/manager/objectives.md`，只给明确的只读任务。
3. 确认状态目录独立且无写入进程后，用 `/usr/local/bin/node --experimental-strip-types /opt/wealth-farm/src/ai_harness/manager/runtime/main.ts manager migrate --config /etc/wealth-farm/manager-formal/manager.json` 初始化 `<dataDir>/manager/manager.sqlite`。新目录应导入零条；已有该库则不重跑。不复制历史试点数据。用同一配置的 `manager status` 核对停机状态；报告用 `manager report --report ID` 回读。数据库只用于 Manager 的报告、任务和审计，不同步到 Windows 研究归档。
4. 获准准备运行时，由 Linux 管理员用同一个入口和配置执行 `manager unit`。在 `[Service]` 中加 `Environment=WEALTH_FARM_MODEL_SOURCE=gateway`，核对生成的 `EnvironmentFile` 指向正式实例的凭据文件。审核后安装为 `/etc/systemd/system/wealth-farm-manager-formal.service`，执行 `systemctl daemon-reload`，不执行 `enable` 或 `start`。
5. 从 Windows 运行 `manager.ps1 sync-env` 和 `manager.ps1 doctor` 时显式指定 `-Config /etc/wealth-farm/manager-formal/manager.json`；涉及服务启停或状态时加 `-Unit wealth-farm-manager-formal.service`。预检验证 WSL2、Linux 文件系统和 systemd + bubblewrap 隔离，不验证真实模型连通性或凭据。仅在获准且密钥就绪后 `start`，验证实际轮次、报告和 `stop`。不同 Node、发行版或路径先看 `help` 的覆盖参数。

### 源码与更新

**设计说明。** 根目录 [agent_loop/](../../../agent_loop/package.json) 是随本仓 Git 管理的只读上游快照。2026-12-02 从负责人提供的 0.2.0 目录整包替换，之后同步上游修正的两份测试；逐文件核对确认其余文件不变。该快照未附 `RELEASE.json`，不推造来源提交。以后从[上游目录发布流程](../../../agent_loop/README.md)取得整包，保留其 `RELEASE.json`，比较文件清单与摘要后整目录换入，不合并核心改动。根目录 [.gitattributes](../../../.gitattributes) 禁止为该目录自动转换换行。源码不依赖临时目录或嵌套仓库；对外发布仍需负责人确认许可。

项目扩展集中在[宿主入口](../../../src/ai_harness/manager/runtime/main.ts)和[项目网关](../../../src/ai_harness/manager/runtime/gateway.ts)。宿主在标准 JSON 上单独校验日历配置，组合上游 Worker 工厂、`ManagerHost` 和模型策略，用 `ManagerStore` 子类为交付附加可信回放、为日历提供同库事务。普通状态、报告格式和沙箱仍复用上游。SQLite 不提供可注入的报告写事务，日历适配因此直接约束同一数据库中 `reports`、短词索引和 `calendar_deliveries` 的写入；升级须重放旧库测试，不用另一张库做双写。VS Code 使用外层入口，独立上游 CLI 不包含 Wealth Farm 策略，不能替代项目服务单元。

Git 更新不会自动替换 WSL 的运行副本。拉取或切换版本后，先对可信工作树运行下述烟测。对每个要保留的实例执行 `./manager.ps1 upgrade-check -Config <Linux配置路径>`；自定义部署加 `-RuntimeRoot <Linux路径>/agent_loop`。这是从新源码执行的只读预检，不要求已部署新入口。`ok: false` 时按 `issues` 将配置或状态移出 `deployment`，退出码为 `2`。预检能读取日历专用配置；它同时检查原路径和解析符号链接后的路径，涵盖状态、技能、指定的沙箱程序、交付仓库及其依赖源。只有随包且路径完全相符的 `agent_loop/skills` 可以置于替换范围内。它不是数据库、凭据或上游测试的兼容性证明。

若从旧入口首次迁移，Linux 管理员须先停机并备份配置、unit、状态，用 `manager unit` 生成或核对外层 `ExecStart`，保留原来的环境和约束，再重载 unit 定义；历史试点不要改为可启动服务。共享同步会拒绝仍绑定旧裸入口的 unit。同一外层入口的常规更新用匹配 `-Config` 和 `-Unit` 的 `./manager.ps1 stop` 先停机。之后用同一目标执行 `sync-runtime`、`doctor` 和 `status`。同步读取当前工作树（含未提交修改），不改 Git，也不自动启动服务；不要与 `start` 并行。只有获得本轮授权才再启动。

同步在 Linux 文件系统暂存并加载 CLI 成功后才替换；运行中或目录不符合专用运行时布局时拒绝替换。暂存前和替换前都检查所选配置及绑定到该部署的已发现服务配置；默认部署也检查已存在的试点、正式和日历配置，并拒绝任何活跃的 Wealth Farm Manager unit。自定义目录请显式指定 unit 和配置，额外的无服务配置需逐一预检。部署文件 SHA-256、源 HEAD 和工作树状态写入宿主目录，绝不写进 `agent_loop/`；部署哈希不等同于上游来源提交。配置、凭据、systemd unit、目标和报告状态均保留在运行目录之外。更新时输出 `Previous runtime` 路径，旧版保留在 `/opt/.wealth-farm-runtime-*/previous`。回滚时先停机，由 Linux 管理员移开当前 `/opt/wealth-farm`，再将指定 `previous` 移回并核对匹配的 unit 和客户端。这只回滚代码，不回滚状态；涉及状态或配置格式变更的升级须单独备份并验证兼容性。

### 开发交付与宿主复验

1. Developer 只复制独立交付仓库的提交。Wealth Farm 仓库由提交中的 Manager 配置模板识别；Worker 启动时读取负责人仓库 `HEAD` 的 Agent 入口、共同原则和开发规则，并把规则提交写入运行轨迹。缺失或不合规就拒绝开始，不读取候选分支规则或 IDE 对话。规则提交、Worker 输入提交和运行时文件 SHA-256 各有用途，不能互相替代。
2. 独立 Worker 从交付分支的新快照审阅；接受完成结果后，负责人在可信宿主复验同一提交。用 `manager --help` 中的 `record-replay --branch NAME --commit SHA --check TEXT --log HOST_FILE` 登记。它不运行候选代码、不解析日志判断是否通过；只接受宿主所属、不可由其他用户写入的日志，记录检查说明和日志摘要。只有负责人应在复验成功后调用。日志本体保留在受控位置，不传给 Worker。
3. 报告交付、落地和旧 CLI 合入检查同一仓库、分支、提交及当前独立审阅运行；换提交或审阅重新开始须重新核对。IDE 审阅保存不唤醒、不合入；宿主在下一轮处理并注明实际结果。部署和复验不授权提交、推送、操作业务数据或启动服务。

### Wealth Farm 模型网关

Manager 和 Worker 在 `WEALTH_FARM_MODEL_SOURCE=gateway` 下使用本项目的配置和上游通用模型客户端；不再加载 One-stop 的模块、默认地址或默认模型。旧单元的 `one-stop` 开关暂时指向相同的项目网关，不表示仍有外部依赖。新部署不复制旧模块。`network: false` 关闭 Worker 命令出网，不阻止可信宿主访问模型网关。

地址必填 `llm_gateway_base_url`（优先）或 `LLM_BASE_URL`，不允许在 URL 中夹带凭据、查询参数或片段。Bearer 密钥取 `llm_gateway_api_key`（优先）或 `LLM_API_KEY`；`LLM_SUBSCRIPTION_KEY` 未设时复用 Bearer 密钥。`LLM_API` 默认为 `responses`，也可选 `chat`。主模型取 `LLM_MODEL` 或宿主 JSON 的 `model.model`；轻模型按 `LLM_LIGHT_MODEL`、JSON 的 `lightModel.model`、主模型的顺序选择。没有显式主模型时，不以模板占位值发请求。推理档可用 `LLM_REASONING_EFFORT` 和 `LLM_LIGHT_REASONING_EFFORT` 设置，`off` 表示不发送；未覆盖时沿用宿主模型配置或项目默认 `xhigh` / `low`。网关保留 600 秒默认超时，双鉴权和对 `400 Missing required header` 的特定重试。

`manager.ps1 sync-env` 默认从 Git 忽略的项目根目录 `.env` 和 `.env.local` 读取，只同步项目网关白名单内的变量；两者都存在时，同名项以 `.env.local` 为准。可将模型配置放在 `.env`，凭据留在 `.env.local`。指定 `-EnvFile` 时只读取该文件。同步原子替换 `-Config` 同目录下的 root 专用 `0600` 文件 `manager.env`，地址或密钥缺失时不替换。systemd 的 `EnvironmentFile` 要指向该文件。未选择项目网关时，宿主仍采用上游通用 JSON 模型配置；独立 `agent_loop/` 不受影响。

轮换时更新 `.env.local` 后重跑 `sync-env`。同步不启动或重载服务；正在运行的 Manager 需要正常停机再启动，才会读取新凭据。运行期间 systemd 不依赖 Windows 工作区或 VS Code。

`WEALTH_FARM_REPORT_ONLY=1` 由项目宿主在 Runner 执行层只开放 `write_report`，不是用提示词约束。专用配置必须关闭 Worker 网络、发现和监控，不得关联仓库，也不得有排队或执行中的任务；宿主不接入 Worker 启动器。该模式仍会访问模型网关。验收使用空白临时状态和合成目标，不读取或写入正式研究数据，不保留常驻服务。

### 提示缓存与调用诊断

- **固定内容在前，本轮信息在后。** Manager 先发送稳定系统规则和负责人目标，再放轮次 ID、时间、唤醒原因、配置快照与观测；Worker 先放固定交付约定和任务指令，再放独立标题、任务 ID、版本、尝试次数、起点及重试反馈。动态附件清单也放在固定规则之后。不得为了记录时间或编号改写旧消息；Responses 后续轮次保留供应商推理项。修改目标、任务指令、工具或模型后，不能假设旧缓存还命中。
- **区分派发身份与模型输入。** Worker 首条本地请求轨迹中的 `managerTaskId`、`managerRunId` 来自 Manager 启动请求，可与任务表的派发记录回读核对；后者不是 Worker CLI 自己生成的 `runId`。普通请求不带这两个字段，不能仅凭可伪造的文本或请求字段认定授权。将来加入探索候选索引时，应从可信派发记录排除自己启动的运行，不以提示是否含某个前缀为准。
- **缓存数据以网关实报为准。** `agent_loop` 的 `observe` 可按时间、模型和用途统计模型调用；命中率分母是已报告缓存指标的输入 token，覆盖率分母是已知输入 token，同时核对缺用量、缺缓存指标的调用数。`0%` 是有效报告，缺报不补零。VS Code 概览按 Worker 运行汇总，不是调用级统计；部分调用缺报要另看调用轨迹，不能从运行级覆盖率推断整体命中率。前缀回归只证明布局稳定，不证明实际命中或节省金额。
- **Responses 中断先定位，不自动重放。** `model_call.streamDiagnostics` 区分 EOF、仅 `[DONE]`、无效事件、SSE 错误、读取中断和有终止事件但响应解析失败。它记录 HTTP 状态、事件数、末个已解析事件类型，以及长度、格式受限的响应 ID 和白名单请求 ID；不新增原始响应正文或完整头的记录。已有错误摘要及输入轨迹仍按原策略留存，不宜原样公开。没有有效最终响应不能把已输出的片段当成功；诊断不改变 One-stop 已有的请求重试条件。

### 控制与审阅

在 repo 根目录的 PowerShell 7 中运行：

```powershell
& .\manager.ps1 help
$formal = @{
	Config = '/etc/wealth-farm/manager-formal/manager.json'
	Unit = 'wealth-farm-manager-formal.service'
}
& .\manager.ps1 doctor @formal
& .\manager.ps1 status @formal
& .\manager.ps1 report R-20261121-001
```

Windows CLI 默认仍指向历史试点，正式实例按示例显式指定目标。`status` 显示选定的配置和 unit、systemd 状态、Host 是否能应答及待审报告；unit 已安装但绑定不匹配时拒绝混查，未安装时显示 `LoadState=not-found` 并继续读取配置状态。`start` 需要显式非试点配置和绑定的 unit，预检通过后才交给 systemd；unit 已启动不等于 Host 已就绪，应再看 `status`。`stop` 请求正常退出并检查停止状态。上例历史报告仅可查看；正式报告用 VS Code 读取并按版本记审阅，导出副本不回写。旧 CLI `review` 不拦截评审期间更新；若批准代码，只有符合独立审阅及宿主复验门禁才尝试合入独立交付仓库。

[Wealth Farm Reports 扩展](../../短期开发计划-Manager%20VS%20Code审阅扩展.md)不监听网络端口，可离线安装本地 VSIX。Manager 视图由 Windows 宿主通过固定参数调用 WSL 的 `manager owner-review --config FILE`（先看 `manager owner-review --help`）。启动只对与运行入口和正式配置绑定的既有 systemd unit 开放，要求用户确认和同等的宿主预检；不会安装或启用 unit。独立的研究视图在受信任的工作区宿主通过随扩展打包的标准库 Python 桥访问该根的研究归档，不依赖 Manager 或 WSL。[Next.js 雏形](../../短期开发计划-Manager%20Next.js雏形.md)仅使用合成数据，不接真实宿主。现用 CLI、正式 WSL 部署和下一轮 Manager 主线验收不依赖两者。

**审阅设计说明。** 两端共享[纯审阅协议](../../../src/ai_harness/manager/review_contract/protocol.ts)，记录的唯一来源仍是 ManagerStore。`listReports` 搜索最近 200 份报告的标题、正文和决定，按报告 ID 倒序、可分页；并发更新列表时分页不提供快照，写入以详情的 `tag` 为准。`getReport` 将任务和已复核的提交投影为引用，审计缺失时不读取分支当前 HEAD。`saveReview` 在存储更新锁或 SQLite 事务内查验 `tag`，使用配置中的 Owner 记录入口、版本和决定；扩展入口不传交付仓库，也明确不唤醒宿主。保存只记录决定，不等于合入。报告与事件沿用现有存储写入顺序；超时或后续读取失败时先回读报告和审计，不自动重试。浏览器和 Webview 不执行报告中的 HTML 或链接。正式写入或公开服务不在网页雏形范围内。

**运行概览与详情设计说明。** 运行、等待和暂停由 Host socket 当前状态区分；尚未连接 Host 时，匹配配置和部署入口的 systemd unit 提供启动中、停止中、已停止或服务失败状态。队列为存储中的 `queued`，运行数与并发取 Host。缓存概览取最新 100 个任务中近 7 天已结束的运行，单列无用量、有用量但无缓存数据的样本，不把这些样本算作零命中；旧运行时不返回缺失计数时不显示这两项。显式唤醒只针对已运行的非试点 Host，不启动服务；停止、唤醒和审阅保存相互独立，不自动重放。报告分组按 Owner 处理阶段：待审/知会为进行中，已审/已处理/关闭为已完成，不代表已合入。Worker 详情只允许当前报告关联的任务或审计固定的运行，最多返回最近 12 次及选定复核运行，长文本和产物限制长度。工作区文件跳转查看当前文件，不是审阅证据；diff 标记锁定提交，从固定 Git 对象读取每侧不超过 192 KiB 的文本，不读取未锁定分支、二进制、符号链接或已清理历史，不执行 checkout。复核还需核对运行记录的输入提交与交付头一致，并在可信宿主上复跑同一提交。

### 有界探索与恢复约束

- Manager 在负责人已授权的探索范围内，长休眠前考虑能推进既定目标的小实验，暂缓时记录理由。并发份额与待审上限是保护，不是派工额度；仅报告模式不派工。跨工具调用的临时产物放独立工作区，不假设下一次 `run_command` 还能看到上次 `/tmp`。`search_files` 搜目录，单文件使用 `read_file`。
- 保留每个任务自己的会话与工作区；同任务重试可沿用，上层用户会话、备份、通知不与 Worker 存储混用。不新增长期会话库或扩大留存。若以后补运行档案或只读浏览，先提供按合法 UTC 日期和归属过滤的有界索引，再按 ID 查看详情；运行文档读取只用实际允许的清单与严格 UTF-8，拒绝链接越界。不要把当前工作树、运行文档和固定交付证据混作同一来源。
### 自动日历只读归档

**设计说明。** `manager.ps1 calendar-run` 复用公开 `calendar` 在 Windows 临时 SQLite 备份读取日历。状态完全采用该入口的判定，优先逾期、到期、阻塞和延期，不推断交易或重排计划。Windows 用稳定的 32 字节密钥匿名化节点；WSL 只收到匿名键、完整 UTC 期限、状态、快照时间和缺口数。原库、标题、计划内容和密钥不进入 WSL。投影上限 500 项；缺页、超过 45 分钟的快照和数据缺口均不能解释为没有待办。源库只读，备用文件在 Windows；任务被强制终止后须排查遗留的 `temp/calendar-source-*`，不要保留或提交副本。

提醒由可信宿主直接生成，**不启动 Manager Host、Worker、模型或外发通知**，不需要网关凭据；不把快照注入提示或改写 `objectives.md`。匿名节点与状态的组合是稳定投递键；同状态跨刷新只归档一次，状态变化可在额度内再提醒。ManagerStore 在同一 SQLite 事务内验证去重、占用当日额度、写 `for-info` 报告及收据，提交前中断没有半条投递。提交后丢失输出，重新采集若仍得到同一节点同一状态，会回查真实报告并返回同一 ID；不能核实报告则失败而不是重发。没有外部发送步骤和会过期的跨进程租约。将来如接外部发送，应另做当前持有者写回约束及真实送达核验，不沿用本地归档的原子性假设。

**启用前交接。** 不用默认配置或历史试点状态。获准后准备独立、root 专用的 Linux `dataDir` 及配置，设 `manager.calendarReports: true`、`manager.run: false`、`manager.discovery: false`、`network: false`，不配交付仓库和监控。`model` 仍是配置格式必填项，可用无凭据的本地占位值；不执行 `sync-env`。在该专用配置下用 `manager migrate --config FILE` 初始化 SQLite。用 Windows 负责人账号保存稳定的随机十六进制密钥（64 字符）及独立结果文件，限制读取权限，避免结果覆盖输入，也不得定期轮换密钥或重建状态绕过历史去重。执行 `manager.ps1 help` 查看 `calendar-run` 的显式参数；同一配置下用 `manager.ps1 report REPORT_ID -Config FILE` 回读报告。不要把日历报告当作交易或审批请求。

**找回原节点。** 在扩展切到「本地日历知会」后复制 `CAL-…` 和快照时间，传给 Windows 本地 `calendar-resolve`，并显式指定同一 Python、库、用户和密钥文件。它使用公开日历回查、要求投影完整且短号唯一，返回 `plan-show` 定位参数；未找到、可能冲突或不完整时不猜。以 `plan-show` 当前结果核对节点，不把归档的历史状态当成当前状态。反查结果不进入 WSL，不改计划。

建议首版用同一已登录 Windows 账号每日北京时间 09:00 触发一次，计划任务不并发、最长 2 分钟、不补跑多轮，采用已验收的本地解释器和已固定运行时。归档硬上限为每个专用状态库每 UTC 日一份，模型成本为零。结果文件仅含状态和可核验的报告 ID，不能把旧文件当本轮结果，须同时核对任务运行时间和退出码。`no_due_nodes` 是完整日历无候选，`daily_limit` 是当天额度已使用；`read_failed`、`partial_snapshot`、`stale_snapshot`、`archive_unverified` 或没有新结果都需要查看本地输入与报告，不能按“无待办”处理。遇到失败先停任务并核对是否已归档；人工复跑限完整新快照及同一专用状态，不删除收据。回退先禁用计划任务并确认进程已停，再回滚源码，保留状态及密钥。未验收注销、睡眠或重启后的调度；首版不承诺这些场景。

### 离线验收

从根目录运行 `./src/tests/ai_harness/smoke_tests/smoke_manager.ps1 -WithDoctor -WithSystemd`，通过 `sync-runtime` 部署当前源码到临时 WSL 目录。用假凭据和模拟响应检查双鉴权、主轻模型选择与重试，再验证报告回写、沙箱预检、临时 systemd 启停、运行中拒绝更新，以及停机时状态路径在替换范围内仍拒绝更新。不访问真实模型、生产库和交付仓库，也不会读取真实凭据、替换或停止已部署的 Manager。

仅验收审阅传输可用 `./src/tests/ai_harness/smoke_tests/smoke_manager.ps1 -WithOwnerReview`，不启停服务。桌面图标、信任和多根边界的人工步骤见扩展计划。

加入 `-WithCalendar -CalendarPython <项目的 Windows Python>` 可手动验收从临时 Windows 日历到隔离 Manager SQLite、同键去重和本地节点定位。仅额外指定 `-WithCalendarScheduler` 时使用临时 Windows 单次计划任务；不调用网关。真实 CLI 定向测试另外验证进程中断、同键竞争及报告无法核验时拒绝重发。

升级前在 WSL 运行 `node --experimental-strip-types --test src/tests/ai_harness/unit_tests/manager-runtime.test.mts`。把 `WEALTH_FARM_PREVIOUS_AGENT_LOOP` 指向可信的旧 Wealth Farm 版本目录可运行旧库到新版及回退读取的测试。该测试只用临时库、临时 Git 仓和本地 socket，验证审阅无唤醒、回放失效拒绝合入及日历同事务回滚，不替代生产副本的升级验证。

2026-12-02：项目端到端验收（含临时 Windows 计划任务、systemd、审阅、日历和升级预检）通过，旧库夹具双向回读通过。原始 0.2.0 快照的上游测试曾为 220/225。负责人同步两份上游测试修订后，旧修订替换用例等待审阅轮次而非只等待 `idle()`；四项并发用例的夹具仅放行模块解析器对当前白名单源码的 `realpathSync`。本仓更新版在独立 WSL Linux 文件系统以 root 和 Node 24.22.3 复验，类型检查及全量 225/225 通过；上游工作区报告的 231/231 不作为本仓计数。五项测试不再阻塞；运行代码未变，发布来源和正式切换授权仍须单独确认。

已用临时 Windows 保活任务和本地测试模型验证：关闭 VS Code 和相关终端后，同一 Manager 进程仍能被定时器唤醒并完成下一轮。此项是带模型的 Manager Host 验收，不是自动日历归档；不把重开 IDE 后再唤醒的轮次算作通过。

只报告试点使用 `WEALTH_FARM_REPORT_ONLY=1`，将 Manager 工具限为 `write_report`，并限制轮次与服务时长；不需要生产输入、交付仓库或后台派工。历史试点报告不属于首次启用的状态，不要求审阅。首次启用使用停机的独立配置和状态目录，按[上线前交接](../../短期开发计划-Manager第二Owner.md#上线前交接)核对权限及停机条件。
