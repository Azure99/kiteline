# 接入设备

[English](devices.en.md)

本文面向部署者，说明如何把 Linux、macOS 和 Windows 机器接入工作台，并让 agent 长期运行。开始前先按[部署 server](server.md) 完成部署并登录工作台。

手工下载安装、出站代理与证书、在容器中运行见[接入设备：高级场景](devices-advanced.md)。

## 支持的系统与准备

| 系统                                        | 架构                                | agent 发布包                                |
| ------------------------------------------- | ----------------------------------- | ------------------------------------------- |
| Linux：Ubuntu 24.04、Debian 12、Alpine 3.23 | amd64、arm64                        | `kiteline-agent-<版本>-linux-<架构>.tar.gz` |
| macOS 14 及以上                             | amd64（Intel）、arm64（Apple 芯片） | `kiteline-agent-<版本>-macos-<架构>.tar.gz` |
| Windows 11                                  | x64                                 | `kiteline-agent-<版本>-windows-amd64.zip`   |

同一架构的 Linux 发行版使用同一个发布包。

agent 在设备上以项目用户运行。项目用户是你日常使用、拥有项目文件的操作系统账户；工作台中的终端、文件操作、Git 和定时任务都以这个账户的权限执行。把 agent 安装到系统目录，以及对这份安装执行 `upgrade`、`uninstall`，需要管理员权限（Linux 和 macOS 用 sudo，Windows 用 UAC 提升）。也可以由项目用户在自己拥有的目录解包完整发布包，[直接运行](devices-advanced.md#手工安装)，无需管理员权限或执行 `install`。绑定、运行和其他 `kiteline-agent` 命令只能由项目用户执行。

Windows 上通过 WinSW 后台运行时，服务必须使用安装时记录的项目账户。如果该账户属于 Administrators 组，agent 及其终端、文件、Git 和定时任务会获得该账户的完整管理员权限，普通桌面登录的 UAC 过滤不适用于服务登录。若后台 agent 不需要管理员权限，请在安装和绑定前选择标准项目账户，先初始化它的 Windows 用户配置文件并授予项目目录访问权限。

发布包自带 Node、tmux、终端记录器（recorder）、terminfo、ripgrep 和文件操作辅助程序，设备上不需要安装这些程序，也不需要 npm 或编译器。设备需要自己提供：

- Git 2.25.0 或更高版本。
- 项目用户的 Shell：Linux 和 macOS 使用账户的登录 Shell，Windows 使用 PowerShell，默认选择见 [shell](reference.md#shell)。
- Linux 和 macOS：SSH 客户端（`ssh`）和 UTF-8 locale。
- Linux：`flock`（util-linux）、`infocmp`（ncurses）、`curl`、`tar`、`gzip`、`sha256sum`、`getent`；安装到系统目录时，非 root 用户还需要能使用 `sudo`。
- 项目实际使用的工具，例如编译器和 AI CLI。

接入命令会检查 agent 所需的前置条件，缺少时列出缺失项；各系统的安装方法见[安装系统依赖](#安装系统依赖)。

## 用网页命令接入

尚无设备时，可在主页点击“绑定设备”；也可从设备导航打开。选择设备的系统，复制接入命令，在设备上以项目用户执行。Windows 上使用普通（非管理员）的 PowerShell 窗口，在管理员窗口中执行会被拒绝。命令包含一次性绑定码，要在到期前执行（有效期见[限额](reference.md#限额)）。

命令中的 server 地址就是浏览器当前使用的入口，设备必须能访问这个地址。如果你通过 `127.0.0.1`、`localhost` 或 SSH 端口转发打开工作台，先改用设备能访问的地址打开工作台，再生成命令。用 HTTPS 入口生成的命令只通过 HTTPS 下载。

接入命令从 server 下载与 server 版本相同的 agent 发布包并校验 SHA-256，执行 `kiteline-agent check` 检查前置条件，然后安装 agent、用绑定码绑定，最后在当前终端前台运行 agent：

- Linux 和 macOS：用 sudo 安装到 `/opt/kiteline-agent`，命令入口为 `/usr/local/bin/kiteline-agent`。以 root 执行时直接安装。
- Windows：确认 UAC 提示后，由一个新的管理员 PowerShell 窗口安装到 `C:\Program Files\kiteline-agent`，并把 `kiteline-agent` 加入系统 PATH；绑定和运行仍在原窗口中进行。接入命令只在安装和绑定期间临时放宽 PowerShell 执行策略，启动 agent 前会恢复。当前窗口可以直接使用 `kiteline-agent`，其他已打开的窗口要从开始菜单重新打开才能使用。

绑定后如果网页只显示“已登记”，先检查接入命令是否仍在运行。设备在线后就可以添加工作区。

按 Ctrl-C 停止前台 agent。Linux 和 macOS 上关闭终端也会触发停止。agent 会尝试结束终端会话和正在执行的定时任务。Windows 上直接关闭 PowerShell 窗口或注销会强制结束 agent，跳过清理，未结束的运行将在下次启动时标为[未知](scheduled-tasks.md#agent-重启后的核查)。清理失败或被跳过时，请检查[遗留的终端会话](reference.md#清理遗留的终端会话)。

以后再次启动不需要重新绑定，以项目用户执行：

```sh
kiteline-agent run
```

要让 agent 在关闭终端或注销后继续运行，见[后台运行](#后台运行)。

### 失败时

- 缺少工具或检查未通过：命令列出缺失项和安装建议，见[安装系统依赖](#安装系统依赖)。处理后，在绑定码有效期内重新执行同一条命令。
- 提示 `… uses the installation configuration`：当前 Shell 中设置了 `KITELINE_AGENT_HOME` 或 `KITELINE_AGENT_RUN_DIR`。取消这两个变量后重试；需要自定义目录时改用[手工安装](devices-advanced.md#手工安装)。
- 绑定码过期：对话框显示“绑定码已过期”，点击“重新生成”，复制新命令执行。
- 提示 `This installation is already bound`：这台设备已经绑定，命令不会启动 agent，直接执行 `kiteline-agent run`。
- 提示 `A different version is installed`：先[升级 agent](#升级-agent)。当前 server 上还没有这台设备时，用完整包[手工升级](#手工升级)。
- 提示 `… belongs to …`：这台机器已为另一个项目用户安装。用该用户执行命令，或先[卸载](#卸载)再重新接入。
- 提示 `Binding result is unknown` 或已登记但凭据未保存时，先按[重新绑定](#重新绑定)中的说明核对结果。

### 仅绑定命令

绑定对话框也提供仅绑定命令：先执行 `check`，再用绑定码绑定，不安装也不启动 agent。用于已经手工安装或需要重新绑定的设备；绑定后执行 `kiteline-agent run`。

## 添加工作区

设备在线后，可从绑定对话框或设备详情打开“添加工作区”。输入新路径时，先前往再登记，具体操作见[设备与工作区](usage.md#设备与工作区)；登记项目目录后即可打开[终端](usage.md#终端)、文件和 Git。

## 后台运行

Kiteline 会提高 Linux 终端进程相对于该用户其他进程被内核 OOM killer 选中的可能性，以降低整个 agent 被结束的风险。

前台运行的 agent 随终端关闭、Ctrl-C 或用户注销而停止。要让 agent 开机自动运行，并在项目用户注销后继续运行终端和定时任务，需要用服务管理器运行它：Linux 用 systemd，macOS 用 launchd，Windows 用 WinSW。

以下步骤用于系统目录安装。程序目录的 `deploy/` 中附带示例配置（Linux 和 macOS 为 `/opt/kiteline-agent/deploy/`，Windows 为 `C:\Program Files\kiteline-agent\deploy\`）。项目不会替你安装、启动或删除服务。程序目录在升级时整体替换，所以先把示例复制到别处再修改。Alpine 默认使用 OpenRC，可以参照 systemd 示例中的用户、目录和环境变量自行编写服务。

配置服务之前，先在前台完成安装和绑定、确认 agent 能连接，然后按 Ctrl-C 停止它。同一个数据目录同时只能运行一个 agent。

服务的运行环境与你的登录 Shell 不同：

- 服务不读取 Shell 配置文件。agent、工作台 Git 和定时任务需要的 `PATH`、locale 和代理变量要写在服务配置中；`/etc/kiteline-agent.env` 只提供数据目录和运行目录的位置。终端与定时任务使用的 Shell 启动参数不同，见 [shell](reference.md#shell)。
- 需要交互解锁的 Git 凭据（例如只加载在桌面会话 SSH agent 中、带口令的密钥）在服务中不可用，要改用无需交互的认证方式。
- 服务启动后，以项目用户执行 `kiteline-agent doctor` 查看正在运行的 agent 的实际环境，再在工作台的 Git 中执行一次 Fetch，确认认证可用。

### systemd

在 Linux 上由有 sudo 权限的账户执行；替其他项目用户配置时，把 `$(id -un)` 换成项目用户名：

```sh
sudo cp /opt/kiteline-agent/deploy/kiteline-agent.service /etc/systemd/system/kiteline-agent.service
sudo sed -i "s/YOUR_PROJECT_USER/$(id -un)/g" /etc/systemd/system/kiteline-agent.service
sudo -e /etc/systemd/system/kiteline-agent.service
```

在编辑器中检查并按需修改：

- `WorkingDirectory` 和 `HOME`：项目用户的主目录（root 为 `/root`）。
- `PATH`：加入 Git 和项目工具所在的目录，例如 `~/.local/bin` 的绝对路径。
- `LANG`：一个已安装的 UTF-8 locale。
- 代理：需要时加入 `Environment=HTTPS_PROXY=http://proxy.example.com:3128` 等行，见[出站代理与证书](devices-advanced.md#出站代理与证书)。

保留 `KillMode`、`TimeoutStopSec=45` 等其余设置。然后启用并启动服务：

```sh
sudo systemctl daemon-reload
sudo systemctl enable --now kiteline-agent
systemctl status kiteline-agent
sudo journalctl -u kiteline-agent -f
```

服务开机自动启动，agent 异常退出时 systemd 会重新启动它。停止和启动：

```sh
sudo systemctl stop kiteline-agent
sudo systemctl start kiteline-agent
```

### launchd

在 macOS 上由管理员执行；替其他项目用户配置时，把 `$(id -un)` 换成项目用户名。示例是一个系统级 LaunchDaemon，以项目用户运行 agent：

```sh
sudo cp /opt/kiteline-agent/deploy/kiteline-agent.plist /Library/LaunchDaemons/com.kiteline.agent.plist
sudo sed -i '' "s/YOUR_PROJECT_USER/$(id -un)/g" /Library/LaunchDaemons/com.kiteline.agent.plist
sudo -e /Library/LaunchDaemons/com.kiteline.agent.plist
```

检查 `HOME`、`WorkingDirectory`（默认 `/Users/<用户名>`）、`PATH` 和 `LANG`。数据和运行目录由 `/etc/kiteline-agent.env` 提供，plist 中不要设置 `KITELINE_AGENT_HOME` 或 `KITELINE_AGENT_RUN_DIR`；沿用旧 plist 时，先确认该文件指向当前使用的目录，再删除这两项。然后加载：

```sh
sudo chown root:wheel /Library/LaunchDaemons/com.kiteline.agent.plist
sudo chmod 644 /Library/LaunchDaemons/com.kiteline.agent.plist
plutil -lint /Library/LaunchDaemons/com.kiteline.agent.plist
sudo launchctl bootstrap system /Library/LaunchDaemons/com.kiteline.agent.plist
```

agent 立即启动，以后每次开机自动启动；它异常退出时 launchd 不会重新启动它。日志写在项目用户主目录中的 `~/.local/share/kiteline-agent/launchd.log` 和 `launchd-error.log`。后台运行的 agent 可能被 macOS 的隐私保护拒绝访问“桌面”“文稿”“下载”等目录，项目目录请放在这些目录之外。

停止和启动：

```sh
sudo launchctl bootout system /Library/LaunchDaemons/com.kiteline.agent.plist
sudo launchctl bootstrap system /Library/LaunchDaemons/com.kiteline.agent.plist
```

### WinSW

Windows 上使用 WinSW 2.12 把 agent 注册为 Windows 服务。以下命令在管理员 PowerShell 中执行。服务目录放在项目用户的主目录下，这样只有项目用户和管理员能修改服务程序：

```powershell
$projectUser = 'PROJECT_USER'  # 替换为 C:\Users 下项目用户的目录名
$service = "C:\Users\$projectUser\kiteline-service"
New-Item -ItemType Directory -Force -Path $service
Invoke-WebRequest -UseBasicParsing 'https://github.com/winsw/winsw/releases/download/v2.12.0/WinSW-x64.exe' -OutFile "$service\kiteline-agent.exe"
(Get-Content (Join-Path ([Environment]::GetFolderPath('ProgramFiles')) 'kiteline-agent/deploy/kiteline-agent.xml') -Raw).Replace('PROJECT_USER', $projectUser) |
  Set-Content "$service\kiteline-agent.xml" -Encoding utf8
notepad "$service\kiteline-agent.xml"
```

WinSW 按自身文件名查找配置，所以 `kiteline-agent.exe` 必须与 `kiteline-agent.xml` 同名并放在同一目录。在记事本中检查：

- `executable` 指向已安装的命令入口，可用 `Join-Path ([Environment]::GetFolderPath('ProgramFiles')) 'kiteline-agent/command/kiteline-agent.exe'` 查询。服务目录里的同名文件是 WinSW 自身。`arguments` 填 `run`。
- `PATH`：包含 Git 的 `cmd` 目录和项目工具所在的目录；使用 PowerShell 7 时也包含它的目录。
- 数据和运行目录由安装记录提供，不要在 XML 中设置 `KITELINE_AGENT_HOME` 或 `KITELINE_AGENT_RUN_DIR`；沿用旧 XML 时，先确认 `%ProgramData%\kiteline-agent\installation.json` 的 `dataDir` 和 `runDir` 指向当前使用的目录，再删除这两项。
- 代理：需要时加入 `<env name="HTTPS_PROXY" value="http://proxy.example.com:3128" />` 等行。
- 保留 `<hidewindow>false</hidewindow>`、`<stopparentprocessfirst>true</stopparentprocessfirst>` 和 `<stoptimeout>45sec</stoptimeout>`：停止服务时，WinSW 靠它们把 Ctrl-C 送到 agent，并留出结束终端会话和定时任务运行的时间。

保存后注册服务：

```powershell
& "$service\kiteline-agent.exe" install
```

服务默认以 LocalSystem 运行，agent 会拒绝。打开 `services.msc`，双击“Kiteline Agent”，在“登录”选项卡选择“此帐户”，填入项目用户的账户（本地账户写作 `.\PROJECT_USER`）和 Windows 密码（用 Microsoft 账户登录的用户填该账户的密码，不能用 PIN），确定。然后启动：

```powershell
& "$service\kiteline-agent.exe" start
& "$service\kiteline-agent.exe" status
```

服务开机自动启动，日志文件写在服务目录中。停止服务用 `stopwait`，它等到服务真正停止后才返回；`stop` 只发出停止请求：

```powershell
& 'C:\Users\PROJECT_USER\kiteline-service\kiteline-agent.exe' stopwait
& 'C:\Users\PROJECT_USER\kiteline-service\kiteline-agent.exe' start
```

## 安装系统依赖

### Linux

以下命令以 root 执行；以普通用户执行时在每条命令前加 `sudo`。

```sh
# Ubuntu 24.04、Debian 12
apt-get update
apt-get install -y curl ca-certificates tar gzip coreutils git openssh-client ncurses-bin locales util-linux sudo

# Alpine 3.23
apk add curl ca-certificates tar gzip coreutils musl-utils git openssh-client ncurses musl-locales util-linux sudo
```

### macOS

以项目用户准备 Git：

```sh
xcode-select --install
```

这会安装 Command Line Tools，其中包含 Git。也可以使用其他来源的 Git 2.25.0 或更高版本。SSH 客户端由系统提供。

### Windows

支持 Windows 自带的 PowerShell 5.1 或 PowerShell 7.4 及以上 7.x 版本。另需 Git for Windows，可用 winget 安装：

```powershell
winget install --id Git.Git --source winget
```

安装后打开新的 PowerShell 窗口，确认 `git --version` 可以执行。项目用户需要已经登录过一次 Windows（已有用户配置文件）。项目用户是标准用户时，安装过程中的 UAC 提示需要输入管理员的账户和密码。

日常以普通权限运行。项目账户本身是管理员、且确实需要管理员权限时，先停止 agent，再以同一账户“以管理员身份运行”PowerShell，执行 `kiteline-agent run`；此时终端、文件、Git 和定时任务也会获得管理员权限。标准用户输入另一管理员的凭据会切换账户，不能用它运行原项目用户的安装。

### UTF-8 locale

Linux 和 macOS 上，agent 要求运行环境使用 UTF-8 locale。执行 `locale charmap`，输出应为 `UTF-8`。不是时，用 `locale -a` 查看已安装的 locale，然后在项目用户登录时读取的 Shell 配置中设置（bash 为 `~/.bash_profile`，没有该文件时为 `~/.profile`；zsh 为 `~/.zprofile`；Alpine 的 ash 为 `~/.profile`）：

```sh
export LANG=C.UTF-8      # Ubuntu、Debian、Alpine
export LANG=en_US.UTF-8  # macOS
```

两行选一行。`LC_ALL` 和 `LC_CTYPE` 优先于 `LANG`，它们被设成非 UTF-8 的值时也要修改。通过 SSH 登录 macOS 时 `LANG` 常常为空，需要这样设置。后台服务不读取 Shell 配置，要在服务配置中设置，见[后台运行](#后台运行)。

## 升级 agent

不要在 Kiteline 的终端里执行升级；停止 agent 会结束这些终端，请用独立终端或 SSH。

本机 CLI、agent 和 server 必须使用同一版本。混用时本机请求会返回 `version_mismatch`。先[升级 server](server.md#升级-server)，再升级显示“版本不匹配”的每台设备。升级后用 `kiteline-agent --version` 确认当前命令的版本。

直接运行解包目录的用户按[手工换包](#手工换包)更新；系统目录安装使用下面的网页命令或手工升级命令。

**Windows 脚本执行策略。** 升级保留原有任务和快捷方式。终端和定时任务仍继承你启动 agent 时显式设置的进程策略。例如 Windows PowerShell 5.1 在客户端默认的 `Restricted` 策略下不能运行脚本，输入命令名时可能正好选中了 npm 安装的 `.ps1`。

用 `kiteline-agent doctor` 的 `Shell` 一项确认运行中的 agent 使用哪个版本的 [PowerShell](reference.md#shell)。如果从 PowerShell 7 窗口启动 agent，使用 5.1 的终端和任务可能因继承了 7 的模块路径而无法加载模块，连 `Get-ExecutionPolicy` 也会失败。遇到这种情况，先停止前台 agent（这会结束这台设备上的全部 Kiteline 终端和正在运行的定时任务），从开始菜单另开 Windows PowerShell 5.1 窗口，执行 `kiteline-agent run`。

用运行 agent 的账户在相同版本的 PowerShell 中执行 `Get-ExecutionPolicy` 和 `Get-ExecutionPolicy -List`，查看生效的策略和各级设置。执行 `Get-Command -All NAME`，把 `NAME` 换成实际命令名，核对入口。

- 如果同一工具也提供 `.cmd` 入口，用 `Get-Command NAME.cmd` 确认路径，在快捷方式或任务里明确写 `NAME.cmd`。这不会改变账户策略。
- 如果需要运行可信的本地脚本，并接受对整个账户放宽限制，可在 Windows PowerShell 5.1 中执行 `Set-ExecutionPolicy -Scope CurrentUser RemoteSigned`。这会持续影响该账户的所有 5.1 会话，允许执行未签名的本地脚本。标记为来自互联网的脚本仍需可信签名。组策略和进程级设置优先，修改后请核对[生效的策略](https://learn.microsoft.com/zh-cn/powershell/module/microsoft.powershell.core/about/about_execution_policies?view=powershell-5.1)。

命令入口必须和程序包放在一起。升级不会改写服务配置。服务自行设置 `PATH` 时，保留已有目录，并按示例补上安装目录下的 `command`，以便在终端和任务中使用本机命令。解包运行请用[新包入口](devices-advanced.md#手工安装)。

升级系统目录安装前，停止所有使用这份安装的进程，否则升级会拒绝执行（提示 `Agent installation is busy`，Windows 上为 `Installation is busy`）：

- 前台运行的 agent：按 Ctrl-C。
- 服务：用[后台运行](#后台运行)中的停止命令，它们同时阻止服务管理器自动重启。
- 使用其他数据目录运行的 agent 实例。
- 正在执行的其他 `kiteline-agent` 命令和包内 CLI 调用：等待它们结束。

停止 agent 时，它会尝试结束终端会话和定时任务运行。若停止时报清理失败，先检查[遗留的终端会话](reference.md#清理遗留的终端会话)。绑定、配置、工作区、定时任务定义和保留的运行记录都会保留。

若提示被占用，用项目账户运行 `kiteline-agent doctor` 查看在线 agent 的 PID，核对服务状态和其他终端。Linux 可以用 `sudo fuser -v /opt/.kiteline-agent-use.lock`，macOS 可以用 `sudo lsof /opt/.kiteline-agent-use.lock` 查看仍打开使用锁的进程。Windows 在任务管理器的“详细信息”里显示“命令行”，检查指向安装目录的进程。先核对身份，按原启动方式停止，不要删除锁文件。

停机后按[文件位置](reference.md#文件位置)保存安装记录、目录配置和完整数据目录，包含 `tasks/` 和运行记录。保留旧版完整包和校验文件，妥善保护备份中的凭据。升级成功前不要恢复自动重启。

### 手工换包

按 Ctrl-C 停止旧 agent，等命令结束后，再按[手工安装](devices-advanced.md#手工安装)下载、校验与 server 同版的完整发布包，解到新目录。以同一项目用户使用新包入口执行 `check` 和 `run`，沿用原数据目录与运行目录设置，不重新绑定。绑定、配置、定时任务定义和保留的运行记录继续使用原数据；工作区文件仍在原位置。

同版重解包也使用新目录，不向旧程序目录合并文件。新包检查和运行正常后，可以删除自己拥有的旧程序目录。

### 用网页命令升级

在设备页的“升级 agent”中复制升级命令，到设备上的交互式终端或 SSH 会话执行；先确认平台和运行方式，涉及服务时按自己的服务名和路径修改示例。命令从当前入口下载与 server 版本相同的发布包并校验：Linux 和 macOS 上用 sudo 执行升级；Windows 上在 PowerShell 中执行，确认 UAC 提示后在新的管理员窗口中升级。升级前提示 `Type yes to continue:`，输入 `yes` 继续。server 版本在复制命令之后又变化时，命令提示 `The server release changed` 并停止，重新复制即可。

升级不改变绑定和保存的 server 地址。升级成功后 agent 不会自动启动（输出中有 `not started`），按平时的方式启动：前台执行 `kiteline-agent run`，或启动服务。

### 手工升级

按[手工安装](devices-advanced.md#手工安装)下载并校验目标版本，解到新目录即可，跳过安装和绑定。使用新包内的入口升级。在 Linux 和 macOS 上直接调用已安装的 `kiteline-agent upgrade` 会执行旧版升级代码。

Linux 和 macOS 沿用前面的 `name` 变量。在 Windows 上用管理员 PowerShell 进入下载目录，按实际名称设置 `$package`。

```sh
sudo "./$name/bin/kiteline-agent" upgrade --archive "$PWD/$name.tar.gz"
```

```powershell
$package = 'kiteline-agent-X.Y.Z-windows-amd64'
& (Join-Path $PSHOME $(if ($PSVersionTable.PSVersion.Major -eq 5) { 'powershell.exe' } else { 'pwsh.exe' })) -NoProfile -ExecutionPolicy Bypass -File ".\$package\bin\kiteline-agent.ps1" upgrade --archive "$PWD\$package.zip"
```

加 `--yes` 可跳过确认。发布前失败且旧程序仍在或已恢复时，可直接启动旧版。若提示升级已生效但清理失败，先用 `kiteline-agent --version` 核对当前版本，再检查提示中的备份路径。

### 中断恢复和回退

强杀、断电或自动恢复失败后，先[停止所有使用者](#升级-agent)，另存当前现场。确认安装目录、数据路径和项目账户，保留隐藏的维护目录供排查。不要把新旧程序合并。

**继续升级。** 系统安装的记录、目录配置和数据完好时，即使程序目录已被移走，也可以用新包再次[手工升级](#手工升级)。已安装的命令入口还在时，也可以重跑[网页升级命令](#用网页命令升级)。旧维护目录中的备份会保留。直接运行解包目录时按[手工换包](#手工换包)操作。若安装记录丢失或损坏，先从停机备份核实项目账户及目录配置，再从下面第 3 步开始重装。

**回退旧版**

1. 隔离网络，按[回退 server](server.md#回退-server)恢复同一时间点的服务和设备备份。将当前数据目录改名留存，在原位恢复停机副本和权限。不要恢复锁、socket 和会话文件。若运行与数据共用目录，只排除运行文件和锁。备份之后的工作区登记、任务修改和运行记录会丢失。即使使用相同的运行编号，再次手动执行也可能重复产生副作用。
2. 检查地址、凭据和授权，避免恢复已撤销的访问。备份不会撤销命令对项目或外部系统的修改。如不确定哪些任务已执行，先把 `tasks/` 整体移出，核对后停机放回。
3. 系统安装以管理员身份将以下三项中仍存在的分别在原目录改名留存。保留同级锁和服务配置。Linux 和 macOS 保留 `/etc/kiteline-agent.env`。直接运行解包目录的用户跳过后续系统安装步骤，按[手工换包](#手工换包)恢复。
   - Linux、macOS 的三项是 `/opt/kiteline-agent`、`/usr/local/bin/kiteline-agent`、`/etc/kiteline-agent.json`。
   - Windows 的三项是 `%ProgramFiles%\kiteline-agent`、`%ProgramData%\kiteline-agent\kiteline-agent.ps1`、`%ProgramData%\kiteline-agent\installation.json`。
4. 按[手工安装](devices-advanced.md#手工安装)重新校验完整包，解到空目录，执行包内入口的 `install --user 原项目账户`。Windows 如曾自定义目录，按旧安装记录补上 `--data-dir` 和 `--run-dir`。确认目录和身份无误，已有绑定无需重新绑定。
5. 以原项目账户运行 `kiteline-agent --version` 和 `kiteline-agent check`。检查通过后执行 `kiteline-agent run` 或启动原服务，核对设备、工作区、计划的暂停状态和最近一次运行结果。

## 卸载

直接运行解包目录时，按 Ctrl-C 停止 agent，然后删除自己拥有的程序目录即可。程序目录外的 agent 数据和工作区文件保留。

系统安装的卸载命令会删除整个[程序目录](reference.md#文件位置)、命令入口和安装记录。先移出程序目录内要保留的文件，卸载其中的挂载点。

像[升级 agent](#升级-agent) 一样停止所有使用者。先记下服务或 Shell 覆盖的[数据和运行目录](reference.md#agent-环境变量)，卸载命令只列出安装配置中的路径。服务需自行移除。

- systemd：执行 `sudo systemctl disable --now kiteline-agent`，删除 `/etc/systemd/system/kiteline-agent.service`，再执行 `sudo systemctl daemon-reload`。
- launchd：执行[停止命令](#launchd)中的 `bootout`，再删除 `/Library/LaunchDaemons/com.kiteline.agent.plist`。
- WinSW：在管理员 PowerShell 中对服务程序执行 `stopwait` 和 `uninstall`，再删除服务目录。

在 Linux 和 macOS 上执行以下命令。

```sh
sudo /usr/local/bin/kiteline-agent uninstall
```

Windows（管理员 PowerShell）：

```powershell
powershell.exe -NoProfile -ExecutionPolicy Bypass -File (Join-Path ([Environment]::GetFolderPath('CommonApplicationData')) 'kiteline-agent/kiteline-agent.ps1') uninstall
```

记下列出的路径，输入 `yes` 确认，或加 `--yes` 跳过确认。Windows 会从系统 PATH 移除命令入口，已打开的窗口要重新打开。

程序目录外的 agent 数据和运行目录会保留，包括设备凭据、工作区登记、定时任务和运行记录。卸载不会删除 server 上的设备记录，也不会撤销或删除独立的 [CLI 凭据](cli.md#接入)。

- **沿用旧数据。** 重装前先核对旧绑定的 server 地址和凭据、已启用的计划及命令。以原项目用户和原路径重装。Linux 和 macOS 会复用 `/etc/kiteline-agent.env`，更换用户前先移走它或更正路径。Windows [手工安装](devices-advanced.md#手工安装)时需再次传入自定义的 `--data-dir` 和 `--run-dir`。启用的任务在 agent 启动后仍可离线执行。已在网页删除设备时请先[重新绑定](#重新绑定)。
- **全新安装。** 指定新的空目录，或确认旧目录由这份 agent 独占且无人使用后将其移走。运行目录在数据目录内时，移动外层目录一次即可。
- **清理旧数据。** 以项目用户核对[保留内容](reference.md#agent-数据目录)，包括单独配置的运行目录。停止所有使用这些目录的进程和自动重启，先检查备份、项目文件和挂载点，只删除确认不再需要的内容。没有其他命令使用这份安装且无需保留配置时，管理员可另行删除目录配置与[两个安装锁文件](reference.md#文件位置)。

## 重新绑定

重新绑定为设备生成新的身份。工作区登记和定时任务保存在 agent 数据目录中，重新绑定后保留。

通用步骤：

1. 停止 agent（前台按 Ctrl-C，或停止服务）。这会结束这台设备上的全部 Kiteline 终端和正在运行的定时任务。
2. 删除 agent 数据目录中的 `connection.json`：

   ```sh
   rm ~/.local/share/kiteline-agent/connection.json
   ```

   ```powershell
   Remove-Item "$env:LOCALAPPDATA\kiteline-agent\connection.json"
   ```

   修改过数据目录时，换成实际路径。

3. 在工作台点击“绑定设备”，以项目用户执行[仅绑定命令](#仅绑定命令)。
4. 启动 agent。
5. 确认旧记录已无人使用后，在旧设备的菜单中点击“删除设备”。给克隆的副本重新绑定时，保留原设备的记录。

各种情况的处理：

- 提示 `Binding result is unknown`：server 可能已经处理了绑定请求。按网页绑定对话框的状态处理：
  - “等待设备”：确认网页能刷新绑定状态，按报错检查设备访问的地址、连接、证书和[代理](devices-advanced.md#出站代理与证书)。解决问题后，绑定码仍有效时可重试原命令。
  - “绑定码已过期”：点击“重新生成”，执行新命令。
  - 已显示设备名称或“已登记”时，检查 agent 数据目录。已有 `connection.json` 就直接启动 agent。没有时在网页删除这台新登记的设备，再用新绑定码执行仅绑定命令。
- 提示 `was registered but its credentials were not saved`：在网页删除该设备，再用新绑定码绑定。
- 绑定凭据丢失（数据目录被删除或换了数据目录）：跳过删除文件这一步，按通用步骤绑定。
- 两个 agent 数据目录中有同一份凭据（例如克隆了虚拟机或磁盘，或复制了数据目录）：后连接的 agent 会顶替先连接的，被顶替的 agent 输出 `Remote connection stopped`（原因为 `connection_replaced`）并停止连接。在副本上按通用步骤重新绑定。
- 设备在网页中被删除：agent 输出 `Remote connection stopped` 并停止连接。需要继续使用时按通用步骤重新绑定。
- server 地址变化或换用另一个 server：agent 只连接绑定时的地址。按通用步骤，从设备能访问的新入口生成绑定码并绑定。
