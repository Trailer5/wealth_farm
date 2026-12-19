# Wealth Farm

Wealth Farm 是个人投资者的投研智囊系统，覆盖 A 股股票、场内 ETF 和场外基金。目标是持续维护对宏观、市场、行业、标的和策略的认识，回答各类投资问题，并结合用户约束给出可验证、可执行、可复盘的分析与规划。当前已具备单标的完整研究能力；愿景与路线见 `docs/long_term/`。

## 启动 Web 投研工作台

在 Linux 项目根目录准备本地工作台和离线研究环境。需要 Python 3.12 和支持 `--python` 的 pip；不包含可选的联网数据源依赖。

```bash
python3 -m venv --without-pip .venv
python3 -m pip --python .venv/bin/python install -r requirements.txt
.venv/bin/python -m uvicorn src.web_api.app:create_app --factory --host 127.0.0.1 --port 8000
```

然后访问 `http://127.0.0.1:8000`。

工作台只读取和维护本地数据，不会因打开页面自动触发远程数据获取。用户选择用于区分普通研究空间，不是安全认证。

## 本地跟踪集合

在项目根目录运行。第一条列出当前集合，第二条对其中启用的 A 股检查本地研究缓存。两条命令均不联网、不写库、不发布。

```bash
.venv/bin/python -m src.daily_data.tracking
.venv/bin/python -m src.daily_data.tracking --check-local --start 2024-12-18 --end 2026-12-18
```

每次读取所有用户的有效自选和非零持仓，与 [config/tracking.json](config/tracking.json) 的 `public_list`（公共自选）、`pinned`（固定标的）合并。两项均为主数据 `asset_id` 字符串数组，不填证券简称或裸代码。可用 `--config` 指定本机文件代替项目配置。请勿将个人列表提交到项目配置。

同一资产只出现一次。输出包含来源类别，可能透露哪些标的有人持有，仅供本机使用。日期只限定检查窗口，不代表历史持仓。停用标的和暂不支持的类型列在 `skipped`。空集合、身份无法解析、没有可检查的 A 股或研究数据有缺口时，查看 `gaps` 和 `next_actions`。需要联网补取时，按下节显式指定代码。

## 新闻、公告与研报

已登记 A 股可以手动采集巨潮公告、东方财富研报元数据和 Google News 中文新闻候选。默认联网预检，只有 `--write` 才保存。用 `--tracked` 替换证券代码可查询当前跟踪集合中的启用 A 股，这会向外部来源发送查询代码或名称。

```bash
.venv/bin/python -m src.daily_data.information 600519 --start 2026-11-01 --end 2026-12-18
.venv/bin/python -m src.daily_data.information 600519 --start 2026-11-01 --end 2026-12-18 --write
.venv/bin/python -m src.daily_data.information 600519 --start 2026-11-01 --end 2026-12-18 --local
.venv/bin/python -m src.daily_data.information 600519 --start 2026-11-01 --end 2026-12-18 --follow-up
.venv/bin/python -m src.daily_data.information --history RECORD_ID
```

重复运行时沿用原起点、延长截止日。每个标的和来源独立从上次连续查询的末日重查。迟发信息或旧稿修订需加 `--replay` 重查指定窗口，保存仍需 `--write`。某个来源失败时查看 `gaps`，已成功的来源不回滚。

`--local` 按发布日期返回当前最新版本，并非历史时点快照。将输出中的 `record_id` 代入 `--history` 查看全部版本。新闻标题命中只作为 `candidate`，不是已核实的公司事件；搜索结果可能截断，空结果也不能证明没有事件。`confirmed` 仅表示公告或研报返回的证券代码与目标一致，不表示内容或观点已验证。

`--follow-up` 离线列出事件核对清单。与 `--local` 不同，它只用截至结束日上海时间当日已采集的版本，先列公告，再列研报和新闻。每条附标题、来源链接、主题和核对动作。分红方案、实施公告和多篇新闻可能涉及同一事项，不能按材料数计算事件数。清单不会自动派发任务。

默认清单和 Manager 只列待核对（`pending`）及需研究（`needs_research`）的材料。已核实（`verified`）或无关（`irrelevant`）后不再列出。用 `--follow-up --status all` 查看全部，也可按单个状态筛选。更新时将示例中的 `RECORD_ID` 和版本号换成清单实际值：

```bash
.venv/bin/python -m src.daily_data.information 600519 --review RECORD_ID --revision 1 --status needs_research --reason '待核对实施公告' --write
.venv/bin/python -m src.daily_data.information 600519 --review RECORD_ID
```

第二条只查看本机处理历史。可将状态改回 `pending` 重新打开。记录依据时不要填写个人信息。新版本需重新核对，旧版本不能覆盖它，处理备注不提供给 Manager。

## 手动更新研究数据

已登记的 A 股和沪深 300 可一起更新。先安装新浪交易日历所需的 AkShare，再预检。`--end` 应是已收盘的交易日，当天需等到上海时间 16:00。按研究需要指定完整窗口，以下为两年示例：

```bash
python3 -m pip --python .venv/bin/python install akshare
.venv/bin/python -m src.data_access.refresh 600519 --start 2024-12-18 --end 2026-12-18 --research --check-local
.venv/bin/python -m src.data_access.refresh 600519 --start 2024-12-18 --end 2026-12-18 --research --incremental
.venv/bin/python -m src.data_access.refresh 600519 --start 2024-12-18 --end 2026-12-18 --research --incremental --write
```

1. `--check-local` 只读本地库，不联网。首次运行或旧库缺少已核验日历时，无法判断逐日缺口，需要先完成一次联网写入。
2. `--incremental` 联网核对新浪交易日历，只补取个股、沪深 300 和复权行情中缺失、无效或过期的区间。省略该选项可全量重取行情。其他研究资料沿用各服务的更新规则。
3. `--write` 才更新正式 SQLite，包括保存核验通过的交易日历。联网预检使用临时库获取研究资料，可能比正式写入下载更多数据。

可用空格分隔多个已登记的 A 股代码。同一代码只处理一次，单个标的失败不阻止其余标的。单标的返回对象，多标的返回数组。查看 `cache` 中的复用天数和下载区间，以及 `gaps` 和 `next_actions`。有缺口时退出码为 1，已成功的更新不回滚。此入口只手动执行，不读取个人持仓、不发布到 `daily_data`，不改变 Manager 的离线权限。

默认核对腾讯日线与新浪交易日。`--total-return` 额外校验新浪复权序列的日期和参考前收盘价。缺日（包括可能的停牌）、日期重复、价格异常或日历不可用时停止，不把缺口当成完整覆盖。

`--research` 包含复权、已实施分红、十年期国债收益率、财务数据、公告和研报元数据。`--start` 只控制行情窗口，其他数据使用研究所需的窗口。

当日收盘后还核对申万一级行业成份，补取行业指数及个股估值。同行限同一一级指数内、申万三级分类码相同的其他股票。分类记录须在截止日已生效且已更新。离线研究只使用对应日期保存的成员集合，不以今日成份回填历史。

申万指数日线缺失时，尝试用同日同指数的申万日度分析收盘值补齐，不插值。`sw_index` 是最新观测日，`sw_continuous_through` 是从请求起点连续覆盖到的日期。两者不一致时，行业比较只算到连续覆盖末日；沪深 300 主基准不受影响。

## 研究结论复盘

```bash
./manager.sh quality
./manager.sh quality --entry 观点条目编号 --as-of 2026-12-19
./manager.sh quality --suite 已有固定题追踪目录
```

先看哪些判断未命中、哪些还不能判定，再用 `--entry` 对照原命题、支持与反对证据、证伪条件、观测值和修订差异。重算改判时先查数据版本，不能直接把变化归因于推理。固定题和 Manager 历史只辅助定位问题，不合成总分。全程只读，不启动服务或调用模型。

## 研究证据回放

在项目根目录运行以下离线验收。使用固定演练材料，不需要模型、业务库或正在运行的 Manager。

```bash
node --test src/tests/ai_harness/smoke_tests/smoke_research_eval.mts
node src/ai_harness/manager/runtime/eval.ts --help
```

内置 7 对判断题，覆盖分红、财报、业绩预告、监管、估值、行业比较和数据缺口。先取题面，再用独立 Workspace 的原始追踪回放。下面的命令不会启动 Worker 或调用模型。

```bash
node src/ai_harness/manager/runtime/eval.ts --list
node src/ai_harness/manager/runtime/eval.ts --question financial-1
node src/ai_harness/manager/runtime/eval.ts --judge financial-1 --trace temp/evals/financial-1.jsonl
node src/ai_harness/manager/runtime/eval.ts --suite temp/evals
```

整套按 `题号.jsonl` 读取，两题都通过才算该组通过。另可用 `--case CASE.json --trace RUN.jsonl` 核验需要调用研究工具的分红题。两种模式的证据和回答格式不同，见[题目格式和判分规则](docs/modules/7-接口/AI%20API与harness模块.md#研究证据回放)。

## 投研判断事后验证

```bash
.venv/bin/python -m src.research_orchestration.cli ledger --verify-on 2026-12-19
```

按上海日期只读核对已入账的客观系统观点，可加 `--subject-id` 筛选。`overall.directional` 是能判定方向的最终样本数，命中率为 `null` 表示还不能计算。`upcoming` 列出未来最终检查点及条数。此命令不下载行情、不运行结算、不读取个人交易。详见[观点验证口径](docs/modules/5-研究产物/观点账本模块.md#系统观点事后验证)。

## Manager 历史复盘

只读查看实际任务、重试、费用与审阅结果。无需启动服务，不调用模型。输出为 JSON。

```bash
./manager.sh history --help
./manager.sh history --since 2026-12-01 --split 2026-12-10 --until 2026-12-19
./manager.sh history --agent workspace --models --details
```

日期按 UTC，含起点、不含终点。按任务和报告的创建时间分组，结果包含后续修订与审阅。没有历史库时返回 `history_missing`，不会自动建库。详见[统计口径](docs/modules/7-接口/AI%20API与harness模块.md#manager-历史复盘)。

### 关联正式投研报告

正式报告属于个人账本。负责人可在本机将一份已入账的 A 股报告关联到一次 Manager 派发。先用 `./manager.sh history --models --details` 找到任务编号和派发号 `runId`，再用实际值替换下方示例参数：

```bash
./manager.sh provenance --user-id USER --report REPORT --task T-0001 --run DISPATCH
./manager.sh provenance --user-id USER --report REPORT --task T-0001 --run DISPATCH --write
./manager.sh provenance --user-id USER --report REPORT
```

第一条只预览。核对原始报告、Worker 输出和研究调用后再执行第二条。第三条复查已保存的来源和最新结算。`REPORT` 是投研报告编号，不是 Manager 审阅报告编号。详见[证据与权限边界](docs/modules/7-接口/AI%20API与harness模块.md#正式报告关联)。

## Linux Manager

在可信 Linux 宿主的项目根目录用 root 运行。需要 Node.js 22.13+、systemd、runc、cgroup v2 和 Python 3。`runc` 默认使用 `/usr/bin/runc`，其他位置用 `sandbox.runcBinary` 指定绝对路径。移除旧的 `bwrapBinary`、`systemdRunBinary`、`systemctlBinary`。正式服务只读取项目 `.env` 和 `.env.local` 中的模型相关字段，后者优先。将 `llm_gateway_base_url` 和 `llm_gateway_api_key` 填在 `.env.local`，不要写入服务文件。运行时不需要 npm 安装。

```bash
./manager.sh init
./manager.sh status
```

`init` 首次从示例创建 `.manager/manager.json`，默认关闭调度。重复执行保留配置，重新生成并校验服务文件。状态和报告在 `.manager/state/`，不进 Git，迁移或清理前单独备份。`./manager.sh doctor` 离线检查路径、模型参数和沙箱，不验证网关连通性。

`init` 从[项目模板](src/ai_harness/manager/defaults/)补齐 `dataDir/manager/` 下缺失的文件，不覆盖已有内容。默认路径如下：

- `.manager/state/manager/objectives.md`：负责人维护的投研目标、授权范围和报告条件。可写明要检验的判断、获准使用的资料和复核触发条件。
- `.manager/state/manager/duties.json`：每轮要检查的事项，默认处理审阅反馈、复核已有判断。保留 `[]` 可清空负责人职责；删除文件后再次初始化会补回模板。独立启用的 `workProgram` 仍会追加其职责。

目标和职责是工作指令，不是权限开关。初始化不会开放联网、私人持仓、日历或交付仓库。缺少复核依据时记录阻塞，不视为风险已排除。

确认项目和 Node 路径后安装服务。此步骤不会启动调度或启用开机自启。移动项目或切换 Node 路径后，需重新初始化并安装。

```bash
install -m 644 .manager/wealth-farm-manager-formal.service /etc/systemd/system/
systemctl daemon-reload
./manager.sh status
```

`./manager.sh start` 启动正式服务并开启调度，可能产生模型费用。`./manager.sh wake` 唤醒已运行的实例，`./manager.sh stop` 关闭调度并停止服务。操作受理后用 `./manager.sh status` 确认状态。

通过 `./manager.sh owner-review` 从标准输入提交单个 JSON 请求，例如 `echo '{"version":1,"op":"listReports","limit":10,"offset":0}' | ./manager.sh owner-review`。`saveReview` 必须带上读到的报告 `tag`，不会自动唤醒或合并。不要用可能触发交付合并的 `manager review` 代替它。

### 本地投研数据

在 `.manager/manager.json` 中将 `manager.localResearch` 设为 `true`，下次启动 Manager 生效。配置示例默认关闭。完整模式的 Manager 和受派的 Workspace Worker 可使用 `read_local_research`，不需要打开网络或挂载数据库。查询结果会进入模型上下文；只在允许模型处理这些公开资料时启用。

`prices` 读取六位股票代码的日线，`financials` 读取截至指定日期已披露的 A 股财务指标，`news` 按标题关键词检索已缓存的 Google News 线索。三者需指定 `start`、`as_of` 和 `limit`，按日期倒序返回。日期是查询范围，不是数据新鲜度保证。多来源可能覆盖同一交易日，不能按行数推断交易日数。缓存未命中不等于没有事件。

`events` 读取与 `--follow-up` 相同的单标的核对清单，按来源优先级排序后应用 `limit`，不读取个人跟踪集合。例如：

```json
{"kind":"events","symbol":"600519","start":"2026-11-01","as_of":"2026-12-18","limit":10}
```

这四种查询使用 `/usr/bin/python3`。`route` 和 `run-recipe` 使用上面的 `.venv`，不要求启动工作台。两者只接收 `symbol` 和 `as_of`。先用 `route` 规划匿名评价路径，再用 `run-recipe` 执行单标的基础收集。使用默认资产分类，不核实行业和成长分类，不读取持仓。

Manager 通过 `unshare --net` 隔离配方执行，无法创建网络命名空间时不执行。只读提取公开行情与复权参考价、沪深 300 基准、已公告且已除息的分红、可见国债收益率、已披露财务、公告及研报元数据，在 `temp/` 临时库运行并清理。历史日期复用原始覆盖区间，不要求 24 小时内重新检查；当日仍使用正常时效规则。查看 `latest_cached_dates` 和 `stock_coverage_at_cutoff`，不要把覆盖检查时间当成最新交易日。

逐项检查 `recipe.step_outcomes`，不能只看 `executed`。基础步骤返回 `artifacts.baseline_status` 和 `baseline_markdown`；`partial` 要说明缺口，`blocked` 不得当成完成。临时基础包不保留图表或可续接的研究会话，不能替代正式探索、反证与最终报告。

### 本机控制台

完成 `./manager.sh init` 后，首次使用在项目根目录运行：

```bash
npm --prefix src/web_ui/manager_next ci
./manager.sh web-build
./manager.sh web
```

在 VS Code 内置浏览器打开 <http://127.0.0.1:3107/> 即可进入审阅收件箱，无需登录。能连接该端口的本机进程也能调用管理接口。仅在可信机器间使用私有端口转发，不要公开端口。

控制台只监听本机，默认端口可用 `WEALTH_FARM_CONSOLE_PORT` 修改。日常启动只需 `./manager.sh web`，前端改动后重新运行 `./manager.sh web-build`。按 Ctrl+C 退出控制台不影响 Manager 调度。

控制台直接读写正式报告。预览不写入，提交审阅不会自动唤醒或合并。Manager 停止时仍可审阅；只有正式 systemd 服务已安装且绑定校验通过，才能按当前状态启动、停止或唤醒。

## 运行单元测试

```powershell
python src/tests/run_all_unit_tests.py
```

## daily_data 手动日线工具

现有日线 writer 和 runner 是按需共享历史工具，不是当前自动信息任务。示例配置包含 `518880 黄金ETF`，可以手动运行：

```powershell
python -m src.daily_data.runner --daily-data-root data/daily_data
```

当前 GitHub Actions 只允许手动触发，不配置 schedule。自动任务必须先完成所有用户与公共关注标的聚合、信息型数据源、标的关联、质量门禁和手动验证。