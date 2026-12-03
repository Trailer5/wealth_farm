# Manager 接入与状态

Manager 是独立运行的任务调度器。它读取目标和现场状态、安排 worker、收集结果并提交报告。只需要 HTTP 查询或审阅时，可以只挂 `createAgentBackend({ manager: { store }, ... })` 的管理接口；创建后端不会启动调度器。

## 装配自己的宿主

1. 用 [`ManagerStore`](store.ts) 打开 `agent_loop/` 之外的状态目录。运行中的 Manager 和 Web 管理接口应指向同一目录。由项目负责人在该目录的 `objectives.md` 写明目标和授权范围。
2. 给 [`ManagerHost`](host.ts) 注入 `store`、设置源 `settings`、`WorkerLauncher` 和每轮的 `cycle`。宿主负责调用 `start/stop` 和进程监管；参考 [独立宿主的 Manager 实现](../../node/manager.ts)。
3. [`WorkerLauncher`](worker.ts) 决定支持哪些 worker 以及怎么启动。复用 `ProcessWorkerLauncher` 时，由宿主把任务和附件转换为经过授权的 runner 请求；worker 仍通过普通运行协议返回事件、产物和结果。发现源、监控和通知按项目需要注入，不是启动的前置条件。
4. 管理路由先检查管理员或项目负责人权限。读取 `overview/report/task` 与更新 `review/control` 都走 [管理接口](http.ts)；启停还需要宿主实现运行开关。审阅提交携带读取时的报告版本标记，冲突时重新读取，不覆盖他人修改。接入 Git 交付时，审阅可能触发本地合并，授权应包含这项操作。

## 维护与恢复

- 运行记录从任务或报告关联回 worker run ID，再查产物和 trace。不要把调度循环和单个 worker 的结果当成同一条运行记录。
- 文件模式和 SQLite 模式都通过 `ManagerStore` 读写。`manager.sqlite` 启用后是任务和报告的当前存储；迁移保留的旧文件不是更新入口。产物仍可能在目录中，备份不能只取数据库一个文件。
- 备份或迁移前停止所有写入方；需要在线备份时用 SQLite 备份接口并保留引用的产物。恢复到单独目录，检查任务、报告、审阅和产物后再切换。迁移与覆盖升级是两件事，不要为了替换代码而重建状态。

CLI 命令、服务运维和迁移步骤见 [Node Manager](../../node/README.md#manager) 与 [SQLite 存储](../../node/README.md#sqlite-storage)。离线调度和报告回归见 [`manager.test.ts`](../../tests/manager.test.ts)。