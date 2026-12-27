# 参考

[English](reference.en.md)

[命令行结果、退出码与核查](#命令行结果退出码与核查)供写脚本时查阅。设备离线请从[常见问题](#常见问题)查起。单个文件传不上去时，先看[文件限额](#文件)。

## kiteline-server 命令

`kiteline-server --help` 查看用法，`--version` 查看版本，两者都单独执行。命令行的 `--data-dir` 优先于 `KITELINE_DATA_DIR`。未知参数或子命令退出 1。

| 命令             | 用途                                                                                    |
| ---------------- | --------------------------------------------------------------------------------------- |
| `serve`（默认）  | 启动 server，收到 `SIGINT` 或 `SIGTERM` 后停止                                          |
| `setup-token`    | 生成新的初始化 token，只打印 token                                                      |
| `reset-password` | 重置拥有者密码，使全部登录会话和 CLI 凭据失效。终端输入不回显，也可从标准输入读一行密码 |

这三条命令独占 SQLite 数据库。运行后两条命令或用外部工具直接读取数据库前先停止 server，见[重置初始化 token 与密码](server.md#重置初始化-token-与密码)。

Docker 镜像的入口是 `kiteline-server`。在 `compose.yaml` 所在目录执行 `docker compose run`，在服务名后写子命令，沿用启动时的 `KITELINE_VERSION` 和 `KITELINE_IMAGE`。

### 健康检查

`GET /healthz` 返回 `{"status":"ok","version":"<版本>"}`，无需登录。

## kiteline-agent 命令

`kiteline-agent --version` 显示版本。用 `kiteline-agent --help` 查安装、升级、卸载和绑定参数，其他命令可用 `kiteline-agent <命令> --help` 离线查阅。项目用户是安装时指定的系统账户。

| 命令                                                               | 执行者        | 对运行状态的要求                         |
| ------------------------------------------------------------------ | ------------- | ---------------------------------------- |
| [`install`](devices-advanced.md#手工安装)                          | root 或管理员 | 无                                       |
| [`upgrade`](devices.md#升级-agent)、[`uninstall`](devices.md#卸载) | root 或管理员 | 停止 agent，等使用这份安装的其他命令退出 |
| `bind`                                                             | 项目用户      | 停止使用同一数据目录的 agent             |
| `check`、`doctor`、`guide`                                         | 项目用户      | 无                                       |
| `run`                                                              | 项目用户      | 启动 agent                               |
| 工作区、终端、定时任务等管理命令                                   | 项目用户      | agent 必须在运行                         |

**停止 agent 会结束这台设备上的全部终端和正在运行的定时任务。** 请先保存工作。前台运行时，Linux 和 macOS 用 `SIGINT`、`SIGTERM` 或 `SIGHUP` 停止，Windows 用 Ctrl-C 或 Ctrl-Break。服务见[后台运行](devices.md#后台运行)。

- `bind` 从终端或标准输入读取一次性绑定码，保存 server 的协议、主机和端口，用主机名登记设备。`--if-unbound` 遇到已有绑定会报错并保留原身份。
- `check` 检查随包组件、[系统要求](devices.md#支持的系统与准备)、目录可写性及运行目录长度。`doctor` 还可诊断运行中的 agent，有 `[error]` 时退出 1。
- Linux 和 macOS 用 `sudo` 调用已安装的入口时，写全 `/usr/local/bin/kiteline-agent`。Windows 安装、升级和卸载使用独立的 PowerShell 脚本，见上表。
- 直接从解包目录运行时，**核查命令**中的 `kiteline-agent` 也要换成包内入口。Linux 和 macOS 用 `./bin/kiteline-agent`，Windows 用 `.\command\kiteline-agent.exe`。

Windows 也可用以下方式捕获、管道传递或重定向诊断输出。启动 agent 时请用 `kiteline-agent run`，直接套用下面的脚本参数会把 `Bypass` 传给终端和定时任务。

```powershell
& (Join-Path $PSHOME $(if ($PSVersionTable.PSVersion.Major -eq 5) { 'powershell.exe' } else { 'pwsh.exe' })) -NoProfile -ExecutionPolicy Bypass -File (Join-Path ([Environment]::GetFolderPath('CommonApplicationData')) 'kiteline-agent/kiteline-agent.ps1') doctor
```

## 命令行结果、退出码与核查

`kiteline` 和 `kiteline-agent` 的管理命令按下表退出。选项、默认时限和返回字段见各命令的 `--help`。

| 退出码 | 含义                                                                           | 下一步               |
| ------ | ------------------------------------------------------------------------------ | -------------------- |
| 0      | 调用成功。**终端里的命令失败，或等待超时但收到画面，也返回 0**                 | 核对实际结果         |
| 1      | 操作失败（包括设备返回 `invalid_argument`）、离线或只完成了一部分（`partial`） | 有核查命令时先执行它 |
| 2      | 命令用法或本地配置有误                                                         | 改正后再试           |
| 3      | 结果未确认（`unknown`）。写请求发出后丢失回执，操作可能已生效                  | 先核查，别直接重发   |

**测试通过才部署。** 用 `terminal create --wait --json` 时，要求 CLI 退出 0，且 stdout 是有效 JSON，同时满足下面三个条件。这个 Shell 脚本用 `jq` 判断。终端创建后，CLI 的等待时间设为 30 分钟。超时不会停止测试。未通过时只打印核查需要的字段，避免把终端画面写进日志。把部署命令写在 `then` 下面，替换打印 `Tests passed` 的那一行。

```sh
if reply=$(kiteline terminal create --device DEVICE_ID --workspace WORKSPACE_ID \
  --command './ci-check.sh' --wait --timeout-ms 1800000 --json) &&
  printf '%s\n' "$reply" | jq -e '
    .outcome == "succeeded" and .result.reason == "ended" and .result.exitCode == 0
  ' >/dev/null
then
  printf '%s\n' 'Tests passed'
else
  printf '%s\n' "$reply" | jq -c '{
    outcome, reason: .result.reason, exitCode: .result.exitCode,
    code: .error.code, sessionId: .result.sessionId,
    verification, sessionVerification, verificationNote
  }' >&2
  exit 1
fi
```

脚本未通过检查时，查看打印的结果，再决定是否继续等待。测试脚本本身也要传出失败的退出码。例如 `./test.sh | tee log` 默认只返回 `tee` 的结果。屏幕里的旧文字、输入回显、安静下来或程序自报完成都不能证明测试通过。

- **输出。** `--json` 在 stdout 输出一个对象，成功为 `{outcome,result}`，失败为 `{outcome,error,result?}`，还可能包含核查命令。创建并等待时，会话 ID 还会写到 stderr，不要合并两路输出。
- **等待。** 收到 `reason=timeout` 时，程序可能还在运行。连画面都没收到就超时则报 `error.code=timeout`，退出 1。创建已确认但观察失败会返回 `partial`。都应按原会话 ID 续查，不要重新创建。
- **核查。** 文本模式看 stderr，JSON 看顶层 `verification`。创建时还要看 `sessionVerification` 和 `verificationNote`。按提示执行所有核查命令，即使列表为空也要按 ID 查。查不到记录不能证明命令从未执行或已经退出。
- **执行进度。** `terminal send` 成功只表示输入已排队。`schedule run` 成功只表示已受理，`schedule status` 成功只表示查到记录。请核对运行状态是否为 `succeeded`。
- **交互命令。** `kiteline here` 返回程序的退出码，无法确认时返回 3，取消选择或正常脱离时返回 0。`terminal attach` 正常脱离也返回 0。
- **完整输出。** 让命令把输出写到文件。agent 在内存里只保留最近移出会话列表的 64 条结束结果，包括退出码和能取得的最后一屏，不含滚屏。每条最多 512 KiB，画面可能被裁剪。重启 agent 后这些结果会丢失。

远程命令的 `KITELINE_URL`、`KITELINE_TOKEN`、`KITELINE_CLI_HOME` 见 [CLI 登录](cli.md#登录)。Kiteline 终端内的 `KITELINE_WORKSPACE_ID`、`KITELINE_SESSION_ID` 见[本机命令](cli.md#用短命令操作终端)。`KITELINE_TASK_ID`、`KITELINE_TASK_REVISION` 见[定时任务](scheduled-tasks.md#创建与编辑)。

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

自定义目录要放在程序目录外。系统安装在升级和卸载时会移除整个原程序目录。`run`、本机命令和后台服务必须解析到同一组目录，否则本机命令找不到正在运行的 agent。运行目录路径的长度有上限（见[限额](#限额)），超出时报错 `KITELINE_AGENT_RUN_DIR is too long`。

执行网页生成的接入命令（以及 Windows 上的升级命令）前，在当前 Shell 中取消这两个变量，否则命令报错 `… uses the installation configuration`。自定义目录在 Linux 和 macOS 上写入[目录配置文件](#目录配置文件)，在 Windows 上由 `install` 的 `--data-dir`、`--run-dir` 决定。

### 目录配置文件

新装时，`install` 在文件不存在时创建它，写入一行注释和 `KITELINE_AGENT_HOME`；文件已存在时内容不变。无论哪种情况，`install` 都把属主设为 `root`、属组设为项目用户的主组、权限设为 `0640`，修改需要 root 权限。agent 只读取 `KITELINE_AGENT_HOME` 和 `KITELINE_AGENT_RUN_DIR` 两个键。随包的 systemd 示例还会加载文件中其他有效的环境变量。

```sh
# 替换为实际目录
KITELINE_AGENT_HOME="/srv/kiteline/agent"
KITELINE_AGENT_RUN_DIR="/srv/kiteline/run"
```

每个键最多出现一次，整行必须是 `KEY="/绝对路径"`：从行首开始，不加 `export`，路径用双引号包住，不含引号、反斜杠或行尾注释。服务的其他环境变量在服务配置中设置，见[后台运行](devices.md#后台运行)。

### 其他变量

| 变量                                                            | 作用                                                                                                                         |
| --------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| `HTTPS_PROXY`、`HTTP_PROXY`、`ALL_PROXY`、`NO_PROXY` 及小写形式 | agent 连接 server 时使用的出站代理，见[出站代理与证书](devices-advanced.md#出站代理与证书)                                   |
| `NODE_EXTRA_CA_CERTS`                                           | server 使用私有 CA 签发的证书时，指定 CA 证书文件（仅 Linux、macOS），见[出站代理与证书](devices-advanced.md#出站代理与证书) |
| `LANG`、`LC_ALL`、`LC_CTYPE`                                    | Linux 和 macOS 的 `check` 和 `doctor` 要求字符集为 UTF-8                                                                     |
| `PATH`                                                          | agent 从中查找 Git、SSH 和 Windows 的 `pwsh.exe`                                                                             |
| `SSH_AUTH_SOCK`                                                 | Linux、macOS 上的 `doctor` 检查它指向可访问的 socket；Git 通过它使用 SSH agent                                               |

终端会话和定时任务继承 agent 进程的环境。修改环境后需要重启 agent 才生效。**重启会结束这台设备上的全部终端和正在运行的定时任务**，请先保存工作。

## agent 配置文件

在设备的 [agent 数据目录](#agent-环境变量)中创建或编辑 `config.json`。可设置 `shell` 和 `limits`，两项都可省略。要把单个文件的[上传和下载上限](#文件)调到 4 GiB，可在 `limits` 中按字节填写 `transferBytes`。已有配置时保留其他设置。

```json
{
  "limits": {
    "transferBytes": 4294967296
  }
}
```

修改后重启 agent 才生效。**重启会结束这台设备上的全部终端和正在运行的定时任务**，请先保存工作。配置无效时，读取它的命令也会失败。agent 未运行时可用 `kiteline-agent doctor` 检查磁盘上的配置。

上传大文件时，设备要有空间写下整个临时文件，替换时还要同时容纳原文件。大文件也会更久占用带宽和传输名额。[反向代理](server.md#常见错误)可能另有限制。

### shell

`shell` 是终端会话和定时任务使用的 Shell，必须是绝对路径。Linux 和 macOS 默认使用项目用户在系统账户数据库中的登录 Shell，账户的 Shell 为空时用 `/bin/sh`。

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

要调整限额，在 [agent 配置文件](#agent-配置文件)的 `limits` 下填写配置列中的键名。调高并发和内存相关限额时，先确认设备资源够用。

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

| 项目                           | 值                                                                   | 配置                        |
| ------------------------------ | -------------------------------------------------------------------- | --------------------------- |
| 每台设备的终端会话             | 32                                                                   | `terminalSessionsPerDevice` |
| Web/短命令单次粘贴和待发送输入 | 256 KiB                                                              | `terminalInputBytes`        |
| 新会话滚屏行数                 | 默认 5,000，可设 0 至 50,000                                         | 网页“终端设置”              |
| 运行目录路径                   | 76 字节（UTF-8）                                                     | 固定                        |
| 程序通知标题 / 正文            | 192 / 2048 字节（UTF-8）。普通通知超限时截断，程序报告超限时整条忽略 | 固定                        |

### 文件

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

调整上限前，见 [agent 配置文件](#agent-配置文件)中的示例和代价。

### Git

| 项目                    | 值                                                   | 配置              |
| ----------------------- | ---------------------------------------------------- | ----------------- |
| 一页 Git 状态或差异清单 | 至多 500 项，且不超过 512 KiB；路径较长时会提前分页  | 固定              |
| 单个 Diff 内容          | 超过 2,000 行或约 512 KiB 时，只显示前 32 KiB 原文   | 固定              |
| 提交中的文件全文        | UTF-8 原文和 JSON 结果均不超过 512 KiB，超限无法打开 | 固定              |
| 写操作时限              | 10 分钟                                              | `gitWriteTimeout` |

分支过多或引用名过长时，比较菜单可能缺少分支。默认基准的引用名过长时，页面会另选基准。请核对实际选中的两端。

写操作包括暂存、取消暂存、丢弃、提交、分支操作、fetch、pull、push，以及继续或中止进行中的操作。时限从设备收到请求起算，包含排队时间。到期开始取消，等待进程退出可能更久。

### 定时任务

| 项目                     | 值                           | 配置                   |
| ------------------------ | ---------------------------- | ---------------------- |
| 每台设备的任务数         | 100                          | `tasksPerDevice`       |
| 每台设备同时运行         | 4                            | `taskRunsPerDevice`    |
| 每个任务保留的已结束记录 | 20，含已跳过的记录           | `taskHistoryRuns`      |
| 每次运行的输出           | 1 MiB，stdout 与 stderr 合计 | `taskOutputBytes`      |
| 设备上保留的输出总量     | 128 MiB                      | `taskOutputTotalBytes` |
| 命令                     | 16 KiB                       | 固定                   |
| 计划时刻的迟到容差       | 5 秒                         | 固定                   |
| 停止时从 TERM 到 KILL    | 5 秒                         | 固定                   |

### 连接与请求

| 项目                       | 值                                                        | 配置         |
| -------------------------- | --------------------------------------------------------- | ------------ |
| 一般设备操作时限           | 30 秒                                                     | `rpcTimeout` |
| 每条设备控制连接的并发请求 | 终端等待合计 32，其他请求另有 32。本机 IPC 不占这些名额。 | 固定         |
| 每台设备的数据通道         | 128，终端显示、文件传输和开发服务请求合计                 | 固定         |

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

| 文件                               | 内容                                                        |
| ---------------------------------- | ----------------------------------------------------------- |
| `agent.json`                       | 工作区、快捷方式、终端设置                                  |
| `connection.json`                  | server 地址、设备 ID 和设备凭据，Linux、macOS 上权限 `0600` |
| `config.json`                      | 手工创建的配置，见 [agent 配置文件](#agent-配置文件)        |
| `tasks/`                           | 定时任务：`TASK_ID.json`、`RUN_ID.stdout`、`RUN_ID.stderr`  |
| `process.lock`                     | agent 运行或绑定时持有的锁                                  |
| `run/`                             | 默认的运行目录                                              |
| `launchd.log`、`launchd-error.log` | 使用 launchd 示例时的日志                                   |

Linux 和 macOS 上，新建的数据目录权限为 `0700`，已有目录保留原权限；Windows 上只允许项目用户、SYSTEM 和管理员访问。备份设备时保留 `connection.json`、`agent.json`、`config.json` 和 `tasks/`。

### 文件写入残留

保存、上传或复制中断后，项目内可能留下 `.kiteline-<UUID>.tmp`。先保存工作，再停 agent。停机会结束这台设备上的全部终端和正在运行的定时任务。核对内容与来源后再处理残留文件。

### 运行目录

| 文件                   | 内容                                                                   |
| ---------------------- | ---------------------------------------------------------------------- |
| `agent.sock`           | 本机命令连接 agent 的 socket（Linux、macOS）                           |
| `agent.sock.lock`      | 同一运行目录只允许一个 agent 的锁（Linux、macOS）                      |
| `agent.lock`           | 同一运行目录只允许一个 agent 的锁（Windows）                           |
| `SESSION_ID/tmux.sock` | 该终端会话的 tmux socket                                               |
| `SESSION_ID/pane.json` | 工作目录及标识、Shell 和完整启动参数（含命令），Windows 还保存环境变量 |

agent 在释放会话登记后删除对应的 `SESSION_ID/` 目录。

### server

| 路径                                       | 内容                                     |
| ------------------------------------------ | ---------------------------------------- |
| `/opt/kiteline-server/`                    | 原生包的程序目录                         |
| `/opt/kiteline-server/bin/kiteline-server` | 原生包的命令入口                         |
| `/etc/kiteline-server.env`                 | 原生部署的环境变量文件                   |
| `/var/lib/kiteline/kiteline.sqlite`        | 数据库，WAL 模式，备份请复制整个停机目录 |

Docker 部署中，server 数据目录是容器内的 `/var/lib/kiteline`，默认对应 Compose 卷 `kiteline_server-data`。备份方法见[备份与恢复](server.md#备份与恢复)。

## 常见问题

**设备离线**时，先在设备上用项目用户执行 `kiteline-agent doctor`。agent 在运行时，看 `server` 一项的连接状态和最近一次错误。提示 `Runtime environment has not been checked` 时，先核对进程、系统账户和[运行目录](#agent-环境变量)。网页能打开、终端和设备都连不上时，也请检查[反向代理](server.md#常见错误)。

| 现象或报错                                                                                                                          | 处理                                                                                          |
| ----------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------- |
| 设备显示“版本不匹配”或日志有 `HTTP 426`                                                                                             | [升级 agent](devices.md#升级-agent)                                                           |
| `Device is not bound`                                                                                                               | 先检查 `KITELINE_AGENT_HOME` 是否指向原数据目录。确实未绑定时再[接入设备](devices.md)         |
| `HTTP 401. Invalid device credentials` 或 `4003: device_deleted`                                                                    | 设备已删除或凭据属于其他 server。确认地址后[重新绑定](devices.md#重新绑定)                    |
| `4001: connection_replaced`                                                                                                         | 另一个 agent 用了同一份凭据。若复制过机器或容器，请在副本上[重新绑定](devices.md#重新绑定)    |
| `Agent directory is already locked`，Windows 为 `Agent data directory is already locked` 或 `Agent run directory is already locked` | 已有进程占用同一数据目录或运行目录。核对服务和进程，别重复启动                                |
| 本机命令报 `failed [offline]`                                                                                                       | 检查 agent 是否在运行、账户和目录是否一致。这条报错不能证明进程已退出                         |
| `Device channel limit reached`                                                                                                      | 关闭不用的终端显示和开发服务页面，等传输结束                                                  |
| 终端已退出却还占名额，或工作区无法移除                                                                                              | 在 `terminal list` 确认该会话是 `ended (cleanup pending)`，再对它执行 `terminal end` 重试清理 |
| agent 异常退出或清理失败后留下终端                                                                                                  | [清理遗留的终端会话](#清理遗留的终端会话)                                                     |

若终端清理重试仍无效，先另存需要的结束结果，再重启 agent 释放登记。**重启会结束这台设备上的全部终端和正在运行的定时任务，并丢失内存里的结束结果。** 停止时报清理失败，要等原 agent 退出，并检查是否还有遗留的 tmux 进程。

### 清理遗留的终端会话

agent 被强制结束或崩溃时（Windows 上包括直接关闭前台 agent 的 PowerShell 窗口），不会清理它的终端会话：

- Linux 和 macOS：会话中的程序继续运行，新启动的 agent 不接管它们。使用示例 systemd 单元或以 agent 为主进程的容器（如[在容器中运行](devices-advanced.md#在容器中运行)中的示例）时，它们随 agent 一起结束；前台运行或使用 launchd 时会留下来。
- Windows：会话中的程序随 agent 一起结束，但会话目录留在运行目录中。

所有系统上，遗留会话目录中的 `pane.json` 都可能含有启动命令。Windows 还会保存 agent 的环境变量。两者都可能包含令牌等敏感内容，分享诊断资料前请检查这些文件。

以运行 agent 的项目用户操作，先核对实际使用的[数据和运行目录](#agent-环境变量)。**停止 agent 会结束这台设备上的全部终端和正在运行的定时任务。** 清理前按[后台运行](devices.md#后台运行)中的相应运行方式停止 agent 及对应服务，并确认该 agent 进程已经退出。本机命令的 `offline` 只说明连接不可用，不能作为进程退出的证明。

以下批量清理命令只适用于这份 agent 独用的运行目录。

Linux 和 macOS 上，`kill-server` 会关闭遗留会话。忽略挂断信号的程序可能继续运行，删除工作文件前先核对。需要保留时，先用包内的 `tmux -S /实际路径/tmux.sock attach-session -t kiteline` 进入会话处理。

`RUN_DIR` 换成实际运行目录。未系统安装时，`TMUX_BIN` 换成解包目录下的 `dist/native/bin/tmux`。

```sh
RUN_DIR="$HOME/.local/share/kiteline-agent/run"
TMUX_BIN=/opt/kiteline-agent/dist/native/bin/tmux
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

脚本只在确认 server 已不存在（`no server running`）时才删除会话目录。

如果缺少 `tmux.sock`，先保留目录。原 tmux server 可能仍在运行。Linux 上可通过进程命令行中的 `-S` 路径和运行账户核实对应的 tmux server，向确认无误的 server 发送 `SIGUSR1` 以重建 socket，再按上面的方法清理。无法确认 server 已退出时不要删除目录。

Windows 上以项目用户在 PowerShell 中执行，删除运行目录中的会话目录：

```powershell
$RunDir = "$env:LOCALAPPDATA\kiteline-agent\run"   # 替换为实际运行目录
Get-ChildItem -LiteralPath $RunDir -Directory |
  Where-Object Name -Match '^[0-9a-f]{16}$' |
  Remove-Item -Recurse -Force
```
