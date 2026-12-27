# 参考

[English](reference.en.md)

本文供部署者查找 `kiteline-server` 与 `kiteline-agent` 的命令行接口、配置、限额数值和报错处理。操作步骤见[部署 server](server.md)、[接入设备](devices.md)和[使用工作台](usage.md)。

## kiteline-server 命令

```text
kiteline-server [serve | setup-token | reset-password] [--data-dir DIR]
kiteline-server --version
kiteline-server --help
```

| 命令或选项       | 作用                                                   |
| ---------------- | ------------------------------------------------------ |
| `serve`          | 启动 server。省略子命令时执行它                        |
| `setup-token`    | 生成新的初始化 token 并只打印 token 本身               |
| `reset-password` | 重设拥有者密码，并使全部登录会话和 CLI 凭据失效        |
| `--data-dir DIR` | 本次使用的 server 数据目录，优先于 `KITELINE_DATA_DIR` |
| `--version`      | 打印版本号，不能与子命令或 `--data-dir` 同时使用       |

单独执行 `kiteline-server --help` 查看用法。未知参数或子命令会打印错误并以状态 1 退出。

- `serve` 收到 `SIGINT` 或 `SIGTERM` 后停止。
- `reset-password` 提示 `New password: `，在终端中输入不回显；也可以从标准输入传入一行密码。
- 除 `--version` 和 `--help` 外，每个命令都独占 SQLite 数据库。运行 `setup-token`、`reset-password` 或用外部工具直接读取数据库前先停止 server。使用条件和 Docker、原生部署的步骤见[重置初始化 token 与密码](server.md#重置初始化-token-与密码)。

Docker 镜像的 `ENTRYPOINT` 是 `kiteline-server`，默认参数是 `serve`，所以 `docker compose run` 之后直接写子命令。在 `compose.yaml` 所在目录执行，并使用与启动时相同的 `KITELINE_VERSION` 和 `KITELINE_IMAGE` 配置。

### 健康检查

`GET /healthz` 返回 `{"status":"ok","version":"<版本>"}`，不需要登录，可用于监控和反向代理的健康检查。

## kiteline-agent 命令

Linux 和 macOS 的命令入口是 `/usr/local/bin/kiteline-agent`；用 `sudo` 执行时写这个绝对路径。Windows 上，`kiteline-agent` 使用系统安装，直接从解包目录运行时用 `.\command\kiteline-agent.exe` 加子命令。在任何平台上从解包目录运行时，核查命令中的 `kiteline-agent` 也要换成同一入口。安装、升级和卸载使用独立的 PowerShell 命令，见[升级 agent](devices.md#升级-agent)和[卸载](devices.md#卸载)。参数复杂时也可以调用完整脚本入口，例如：

```powershell
& (Join-Path $PSHOME $(if ($PSVersionTable.PSVersion.Major -eq 5) { 'powershell.exe' } else { 'pwsh.exe' })) -NoProfile -ExecutionPolicy Bypass -File (Join-Path ([Environment]::GetFolderPath('CommonApplicationData')) 'kiteline-agent/kiteline-agent.ps1') doctor
```

需要捕获、管道或重定向时可用上面的完整调用。启动 agent 时请用命令入口执行 `run`，直接照抄脚本参数会把 `Bypass` 传给终端和定时任务。

不带参数执行 `kiteline-agent`，或单独使用 `--help`、`-h`，会打印子命令概要；单独使用 `--version` 打印版本号。未知命令或不支持的参数退出 2。`check`、`doctor`、`run` 及工作区、终端、定时任务命令均提供离线 `--help`，check 和 doctor 还接受 `--json`；维护命令的参数以下表为准。

| 命令                         | 选项                                                                                                                                                           | 执行者        | agent 进程   |
| ---------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------- | ------------ |
| `install`                    | `--user PROJECT_USER`；Windows 另有 `--data-dir PATH`、`--run-dir PATH`                                                                                        | root 或管理员 | 无关         |
| `upgrade`                    | `--archive FILE`（必填）、`--yes`                                                                                                                              | root 或管理员 | 必须全部停止 |
| `uninstall`                  | `--yes`                                                                                                                                                        | root 或管理员 | 必须全部停止 |
| `check`                      | `--help`, `--json`                                                                                                                                             | 项目用户      | 无关         |
| `bind`                       | `--server URL`（必填）、`--if-unbound`                                                                                                                         | 项目用户      | 必须停止     |
| `run`                        | `--help`                                                                                                                                                       | 项目用户      | 由它启动     |
| `doctor`                     | `--help`, `--json`                                                                                                                                             | 项目用户      | 可选         |
| `guide`                      | `--json`                                                                                                                                                       | 项目用户      | 无关         |
| `targets` / `shortcuts list` | `--json`                                                                                                                                                       | 项目用户      | 必须运行     |
| `workspace add [PATH]`       | `--name NAME`, `--json`                                                                                                                                        | 项目用户      | 必须运行     |
| `workspace remove`           | `--workspace ID`, `--json`                                                                                                                                     | 项目用户      | 必须运行     |
| `workspace list`             | `--json`                                                                                                                                                       | 项目用户      | 必须运行     |
| `terminal list`              | `--workspace WORKSPACE_ID`, `--json`                                                                                                                           | 项目用户      | 必须运行     |
| `terminal create`            | `--workspace`, `--name`, `--shortcut` / `--command`, `--wait`, `--timeout-ms`, `--tail`, `--attrs`, `--json`                                                   | 项目用户      | 必须运行     |
| `terminal end`               | `--workspace`, `--session`, `--json`                                                                                                                           | 项目用户      | 必须运行     |
| `terminal snapshot`          | `--workspace`、`--session`、`--tail N`、`--attrs`、`--json`                                                                                                    | 项目用户      | 必须运行     |
| `terminal send`              | `--workspace`、显式 `--session`、`--text`/`--paste`/`--key` 三选一、`--enter`、`--if-input EPOCH:INPUTSEQ`、`--timeout-ms N`、`--json`                         | 项目用户      | 必须运行     |
| `terminal wait`              | `--workspace`、`--session`、`--after EPOCH:SEQ`、`--any SID=EPOCH:SEQ,…`、`--contains TEXT`、`--quiet-ms N`、`--timeout-ms N`、`--tail N`、`--attrs`、`--json` | 项目用户      | 必须运行     |
| `schedule …`                 | 见[定时任务的命令行](scheduled-tasks.md#命令行)                                                                                                                | 项目用户      | 必须运行     |

表中的项目用户指安装时记录的账户。安装后以其他账户执行会报错 `Use project user PROJECT_USER to run this command`。

### 安装与维护

安装、升级和卸载的步骤、前提及数据影响分别见[手工安装](devices-advanced.md#手工安装)、[升级 agent](devices.md#升级-agent)和[卸载](devices.md#卸载)。

### 绑定与运行

- `check` 检查随包组件、[系统前提](devices.md#支持的系统与准备)、数据及运行目录是否可写，以及运行目录的路径长度。全部通过时打印 `Setup checks passed.`，否则列出失败项并以非零状态退出。
- `bind --server URL` 用一次性绑定码把这台机器登记为设备。绑定码在终端中由 `Binding code: ` 提示输入，或从标准输入读入。`URL` 必须是 `http://` 或 `https://` 地址，agent 只保存其中的协议、主机和端口；设备名取主机名。`--if-unbound` 在已经绑定时报错退出，不改动已有身份。
- `run` 在前台运行 agent，连接 server 并开始执行定时任务。Linux 和 macOS 收到 `SIGINT`、`SIGTERM` 或 `SIGHUP` 时停止，Windows 收到 Ctrl-C 或 Ctrl-Break 时停止。正常停止时，agent 会尝试结束全部终端会话和正在运行的定时任务。清理失败时可能留下[终端会话](#清理遗留的终端会话)。后台常驻见[后台运行](devices.md#后台运行)。
- `doctor` 输出 `[ok]`、`[warn]`、`[error]` 三类检查结果，有 `[error]` 时以状态 1 退出。agent 正在运行时，它报告 agent 实际的环境：版本、server 连接、recorder、定时任务、Git 配置来源和 `SSH_AUTH_SOCK`；agent 未运行时只检查安装和配置文件，并提示 `Runtime environment has not been checked`。

### 终端与工作区

- `workspace list` 列出工作区 ID、名称和路径。`workspace add [PATH]` 登记已有目录，省略路径时使用当前目录；`workspace remove --workspace ID` 撤销登记，保留文件。工作区仍有登记中的终端时返回 `busy`。
- `targets` 列出本机设备 ID 及工作区。`shortcuts list` 列出快捷方式 ID、名称和命令；新设备预置 `claude`、`codex` 和 `opencode`。
- `terminal list` 分开列出登记中的终端（`sessions`）和最近结束的终端（`ended`）。本机省略 `--workspace` 时列出全部工作区。两类都带会话与工作区 ID、名称和能取得的最近输入、输出时间（`lastInputAt`、`lastOutputAt`）。`ended` 还带 `endedAt`、`exitCode` 和 `explicit`。这些时间在文本中用 UTC 表示，在 JSON 中用设备的 Unix 毫秒表示。
- `sessions` 给出登记和录制状态。某个终端取不到活动时间时，它的时间显示为 `unavailable`，JSON 中有 `activityUnavailable: true`。读取成功时，缺少某项时间表示从未有过该类活动，文本写 `never`。
- 网页、本机和远程 CLI 显示同一条程序报告。JSON 中的 `status` 含正文、来源和开始时刻 `receivedAt`（设备的 Unix 毫秒）。`programId` 为空串表示主程序，非空表示子任务。没有程序记录时，文本写 `no status reported`，JSON 中的 `programStatus` 为 `null` 或 `{"states":[],"records":0}`。
- 提问只属于程序报告。`ended` 中的 `status` 表示退出前的报告，文本标为 `Before exit`。即使写着等待，也已无需回答。
- 远程 `kiteline` 在 `sessions` 的 `pendingNotice` 中列出待处理的普通通知。本机 `kiteline-agent` 和两端的结束结果用 `lastNotice` 列出设备保留的普通通知，清除后仍可能作为历史列出。
- `terminal create` 创建会话，不要求交互终端。`--command STRING` 将字符串原样交给配置的登录 Shell，与 `--shortcut` 互斥。使用目标 agent 的环境，不传递调用方变量；登录脚本输出与命令输出在同一屏。
- `terminal create --wait` 建好会话后采用不带筛选条件的 `terminal wait`。确认创建成功后，CLI 立即将会话 ID 以 `sessionId=ID` 写到 stderr，文本和 JSON 都写；stdout 只放最后一份结果，合并 stderr 后不能当 JSON 解析。结束结果保留 sessionId 与真实退出信息，不附创建时的旧会话状态；超时和 `partial` 仍附已确认的会话信息。创建已确认、尚未确认结束时，观察失败返回 `partial`、ID、原始错误和核查命令，不要重新创建同一命令。
- `terminal wait` 默认等到程序退出。等待期间录制不可用时继续观察，直到期限仍未恢复才报 `recording_unavailable`。所有等法的总时限默认为 60 秒，`--timeout-ms` 可指定任意正安全整数毫秒值。
- `terminal wait` 的各模式都按调用方指定的总时限等待。为接收等待结果，远程 `kiteline` 在总时限后最多再等 5 秒，本机 `kiteline-agent` 最多再等 250 毫秒。命令以非零状态退出或等待超时但收到画面时，CLI 也退出 0。收到超时画面时，返回 `reason=timeout`、画面和程序状态。设备始终不应答时，返回 `failed [timeout]`，退出 1。等待超时或选定会话后观察失败，都会提供续等的核查命令。核查命令位于 JSON 信封顶层 `verification`，文本以 `Verification command:` 写到 stderr；原样执行会保留等待种类、调用选项与目标。
- `--after EPOCH:SEQ` 等待新报告、通知、输出后安静或退出。多终端用 `--any SID=EPOCH:SEQ,SID=EPOCH:SEQ`，同一设备同一工作区，每个会话只写一次。两种等法都可用 `--quiet-ms` 设置安静时长（1～10000 毫秒，默认 300）。本机和远程每次 `--any` 最多列出 32 个会话。远程等待每个会话各占一个名额，额满返回 `busy`。要等指定文字，用 `--contains TEXT`。这些等法见[使用示例](cli.md#用短命令操作终端)。
- `terminal end --workspace W --session S` 不经确认直接结束指定会话及其中的程序。两个入口的 send/end 均要求显式 `--session`。返回 `partial` 和 `ended: true` 表示程序已经退出，tmux 清理失败。
- `guide` 打印与二进制同版本的英文 agent 工作流指南，远程 CLI 也可使用。

如果创建期间工作目录被移走或替换，启动包装会拒绝执行。agent 已确认程序未启动时，创建返回 `failed`（退出 1），不附核查命令。

创建结果未确认（`unknown`，退出 3）时，即使启动检查失败（`unsupported`），程序也可能已经执行。重试前先用 `terminal list` 查看会话列表。如果返回了会话 ID，即使列表里已经没有该会话，也请执行第二条命令，按 ID 查询保留的结束结果。创建时用了 `--wait`，第二条命令就用 `terminal wait` 等待程序退出，沿用原来的 `--timeout-ms`、`--tail` 和 `--attrs` 选项。否则用 `terminal snapshot` 取快照。查不到会话或结束结果也不能证明命令从未执行。

两条核查命令都带 `--json`。文本模式下从 stderr 读取，JSON 模式下分别读取顶层字段 `verification` 和 `sessionVerification`。CLI 报告启动检查失败（`unsupported`）时，重试提示见 `verificationNote`。

只有 `sessions` 中的登记会占用名额并阻止移除工作区。程序已确认退出但清理未完成时，登记仍在 `sessions` 中，`state` 为 `ended`。此时只能用 `terminal snapshot` 或 `terminal wait` 读取结束结果，或再次执行 `terminal end`。agent 也会重试清理。

重试无效时，先保存需要的结束结果，再重启 agent 释放登记。重启会中断其他终端和正在运行的定时任务，并丢失内存里的结束结果。若停止时报清理失败，等原 agent 退出后再启动。重启后原 tmux 进程仍可能存在，见[清理遗留的终端会话](#清理遗留的终端会话)。

Kiteline 终端带有 `KITELINE_WORKSPACE_ID` 和 `KITELINE_SESSION_ID`，显式选项优先。本机 `terminal snapshot` 和 `terminal wait` 可使用这两个默认值。本机 `terminal create` 和 `workspace remove` 须写明 `--workspace`，本机 `terminal send` 和 `terminal end` 须同时写明 `--workspace` 和 `--session`。远程 `kiteline` 从当前目录 `.kiteline.json` 读取默认目标，[本机开工](cli.md#从本机开工)除外，见 [CLI 指南](cli.md#选择目标)。

会话已确认结束后，wait/snapshot 可返回 `ended`，包含 `exitCode`（未知时为 null）、`explicit`，以及可选的终屏和 `snapshotError` 诊断。显式结束的终屏可能缺少录制停止后写出的最后输出；正常显式结束不带 `snapshotError`。若结束前无法确认已读完录制输出，已有画面也会附带 `snapshotError`，提示末尾可能不全。`explicit=true` 表示程序仍在运行时被明确结束，`false` 表示未确认是运行中被明确结束，包括自然退出和结束原因未知；不能根据退出码是否为空推断。没有终屏时文本在 stderr 标记 `snapshot=unavailable`。agent 按会话移出列表的顺序在内存保留最近 64 条结束结果，没有期限，重启丢失。确认程序从未启动时不占名额。每条 UTF-8 JSON 上限为 512 KiB。画面过大时从顶部丢弃整行，以 `screenOmitted` 表示行数。只保留终屏，不保留滚屏；有效 `--tail` 不改变结果，`--attrs` 请求保留的样式。终屏按同一份带样式结果的大小裁剪，不带 `--attrs` 也只返回已保留的行。要完整输出，请让命令写入工作区文件。`not_found` 不证明底层程序已经退出。

管理调用成功退出 0，设备端失败（包括 `invalid_argument`）和部分结果退出 1，本地用法或配置错误退出 2，结果未确认退出 3。子命令的 `exitCode` 是结果数据，不是 CLI 的退出码。`--json` 在 stdout 输出 `{outcome,result}` 或 `{outcome,error,result?}`；文本错误在 stderr 使用 `outcome [code] message`。server 明确报告设备离线时，`terminal` 的读取和等待命令返回 `failed [offline]`、退出 1，并附核查命令。本机 IPC 连接失败也按 `offline` 报告。远程 CLI 与 server 之间的网络 I/O 故障保留原 I/O 错误；写请求已经发出但失去回执时仍返回 `unknown`、退出 3。创建已确认后的观察失败仍返回 `partial` 和会话信息。未确认结果附核查命令，先观察再决定是否重复。`recording_unavailable` 的处理见[记录不可用时](cli.md#记录不可用时)。

## server 环境变量

| 变量                         | 默认值              | 说明                                              |
| ---------------------------- | ------------------- | ------------------------------------------------- |
| `KITELINE_LISTEN_ADDR`       | `127.0.0.1:8080`    | 监听地址，格式 `HOST:PORT`，IPv6 写成 `[::]:8080` |
| `KITELINE_DATA_DIR`          | `/var/lib/kiteline` | server 数据目录                                   |
| `KITELINE_TRUST_PROXY_PROTO` | `0`                 | 设为 `1` 时采用反向代理传入的 `X-Forwarded-Proto` |
| `KITELINE_TRUSTED_PROXIES`   | 空                  | 初始化/登录来源识别的可信直接代理 IP/CIDR         |

- `KITELINE_LISTEN_ADDR` 省略端口时监听 80 端口。Docker 镜像把它设为 `0.0.0.0:8080`；仓库中的 systemd 示例把它设为 `127.0.0.1:8080`，可在 `/etc/kiteline-server.env` 中覆盖。
- `KITELINE_TRUST_PROXY_PROTO` 只接受 `0` 和 `1`，其他值使 server 启动失败并报错 `KITELINE_TRUST_PROXY_PROTO must be 0 or 1`。何时设为 `1` 见 [HTTPS 与反向代理](server.md#https-与反向代理)。
- `KITELINE_TRUSTED_PROXIES` 接受逗号分隔的 IP/CIDR，默认不信任任何代理；无效 IP/CIDR 使 server 启动失败。此设置只控制初始化与登录的来源识别，协议头仍由 `KITELINE_TRUST_PROXY_PROTO` 单独控制。

仓库原版 `deploy/compose.yaml` 另外读取以下变量：

| 变量                         | 默认值                     | 说明                                                     |
| ---------------------------- | -------------------------- | -------------------------------------------------------- |
| `KITELINE_VERSION`           | 无                         | 镜像标签，官方镜像为发布版本，本地构建为 `<版本>-<架构>` |
| `KITELINE_IMAGE`             | `ghcr.io/azure99/kiteline` | 镜像路径，可改为本地 `kiteline-server` 或 fork 镜像      |
| `KITELINE_HTTP_BIND`         | `127.0.0.1`                | 主机上发布端口所用的地址                                 |
| `KITELINE_HTTP_PORT`         | `8080`                     | 主机上发布的端口，映射到容器内的 8080                    |
| `KITELINE_TRUST_PROXY_PROTO` | `0`                        | 传给容器内的 server                                      |
| `KITELINE_TRUSTED_PROXIES`   | 空                         | 传给容器内的 server                                      |

Release 附件中的 `compose.yaml` 已把 `KITELINE_VERSION` 默认值固定为该发布版本；直接使用仓库中的源文件时必须设置它，否则 Compose 报错 `Set KITELINE_VERSION to the release version`。

## agent 环境变量

| 变量                     | 默认值                                                                                                | 说明           |
| ------------------------ | ----------------------------------------------------------------------------------------------------- | -------------- |
| `KITELINE_AGENT_HOME`    | Linux、macOS：`<项目用户 HOME>/.local/share/kiteline-agent`；Windows：`%LOCALAPPDATA%\kiteline-agent` | agent 数据目录 |
| `KITELINE_AGENT_RUN_DIR` | `<agent 数据目录>/run`                                                                                | 运行目录       |

安装后的命令入口按以下顺序确定目录，先找到的生效；从解包目录运行时只使用第 1 项，默认值在 Linux 和 macOS 上基于执行命令时的 `HOME`，在 Windows 上基于当前用户的 LocalAppData：

1. 进程环境变量 `KITELINE_AGENT_HOME`、`KITELINE_AGENT_RUN_DIR`。
2. Linux 和 macOS 读取 `/etc/kiteline-agent.env`；Windows 读取安装记录 `installation.json` 中由 `install` 写入的目录。
3. 上表的默认值。Linux 和 macOS 的 HOME 取自安装记录中的项目用户，与执行命令时的 `HOME` 无关。

`run`、本机命令和后台服务必须解析到同一组目录，否则本机命令找不到正在运行的 agent。运行目录路径的长度有上限（见[限额](#限额)），超出时报错 `KITELINE_AGENT_RUN_DIR is too long`。

执行网页生成的接入命令（以及 Windows 上的升级命令）前，在当前 Shell 中取消这两个变量，否则命令报错 `… uses the installation configuration`。自定义目录在 Linux 和 macOS 上写入[目录配置文件](#目录配置文件)，在 Windows 上由 `install` 的 `--data-dir`、`--run-dir` 决定。

### 目录配置文件

`install` 在文件不存在时创建它，写入一行注释和 `KITELINE_AGENT_HOME`；文件已存在时内容不变。无论哪种情况，`install` 都把属主设为 `root`、属组设为项目用户的主组、权限设为 `0640`，修改需要 root 权限。agent 只读取 `KITELINE_AGENT_HOME` 和 `KITELINE_AGENT_RUN_DIR` 两个键，其他行被忽略：

```sh
# 替换为实际目录
KITELINE_AGENT_HOME="/srv/kiteline/agent"
KITELINE_AGENT_RUN_DIR="/srv/kiteline/run"
```

每个键最多出现一次，整行必须是 `KEY="/绝对路径"`：从行首开始，不加 `export`，路径用双引号包住，不含引号、反斜杠或行尾注释。格式不符时，agent 的各个命令都会报错并给出这条规则。服务的其他环境变量在服务配置中设置，见[后台运行](devices.md#后台运行)。

### 其他变量

| 变量                                                            | 作用                                                                                                                         |
| --------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| `HTTPS_PROXY`、`HTTP_PROXY`、`ALL_PROXY`、`NO_PROXY` 及小写形式 | agent 连接 server 时使用的出站代理，见[出站代理与证书](devices-advanced.md#出站代理与证书)                                   |
| `NODE_EXTRA_CA_CERTS`                                           | server 使用私有 CA 签发的证书时，指定 CA 证书文件（仅 Linux、macOS），见[出站代理与证书](devices-advanced.md#出站代理与证书) |
| `LANG`、`LC_ALL`、`LC_CTYPE`                                    | `check` 和 `doctor` 要求字符集为 UTF-8                                                                                       |
| `PATH`                                                          | agent 从中查找 Git、SSH 和 Windows 的 `pwsh.exe`                                                                             |
| `SSH_AUTH_SOCK`                                                 | Linux、macOS 上的 `doctor` 检查它指向可访问的 socket；Git 通过它使用 SSH agent                                               |

终端会话和定时任务继承 agent 进程的环境。修改环境后需要重启 agent 才生效。**重启会结束这台设备上的全部终端和正在运行的定时任务**，请先保存工作。

## agent 配置文件

`config.json` 位于 agent 数据目录，agent 不会自动创建它。文件是一个 JSON 对象，可包含 `shell` 和 `limits` 两个键，都可省略：

```json
{
  "shell": "/bin/bash",
  "limits": {
    "editorBytes": 4194304,
    "taskRunsPerDevice": 8
  }
}
```

`run` 只在启动时读取这个文件，修改后重启 agent 才生效。**重启会结束这台设备上的全部终端和正在运行的定时任务**，请先保存工作。其他读取配置的命令（如 `bind`、`terminal`、`schedule`）在文件无效时也会报错；值无效时报错 `Invalid <键名>`，`doctor` 在 agent 未运行时把它列为 `Configuration on disk` 错误。

### shell

`shell` 是终端会话和定时任务使用的 Shell，必须是绝对路径。Linux 和 macOS 默认使用项目用户在系统账户数据库中的登录 Shell，取不到时用 `/bin/sh`。

在 Windows 上未配置 `shell` 时，agent 按 `PATH` 顺序查找 `pwsh.exe`。如果系统拒绝读取链接的文件信息，agent 会跳过该链接继续查找。WinGet 安装的 MSIX 版 PowerShell 7 在 `WindowsApps` 下的应用执行别名就可能被跳过。找不到时使用系统 Windows PowerShell 5.1。找到的程序无法运行或版本不受支持时会报错。显式配置的路径出错时也不会回退。

安装或移除 `PATH` 中的 pwsh 可能在 agent 重启后改变默认 Shell 和已有任务的行为。要固定使用 PowerShell 7，可解压微软提供的 PowerShell 7 Windows x64 ZIP 包，在 `config.json` 中填写实际路径，例如 `"shell": "C:\\Tools\\PowerShell\\pwsh.exe"`。

不要填 MSIX 版的应用执行别名或带版本号的安装路径。别名可能报 `EACCES`。即使能通过安装路径启动，定时任务显示“已停止”后，PowerShell 及其子进程仍可能继续运行。

| 用途     | Linux、macOS        | Windows                                             |
| -------- | ------------------- | --------------------------------------------------- |
| 终端会话 | `SHELL -l`          | `SHELL -NoLogo`                                     |
| 快捷方式 | `SHELL -lc COMMAND` | `SHELL -NoLogo -Command COMMAND`                    |
| 定时任务 | `SHELL -c COMMAND`  | `SHELL -NoProfile -NonInteractive -Command COMMAND` |

Windows 上支持 Windows PowerShell 5.1 Desktop 和 PowerShell 7.4 及以上 7.x 版本，`check` 和 agent 启动时都会核对。定时任务的执行环境见[执行环境](scheduled-tasks.md#执行环境)。

### limits

`limits` 中的每个值都是不小于 1 的整数。名称以 `Bytes` 结尾的单位是字节，以 `Timeout` 结尾的单位是毫秒，`imagePixels` 是像素数，其余是个数。`tasksPerDevice` 最大 300，超时值不能超过约 24.8 天，其余值最大为 9,007,199,254,740,991。未列出的键被忽略。可用的键、默认值和含义见[限额](#限额)。

调低 `tasksPerDevice` 只限制新建任务，已有任务仍可管理。调低 `taskHistoryRuns` 后，agent 启动时就会删除超额的旧记录及输出。调低 `taskOutputTotalBytes` 也可能让新运行更早清掉旧记录。请先另存需要保留的结果。

### agent 管理的文件

agent 数据目录中的 `agent.json`、`connection.json` 和 `tasks/` 由 agent 读写，不要手工编辑。工作区、快捷方式和“新会话滚屏行数”保存在 `agent.json` 中，在网页的工作区管理和“终端设置”中修改。

## 限额

本节列出配置、容量和排错所需的限额。配置列给出 `config.json` 中 `limits` 的键名（见 [agent 配置文件](#agent-配置文件)）；不能配置的项标为固定。

### 登录与绑定

| 项目                | 值                                             | 配置 |
| ------------------- | ---------------------------------------------- | ---- |
| 初始化 token 有效期 | 30 分钟                                        | 固定 |
| 绑定码有效期        | 10 分钟                                        | 固定 |
| 登录有效期          | 30 天，从登录时起算，使用期间不延长            | 固定 |
| 拥有者密码          | 8 至 72 字节（UTF-8）                          | 固定 |
| 登录与初始化尝试    | 每个来源每分钟 10 次，全部来源合计每分钟 30 次 | 固定 |
| 绑定尝试            | 与登录相同，单独计数                           | 固定 |

默认来源是连到 server 的 TCP 对端地址，同一反向代理地址的请求共用来源额度。初始化和登录可通过[可信直接代理设置](server.md#https-与反向代理)改用客户端 IP；绑定始终按 TCP 对端计数。

### 终端

| 项目                           | 值                           | 配置                        |
| ------------------------------ | ---------------------------- | --------------------------- |
| 每台设备的终端会话             | 32                           | `terminalSessionsPerDevice` |
| Web/短命令单次粘贴和待发送输入 | 256 KiB                      | `terminalInputBytes`        |
| Web 实时待发输出               | 每连接 512 KiB               | 固定                        |
| CLI attach 未消费输出          | 每连接 4 MiB                 | 固定                        |
| 新会话滚屏行数                 | 默认 5,000，可设 0 至 50,000 | 网页“终端设置”              |
| 网页单次恢复                   | 传输 16 MiB，解压后 64 MiB   | 固定                        |
| 每终端程序当前记录             | 256                          | 固定                        |
| 运行目录路径                   | 76 字节（UTF-8）             | 固定                        |
| 程序通知标题 / 正文            | 192 / 2048 UTF-8 字节        | 固定                        |

### 文件

文件树只标记 Git 面板所选仓库；该仓库状态超过[一页的限额](#git)时，文件树不显示 Git 标记，名称与 Git 报告不一致的文件也不标记。

| 项目                 | 值                                | 配置                        |
| -------------------- | --------------------------------- | --------------------------- |
| 文本打开、编辑与保存 | 2 MiB，按保存时的编码和换行符计算 | `editorBytes`               |
| 单个文件上传或下载   | 1 GiB                             | `transferBytes`             |
| 同时进行的文件传输   | 4                                 | `transfersPerDevice`        |
| 图片预览             | 20 MiB，且不超过 20,000,000 像素  | `imageBytes`、`imagePixels` |
| 传输无进展超时       | 120 秒                            | 固定                        |
| 每次复制、移动或删除 | 500 项                            | 固定                        |
| 磁盘搜索结果         | 1,000 条                          | 固定                        |
| 搜索时长             | 10 秒，超时返回已找到的结果       | `searchTimeout`             |

正文搜索按命中行计数，文件名搜索按文件计数。

文本打开、保存、图片预览、上传和下载都占用同时进行的文件传输名额。

### Git

| 项目                           | 值                                                   | 配置              |
| ------------------------------ | ---------------------------------------------------- | ----------------- |
| 一页 Git 状态或差异清单        | 至多 500 项，且不超过 512 KiB；路径较长时会提前分页  | 固定              |
| 分支对比菜单                   | 至多 500 项和 256 KiB                                | 固定              |
| 单次暂存、取消暂存或丢弃的路径 | 1,000 个                                             | 固定              |
| 单个 Diff 内容                 | 约 512 KiB，超出部分截断                             | 固定              |
| 提交中的文件全文               | UTF-8 原文和 JSON 结果均不超过 512 KiB，超限无法打开 | 固定              |
| Diff 结构化显示                | 2,000 行；超出时显示前 32 KiB 原文                   | 固定              |
| 写命令输出                     | 标准输出前 96 KiB（JSON 编码后），错误输出前 32 KiB  | 固定              |
| 写操作时限                     | 10 分钟                                              | `gitWriteTimeout` |
| 读取操作时限                   | 30 秒                                                | `rpcTimeout`      |

分支对比只接受完整引用名不超过 4,096 个 UTF-16 代码单元的分支。超长引用不进菜单，默认基准超长时改用下一个合格分支，初始比较对象可能因此改变。菜单截短时仍保留合格的默认基准和两端已选分支。未列出的分支无法在网页中选择。

写操作包括暂存、取消暂存、丢弃、提交、分支操作、fetch、pull、push，以及继续或中止进行中的操作。时限从设备收到请求起算，包含排队时间。到期开始取消，等待进程退出可能更久。

### 定时任务

| 项目                     | 值                           | 配置                   |
| ------------------------ | ---------------------------- | ---------------------- |
| 每台设备的任务数         | 100                          | `tasksPerDevice`       |
| 每台设备同时运行         | 4                            | `taskRunsPerDevice`    |
| 每个任务保留的已结束记录 | 20，含已跳过的记录           | `taskHistoryRuns`      |
| 每次运行的输出           | 1 MiB，stdout 与 stderr 合计 | `taskOutputBytes`      |
| 设备上保留的输出总量     | 128 MiB                      | `taskOutputTotalBytes` |
| 任务名称                 | 256 字节（UTF-8）            | 固定                   |
| 命令                     | 16 KiB                       | 固定                   |
| Cron 表达式              | 256 个字符                   | 固定                   |
| 计划时刻的迟到容差       | 5 秒                         | 固定                   |
| 停止时从 TERM 到 KILL    | 5 秒                         | 固定                   |

### 连接与请求

| 项目                           | 值                                                                                                              | 配置         |
| ------------------------------ | --------------------------------------------------------------------------------------------------------------- | ------------ |
| 网页读取登录与初始化状态的时限 | 30 秒                                                                                                           | 固定         |
| 一般设备操作时限               | 30 秒                                                                                                           | `rpcTimeout` |
| 每条设备控制连接的并发请求     | 终端等待合计 32，其他请求另有 32。本机 IPC 不占这些名额。                                                       | 固定         |
| server 写请求保护              | 执行中及结算后 2 分钟，所有登录合计最多 32,768 个编号，满额拒绝新写入。回执正文共 8 MiB，超出时先丢弃较早的正文 | 固定         |
| 每台设备的数据通道             | 128，终端显示、文件传输和开发服务请求合计                                                                       | 固定         |
| 管理 API JSON 请求体           | 1 MiB；超出返回 413                                                                                             | 固定         |

一般设备操作包括文件列表与重命名、Git 读取、定时任务管理和本机命令行请求。复制、移动和删除没有总时限。

## 文件位置

### Linux 和 macOS 上的 agent

| 路径                                                | 内容                                           |
| --------------------------------------------------- | ---------------------------------------------- |
| `/opt/kiteline-agent/`                              | 程序目录，属主 root                            |
| `/usr/local/bin/kiteline-agent`                     | 命令入口                                       |
| `/etc/kiteline-agent.json`                          | 安装记录：项目用户、UID、GID、HOME             |
| `/etc/kiteline-agent.env`                           | 目录配置，见 [agent 环境变量](#agent-环境变量) |
| `/opt/.kiteline-agent-use.lock`                     | 使用锁，每个 `kiteline-agent` 命令运行时持有   |
| `/opt/.kiteline-agent-install.lock`                 | 安装、升级、卸载的互斥锁                       |
| `/opt/kiteline-agent/deploy/kiteline-agent.service` | systemd 示例（Linux 包）                       |
| `/opt/kiteline-agent/deploy/kiteline-agent.plist`   | launchd 示例（macOS 包）                       |

卸载后留下的文件见[卸载](devices.md#卸载)。升级失败且旧程序无法自动恢复时，输出会给出 `/opt` 下保留的备份目录。

### Windows 上的 agent

下表中的 `%ProgramFiles%` 和 `%ProgramData%` 表示 Windows 系统目录。

| 路径                                                       | 内容                           |
| ---------------------------------------------------------- | ------------------------------ |
| `%ProgramFiles%\kiteline-agent\`                           | 程序目录                       |
| `%ProgramFiles%\kiteline-agent\command\kiteline-agent.exe` | 日常短命令入口（Machine PATH） |
| `%ProgramData%\kiteline-agent\kiteline-agent.ps1`          | 独立 PowerShell 脚本入口       |
| `%ProgramData%\kiteline-agent\installation.json`           | 安装记录，含数据目录与运行目录 |
| `%ProgramData%\kiteline-agent\use.lock`                    | 使用锁                         |
| `%ProgramData%\kiteline-agent\management.lock`             | 安装、升级、卸载的互斥锁       |
| `%ProgramFiles%\kiteline-agent\deploy\kiteline-agent.xml`  | WinSW 示例                     |
| `%LOCALAPPDATA%\kiteline-agent\`                           | 默认的 agent 数据目录          |

### 工作区附件

撰写框的附件保存在 `<工作区根>/.kiteline-attachments/YYYY-MM-DD/原名`（日期按设备本地时区）。新建附件根目录自带内容为 `*` 的 `.gitignore`，普通 Git 暂存不会纳入新附件；重名文件自动加序号，例如 `image-2.png`；文件名保留各国文字，空白和符号换成 `-`。

### agent 数据目录

| 文件                               | 内容                                                       |
| ---------------------------------- | ---------------------------------------------------------- |
| `agent.json`                       | 工作区、快捷方式、终端设置                                 |
| `connection.json`                  | server 地址、设备 ID 和设备凭据，权限 `0600`               |
| `config.json`                      | 手工创建的配置，见 [agent 配置文件](#agent-配置文件)       |
| `tasks/`                           | 定时任务：`TASK_ID.json`、`RUN_ID.stdout`、`RUN_ID.stderr` |
| `process.lock`                     | agent 运行或绑定时持有的锁                                 |
| `run/`                             | 默认的运行目录                                             |
| `launchd.log`、`launchd-error.log` | 使用 launchd 示例时的日志                                  |

Linux 和 macOS 上，新建的数据目录权限为 `0700`，已有目录保留原权限；Windows 上只允许项目用户、SYSTEM 和管理员访问。备份设备时保留 `connection.json`、`agent.json`、`config.json` 和 `tasks/`。

### 文件写入残留

保存、上传或复制中断后，项目内可能留下 `.kiteline-<UUID>.tmp`。先保存工作，再停 agent。停机会结束这台设备上的全部终端和正在运行的定时任务。核对内容与来源后再处理残留文件。

### 运行目录

| 文件                                         | 内容                                                                   |
| -------------------------------------------- | ---------------------------------------------------------------------- |
| `agent.sock`                                 | 本机命令连接 agent 的 socket（Linux、macOS）                           |
| `agent.sock.lock`                            | 同一运行目录只允许一个 agent 的锁（Linux、macOS）                      |
| `agent.lock`                                 | 同一运行目录只允许一个 agent 的锁（Windows）                           |
| `SESSION_ID/tmux.sock`                       | 该终端会话的 tmux socket                                               |
| `SESSION_ID/tmux.conf.pending`               | 交给 recorder 前的 tmux 配置（Linux、macOS）                           |
| `SESSION_ID/tmux.conf`                       | 该终端会话的 tmux 配置                                                 |
| `SESSION_ID/pane.allowed` 或 `pane.rejected` | 启动前工作目录核验的结果                                               |
| `SESSION_ID/pane.json`                       | 工作目录及标识、Shell 和完整启动参数（含命令），Windows 还保存环境变量 |

agent 在释放会话登记后删除对应的 `SESSION_ID/` 目录。

### server

| 路径                                       | 内容                                     |
| ------------------------------------------ | ---------------------------------------- |
| `/opt/kiteline-server/`                    | 原生包的程序目录                         |
| `/opt/kiteline-server/bin/kiteline-server` | 原生包的命令入口                         |
| `/etc/kiteline-server.env`                 | 原生部署的环境变量文件                   |
| `/var/lib/kiteline/kiteline.sqlite`        | 数据库，WAL 模式，备份请复制整个停机目录 |

Docker 部署中，server 数据目录是容器内的 `/var/lib/kiteline`，对应 Compose 卷 `kiteline_server-data`。备份方法见[备份与恢复](server.md#备份与恢复)。

## 常见问题

agent 正在运行时，`kiteline-agent doctor` 会显示 server 连接状态和最近一次连接错误，是排查设备离线的第一步。

报错原文是英文；表中引用的是其中的关键部分。

| 现象或报错                                                                                                                          | 原因                                                                            | 处理                                                                                           |
| ----------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------- |
| 设备显示“版本不匹配”；agent 日志 `HTTP 426. agent version … does not match server …`                                                | agent 与 server 版本不同                                                        | [升级 agent](devices.md#升级-agent)                                                            |
| 网页提示“Web … / Server …：远程操作已暂停。”                                                                                        | server 升级后，打开中的页面还是旧版本                                           | 复制未保存的内容后点“刷新页面”                                                                 |
| 初始化或登录时提示“该请求未获允许。” `[forbidden] Origin mismatch`                                                                  | 未设置 `KITELINE_TRUST_PROXY_PROTO=1`，或反向代理改写了 `Host`                  | 改正后重启 server，见 [HTTPS 与反向代理](server.md#https-与反向代理)                           |
| 400 `Invalid X-Forwarded-Proto`                                                                                                     | 反向代理追加而非覆盖该头，或值不是单个 `http` 或 `https`                        | 让反向代理用 `https` 覆盖该头，见 [HTTPS 与反向代理](server.md#https-与反向代理)               |
| 网页能打开，但终端无法连接、设备一直离线                                                                                            | 反向代理没有转发 WebSocket Upgrade                                              | 开启 WebSocket 转发，见 [HTTPS 与反向代理](server.md#https-与反向代理)                         |
| 下载或开发服务页面长时间无响应、大文件上传失败                                                                                      | 反向代理缓冲了响应或请求，或限制了上传大小                                      | 关闭缓冲、放开上传大小，见 [HTTPS 与反向代理](server.md#https-与反向代理)                      |
| 400 `Invalid Host header`                                                                                                           | 请求有多个 Host 头，或 Host 含非法字符                                          | 检查反向代理的 Host 设置                                                                       |
| `Setup credentials are invalid or expired`                                                                                          | token 输错或已过期                                                              | 生成新 token，见[重置初始化 token 与密码](server.md#重置初始化-token-与密码)                   |
| `Already initialized`                                                                                                               | 已设置拥有者密码，`setup-token` 只能在此之前使用                                | 用 `reset-password`                                                                            |
| `database is locked`                                                                                                                | 已有进程占用 server 数据库                                                      | 先停止正在运行的进程                                                                           |
| `Agent directory is already locked`，Windows 为 `Agent data directory is already locked` 或 `Agent run directory is already locked` | 同一数据目录或运行目录上已有 agent 在运行                                       | 先停止正在运行的进程                                                                           |
| 429 `Too many attempts; try again later`                                                                                            | 一分钟内尝试次数超限                                                            | 等待一分钟后重试                                                                               |
| 400 `Expected one valid X-Real-IP from the trusted proxy`                                                                           | 可信直接代理没有覆盖一个有效的客户端 IP                                         | 按[反代配置](server.md#https-与反向代理)覆盖 `X-Real-IP`                                       |
| `Binding code is invalid, expired, or already used`                                                                                 | 绑定码已过期或已被使用                                                          | 在网页重新生成命令，见[用网页命令接入](devices.md#用网页命令接入)                              |
| `This installation is already bound`                                                                                                | 接入命令带 `--if-unbound`，而设备已经绑定                                       | 直接 `kiteline-agent run`；要重新绑定见[重新绑定](devices.md#重新绑定)                         |
| `Binding result is unknown`                                                                                                         | 绑定请求发出后连接中断                                                          | 在网页核对设备列表，见[重新绑定](devices.md#重新绑定)                                          |
| `Device is not bound; run kiteline-agent bind`                                                                                      | agent 数据目录中没有 `connection.json`                                          | 绑定，或检查 `KITELINE_AGENT_HOME` 是否指向原目录                                              |
| agent 日志 `HTTP 401. Invalid device credentials`，随后 `Remote connection stopped`                                                 | 设备已在网页删除，或凭据属于另一个 server                                       | [重新绑定](devices.md#重新绑定)                                                                |
| `Remote connection stopped: … (4003: device_deleted)`                                                                               | 设备在网页中被删除                                                              | [重新绑定](devices.md#重新绑定)                                                                |
| `Remote connection stopped: … (4001: connection_replaced)`                                                                          | 另一个使用相同凭据的 agent 连上了 server，常见于复制了数据目录的机器或容器      | 见[重新绑定](devices.md#重新绑定)                                                              |
| `UTF-8 locale: Character map is …`                                                                                                  | 启动环境的 locale 不是 UTF-8                                                    | 设置已安装的 UTF-8 locale，见[支持的系统与准备](devices.md#支持的系统与准备)                   |
| `git: spawn git ENOENT`                                                                                                             | 启动环境的 `PATH` 中没有 Git                                                    | 安装 Git 或修正 `PATH`，见[支持的系统与准备](devices.md#支持的系统与准备)                      |
| `git: Native executable not found in the current PATH: git`                                                                         | Windows 上启动环境的 `PATH` 中没有 Git                                          | 安装 Git 或修正 `PATH`                                                                         |
| `Agent installation is busy`；Windows 上为 `Installation is busy`                                                                   | 升级或卸载时仍有 `kiteline-agent` 进程在使用这份安装                            | 停止 `run` 和服务，等待其他命令结束后重试，见[升级 agent](devices.md#升级-agent)               |
| `Agent installation is being changed`                                                                                               | 这份安装正在升级或卸载                                                          | 等维护命令结束后重试                                                                           |
| `Another installation operation is running`                                                                                         | 另一条安装、升级或卸载命令正在运行                                              | 等它结束后重试                                                                                 |
| `Installation lock changed; invoke the current launcher again`                                                                      | 命令启动期间这份安装被完整卸载或重装                                            | 重新执行命令                                                                                   |
| `… uses the installation configuration`                                                                                             | 执行接入命令的 Shell 中设置了 `KITELINE_AGENT_HOME` 或 `KITELINE_AGENT_RUN_DIR` | 取消这两个变量；自定义目录的设置方法见 [agent 环境变量](#agent-环境变量)                       |
| 本机读取命令报 `failed [offline]`                                                                                                   | 本机 agent 连接不可用，可能未运行或用户、运行目录不一致                         | 核对用户和[目录](#agent-环境变量)，未运行时启动 agent；输出含义见[终端与工作区](#终端与工作区) |
| `Device channel limit reached`                                                                                                      | 该设备上同时打开的终端显示、文件传输和开发服务请求达到上限                      | 关闭不用的终端显示和页面                                                                       |
| agent 异常退出后留下终端会话                                                                                                        | agent 被强制结束或崩溃时不清理终端会话                                          | 见[清理遗留的终端会话](#清理遗留的终端会话)                                                    |
| “此设备已停止调度。”                                                                                                                | agent 无法读取 `tasks/` 中的文件                                                | 见 [agent 重启后的核查](scheduled-tasks.md#agent-重启后的核查)                                 |

### 清理遗留的终端会话

agent 被强制结束或崩溃时（Windows 上包括直接关闭前台 agent 的 PowerShell 窗口），不会清理它的终端会话：

- Linux 和 macOS：会话中的程序继续运行，新启动的 agent 不接管它们。使用示例 systemd 单元或以 agent 为主进程的容器（如[在容器中运行](devices-advanced.md#在容器中运行)中的示例）时，它们随 agent 一起结束；前台运行或使用 launchd 时会留下来。
- Windows：会话中的程序随 agent 一起结束，但会话目录留在运行目录中。

所有系统上，遗留会话目录中的 `pane.json` 都可能含有启动命令。Windows 还会保存 agent 的环境变量。两者都可能包含令牌等敏感内容，分享诊断资料前请检查这些文件。

以运行 agent 的项目用户操作，先核对实际使用的[数据和运行目录](#agent-环境变量)。清理前按[后台运行](devices.md#后台运行)中的相应运行方式停止 agent 及对应服务，并确认该 agent 进程已经退出。本机命令的 `offline` 只说明连接不可用，不能作为进程退出的证明。

Linux 和 macOS 上以项目用户执行：

```sh
RUN_DIR="$HOME/.local/share/kiteline-agent/run"     # 替换为实际运行目录
TMUX_BIN=/opt/kiteline-agent/dist/native/bin/tmux   # 未安装时替换为解包目录下的 dist/native/bin/tmux
if [ -x "$TMUX_BIN" ]; then
  for socket in "$RUN_DIR"/*/tmux.sock; do
    [ -S "$socket" ] || continue
    "$TMUX_BIN" -S "$socket" kill-server 2>/dev/null
    if "$TMUX_BIN" -S "$socket" list-sessions 2>&1 | grep -q 'no server running'; then
      rm -r -- "$(dirname -- "$socket")"
    fi
  done
else
  echo "tmux not found: $TMUX_BIN" >&2
fi
```

`kill-server` 会结束会话中的程序。脚本只在确认 server 已不存在（`no server running`）时才删除会话目录。需要保留某个会话中的程序时，先用 `"$TMUX_BIN" -S <socket> attach-session -t kiteline` 附着进去处理，再执行脚本。

如果缺少 `tmux.sock`，先保留目录。原 tmux server 可能仍在运行。Linux 上可通过进程命令行中的 `-S` 路径和运行账户核实对应的 tmux server，向确认无误的 server 发送 `SIGUSR1` 以重建 socket，再按上面的方法清理。无法确认 server 已退出时不要删除目录。

Windows 上以项目用户在 PowerShell 中执行，删除运行目录中的会话目录：

```powershell
$RunDir = "$env:LOCALAPPDATA\kiteline-agent\run"   # 替换为实际运行目录
Get-ChildItem -LiteralPath $RunDir -Directory |
  Where-Object Name -Match '^[0-9a-f]{16}$' |
  Remove-Item -Recurse -Force
```
