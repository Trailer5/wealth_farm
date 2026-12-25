# 验收与回归

## 独立副本验收

在没有宿主源码和父目录 `node_modules` 的临时目录中放一份完整的 `agent_loop/`，不要带入原安装的 `node_modules`、真实配置或状态。进入副本的 `agent_loop/`，用 Node.js 22.13+（Web 会话用例需要 `node:sqlite`）和 Git 执行：

```sh
node --test --experimental-strip-types --disable-warning=ExperimentalWarning \
  tests/boundary.test.ts tests/host.test.ts tests/node-host.test.ts tests/node-manager.test.ts
```

这些用例不需要 npm 依赖、模型凭据或远端模型。Web 用例用随机端口启动本机预览并检查运行、会话和审阅。CLI 用例使用临时 Git 仓库，真实沙箱用例使用本地 HTTP 假模型。若平台缺少 Linux root 或 runc，相关集成用例会跳过；不要把跳过当成沙箱已验收。

验证覆盖升级时，用旧运行时在外部配置与状态目录生成测试会话和任务，再只替换 `agent_loop/`。用同一适配器和配置验证历史、输入、任务、报告与产物；布局预检通过不能代替这一步。

[目录发布命令](../README.md#生成发布包)在出包前自动跑上述独立用例，并从上一版提交运行同一 [升级夹具](upgrade-fixture.ts)，验证 SQLite 会话续跑、任务和报告续读、评审写入及旧版本冲突。不使用真实状态或模型。发布时另核对实际部署使用的外部配置和平台，尤其不要把被跳过的集成测试当成已验收。

## 选择回归范围

| 改动 | 从这些测试开始 |
| --- | --- |
| 公开边界、Web 路由、数据权限与运行协议 | [`boundary.test.ts`](boundary.test.ts)、[`host.test.ts`](host.test.ts) |
| CLI 配置、会话续跑、取消与 Git 交付 | [`node-host.test.ts`](node-host.test.ts)、[`node-manager.test.ts`](node-manager.test.ts) |
| Agent 循环、模型适配与上下文 | [`loop.test.ts`](loop.test.ts)、[`openai-responses.test.ts`](openai-responses.test.ts)、[`openai-compatible.test.ts`](openai-compatible.test.ts)、[`context-summary.test.ts`](context-summary.test.ts) |
| Manager 调度与存储 | [`manager.test.ts`](manager.test.ts)、[`managerArtifactStorage.test.ts`](managerArtifactStorage.test.ts)、[`managerScheduleConcurrency.test.ts`](managerScheduleConcurrency.test.ts) |
| 技能与沙箱 | [`skills.test.ts`](skills.test.ts)、[`oci-light.test.ts`](oci-light.test.ts)、[`oci.test.ts`](oci.test.ts)、[`workspace-persistence.test.ts`](workspace-persistence.test.ts) |

完整测试和类型检查需在 `agent_loop/` 安装 [开发依赖](../package.json)。设置 `AGENT_LOOP_TEST_IMAGE` 启用[可选镜像测试](../docs/worker-command-workspace.md#full-可选-oci-镜像)；系统前置条件详见 [Node 宿主](../node/README.md#prerequisites)。

```sh
npm install --ignore-scripts
npm test
npm run typecheck
```