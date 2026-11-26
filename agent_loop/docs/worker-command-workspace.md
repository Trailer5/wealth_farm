# Worker 命令与工作区安全编排

适用于当前工具明示允许的隔离工作区；这是维护约定，不是扩大权限的授权。

## 四条可直接采用的规则

1. **一次调用完成临时测试。** fixture、临时 baseline、`export`、测试和 `trap` 清理放在同一次 `run_command`；不依赖下一次调用继承 `/tmp` 文件或 shell 环境。`trap` 不能保证在强制终止时运行，未见清理证明须报告残留未确认。
2. **跨调用只用获准的会话工作区。** 只使用工具明示允许且会话内保留的工作区路径，每次显式传工作区相对 `cwd`。中间结果或需留存的命令输出应主动写到获准路径；使用结束显式删除自己创建的目录，并在收尾检查不存在。会话内保留不是永久存储承诺，不猜宿主绝对路径，也不删除既有目录。
3. **拒绝即停，失败码单独保留。** 权限拒绝发生一次即停止该操作并报告，不换路径、工具或提权方式绕过。内部测试用 `test_rc=0; (...) || test_rc=$?` 独立保存退出码；打印结果、清理或外层包装不能用自己的 `0` 掩盖内部失败，最后传播 `test_rc`；测试成功但清理失败也须非零退出。
4. **目录搜索，文件读取。** 先确认实际父目录；编排时 `search_files.path` 只传目录，`.tsx` 等具体文件用 `read_file`。若收到一次 `ENOTDIR`，改用正确的目录搜索或文件读取，不反复试路径。这是调用约定，不是把公开 schema 的 `path` 描述扩写为权限保证。

## 唯一合成示例

将下面整段作为一次 `run_command.command`，显式传 `cwd: "repo"`（仅适用于当前工作区确有 `repo/`；其他布局先确认父目录，传获准的相对目录）。仅创建合成短文本，不访问真实日志、服务或凭据；拒绝占用已有路径，包括悬空符号链接。

```sh
set -eu
dir='./.worker-command-demo-t0025'
if [ -e "$dir" ] || [ -L "$dir" ]; then
  printf '%s\n' 'refuse existing demo path' >&2
  exit 73
fi
mkdir "$dir"
cleanup() {
  rc=$?
  trap - 0 HUP INT TERM
  if rm -r -- "$dir" && [ ! -e "$dir" ] && [ ! -L "$dir" ]; then
    printf 'cleanup=absent; inner_rc=%s\n' "$rc"
  else
    printf '%s\n' 'cleanup=failed' >&2
    [ "$rc" -ne 0 ] || rc=1
  fi
  exit "$rc"
}
trap cleanup 0
trap 'exit 1' HUP INT TERM
export WORKER_DEMO_VALUE='synthetic-ok'
test_rc=0
(
  printf '%s\n' "$WORKER_DEMO_VALUE" > "$dir/fixture.txt" &&
  printf '%s\n' 'synthetic-ok' > "$dir/baseline.txt" &&
  test "$WORKER_DEMO_VALUE" = 'synthetic-ok' &&
  cmp "$dir/fixture.txt" "$dir/baseline.txt"
) || test_rc=$?
printf 'test_rc=%s\n' "$test_rc"
exit "$test_rc"
```

正常结果应为 `test_rc=0`、`cleanup=absent; inner_rc=0`，工具退出码为 `0`；清理检查在同一次调用内完成，不通过下一次调用重扫。若另加包装，仍须检查并传播子命令退出码，而非只看包装的退出码。

## 证据与未确认点

- **公开工具契约：** 当前 `functions.run_command` 声明 `sh -c`、默认工作区、工作区文件会话内保留、工作区与 `/tmp` 之外只读、后台进程不跨调用；`cwd` 相对工作区根。文件工具的公开 `path` 也相对工作区根，`read_file` 用于具体文本文件。仅有可写位置声明不代表任意操作获准，也未承诺跨调用保留 `/tmp` 或 `export`。
- **本快照源码契约：** [`command.ts:31–34`](../src/builtin-tools/command.ts#L31-L34) 声明上述生命周期，[`46–63`](../src/builtin-tools/command.ts#L46-L63) 解析 `cwd` 并调用注入的 `options.executor.run`，返回退出码或超时状态、耗时、stdout/stderr 和截断标记；这一实现没有自动长期保存命令日志的承诺。
- **执行器源码设计：** [`bubblewrap.ts:151–170`](../src/executors/bubblewrap.ts#L151-L170) 配置 `/tmp` tmpfs、工作区绑定、工作目录和清空后设置环境；[`docker.ts:67–99`](../src/executors/docker.ts#L67-L99) 配置 `run --rm`、只读根、`/tmp` tmpfs 与工作区绑定，且 [`121–128`](../src/executors/docker.ts#L121-L128) 每次 `run` 构造新的容器名与参数。这不是当前 developer 函数实际绑定执行器的证明。
- **诊断观察（任务提供的 T-0022，2026-11-15；本次不重做）：** 同次调用创建的 `/tmp` 和工作区短标记均可读；下次调用工作区仍可读，两个 `/tmp` 文件均不存在（`cat=1`），上次导出的合成变量为 `UNSET`。工作区目录显式删除，后续收尾两目录不存在，仓库 HEAD/status 不变。该次 `/tmp` 日志重定向成功，未复现历史失败。观察只覆盖该合成实验，不能外推所有平台的 `/tmp` 或 shell 环境行为。
- **未确认：** 历史任务根因、当前函数实际绑定的 executor、宿主资源清理及生产 bug 均未确认。确认这些需要对应任务的直接错误记录和获准的运行时证据；本页的源码核对与合成示例不能替代它们，也不触发宿主调查。
