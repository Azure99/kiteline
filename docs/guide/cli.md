# 远程 CLI

[English](cli.en.md)

本文面向在自己电脑的终端中操作工作台设备的拥有者。`kiteline` 经 server 连接选定设备，用工作台签发的凭据认证；设备上的运行与维护使用 `kiteline-agent`，server 管理使用 `kiteline-server`。

## 与 coding agent 协作

需要让 agent 发现内置指南时，可将下面这段话复制到它的说明或 Skill 中。安装程序不会修改相关配置。

同意协作后，指南允许协调者代答任务内目标和影响明确的批准框，自行选择权限和合并任务自己的分支。请事先说清限制。指南要求把批准框里的持久授权留给你，交付时说明代答了什么、调整了哪些环境和权限、实际范围及原因，包括临时调整。设备离线时，应请设备所有者恢复连接，凭据只用于原服务器。这些规则由 agent 判断，CLI 不强制执行。

同一账户运行的程序也能读到保存的登录凭据，甚至在打开指南前就可能把它们交给模型。请只给协作者必需的设备权限，在独立账户或隔离环境中运行不受信任的程序。

```text
Kiteline terminals: to run, watch or coordinate other programs or coding agents on this
or another device, run `kiteline-agent guide` on the device itself or `kiteline guide`
remotely, and follow it. Check remote login with `kiteline auth status`. Do not print
credentials, configuration or the full environment. If the command is missing or signed out, ask me.
```

## 下载

从 [GitHub Releases](https://github.com/Azure99/kiteline/releases) 下载与 server 版本相同、匹配本机系统和架构的 `kiteline-cli-<版本>-<平台>-<架构>` 归档及同名 `.sha256`。支持的系统和架构与[设备 agent](devices.md#支持的系统与准备) 相同；Windows 需要 PowerShell 5.1 或 7.4 及以上 7.x。CLI 包自带 Node。操作远程设备时，本机不需要 Git、tmux 或 agent。要[从本机开工](#从本机开工)，请先接入本机 agent。

### Linux 和 macOS

```sh
KITELINE_VERSION=X.Y.Z  # 替换为 server 版本
KITELINE_PLATFORM=linux # macOS 改为 macos
KITELINE_ARCH=amd64     # ARM64 和 Apple 芯片改为 arm64
name="kiteline-cli-$KITELINE_VERSION-$KITELINE_PLATFORM-$KITELINE_ARCH"
url="https://github.com/Azure99/kiteline/releases/download/v$KITELINE_VERSION"
curl -fLO "$url/$name.tar.gz" &&
  curl -fLO "$url/$name.tar.gz.sha256" &&
  if [ "$KITELINE_PLATFORM" = macos ]; then
    shasum -a 256 -c "$name.tar.gz.sha256"
  else
    sha256sum -c "$name.tar.gz.sha256"
  fi &&
  tar -xpzf "$name.tar.gz" --no-same-owner &&
  export PATH="$PWD/$name/bin:$PATH" &&
  kiteline --version
```

`PATH` 设置只对当前终端生效；新终端中重新设置，或使用解包目录中的完整路径。保留整个包目录，入口依赖包内的 runtime。macOS 上用浏览器下载的归档被系统隔离时，按[手工安装](devices-advanced.md#手工安装)中的方法移除隔离属性。

### Windows

在 PowerShell 中执行：

```powershell
$version = 'X.Y.Z' # 替换为 server 版本
$package = "kiteline-cli-$version-windows-amd64"
$url = "https://github.com/Azure99/kiteline/releases/download/v$version"
& {
  $ErrorActionPreference = 'Stop'
  Invoke-WebRequest -UseBasicParsing "$url/$package.zip" -OutFile "$package.zip"
  Invoke-WebRequest -UseBasicParsing "$url/$package.zip.sha256" -OutFile "$package.zip.sha256"
  $expected = (Get-Content "$package.zip.sha256" -Raw).Trim().Split(' ')[0]
  if ((Get-FileHash "$package.zip" -Algorithm SHA256).Hash -ine $expected) { throw 'Checksum mismatch' }
  Expand-Archive -LiteralPath "$package.zip" -DestinationPath .
  Set-ExecutionPolicy -Scope Process Bypass -Force
  $env:Path = (Resolve-Path -LiteralPath ".\$package\bin").Path + ';' + $env:Path
  kiteline.ps1 --help
}
```

当前 PowerShell 和它启动的进程都会继承这些设置。要让设备 agent 使用原有执行策略，请从开始菜单另开 PowerShell 窗口启动。下文的 `kiteline` 在 Windows 上换成 `kiteline.ps1`，不需要管理员权限；交互接续必须经 `.ps1` 入口，由它恢复本机终端状态。

用管道把 token 传给 CLI 时，要启动独立的 PowerShell 进程，token 才会成为 CLI 的标准输入；直接把管道接到脚本不行。文本或 JSON 参数直接传给 `& $cli`，避免外层 PowerShell 再解析引号：

```powershell
$cli = 'C:\包目录\bin\kiteline.ps1'
$shell = (Get-Process -Id $PID).Path
Get-Content -Raw credential.txt | & $shell -NoProfile -ExecutionPolicy Bypass -File $cli auth login --server https://desk.example --token-stdin
$reply = & $cli targets --json
$reply | ConvertFrom-Json
```

### 使用 agent 包中的 CLI

agent 发布包也带有同一个 CLI：`bin/kiteline`（Windows 为 `bin/kiteline.ps1`），与 agent 共用 Node。安装 agent 后它位于 `/opt/kiteline-agent/bin/kiteline` 或 `C:\Program Files\kiteline-agent\bin\kiteline.ps1`，随 agent 程序包一起升级和卸载，不注册全局 `kiteline` 命令；升级或卸载 agent 前先等这里的 CLI 调用结束。移除程序包不会撤销 CLI 凭据。

独立 CLI 的升级：校验并解开新版本归档，改用新入口，删除旧目录。

## 接入

### 签发凭据

在工作台的 **设置 → CLI 接入 → CLI 凭据** 中，填写名称、选择一台或多台设备，再填写有效天数或选择 **无到期**。token 只显示这一次，server 只保存摘要。

凭据能以 agent 运行账户的权限操作选定设备，工作区不是沙箱；它不能管理设备登记、绑定码或其他凭据。设备 agent 使用的绑定码是另一种凭据。

### 登录

```sh
kiteline auth login --server https://desk.example
# 没有终端时必须明确指定输入来源：
kiteline auth login --server https://desk.example --token-stdin < credential.txt
kiteline auth status
```

- 第一种写法只在终端中提示粘贴 token；没有终端时立即报错。核验成功后才保存。
- 凭据保存在 `~/.kiteline/credentials.json`，用 `KITELINE_CLI_HOME` 可以指定其他目录。Linux 和 macOS 上新建的目录为 0700、文件为 0600；Windows 沿用所在用户目录的权限。不要把凭据放进共享目录或版本库。
- 也可以成组设置 `KITELINE_URL` 和 `KITELINE_TOKEN`，它们优先于保存的凭据；只设置其中一个会报错，不会补用文件中的另一个值。
- CLI 使用 `HTTPS_PROXY`、`HTTP_PROXY`、`ALL_PROXY`、`NO_PROXY`（及小写形式）和 `NODE_EXTRA_CA_CERTS`。它不跟随重定向，`--server` 要写准确的工作台地址。

### 退出与撤销

- `auth logout` 撤销当前 token，并删除正在使用的本地凭据文件。token 已失效时也会清除本地文件；网络结果不明时保留文件。使用环境变量凭据时，退出不删除磁盘上的凭据，环境变量要自行移除。
- 在签发凭据的对话框中可以撤销任一凭据。撤销会断开该凭据的连接，不结束共享的终端，也不撤回已经发送的输入；其他凭据继续有效。
- [重置拥有者密码](server.md#重置初始化-token-与密码)会使全部 CLI 凭据失效。

## 从本机开工

用运行 agent 的同一系统账户，在项目目录的交互终端中执行。agent 要在线，CLI 要[登录](#登录)同一个 server，凭据须允许操作本机。独立 CLI 使用标准安装位置的同版 agent。手工解包时用 [agent 包中的 CLI](#使用-agent-包中的-cli)，自定义了 `KITELINE_AGENT_HOME` 或 `KITELINE_AGENT_RUN_DIR` 时沿用 agent 的设置。`here` 忽略 `.kiteline.json`。

```sh
kiteline here
kiteline here --name checkout -- claude --resume
```

- 不带参数时，按编号接回一个活着的终端，或选 **New Shell** 从当前目录启动。目录属于多个工作区时先选工作区。目录尚未登记时，确认后才把当前目录登记为工作区。
- 在 `--` 后指定程序和参数会直接新建终端。默认用程序名命名，可用 `--name` 改名。程序使用 agent 的环境，按 agent 的 `PATH` 或指定路径查找，不展开 Shell 别名。Windows 上用 `kiteline.ps1 here --name checkout '--' claude.exe --resume`。运行脚本时请写出解释器，例如 `pwsh.exe -File .\build.ps1`。
- 按 `Ctrl+B d` 离开，程序继续运行。用打印的网址在工作台接手，或在同一工作区重新执行 `kiteline here`。通过 `here` 成功接回后，选择时已有且仍然有效的提醒会标为已到访。用网址打开时，按[工作台的到访规则](usage.md#提醒与系统通知)处理。
- 原启动子目录删除或重建后，可从同一工作区的其他目录接回。发现工作区根目录被移走或替换时，`here` 会拒绝接回。确认原工作树和终端后，可用提示的 `terminal attach` 命令按 ID 进入原终端。
- 在选择时按回车取消或正常离开都返回 0。程序结束时打印并返回其退出码。无法确认退出码时显示 `unknown` 并返回 3。交互命令要求 stdin 和 stdout 都是 TTY，不接受 `--json`。

## 接续已有终端

在工作台会话菜单中选择“在 CLI 中接续”，复制带完整目标 ID 的命令，在已登录此 server 的本机终端执行。尚未接入时可打开“安装与登录”。也可以手工指定目标：

```sh
kiteline terminal attach --device DEVICE_ID --workspace WORKSPACE_ID --session SESSION_ID
# 当前目录已有 .kiteline.json 时：
kiteline terminal attach
```

- 需要在真实终端中运行（stdin 和 stdout 都是 TTY），不接受 `--json`。不新建 Shell。
- 连接后直接输入：`Ctrl+C` 发给远端程序，`Ctrl+B d` 脱离，`Ctrl+B [` 进入 tmux 历史复制模式，`Ctrl+B Ctrl+B` 发送 Ctrl+B。
- 输入和终端尺寸与工作台共享，没有输入独占，同时输入的字符会交错。
- 脱离或断线只结束本次连接，会话继续运行。本机终端长时间跟不上输出时，连接报错结束，重新执行 attach 即可接续当前画面；Windows 上所在终端一直不读取输出时，入口可能一直等待。
- 正常脱离返回 0，这不是远端命令的退出码。

## 选择目标

```sh
kiteline targets
kiteline workspace list --device DEVICE_ID
kiteline terminal list --device DEVICE_ID --workspace WORKSPACE_ID
```

`targets` 列出设备和工作区的完整 ID、名称、在线状态和路径；离线设备的工作区路径来自最后一次快照。`workspace list` 列出一个设备的工作区元数据；`terminal list` 需要设备在线。名称相同时用完整 ID 区分，CLI 不按名称猜测。

接手已有任务时，先用 `terminal list --json` 查看当前报告和最近的退出结果。查看[字段含义和保留范围](reference.md#终端与工作区)。最近有输入或输出时，先用 `terminal snapshot` 看清画面。单看时间无法判断是谁在操作，或任务是否已经完成。

在当前目录放一个 `.kiteline.json`，可以省去反复输入目标：

```json
{ "device": "DEVICE_ID", "workspace": "WORKSPACE_ID", "session": "SESSION_ID" }
```

用 UTF-8 保存该文件；PowerShell 中可用 `Set-Content -Encoding UTF8` 写入。

CLI 只读取当前目录中的这个文件，不向上级目录查找。命令行参数逐项覆盖文件中的值，不回写文件。不需要会话的命令忽略其中的 `session`，具体规则见各命令的 `--help`。

## 用短命令操作终端

```sh
kiteline terminal create --name work
# 把返回的会话 ID 写入当前目录的 .kiteline.json 后：
kiteline terminal snapshot
kiteline terminal send --session SESSION_ID --text 'pwd; git status --short' --enter
kiteline terminal wait --after EPOCH:SEQ
kiteline terminal snapshot --tail 40
kiteline web url
```

每次调用都是独立的短命令，终端和 Shell 状态保留在设备上。目标规则见[参考](reference.md#终端与工作区)。

一次性命令可用 `kiteline terminal create --command './ci-check.sh' --wait --json`。命令失败或超时但收到画面时，CLI 也返回 0。先确认 `result.reason` 为 `ended`，再检查 `result.exitCode`。管理调用退出码规则见[参考](reference.md#终端与工作区)。创建成功、尚未确认结束时观察失败，应保留 `partial` 结果中的会话 ID 并继续观察，不要重新启动同一命令。

- `terminal send` 成功表示输入已进入终端队列。用 `snapshot` 或 `wait` 观察执行结果。超时返回 `unknown` 时，即使只发了一个字，输入和附加的回车也可能稍后生效。CLI 不会自动重发。请先核对画面和实际结果，不要直接重发。
- `terminal wait` 默认等程序退出；总时限到后，原样执行打印的核查命令直到 `ended`。等待常驻程序的新动静时，用 `--after` 或 `--any`。
- `terminal resize` 会改变所有客户端共享的终端尺寸。
- 远程 `kiteline` 不提供 Git 和定时任务命令。请在设备终端中使用 Git 和 `kiteline-agent schedule`。
- `kiteline web url` 返回同一终端在工作台中的链接，`web url --path PATH` 返回文件链接（不检查文件是否存在）。

人和自动化共用终端时，先查看画面。有未写完的内容就留给对方处理。发送时带上同会话最新快照 `input` 的 `--if-input EPOCH:INPUTSEQ`。此后网页、两套 CLI 或附着客户端写入过内容，或者录制重新建立，整笔输入都会被拒绝。遇到冲突先重读画面。对方可能只回答了一次，程序已经换了问题。连续输入中的短暂停顿不代表对方已经离开。没带条件的发送不会自动检查半稿。

条件输入（`--if-input`）、样式区间（`--attrs`）和各项期限见 `kiteline terminal <命令> --help`，机制见[远程观察](../design/terminal.md#远程观察)。

与常驻程序协作时，可以等到下一次值得查看画面的变化。用上次 `terminal send --json` 的 `result.before` 或 `terminal snapshot --json` 的 `result.position` 组成 `EPOCH:SEQ`。

```sh
kiteline terminal wait --session SESSION_ID --after EPOCH:SEQ --json
kiteline terminal wait --any FIRST_ID=FIRST_EPOCH:SEQ,SECOND_ID=SECOND_EPOCH:SEQ --json
```

多终端等待要给每个会话各自的位置。查看 `result.sessionId` 和 `result.reason`。下一次只把本次返回的会话推进到 `result.snapshot.position`，其他会话沿用各自的原位置。

- `report` 或 `notice` 表示出现了新的程序报告或普通通知。查看 `result.record` 和 `result.notice`，同一批输出可能同时有两种。用返回的画面和当前 `programStatus` 核实程序接下来需要什么。
- `quiet` 表示给定位置之后有过输出，随后安静了一段时间。安静或程序报告完成都不能证明任务成功。
- `ended` 表示会话已结束。检查 `exitCode` 和[结束结果](reference.md#终端与工作区)，将它从下次等待中移除。
- `timeout` 时可原样执行打印的核查命令。遇到 `reset`，先查看画面，再决定是否从新位置继续。

### 本机终端命令

在设备上可通过正在运行的本机 agent 操作终端，无需远程凭据。以下示例要求目标终端位于 POSIX Shell 提示符，先输出一行标记，再等待该标记：

```sh
kiteline-agent terminal snapshot --workspace WORKSPACE_ID --session SESSION_ID --json
kiteline-agent terminal send --workspace WORKSPACE_ID --session SESSION_ID --text 'printf "%s%s\n" kiteline- ready' --enter
kiteline-agent terminal wait --workspace WORKSPACE_ID --session SESSION_ID --contains 'kiteline-ready' --timeout-ms 30000 --json
```

三条命令均选择同一工作区和会话。`kiteline-agent terminal --help` 不需要 agent 运行。目标默认值、输出与期限见[参考](reference.md#终端与工作区)。用快捷方式新建终端时，两入口都使用 `terminal create --shortcut ID`。

### 记录不可用时

默认的退出等待遇到记录不可用会继续等，规则见[参考](reference.md#终端与工作区)。其他观察命令返回 `recording_unavailable` 时，终端程序通常仍在运行，attach 照常可用。设备会自动恢复记录，保留设备上的滚屏历史。也可用远程 `kiteline terminal recover` 立即发起恢复。受理后用 `kiteline terminal snapshot` 确认记录可用。本机 CLI 没有 `recover` 子命令。

活会话超过 1 MiB 的观察返回 `limit_exceeded`，终端继续运行；减少 `--tail`、去掉 `--attrs` 或缩小终端后再试。已结束会话的保留结果规则见[参考](reference.md#终端与工作区)。

## 传输文件

```sh
kiteline files download 'notes/设计.md' --output ./design.md
kiteline files upload 'notes/设计副本.md' --file ./design.md
kiteline web url --path 'notes/设计副本.md'
```

- 远端路径相对选定的工作区，使用 `/` 分隔，不能是绝对路径或含 `..`；本地路径用 `--output` 或 `--file` 指定。
- 下载不覆盖已有的本地文件。下载失败时可能留下空文件或部分内容，不能当作完整文件使用。
- 上传默认只创建新文件。目标已存在时返回冲突，诊断中给出可用于替换的版本；确认要替换时再执行 `kiteline files upload 'notes/设计副本.md' --file ./design.md --replace-version VERSION`。这个版本用于检查替换目标，不能证明你下载之后没人改过。
- 上传替换符号链接本身，下载跟随链接。
- 上传结果未确认时文件可能已经写入；先下载或在终端中检查，CLI 不会自动重传。

## 输出与退出码

管理调用的退出码、显式目标规则、结束结果和核查命令字段见[终端与工作区参考](reference.md#终端与工作区)。文件传输连续 120 秒没有进展时结束。`--help` 和 `--version` 不需要连接 server。
