# 从 PowerShell 调用 Linux 宿主

这是供接入方按需改造的启动示例，不是独立运行时。模型、文件、代理、OCI 和 Manager 都在 Linux 内运行。脚本不安装软件、不启用 Windows 功能，也不解释模型生成的命令。

## 一次性准备

用 `wsl.exe --list --verbose` 确认发行版名称和版本。虚拟机可能需要嵌套虚拟化。在发行版内满足 [Linux 条件](../../node/README.md#prerequisites)，包括 Linux Node、runc、cgroup 和用户命名空间。把 `agent_loop/`、仓库和 `dataDir` 放在 Linux 本地文件系统，避免 `/mnt/c`、DrvFS、9p 及其链接。确需导入的普通文件可在请求中逐个指定。

在 [windows.ps1](windows.ps1) 所在目录执行。`LinuxRoot` 指向含 `src/` 和 `node/` 的目录。脚本以发行版内 root 调用 Node，参数均为 Linux 路径，必要时加 `-Node /absolute/path/to/node`。

```powershell
.\windows.ps1 -Distribution Ubuntu -LinuxRoot /home/me/agent_loop -Command doctor -Config /home/me/local-agent.json
```

`doctor` 不调用模型，只探测 Light。再在 Linux 内完成[独立副本验收](../../tests/README.md#独立副本验收)，安装开发依赖后运行 `npm test`，确认 Full、CLI 和 Manager 集成测试实际运行。旧环境的验收不覆盖 OCI；还需在目标机验证取消、转发和重启恢复。不要为通过探针而关闭隔离。

## 运行与常驻

确认模型费用和数据权限后，按 [请求示例](../../node/README.md#run-and-continue) 准备文件。只传已在 PowerShell 环境中设置的变量名。启动器临时设置 `WSLENV` 并在退出时恢复；`wsl --exec` 不加载登录 shell 的配置。

```powershell
.\windows.ps1 -Distribution Ubuntu -LinuxRoot /home/me/agent_loop -Command run -Config /home/me/local-agent.json -RequestFile /home/me/task.json -ForwardEnv LOCAL_MODEL_KEY
```

代理拒绝 Linux 宿主自身地址，不等于隔离所有 Windows 地址。终止 `wsl.exe` 或关闭发行版不能替代 Linux 内的正常取消。

Manager 命令在 Linux 内执行。systemd 管理服务，但不保证发行版常驻。确需无人值守时，可用注册发行版的 Windows 账号在任务计划程序中运行 `wsl.exe --distribution Ubuntu --exec /usr/bin/sleep infinity`，取消最长运行时间，按需配置启动触发器。核对关闭终端后发行版和 Manager 各自的状态；重启后的服务恢复还取决于单元配置和宿主是否休眠。