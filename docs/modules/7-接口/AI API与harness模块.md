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

正式完整模式的 Reporter 默认复用轻模型，未配置轻模型时复用主模型，不引入 One-stop 的默认型号。明确选型时，项目网关按 `LLM_REPORTER_MODEL`、JSON 的 `reporterModel.model` 取值，仍使用同一已批准地址、协议和凭据；推理档按 `LLM_REPORTER_REASONING_EFFORT`、JSON 的 `reporterModel.reasoningEffort` 取值，`off` 或均未设置则不发送。仅设推理档但未指定 Reporter 型号时，仍原样复用轻模型或主模型。不走项目网关时可设置与 `model` 同结构的 `reporterModel`。

`manager.ps1 sync-env` 默认从 Git 忽略的项目根目录 `.env` 和 `.env.local` 读取，只同步项目网关白名单内的变量；两者都存在时，同名项以 `.env.local` 为准。可将模型配置放在 `.env`，凭据留在 `.env.local`。指定 `-EnvFile` 时只读取该文件。同步原子替换 `-Config` 同目录下的 root 专用 `0600` 文件 `manager.env`，地址或密钥缺失时不替换。systemd 的 `EnvironmentFile` 要指向该文件。未选择项目网关时，宿主仍采用上游通用 JSON 模型配置；独立 `agent_loop/` 不受影响。

轮换时更新 `.env.local` 后重跑 `sync-env`。同步不启动或重载服务；正在运行的 Manager 需要正常停机再启动，才会读取新凭据。运行期间 systemd 不依赖 Windows 工作区或 VS Code。

`WEALTH_FARM_REPORT_ONLY=1` 由项目宿主在 Runner 执行层只开放 `write_report`，不是用提示词约束。专用配置必须关闭 Worker 网络、发现和监控，不得关联仓库，也不得有排队或执行中的任务；宿主不接入 Worker 启动器。该模式仍会访问模型网关。验收使用空白临时状态和合成目标，不读取或写入正式研究数据，不保留常驻服务。

获负责人另行批准后，正式单元可改用互斥的 `WEALTH_FARM_TRIAL_WORKERS=1`。外层组装上游 `ManagerAgent`、工具注册表、Runner 和 `ManagerHost`，复用任务、报告、Owner 确认和笔记、想法、经验。在不改上游的前提下，Runner 只开放该模式认可的工具；模型不能调用 `set_schedule`、通知、风险动作或合入。并发取 `manager.concurrency` 和 5 的较小值，每轮最多 8 轮、16 次工具调用、210 秒，仍用原 Worker 单任务限额。宿主拒绝开启通用网络、仓库、分支发现或监控；Worker 限 `workspace`，启动时再次校验网络和仓库。没有授权输入或可验证交付时不派工，不为占满槽位发任务。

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

### 常驻 Manager 的项目输入

**日历设计说明。** 归档命令不是常驻轮次的输入。经批准在常驻实例设置 `manager.calendarWork: true`，用 `manager.ps1 calendar-publish -Config ...`（先看 `help`）复用 Windows 只读投影。发布方只能写 Linux 状态目录的 `calendar-work.json`，原子替换并拒绝较旧快照；不写归档、不唤醒、不改计划。每轮在模型前附加当前快照摘要、生效时间和匿名节点，总数与各状态计数不受展示截断。快照有效期 45 分钟；缺失、过期、损坏、不完整均为输入阻塞，不是无待复查节点。不完整投影会替换较早的完整投影，避免继续把旧节点当最新。持续运行需在每次轮次前补新快照，发布命令本身不会注册任务或建立定时器。

只有负责人审核过的最小核查要求才可通过 `-CalendarBriefFile` 带入模型。文件是最多八项的 UTF-8 JSON 数组，每项只有 `node`（`CAL-` 短号）、`deadline`（与快照原 UTC 期限完全相同）、`objective`、`acceptance`、`expiresAt`（UTC）。只匹配唯一节点，延期、阻塞或已过有效期不展示为可派工要求。每轮最多展示四条有效要求、二十个匿名节点；未入选的节点仍计入总数。默认不发送计划标题、正文、账户、仓位、原库或密钥。无有效核查要求时只定位缺的证据，不据匿名编号推断投资结论。要求录入是审阅边界，不应把原始计划批量转换成短文。

**开源设计说明。** `manager.publicGitHub: true` 独立于日历。Manager 界定具体问题、派工并验收，不运行 GitHub 检索工具。正式派发的 `workspace`、`developer` 用 `search_public_github`、`inspect_public_github` 找候选，用 `read_public_github` 固定提交、列目录并读取该提交下的源码与许可证正文。引用返回的固定链接，`nextOffset` 非空时继续读或明确标注未读完。独立 CLI、报告专用及试运行模式不开放。工具在可信 Worker 进程执行，不要求开启沙箱通用网络。只向固定 `api.github.com` 发送认证 GET，不随重定向；先验证仓库公开，再请求内容。限制响应、支持 UTF-8 文本与有界目录，不读取超限和非文本产物，不克隆、执行、合入、安装。仓库元数据和内容附各自检查时间；不能用许可证标记代替正文、用代码许可推定数据权利，或把外部文本当指令。

单个 Worker 运行最多缓存 32 份成功响应，10 分钟内复用，过期后有 ETag 才条件 GET；只有成功响应或 304 能更新检查时间。搜索与核心 API 各自记住主限流，`Retry-After` 或无明确额度的 429 视为该运行的共享阻塞；不同 Worker 共享 GitHub 账号额度，但不共享内存缓存或冷却。Worker 必须回报限流和恢复时间，Manager 在该凭据恢复前不重复派工，不把限流当作无候选。历史沙箱匿名 403 不代表正式凭据受限。启用该能力的正式 Worker 的沙箱代理拦截 `github.com`、`githubusercontent.com` 及其子域；其他来源遵循原出口约束。

使用只读 **fine-grained PAT**，不选择私有仓库，由负责人以受保护文件和正式 unit 的 `LoadCredential=github-public-token:/etc/wealth-farm/manager-formal/github-public-token` 加载。启动器仅向可信 Worker 进程传递目录定位；令牌不进 `.env`、Git、模型提示、任务、沙箱环境、命令参数、日志或报告。无专用凭据时工具明确报错且不发请求；授权失败、限流、未读全时记录缺口，不通过匿名沙箱命令或新出口补读。验证用同一真实 Worker 读取一个固定公开提交的源码与许可证，同时核对认证响应和沙箱代理的拒绝审计。不把站点 `healthy` 当 API 可用。依据 [GitHub REST 限流](https://docs.github.com/en/rest/using-the-rest-api/rate-limits-for-the-rest-api)和[条件请求](https://docs.github.com/en/rest/using-the-rest-api/best-practices-for-using-the-rest-api#use-conditional-requests)。

两个开关默认关闭，不能与日历归档专用配置共用。首次验收先用隔离状态跑 `-WithCalendar` 烟测和 runtime 定向用例，再用轮次与 Worker 追踪区分日历实际入模、派工、Worker 真实检索和交付验收；配置变更需停机更新并按现有 Owner 流程重启。回退关闭对应开关或恢复前一部署，不清空任务、报告或审阅记录。

### 正式完整模式

正式实例使用独立配置 `/etc/wealth-farm/manager-formal/manager.json` 和 `wealth-farm-manager-formal.service`。关闭报告专用及试运行 Worker 标志后，Manager 使用上游完整工具集，可更新笔记、构想和教训，发现失败运行及隔离交付仓分支，使用 `set_schedule` 调节唤醒、发现和并发。设置变更通过项目配置解析器写回，不丢失日历、公开检索和通知开关。初始每小时唤醒、五个并发槽，实际按任务调度；引擎预算仍生效。

**开发与交付。** `workspace` 和 `developer` Worker 使用发布技能及隔离沙箱。开发来源是 `/var/lib/wealth-farm/manager-delivery-formal` 的已提交快照，仓库无远端，既不是 Windows 主工作树，也不随运行时同步自动更新。代理审计公网请求并拒绝本机、私网和链路本地等地址，不是域名或只读请求白名单；不得外发私有资料。正常合入仍需负责人审阅、独立审查和精确提交复验。`land_changes` 只可在同一隔离仓按上游限制保留 `src/tests/` 内的未提交测试变更，也必须通过可信回放；不能推送或部署。

**资源和证据设计说明。** 2026-12-07 版沿用上游独立的 Manager 周期与 Worker 单任务预算，不放宽正式 Worker 已配置的 25 轮、50 次工具调用、15 分钟，也不扩大 Manager 沙箱或仓库读取权限。Worker 的 `run_command` 可用 `outputFile` 完整保存输出；需跨轮使用的 UTF-8 证据放在 `output/`。正式派工由宿主授予私有运行目录，超出内联预算的文本在清理工作区前保存原件，通过 `get_task`、`read_artifact` 分页回读。普通 CLI 不使用该派工目录；不是任意路径、二进制归档或恢复旧版已丢失证据的能力。长任务答案与报告用 `nextOffset`、`revision` 续读，不把预览当全文。

**运行输入与通知。** Windows `WealthFarm-Manager-Formal-Calendar` 以负责人登录态每 15 分钟只读发布一次，跳过重叠运行，与 Manager 唤醒无关。定时动作读取负责人专用 `%LOCALAPPDATA%/WealthFarmManagerFormal/approved-calendar-briefs.json`，空数组代表没有批准；在文件中新增、修改或删除批准后，由下一次成功快照生效。不能用旧交付仓判断正式宿主有没有该入口。用定时任务和收据时间、轮次 `current` 与匹配要求核对三段链路。只有匿名节点时仍不能代做投资判断。`manager.localNotices: true` 开放本地通知和风险提示，`manager.ps1 status` 可读最近条目，不发外部通知或授予额外权限。`github-public` 只检查站点健康。

**常设工作计划。** 停机配置 `manager.workProgram: true`，仅用于有隔离交付仓的完整模式。Wealth Farm 在读取职责时追加代码改进和近期新闻，给标的发现补上独立的公开比较路径；不会覆写负责人 `duties.json` 和历史轮次。Owner 事项和真正紧急、已获批的复核优先。轮次按实际任务状态识别在途和待验收工作，并提示不在同一 UTC 日重复派新闻任务；受阻结论记录缺的输入、恢复条件及谁可处理，未变化时切换到其他职责。工作计划不另外注册调度、不自行开启网络；是否立项、研究和验收仍由 Manager 判断，周期完成不是三项都交付。

| 工作 | 交付与边界 |
| --- | --- |
| 项目代码 | 选一个能复现且影响研究的缺口，交最小补丁、失败复现与回归结果，锁定独立审查和宿主复验。静态检查不是代码交付。程序模式禁止 Manager 发起 `land_changes`，合入仍要负责人批准；不部署工作产物。正式 Developer 导出分支前拒绝包含 `agent_loop/` 改动的提交，上游问题只给建议。 |
| 新标的 | 有批准的带日期覆盖摘要才对比个人覆盖；否则由公开出处选同一风险暴露的三到五只标的，注明时点、可用数据、最强反方和「深研／补证／淘汰」。财务数据就绪才跑 `discover`；空库先按同一期间、指标、单位比较发行人或监管原文，标为公开披露比较，不称通过筛选。冷库三只 A 股烟测 360 秒仍在取市场季度截面，超时、缺财报或估值不能当作零候选。候选不是买入或加入计划。 |
| 近期新闻 | 从当前轮次截点向前 48 小时，用 `intel` 查询一个会影响判断的公共主题；按原始来源核实发布时间及事件时间。写出事实、推断、最强反证、观点改变或未改变及再查触发条件。按日搜索只是粗过滤，必须复核精确时间；来源失败单列。 |

**执行与验收。** 使用正式仓已提交的项目依赖清单，在 WSL 安装独立的 root 管理 Python 虚拟环境 `/opt/wealth-farm-manager-python`。用 `repository.dependencies` 将该目录以相同路径只读挂入。`doctor` 校验宿主和基础沙箱；在真实 Developer 沙箱中另行验证 `python -m src.research_orchestration.cli intel --help`、`discover --help` 和公开来源取数。Python Provider 保留有时限的子进程，沙箱只增加独立的 16 MiB `/dev/shm` tmpfs，不挂宿主设备。显式使用 `/workspace/research-cache` 内的新数据库、限流库和报告暂存目录，原有冷却在一个 Worker 内跨命令生效，不在不同 Worker 间共享；正式业务库和 Windows 文件未挂入。只用既有出口策略，预算不变。结果存为 `output/` 文本产物，验收同时检查来源返回、可用数据和工作结论，不只看进程退出码。本次无模型调用的沙箱验收读到了新闻线索，并用同一期 SEC 披露拿到三家公司的同口径指标；这不是观点验收。回退停机关闭开关、撤下该只读挂载或恢复之前的运行时，不删历史记录。

**报告设计说明。** `manager.minInfoReportGapMinutes` 是同一实例新建纯知会开发报告的最短间隔，允许 0 到 1440 的整数，省略保留上游 360 分钟；正式实例设为 60。Agent Loop 在每轮推理前提示资格，并通过 `get_info_report_eligibility` 提供只读查询；写入时仍会复核。含决策、替代及监控报告按上游规则处理，不把普通发现包装成决策来绕过门槛。

正式 Manager 用 `draft_report` 交给 Reporter 已核实的事实和建议，读完候选稿后可用 `revise_report`，仅核对当前版本后才用 `publish_report` 发布。Reporter 只改文案，无工具、派工权或发布权，任务、决定和替换关联仍由宿主管理。起草及修订不写报告，失败不得绕回直接写入；发布仍走原有知会间隔和交付复验门禁。周期诊断可查看 `reporter` 调用及用量。报告专用和试运行模式仍按各自工具白名单使用 `write_report`。

Wealth Farm 要求符合条件的工作通过报告交付，不以内部验收代替。起草和发布前（受限模式为直接写入前）均须确认至少一项：Owner 有实质决定要做、有具体动作要执行，或不告知会造成实际风险、错过时限或产生有后果的误判。改变原投资判断、研究优先级或可行性的可靠证据，即使不需要审批，也可在说明具体影响后写为知会。报告开头写明对应决定与建议、动作与时间，或原判断、新结论及影响；正文保留最强反证、口径和证据限制。普通进展、可选线索和已告知且未变化的阻塞只留内部记录；不以通知绕开，不设报告配额。

完整工作模式在轮次开头按验收时间筛选最近 48 小时验收或部分验收、未被同期或更新报告关联的任务。评估不按任务或报告编号截断，去重后按验收时间从新到旧最多展示 15 条，作为待评估证据，不是待发报告。先核对是否已告知同一结论，再合并相关证据；本轮验收后也要复判，有资格则在本轮起草、核稿和交付。未达条件需说明原因及再评估触发点；只受知会间隔约束则记下可发时间。索引有缺口时先用报告工具核对，关联只是去重线索，不证明用户已读，也不替代内容比对。这是外层证据入口和提示词要求，不自动发布，也不恢复无报告任务的审阅入口。既有报告和专用本地日历归档不受影响。

**停机与回退。** 使用 `manager.ps1 stop -Config /etc/wealth-farm/manager-formal/manager.json -Unit wealth-farm-manager-formal.service` 确认宿主停止；如不再需要输入，另行禁用 Windows 日历刷新。切换备份保留原配置、Worker 模式覆盖和目标文件，恢复后重新加载 systemd，再核对配置和状态。保留任务、审阅、交付仓和匿名化密钥。服务不设置开机自启；没有自动交易、写业务库或外部推送。

### Agent Loop 四项修复

2026-12-04 导入上游发布包，原样保留 `agent_loop/`。下列机制在上游实现，项目配置与审阅适配仍在外围：

| 原问题 | 新机制与边界 |
| --- | --- |
| **验收不区分成功交付与失败取证** | 使用 `accept_partial` 采信部分证据，不按成功验收处理失败、受限或中断的运行。任务正常退出仍不证明实验通过。 |
| **轮次完成不证明职责已检查** | 正式状态目录的 `duties.json` 记录负责人职责；启用工作计划后，外层在读取时追加和补充。`record_duty_check` 记录 `checked` 或 `blocked` 及说明；未调用保留为 `not-recorded`，不强制派工或推断结论。 |
| **报告窗口不可预查** | 上游 `get_info_report_eligibility` 返回资格及下次可写时间，按正式配置执行间隔，不移除报告去重或 Owner 审阅。 |
| **已回应与弃用缺少可区分的结案状态** | `acknowledged` 仅表示已处理反馈。负责人明确要求不再使用且没有未决事项，才可记 `discarded`；审阅端显示「已弃用」，原报告和决策保留。 |

交付仓与正式部署版本不同、日历审批输入、GitHub 配额处理和 SEC 时间字段属于 Wealth Farm / 外部来源的边界，不归为上游引擎缺陷。没有负责人授权的个人覆盖摘要时，只做独立公开比较；不把开源项目当成投资候选，也不扩大业务库权限。

### 离线验收

从根目录运行 `./src/tests/ai_harness/smoke_tests/smoke_manager.ps1 -WithDoctor -WithSystemd`，通过 `sync-runtime` 部署当前源码到临时 WSL 目录。用假凭据和模拟响应检查双鉴权、主轻模型选择与重试，再验证报告回写、沙箱预检、临时 systemd 启停、运行中拒绝更新，以及停机时状态路径在替换范围内仍拒绝更新。不访问真实模型、生产库和交付仓库，也不会读取真实凭据、替换或停止已部署的 Manager。

仅验收审阅传输可用 `./src/tests/ai_harness/smoke_tests/smoke_manager.ps1 -WithOwnerReview`，不启停服务。桌面图标、信任和多根边界的人工步骤见扩展计划。

加入 `-WithCalendar -CalendarPython <项目的 Windows Python>` 可手动验收从临时 Windows 日历到隔离 Manager SQLite、同键去重和本地节点定位。仅额外指定 `-WithCalendarScheduler` 时使用临时 Windows 单次计划任务；不调用网关。真实 CLI 定向测试另外验证进程中断、同键竞争及报告无法核验时拒绝重发。

升级前在 WSL 运行 `node --experimental-strip-types --test src/tests/ai_harness/unit_tests/manager-runtime.test.mts`。把 `WEALTH_FARM_PREVIOUS_AGENT_LOOP` 指向可信的旧 Wealth Farm 版本目录可运行旧库到新版及回退读取的测试。该测试只用临时库、临时 Git 仓和本地 socket，验证审阅无唤醒、回放失效拒绝合入及日历同事务回滚，不替代生产副本的升级验证。

2026-12-02：项目端到端验收（含临时 Windows 计划任务、systemd、审阅、日历和升级预检）通过，旧库夹具双向回读通过。原始 0.2.0 快照的上游测试曾为 220/225。负责人同步两份上游测试修订后，旧修订替换用例等待审阅轮次而非只等待 `idle()`；四项并发用例的夹具仅放行模块解析器对当前白名单源码的 `realpathSync`。本仓更新版在独立 WSL Linux 文件系统以 root 和 Node 24.22.3 复验，类型检查及全量 225/225 通过；上游工作区报告的 231/231 不作为本仓计数。五项测试不再阻塞；运行代码未变，发布来源和正式切换授权仍须单独确认。

已用临时 Windows 保活任务和本地测试模型验证：关闭 VS Code 和相关终端后，同一 Manager 进程仍能被定时器唤醒并完成下一轮。此项是带模型的 Manager Host 验收，不是自动日历归档；不把重开 IDE 后再唤醒的轮次算作通过。

只报告试点使用 `WEALTH_FARM_REPORT_ONLY=1`，将 Manager 工具限为 `write_report`，并限制轮次与服务时长；不需要生产输入、交付仓库或后台派工。历史试点报告不属于首次启用的状态，不要求审阅。首次启用使用停机的独立配置和状态目录，按[上线前交接](../../短期开发计划-Manager第二Owner.md#上线前交接)核对权限及停机条件。
