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

尚无设备时，可在主页点击“绑定设备”；也可从设备导航打开。选择设备的系统，复制接入命令，在设备上以项目用户执行。确认绑定结果前，请保留绑定窗口，不要刷新网页。Windows 上使用普通（非管理员）的 PowerShell 窗口，在管理员窗口中执行会被拒绝。命令包含一次性绑定码，要在到期前执行（有效期见[限额](reference.md#限额)）。

命令中的 server 地址就是浏览器当前使用的入口，设备必须能访问这个地址。如果你通过 `127.0.0.1`、`localhost` 或 SSH 端口转发打开工作台，只有设备也能从这个入口连接同一台 server 时才可直接使用。用 HTTPS 入口生成的命令只通过 HTTPS 下载。

接入命令从 server 下载与 server 版本相同的 agent 发布包并校验 SHA-256，执行 `kiteline-agent check` 检查前置条件，然后安装 agent、用绑定码绑定，最后在当前终端前台运行 agent：

- Linux 和 macOS：用 sudo 安装到 `/opt/kiteline-agent`，命令入口为 `/usr/local/bin/kiteline-agent`。以 root 执行时直接安装。
- Windows：确认 UAC 提示后，由一个新的管理员 PowerShell 窗口安装到 `C:\Program Files\kiteline-agent`，并把 `kiteline-agent` 加入系统 PATH；绑定和运行仍在原窗口中进行。接入命令只在安装和绑定期间临时放宽 PowerShell 执行策略，启动 agent 前会恢复。当前窗口可以直接使用 `kiteline-agent`，其他已打开的窗口要从开始菜单重新打开才能使用。

绑定后如果网页只显示“已登记”，先检查接入命令是否仍在运行。设备在线后就可以[添加工作区](usage.md#登录设备与工作区)。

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
- 提示 `This installation is already bound`：这台设备已有绑定。要沿用它，执行 `kiteline-agent run`。要换 server，先[重新绑定](#重新绑定)。
- 提示 `A different version is installed`：先[升级 agent](#升级-agent)。当前 server 上还没有这台设备时，用完整包[手工升级](devices-advanced.md#手工升级)。
- 提示 `… belongs to …`：这台机器已为另一个项目用户安装。用该用户执行命令，或先[卸载](#卸载)再重新接入。Windows 提示当前账户看不到安装记录时，请管理员在批准安装前先核对记录中的 `user`。
- 提示 `Binding result is unknown` 或已登记但凭据未保存时，先按[重新绑定](#重新绑定)中的说明核对结果。

### 仅绑定命令

绑定对话框也提供仅绑定命令：先执行 `check`，再用绑定码绑定，不安装也不启动 agent。它不会覆盖已有凭据。要[重新绑定](#重新绑定)请先按相应步骤处理。绑定成功后执行 `kiteline-agent run`。

## 后台运行

前台运行的 agent 随终端关闭、Ctrl-C 或用户注销而停止。要让 agent 开机自动运行，并在项目用户注销后继续运行终端和定时任务，需要用服务管理器运行它：Linux 用 systemd，macOS 用 launchd，Windows 用 WinSW。

以下步骤用于系统目录安装。程序目录的 `deploy/` 中附带示例配置（Linux 和 macOS 为 `/opt/kiteline-agent/deploy/`，Windows 为 `C:\Program Files\kiteline-agent\deploy\`）。项目不会替你安装、启动或删除服务。程序目录在升级时整体替换，所以先把示例复制到别处再修改。Alpine 默认使用 OpenRC，可以参照 systemd 示例中的用户、目录和环境变量自行编写服务。

配置服务之前，先在前台完成安装和绑定，确认 agent 能连接。按 Ctrl-C 停止它会结束这台设备上的全部 Kiteline 终端和正在运行的定时任务，请先保存工作。同一数据目录或运行目录同时只能由一个 agent 使用。

服务的运行环境与你的登录 Shell 不同：

- 服务不读取 Shell 配置文件。agent、工作台 Git 和定时任务需要的 `PATH`、locale 和代理变量要写在服务配置中；`/etc/kiteline-agent.env` 只应填写数据目录和运行目录的位置。终端与定时任务使用的 Shell 启动参数不同，见 [shell](reference.md#shell)。
- 需要交互解锁的 Git 凭据（例如只加载在桌面会话 SSH agent 中、带口令的密钥）在服务中不可用，要改用无需交互的认证方式。
- 服务启动后，以项目用户执行 `kiteline-agent doctor`，确认输出包含运行中 agent 的 PID 和实际环境，再在工作台的 Git 中执行一次 Fetch，确认认证可用。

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

保留 `OOMPolicy=continue`、`KillMode`、`TimeoutStopSec=45` 等其余设置。然后启用并启动服务：

```sh
sudo systemctl daemon-reload
sudo systemctl enable --now kiteline-agent
systemctl status kiteline-agent
sudo journalctl -u kiteline-agent -f
```

服务开机自动启动，agent 异常退出时 systemd 会重新启动它。停止会结束这台设备上的全部 Kiteline 终端和正在运行的定时任务。按需单独执行以下停止或启动命令。

```sh
sudo systemctl stop kiteline-agent
```

```sh
sudo systemctl start kiteline-agent
```

### launchd

在 macOS 上由管理员执行；替其他项目用户配置时，把 `$(id -un)` 换成项目用户名。示例是一个系统级 LaunchDaemon，以项目用户运行 agent：

```sh
sudo cp /opt/kiteline-agent/deploy/kiteline-agent.plist /Library/LaunchDaemons/com.kiteline.agent.plist
sudo sed -i '' "s/YOUR_PROJECT_USER/$(id -un)/g" /Library/LaunchDaemons/com.kiteline.agent.plist
sudo -e /Library/LaunchDaemons/com.kiteline.agent.plist
```

检查 `HOME`、`WorkingDirectory`（默认 `/Users/<用户名>`）、`PATH` 和 `LANG`。数据和运行目录由 `/etc/kiteline-agent.env` 提供，plist 中不要设置 `KITELINE_AGENT_HOME` 或 `KITELINE_AGENT_RUN_DIR`。然后加载：

```sh
sudo chown root:wheel /Library/LaunchDaemons/com.kiteline.agent.plist
sudo chmod 644 /Library/LaunchDaemons/com.kiteline.agent.plist
plutil -lint /Library/LaunchDaemons/com.kiteline.agent.plist
sudo launchctl bootstrap system /Library/LaunchDaemons/com.kiteline.agent.plist
```

agent 立即启动，以后每次开机自动启动；它异常退出时 launchd 不会重新启动它。日志写在项目用户主目录中的 `~/.local/share/kiteline-agent/launchd.log` 和 `launchd-error.log`。后台运行的 agent 可能被 macOS 的隐私保护拒绝访问“桌面”“文稿”“下载”等目录，项目目录请放在这些目录之外。

停止会结束这台设备上的全部 Kiteline 终端和正在运行的定时任务。按需单独执行以下停止或启动命令。

```sh
sudo launchctl bootout system /Library/LaunchDaemons/com.kiteline.agent.plist
```

```sh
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
- `PATH` 中保留安装目录下的 `command`，让终端和任务能找到本机命令。加入 Git 的 `cmd` 目录、项目工具目录和所用 PowerShell 7 的目录。
- 数据和运行目录由安装记录提供，不要在 XML 中设置 `KITELINE_AGENT_HOME` 或 `KITELINE_AGENT_RUN_DIR`。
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

服务开机自动启动，日志文件写在服务目录中。停止服务用 `stopwait`，它等到服务真正停止后才返回；`stop` 只发出停止请求。停止会结束这台设备上的全部 Kiteline 终端和正在运行的定时任务。按需单独执行以下停止或启动命令。

```powershell
& 'C:\Users\PROJECT_USER\kiteline-service\kiteline-agent.exe' stopwait
```

```powershell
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

**每次停止 agent 都会结束这台设备上的全部 Kiteline 终端和正在运行的定时任务。** 切换权限或启动环境前先保存工作。

日常用普通权限。项目账户本身是管理员、且确实需要管理员权限时，先停止 agent，再用同一账户“以管理员身份运行”PowerShell，执行 `kiteline-agent run`。终端、文件、Git 和定时任务都将获得管理员权限。标准用户输入另一管理员的凭据会切换账户，不能用它运行原项目用户的安装。

- **脚本被阻止。** 用 `kiteline-agent doctor` 的 `Shell` 项确认运行中的 agent 使用哪个 [PowerShell](reference.md#shell)。终端和任务继承你在启动 agent 时显式设置的进程执行策略。用相同账户和 PowerShell 版本执行 `Get-ExecutionPolicy`、`Get-ExecutionPolicy -List` 和 `Get-Command -All NAME`，把 `NAME` 换成实际命令名。若策略禁止执行 npm 安装的 `.ps1`，而工具也提供 `.cmd` 入口，可在快捷方式或任务里明确写 `NAME.cmd`。这样不用修改[脚本执行策略](https://learn.microsoft.com/zh-cn/powershell/module/microsoft.powershell.core/about/about_execution_policies?view=powershell-5.1)。若要改用 `CurrentUser` 范围的 `RemoteSigned`，它会持续允许该账户在 Windows PowerShell 5.1 中运行未签名的本地脚本，来自互联网的脚本仍需可信签名。组策略和进程设置优先。
- **PowerShell 5.1 加载模块失败。** 从 PowerShell 7 启动 agent 时，使用 5.1 的终端和任务可能继承了 7 的模块路径，连 `Get-ExecutionPolicy` 都无法运行。停止前台 agent，从开始菜单打开 Windows PowerShell 5.1，再执行 `kiteline-agent run`。
- **Git 报 `dubious ownership`。** 提权后再恢复普通权限时，检查仓库根目录的所有者。仅当仓库属于你、根目录所有者是 `Administrators` 且你的账户已有 `FullControl` 时，才在普通 PowerShell 中进入仓库根目录执行以下命令。它只恢复根目录的所有者，不递归修改子文件或添加 Git 信任例外。

```powershell
icacls . /setowner ([Security.Principal.WindowsIdentity]::GetCurrent().Name)
```

### UTF-8 locale

Linux 和 macOS 上，agent 要求运行环境使用 UTF-8 locale。执行 `locale charmap`，输出应为 `UTF-8`。不是时，用 `locale -a` 查看已安装的 locale，然后在项目用户登录时读取的 Shell 配置中设置（bash 为 `~/.bash_profile`，没有该文件时为 `~/.profile`；zsh 为 `~/.zprofile`；Alpine 的 ash 为 `~/.profile`）：

```sh
export LANG=C.UTF-8      # Ubuntu、Debian、Alpine
export LANG=en_US.UTF-8  # macOS
```

两行选一行。`LC_ALL` 和 `LC_CTYPE` 优先于 `LANG`，它们被设成非 UTF-8 的值时也要修改。通过 SSH 登录 macOS 时 `LANG` 常常为空，需要这样设置。后台服务不读取 Shell 配置，要在服务配置中设置，见[后台运行](#后台运行)。

## 升级 agent

先[升级 server](server.md#升级-server)，刷新网页，再逐台升级 agent。本机命令、agent 和 server 的版本必须一致。单独安装的[远程 CLI](cli.md#下载) 也要换到同一版本。

server 停机时，设备上的终端和定时任务仍在运行。**停止 agent 会结束这台设备上的全部 Kiteline 终端和正在运行的定时任务。** 请先保存工作，在 Kiteline 以外的终端或 SSH 中操作。

**用脚本或定时任务时**，自行决定是否暂停。暂停计划不会停止已开始的运行。agent 停机期间错过的执行不会补跑，启动后计划可能在网页显示设备在线之前就执行。升级后核对一次脚本或任务的实际结果，避免重复执行。

自定义目录时，确保数据和运行目录都在程序目录外。**系统安装升级时会替换整个程序目录。**

1. 系统安装时，从设备也能访问的地址打开工作台。在设备菜单中选择“升级 agent”，核对系统和运行方式。停止使用这份安装的所有 agent，前台按 Ctrl-C，服务用[后台运行](#后台运行)中的停止命令。等其他命令退出。
2. 系统安装用窗口中的升级命令，核对目标版本后输入 `yes`。解包运行或容器部署时，按窗口提示[换包](devices-advanced.md#手工换包)或[重建容器](devices-advanced.md#在容器中运行)。
3. 系统安装要用原项目账户执行 `kiteline-agent run` 或启动原服务。确认设备恢复在线、版本一致。沿用原数据目录即可保留绑定、配置、工作区、任务和运行记录。

遇到 `… installation is busy`，检查服务和其他窗口，用项目账户执行 `kiteline-agent doctor` 查看运行中的 agent 的 PID。等占用进程退出再试，不要删除锁文件。升级中途断电或被强制结束时，见[升级中断后](devices-advanced.md#升级中断后)。

## 退回上一版

只在升级前**停机保存了整套现场**时按以下步骤退回。需要当时的 server 和 agent 程序包或镜像、部署配置、server 数据和每台已升级设备的 [agent 数据](reference.md#agent-数据目录)，包括绑定、工作区登记、任务定义和运行记录。系统安装还要能核对原项目账户、安装记录和自定义目录。配套的 agent 包也可从当时的 server 取得。缺少配套数据时，旧程序可能读不了现有数据，不要直接启动试用。

退回会丢失备份之后对这些数据的更改，**期间撤销的登录、凭据和设备可能重新生效**。项目文件、推送和部署结果不会一起退回。先另存网页里没保存的内容。备份中含有凭据，请限制访问。

1. 限制外部访问。在 Kiteline 以外暂停自动重启，停掉各台 agent，再停止 server。停止 agent 会结束这台设备上的全部 Kiteline 终端和正在运行的定时任务。另存当前程序和配置，勿覆盖原备份。后面的恢复步骤会保留当前数据。
2. 换回原来的 server 程序和部署配置。原生部署换回整个程序目录，修改过 systemd 配置时执行 `sudo systemctl daemon-reload`。Docker 恢复原 `compose.yaml`、`.env` 和镜像，核对实际镜像版本与数据挂载。按[从备份恢复](server.md#从备份恢复)换回配套数据后才启动 server。刷新网页，核对版本、原拥有者和设备，重新撤销不该再有的访问权限。暂不对外开放。若恢复失败要切回原数据，先换回与之配套的程序和配置。
3. 在已升级设备上换回配套的 agent。系统安装需要完好的安装记录。入口可用、设备能访问恢复后的网页地址时，在网页的设备菜单里选择“升级 agent”，执行窗口中的命令。入口或地址不可用时，用配套完整包[手工升级](devices-advanced.md#手工升级)。两种方式都要核对目标版本，**先不要启动 agent**。解包运行时把完整包解到新目录，容器部署用原镜像和挂载。单独安装的 CLI 也换回配套版本。
4. 恢复每台受影响设备的服务配置、目录设置和账户权限。将当前 agent 数据目录和另设的运行目录改名保留。用卷时保留当前卷，换用空卷。在原路径的空目录里放回备份中已有的 `connection.json`、`agent.json`、`config.json` 和 `tasks/`，恢复原来的属主和权限，不要复制其他文件。先不启动，在 `connection.json` 里核对 server 地址和设备 ID，在 `tasks/*.json` 里看 `task.state`：`active` 是启用，`paused` 是暂停。单次任务执行过或错过后也可能仍是 `active`。若不确定哪些任务已执行，先把 `tasks/` 整体移出，核清实际结果后在停机时放回。即使运行 ID 一样，重跑也可能重复产生影响。
5. 先只让核对过的设备访问 server。用原项目账户启动 agent 或恢复原服务，确认原设备在线，能在工作区新开终端。核对任务、最近的运行结果和访问权限后，再开放外部访问。

## 卸载

在 Kiteline 以外的终端操作，停止使用这份安装的所有 agent，等其他命令退出。**停止 agent 会结束这台设备上的全部 Kiteline 终端和正在运行的定时任务。** 记下 Shell 或服务中另设的[数据和运行目录](reference.md#agent-环境变量)。把程序目录中要保留的内容移到外面，卸载其中的挂载点。

直接解包运行时删除自己拥有的程序目录即可。系统安装先移除自己配置的服务。

- systemd 用 `sudo systemctl disable --now kiteline-agent`，删除 `/etc/systemd/system/kiteline-agent.service`，再执行 `sudo systemctl daemon-reload`。
- launchd 用[停止命令](#launchd)中的 `bootout`，再删除 `/Library/LaunchDaemons/com.kiteline.agent.plist`。
- WinSW 在管理员 PowerShell 中对服务程序执行 `stopwait` 和 `uninstall`，再删除服务目录。

以下命令删除整个程序目录、入口和安装记录。核对路径后输入 `yes` 确认。

Linux 和 macOS

```sh
sudo /usr/local/bin/kiteline-agent uninstall
```

Windows（管理员 PowerShell，完成后重开窗口使 PATH 更新）

```powershell
powershell.exe -NoProfile -ExecutionPolicy Bypass -File (Join-Path ([Environment]::GetFolderPath('CommonApplicationData')) 'kiteline-agent/kiteline-agent.ps1') uninstall
```

卸载保留程序目录外的 [agent 数据](reference.md#agent-数据目录)和运行目录，不删除 server 上的设备，也不撤销 [CLI 凭据](cli.md#接入)。

- **重装后沿用数据。** 使用原项目账户和目录。先核对原 server 地址、绑定和已启用的任务。**agent 启动后即使离线也能执行计划。** 在网页删过设备时先[重新绑定](#重新绑定)。
- **换目录或用户。** 全新安装选空目录。Linux 和 macOS 会复用 `/etc/kiteline-agent.env`，换用户前移走它或改正路径。Windows [手工安装](devices-advanced.md#手工安装)时要重新指定自定义目录。
- **清理数据。** 停止自动重启及使用这些目录的进程，检查备份、项目文件和挂载点，只删除确认不再需要的内容。若运行目录在数据目录内，另存时只移动外层目录。确认无人使用这份安装且不再需要配置时，管理员可移除目录配置和[安装锁文件](reference.md#文件位置)。

## 重新绑定

**绑定结果不明时，先核对再处理。** 看到 `Binding result is unknown` 时，server 可能已经登记了设备。等原绑定窗口更新状态，读取失败时在窗口里重试。重开窗口会生成新码。

- “等待设备”时，按报错检查设备访问的地址、网络、证书和[代理](devices-advanced.md#出站代理与证书)。若提示响应格式有问题，确认该地址确实指向 Kiteline server。修好后，绑定码仍有效时重试原命令，过期则重新生成。
- 窗口显示设备名或“已登记”时，检查实际数据目录里的 `connection.json`。已有本次绑定的凭据就直接启动 agent。若没有，或命令报告 `was registered but its credentials were not saved`，只删除确认是这次新登记的设备，不要只凭名称删除。解决写入问题后用新码执行[仅绑定命令](#仅绑定命令)。

**更换 server 地址、网页删除设备或本机凭据丢失时**，按下面步骤重新绑定。重新绑定会生成新的设备 ID。按需重新[授权 CLI](cli.md#接入)，同步更新 `.kiteline.json`、脚本和收藏链接。沿用原数据目录时，工作区登记和定时任务都保留。

1. 先另存网页里没保存的内容，在 Kiteline 以外停止 agent。前台按 Ctrl-C，服务按[后台运行](#后台运行)中的命令停止。**这会结束该设备上的全部 Kiteline 终端和正在运行的定时任务。**
2. 以项目用户删除[实际数据目录](reference.md#agent-环境变量)中的 `connection.json`，没有就跳过。以下命令只适用于默认目录。

   ```sh
   rm ~/.local/share/kiteline-agent/connection.json
   ```

   ```powershell
   Remove-Item "$env:LOCALAPPDATA\kiteline-agent\connection.json"
   ```

3. 从设备能访问的目标地址打开工作台，用“绑定设备”生成[仅绑定命令](#仅绑定命令)，在同一账户和目录设置下执行。成功后启动 agent，确认新设备在线。
4. 确认旧记录无人使用后，在旧设备菜单中选择“删除设备”。

**克隆设备时保留原设备记录。** 两个 agent 共用凭据会互相顶替，被顶替的一端报告 `connection_replaced` 并停止重连。在副本上按第 1 至 3 步重新绑定，启动前确认复制过来的计划可以在两台设备上同时执行。原机若已停止重连，须重启 agent，这也会结束原机的全部 Kiteline 终端和正在运行的定时任务。
