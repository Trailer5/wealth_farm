# Worker 命令与工作区

宿主决定是否提供命令，以及使用哪种执行器。模型只能指定工作区内的命令和参数，不能选择宿主挂载或身份。[独立宿主配置](../node/README.md) 与嵌入式宿主的角色策略可以不同。

| 行为 | OCI Light | OCI Full |
| --- | --- | --- |
| 命令身份 | 非特权 UID/GID，默认 65534，能力集为空 | 用户命名空间内 UID/GID 0，只映射到宿主非特权 UID/GID |
| 实例寿命 | 每条命令独立，返回时销毁 | 同一 Worker 按需创建并复用 |
| `/tmp`、端口、后台进程 | 不跨命令 | 同一实例内共享，不跨运行 |
| `/workspace`、HOME | 同一工作区内保留 | 同一工作区内保留 |

两种模式均使用 [runc 执行器](../src/executors/oci.ts)，开启 `noNewPrivileges`，隔离挂载、PID、网络和 IPC。默认系统工具只读，`/workspace/.home` 保存 pip、npm 和缓存。默认资源为 4 GiB 内存、2 核 CPU 配额、1024 个进程、1 GiB `/tmp` 和 2 GiB 单文件限制。Full 内所有命令及协作者共用这些资源。宿主可以显式覆盖资源参数。

## 运行命令

- 长输出用 `outputFile` 保存到工作区新文件；需要交付的文本放入 `output/`。会话是否保留工作区由宿主决定。不要把 `/tmp` 用作交付目录。
- Full 可以启动本地服务。关闭标准输入并把标准输出和错误重定向到文件，避免后台进程占住命令管道。父子任务分配不同目录和端口，必要时使用 Git worktree。
- 默认没有外部网络接口。可选的 HTTP(S) 代理负责外部访问和请求记录；回环服务留在本容器。Full 每个实例只启动一个代理转发器。
- Full 在支持 `runc exec --cgroup` 和 cgroup v2 `cgroup.kill` 的宿主上按命令分组。超时或取消时终止该命令及后代，其他命令先前启动的服务继续运行。分组不可用或无法确认清理完成时，销毁整个实例，下一条命令重建。工作区仍保留，复用服务前应检查状态。
- 宿主文件工具读写时暂时冻结 Full，防止后台任务并发改动路径。Worker 结束仍会回收整个实例。

## 工作区容量

`WorkspaceManager({ root, owner, volumeBytes })` 为每个临时或持久工作区使用单独的稀疏 ext4 镜像。`volumeBytes` 是含文件系统开销的卷大小，至少 16 MiB，按 4096 字节对齐。可用字节和 inode 由文件系统决定，可用 `df -h /workspace` 和 `df -i /workspace` 核对。宿主写入的输入文件、代码快照和命令写入的文件共用上限，写满时返回 `ENOSPC`。删除不需要的文件后可继续写入。

启用时由可信宿主用 `unshare --mount --propagation private -- ...` 启动独立 Runner，需要 Linux root、loop 设备、`mkfs.ext4`、`mount`、`umount`。卷镜像留在宿主管理的目录，只有卷内工作目录绑定到容器。先释放容器，再 `dispose()` 卸载卷。进程异常退出后，最后一个挂载引用释放时内核回收挂载，持久卷仍可重新打开。

未配置 `volumeBytes` 时沿用普通目录。已有会话不能切换存储格式或修改卷大小；需用原配置取回成果，或新建会话。不能把镜像文件直接交给工作环境。持久卷按宿主实际分配块统计保留量，`maxPersistentBytes` 和总量清理不是运行时配额。卷不限制 `/tmp`、私有系统层、宿主暂存文件或其他工作区，也不预留宿主磁盘空间。

## 宿主责任

[托管 Worker](../src/host/workers.ts) 在交付前停止后台进程，必要时用新实例导出 Git 变更，解锁工作区前再次回收。自行使用执行器时在 `finally` 中先 `await executor.release(workspace)`，再释放工作区。启动时用 `cleanupOrphans()` 回收宿主已退出的实例。

状态位于 `/run/agent-loop-oci/state`，bundle 位于 `/var/lib/agent-loop-oci`。

`createProcessLauncher` 和 `ProcessWorkerLauncher` 可通过 `cleanupRunner` 在子进程退出时调用 `executor.cleanupOrphans(pid)`，包括强制终止。仅回收该 PID 已退出后遗留的 OCI 实例，不删除工作区。父进程也退出、直接运行 CLI 或回收失败时，仍需启动清理兜底。宿主 PID 用于生命周期管理，不能替代不同租户的身份隔离。

## 可写系统

默认 Full 不需要底本。只有任务必须写入系统目录时才考虑此选项；选型理由和替代方案见[能力、职责与设计取舍](scope.md)。

仅 Full 的 `OciExecutor` 接受 `rootfsTemplate`，值为可信宿主准备的 Linux 根目录，不是镜像名。使用与工作卷相同的私有挂载前提，独立分配 `rootfsMb`（默认 2048 MiB，最小 16 MiB，含模板和文件系统开销）。每次创建实例都复制底本，不能把裸模板直接挂为可写。系统卷满时工作区仍可写，模板过大或复制失败则拒绝启动。

使用不含符号链接的模板根路径，模板目录由 root 所有且组和其他用户不可写。整个文件树应由宿主管理、允许映射用户读取，不包含凭据、业务数据或外部挂载。模板提供 Python 3、Shell、所需动态库和任务工具链；开发和交付还需要 Git。仅映射单个身份，不保证支持要求额外系统用户、特权设备或内核能力的软件。

系统修改仅在当前实例内延续。释放或重置时先停止容器，再卸载并丢弃系统卷。交付实例从底本重建，因此不要依赖运行中安装的 Git，也不要把交付物只放在系统目录里。

### Full 可选 OCI 镜像

`new OciExecutor({ profile: "full", image: "/var/lib/example-images/python-v1" })` 接受宿主预先准备的绝对目录，不是 registry 标签、归档或 Docker 镜像名。与 `rootfsTemplate` 互斥。未指定镜像时无需构建工具；指定后准备失败不会回退。运行仍需私有挂载命名空间、loop/ext4 和 runc，另需内核 OverlayFS。`rootfsMb` 只限制实例写入层所在的卷（含文件系统开销），不含共享底层、工作区和 `/tmp`。

以默认映射 65534:65534 为例，在 `agent_loop` 根目录用可信宿主执行。准备阶段需要 root、Buildah、umoci 和 GNU coreutils。使用独立的、仅 root 可写的本地存储，目标版本目录必须是新路径。基础镜像已在 Buildah 缓存时可加 `--pull=never` 离线构建。

```sh
store=/var/lib/example-images
install -d -m 0700 "$store"
buildah bud --format oci -t localhost/agent-python:v1 examples/images/python
buildah push localhost/agent-python:v1 "oci:$store/layout:v1"
sh examples/images/prepare.sh "$store/layout:v1" "$store/python-v1"
AGENT_LOOP_TEST_IMAGE="$store/python-v1" node --test --test-name-pattern='Full image' tests/workspace-persistence.test.ts
```

只接收审核过的原生架构 Linux 镜像。准备脚本一次性解包并调整副本中原属 root 的 UID/GID；原始 OCI layout 不变。非 root 属主不做转换，不能假定支持多用户服务。不要将凭据写入镜像或环境变量，不要在运行中替换或删除底层。升级时准备新目录，旧实例退出后再回收旧目录。

运行时只使用镜像的文件系统和命令环境变量，不执行镜像入口、不采用镜像的权限或挂载配置。镜像需提供 PATH 可找到的 Python 3、Shell 和任务工具。宿主仍控制工作区 HOME、执行目录、网络、只读挂载和命令环境覆盖。将第三方包作为 `readOnlyBinds` 单独挂载，持久输出写入工作区。示例测试使用 [Python Containerfile](../examples/images/python/Containerfile) 的版本标记，普通服务镜像无需该标记。