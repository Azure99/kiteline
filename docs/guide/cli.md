# 远程 CLI

[English](cli.en.md)

`kiteline` 用[工作台签发的凭据](#接入)通过 server 操作设备。可以[从本机开工](#从本机开工)、[接续已有终端](#接续已有终端)或[传输文件](#传输文件)。写脚本时请先看[命令行结果、退出码与核查](reference.md#命令行结果退出码与核查)。

## 下载

从 [GitHub Releases](https://github.com/Azure99/kiteline/releases) 下载与 server 版本相同、匹配本机系统和架构的 `kiteline-cli-<版本>-<平台>-<架构>` 归档及同名 `.sha256`。支持的系统和架构与[设备 agent](devices.md#支持的系统与准备) 相同；Windows 需要 PowerShell 5.1 或 7.4 及以上 7.x。CLI 包自带 Node。操作远程设备时，本机不需要 Git、tmux 或 agent。要[从本机开工](#从本机开工)，请先接入本机 agent。

### Linux 和 macOS

把 `X.Y.Z` 换成 server 的版本。macOS 把 `linux` 改为 `macos`，ARM64 和 Apple 芯片把 `amd64` 改为 `arm64`。

```sh
KITELINE_VERSION=X.Y.Z
KITELINE_PLATFORM=linux
KITELINE_ARCH=amd64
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

如有同名设备，先在工作台核对并改成能区分的名称。在 **设置 → CLI 接入 → CLI 凭据** 中给凭据取名，选择一台或多台设备，再填写有效天数或选择 **无到期**。token 只显示这一次，server 只保存摘要。

凭据能以 agent 运行账户的权限操作选定设备，工作区不是沙箱；它不能管理设备登记、绑定码或其他凭据。设备 agent 使用的绑定码是另一种凭据。

### 登录

交互登录时粘贴的 token 会显示在终端里。请用私有终端，避免共享或录屏。

```sh
kiteline auth login --server https://desk.example
# 没有终端时必须明确指定输入来源：
kiteline auth login --server https://desk.example --token-stdin < credential.txt
kiteline auth status
```

- 第一条命令没有终端时会报错。登录时会先核验再保存。
- 凭据保存在 `~/.kiteline/credentials.json`，用 `KITELINE_CLI_HOME` 可以指定其他目录。Linux 和 macOS 上新建的目录为 0700、文件为 0600；Windows 沿用所在用户目录的权限。不要把凭据放进共享目录或版本库。
- 也可以成组设置 `KITELINE_URL` 和 `KITELINE_TOKEN`，它们优先于保存的凭据；只设置其中一个会报错，不会补用文件中的另一个值。
- CLI 使用 `HTTPS_PROXY`、`HTTP_PROXY`、`ALL_PROXY`、`NO_PROXY`（及小写形式）和 `NODE_EXTRA_CA_CERTS`。它不跟随重定向，`--server` 要写准确的工作台地址，不带路径。

### 退出与撤销

- `auth logout` 撤销当前 token，并删除正在使用的本地凭据文件。token 已失效时也会清除本地文件；网络结果不明时保留文件。使用环境变量凭据时，退出不删除磁盘上的凭据，环境变量要自行移除。
- 在签发凭据的对话框中可以撤销任一凭据。撤销会断开该凭据的连接，不结束共享的终端，也不撤回已经发送的输入；其他凭据继续有效。
- [重置拥有者密码](server.md#重置初始化-token-与密码)会使全部 CLI 凭据失效。

## 与 coding agent 协作

需要让 agent 发现内置指南时，可将下面这段话复制到它的说明或 Skill 中。安装程序不会修改相关配置。

同意协作后，指南允许协调者代答任务内目标和影响明确的批准框，在你的限制内选择权限（包括仅本会话内的“始终允许”）和合并任务自己的分支。请事先说清限制。指南要求把批准框里的持久授权留给你，交付时说明代答了什么、调整了哪些环境和权限、实际范围及原因，包括临时调整。设备离线时，应请设备所有者恢复连接，凭据只用于原服务器。这些规则由 agent 判断，CLI 不强制执行。

同一账户运行的程序也能读到保存的登录凭据，甚至在打开指南前就可能把它们交给模型。请只给协作者必需的设备权限，在独立账户或隔离环境中运行不受信任的程序。

```text
Kiteline terminals: to run, watch or coordinate other programs or coding agents on this
or another device, run `kiteline-agent guide` on the device itself or `kiteline guide`
remotely, and follow it. Check remote login with `kiteline auth status`. Do not print
credentials, configuration or the full environment. If the command is missing or signed out, ask me.
```

## 从本机开工

用运行 agent 的同一系统账户，在项目目录的交互终端中执行。agent 要在线，CLI 的[登录](#登录)地址要与本机 agent 的绑定地址一致（协议、主机和端口），凭据须允许操作本机。独立 CLI 使用标准安装位置的同版 agent。手工解包时用 [agent 包中的 CLI](#使用-agent-包中的-cli)，自定义了 `KITELINE_AGENT_HOME` 或 `KITELINE_AGENT_RUN_DIR` 时沿用 agent 的设置。`here` 忽略 `.kiteline.json`。

```sh
kiteline here
kiteline here --name checkout -- claude --resume
```

- 不带参数时，按编号接回一个活着的终端，或选 **New Shell** 从当前目录启动。目录属于多个工作区时先选工作区。目录尚未登记时，确认后才把当前目录登记为工作区。
- 在 `--` 后指定程序和参数会直接新建终端。默认用程序名命名，可用 `--name` 改名。程序使用 agent 的环境，按 agent 的 `PATH` 或指定路径查找，不展开 Shell 别名。Windows 上用 `kiteline.ps1 here --name checkout '--' claude.exe --resume`。运行脚本时请写出解释器，例如 `pwsh.exe -File .\build.ps1`。
- 按 `Ctrl+B d` 离开，程序继续运行。用打印的网址在工作台接手，或在同一工作区重新执行 `kiteline here`。通过 `here` 接回时，选择终端时已有且仍然有效的[提醒](usage.md#提醒与系统通知)会标为已到访。
- 启动目录消失时可从工作区的其他目录接回。若工作区根目录变了，先核对原工作树和终端，再用提示的 `terminal attach` 命令接回。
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

接手时，先用 `terminal list` 看当前报告和最近的退出结果。已退出终端里的提问无需再答。单看活动时间无法判断谁在操作或任务是否完成，请用 `terminal snapshot` 看画面。

在当前目录放一个 `.kiteline.json`，可以省去反复输入目标：

```json
{ "device": "DEVICE_ID", "workspace": "WORKSPACE_ID", "session": "SESSION_ID" }
```

用 UTF-8 保存该文件；PowerShell 中可用 `Set-Content -Encoding UTF8` 写入。

CLI 只读取当前目录中的这个文件，不向上级目录查找。命令行参数逐项覆盖文件中的值，不回写文件。不需要会话的命令忽略其中的 `session`，具体规则见各命令的 `--help`。

## 用短命令操作终端

每条命令执行完就退出，终端和 Shell 状态留在设备上。以下命令使用[当前目录的默认目标](#选择目标)。先填设备和工作区 ID，再把新建终端返回的会话 ID 填到 `session`。

发送前先看画面。即使没加 `--enter`，发送或粘贴的换行也可能执行命令。把 `SESSION_ID` 换成目标会话 ID，`EPOCH:INPUTSEQ` 换成刚才快照里的 `input=` 值。有人还没写完时，留给对方处理。省略 `--if-input` 可能把内容接到那一行后面。它能拦住快照后又有人输入的情况，但程序也可能自己换了问题。冲突时重新看画面，别只换个值重试。

```sh
kiteline terminal create --name work
kiteline terminal snapshot
kiteline terminal send --session SESSION_ID --if-input EPOCH:INPUTSEQ --text 'pwd' --enter
kiteline terminal snapshot --tail 40
kiteline web url
```

- `send` 成功只表示已排队。超时后输入和回车仍可能生效，先核对再决定是否重发。`terminal resize` 会改变所有人的终端尺寸。
- `kiteline web url` 打印这个终端的工作台链接。遇到 `recording_unavailable` 时，程序通常还在运行，可[接续终端](#接续已有终端)。设备会自动恢复记录，远程 `kiteline terminal recover` 可要求立即检查。
- 活会话的画面结果超过 1 MiB 会报 `limit_exceeded`。减少 `--tail`、去掉 `--attrs` 或缩小终端后再试。

**用脚本跑测试**时，请看[命令行结果、退出码与核查](reference.md#命令行结果退出码与核查)。`terminal create --wait` 在测试失败或等待超时但收到画面时也返回 0。完整输出请让命令写到文件。等待方式和字段见 `kiteline terminal wait --help`。

在设备上，以运行 agent 的账户使用 `kiteline-agent terminal`，无需登录。Kiteline 终端里的 `snapshot` 和 `wait` 默认使用 `KITELINE_WORKSPACE_ID` 和 `KITELINE_SESSION_ID`，指向当前终端。`create` 和 `workspace remove` 要写明 `--workspace`，`send` 和 `end` 还要写明 `--session`。两种入口的 `end` 都会直接[结束会话](usage.md#创建使用和接续终端)，无需确认。要用 Git 或[管理定时任务](scheduled-tasks.md#命令行)，请在设备终端中运行 Git 或 `kiteline-agent schedule`。

## 传输文件

```sh
kiteline files download 'notes/设计.md' --output ./design.md
kiteline files upload 'notes/设计副本.md' --file ./design.md
kiteline web url --path 'notes/设计副本.md'
```

- 文件链接不检查文件是否存在。远端路径相对选定的工作区，使用 `/` 分隔，不能是绝对路径或含 `..`；本地路径用 `--output` 或 `--file` 指定。
- 下载不覆盖已有的本地文件。下载失败时可能留下空文件或部分内容，不能当作完整文件使用。
- 上传前要先建好上级目录。上传默认只创建新文件。目标已存在时返回冲突，诊断中给出可用于替换的版本；确认要替换时再执行 `kiteline files upload 'notes/设计副本.md' --file ./design.md --replace-version VERSION`。这个版本用于检查替换目标，不能证明你下载之后没人改过。
- 上传替换符号链接本身，下载跟随链接。
- 上传结果未确认时文件可能已经写入；先下载或在终端中检查，CLI 不会自动重传。
