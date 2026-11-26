# 短期开发计划：Polymarket 预测市场只读渠道

状态：计划（2026-11-23 起草，未开始开发）。

## 目标

给 Agent 一个可引用的“公开信息下的市场概率”来源：检索 Polymarket 上与研究问题相关的市场，读取当前概率与历史曲线，把它作为事件观点的基础比率、观察点的变化信号和事后校准的对照。

起因：黄仁勋复任 CEO 前，Polymarket 上的概率约 11%（11-21），复职前升到 17% 以上，与我们“12 个月内 10–20%”的先验一致。研究缺的不是先验，而是对政治事件的持续观察与修正机制；预测市场的概率变化正好提供这种连续信号。

## 输入与依赖

1. **网络通路（阻塞项，需用户决定）：** 2026-11-23 在本机实测，`gamma-api.polymarket.com`、`clob.polymarket.com`、`polymarket.com` 的 443 端口均连接超时（直连和 curl_cffi 都一样）；Kalshi、Manifold 的 API 也不通。开发前必须有一条可用通路，任选其一：
   - 用户提供的 HTTPS 代理（地址写在本机未提交的环境变量或 `.env.local`，不进仓库）；
   - 用户在可访问的机器上运行的中转服务（只转发 GET 请求）。
2. 官方接口（只读、无需认证；具体参数以实现时的官方文档为准，本次 docs.polymarket.com 返回 403 未能核对）：
   - Gamma API：市场与事件的检索与元数据（问题、选项、结束时间、判定规则、成交额、流动性、slug）。
   - CLOB API：选项代币的价格历史（`prices-history`，按时间间隔与精度取点）与当前中间价。
   - 官方 `py-clob-client` 已于 2026-05 归档、改为统一 SDK；本计划只用 HTTP 只读接口，不引入 SDK 依赖。
3. 现有基础：`src/data_src/throttle.py`（跨进程节流与冷却）、`src/event_intel/`（情报条目、可观测量与观测记录）、`routine` 的 events 步骤、`record-view` 的 `base_rate_ref` 字段、`debate --action scorecard`。

## 设计

### 1. 数据获取（D1，第 1 层）

- 新增 `src/data_src/polymarket/provider.py`：`search_markets(query)`、`get_market(slug 或 id)`、`price_history(token_id, start, end, interval)`、`current_price(token_id)`。
- 请求经 `throttle.py`，新增来源族 `polymarket`；HTTP 429、403 进入冷却。
- 代理按来源配置：新增通用的“按来源族读取代理地址”的入口（环境变量，如 `WEALTH_FARM_PROXY_POLYMARKET`），没有配置时直连；连接失败返回结构化错误 `source_unreachable`，并在 `gaps` 里提示“需要配置代理”。不把代理地址写进代码、日志或报告。
- 价格统一成 0–1 的概率；保留成交额、流动性、价差，作为可信度依据。

### 2. 存储与情报（W3，第 2 层）

- `event_intel` 新增表：`prediction_markets`（市场元数据，含判定规则原文与链接）与 `prediction_market_prices`（市场、选项、时点、概率、成交额；只追加）。
- CLI：`intel --source polymarket --query <词>` 返回候选市场（问题、选项与当前概率、结束时间、成交额、流动性、判定规则摘要、链接）；`intel --market <slug> [--history --since <日期>]` 返回价格历史。
- 可观测量关联：`define-observable` 增加可选字段 `market_refs`（`polymarket:<slug>:<选项>`）。关联只表示“这个市场与观测量问的是近似的事”，Agent 必须在 `note` 里写明两者判定规则的差异，代码不做自动等价。
- 低信息市场标注：成交额或流动性低于阈值、或判定规则含糊的市场，在输出里标为 `low_information`，回答时不得作为主要依据。

### 3. 观察与校准（O 层接入）

- `routine --mode maintain` 的 events 步骤：对已关联市场的观测量拉取最新概率，记录快照；一周内变动超过 10 个百分点、或越过 Agent 设定的阈值时，列入 `next_actions`（例如“黄仁勋回归概率 11% → 17%，按观察点重算后验”）。
- 观点入账：`record-view` 引用 `polymarket:<slug>@<日期>` 作为 `base_rate_ref`，并保存当时的市场概率。
- 校准：事件判定后，`scorecard` 增加“我们的概率 vs 入账时市场概率”的 Brier 分数对比；样本少时只列出，不下结论。

### 4. 指引

- `playbooks/global_events.md` A 节加一步：事件类判断先查预测市场概率并写进基础比率；与市场相差 20 个百分点以上时，必须写明差异的依据。
- `playbooks/debate.md`：政治事件类观点的证伪条件可以写成市场概率阈值，但结算仍以事件本身的可观测量为准。
- 口径与局限写进 `docs/modules/2-世界状态/事件情报与观测模块.md` 的“设计说明”：市场概率不是事件结果，只作为对照；美国政治类市场参与者偏美国视角；流动性差的市场容易被操纵。

## 实施步骤

1. 网络通路：与用户确认代理或中转方式，在本机验证可访问（只读 GET）。
2. 数据获取：provider、按来源代理配置、节流与错误结构；离线 fixture 单测。
3. 存储与 CLI：两张表、`intel --source polymarket` 与 `--market`；单测覆盖解析、追加与查询。
4. 可观测量关联与 routine 快照：`market_refs`、变动提醒；单测注入假 provider。
5. 观点与校准：`base_rate_ref` 引用格式、scorecard 对比；单测用已判定的样例事件。
6. 指引与模块文档。
7. 回放验收：用黄仁勋事件回放——检索“Jensen Huang return as Nvidia CEO”类市场，取 11-13 至 11-23 的历史，确认 routine 会在 11-21 至 11-23 之间提示概率跳升；与 `obs:huang-nvidia-role` 的判定一致。

## 验收标准

1. 默认单元测试不联网，全部通过；新增测试只保护解析、追加记录、关联与提醒规则、错误结构等独立语义。
2. 按需 smoke（需要代理）：检索、单个市场元数据、价格历史三项都能拿到；不可达时返回 `source_unreachable` 而不是抛异常。
3. 新对话的 Agent 只看指引与 `--help`，能完成“查某政治事件的市场概率并写进基础比率”的全流程。

## 不处理

- 下单、钱包、认证与任何交易功能。
- Kalshi、Manifold 等其他预测市场（接口相同，后续单独一个切片）。
- 用市场概率自动生成或修改观点；市场概率进入结算。
- 绕过地区访问限制的任何做法：只使用用户自行提供、合法合规的网络通路。

## 服务的问题与系统模块

- 代表性问题：Q7（检验宏观与市场观点）的基础比率；全球事件与观点辩论流程中的政治与政策事件（如黄仁勋回归、数据中心立法）。
- 系统模块：D1 数据获取（第 1 层）、W3 事件知识（第 2 层）；routine 属于编排层的接入。不新增依赖偏离。
- 结算方式：市场概率本身不结算；观点仍按可观测量结算，市场概率只用于入账时的基础比率和事后的 Brier 对照。

## Tracking

- [ ] 0. 网络通路：等用户提供代理或中转方式
- [ ] 1. 数据获取与按来源代理配置
- [ ] 2. 存储与 CLI
- [ ] 3. 可观测量关联与 routine 快照提醒
- [ ] 4. 基础比率引用与 scorecard 对照
- [ ] 5. 指引与模块文档
- [ ] 6. 黄仁勋事件回放验收
