# 平台实现

共用的锁、目录权限和维护顺序见 [agent 安装与运行](agent-lifecycle.md)。支持范围见[接入设备](../guide/devices.md#支持的系统与准备)。构建配方和升级检查分别见[固定输入](../../release/README.md)与[构建与发布](../development/release.md)。

## 安装入口的生成

| 时机                                                               | 生成内容                                                                                                                                                                    |
| ------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [组包](../../scripts/agent-launcher.ts)                            | 从 `installer/` 模板生成解包和安装后的 agent 入口、Windows CLI 入口。Windows 把 C# 源码嵌入 PowerShell，运行时由 `Add-Type` 编译。Node 环境变量名取自构建后的 shared 模块。 |
| [server 收到请求](../../packages/server/src/agent-installation.ts) | 在线接入和升级脚本按请求填入版本、入口地址与模式。                                                                                                                          |
| [原样分发](../../scripts/package.mjs)                              | `install.sh` 和 `install.ps1` 随 server 分发。Unix 的 `kiteline-server` 与 `kiteline` 随对应程序包分发。                                                                    |

## Linux

### 随包组件

同架构的受支持发行版共用一份包。Node、tmux、ripgrep、PTY 桥和文件工具静态链接 musl，`doctor` 据原生组件记录中的 `static-musl` 跳过动态库检查。

静态 musl 不加载 glibc 的 NSS 模块。只在 LDAP、SSSD 等目录服务登记的账户，若不能经 nscd 取得，默认 Shell 查询 `os.userInfo()` 可能失败。这时须[指定 Shell](../guide/reference.md#agent-配置文件)。

### terminfo

pane 使用 `tmux-256color`。[tmux 环境](../../packages/shared/src/terminal/node.ts)中的 `TERMINFO_DIRS` 依次为随包现代目录、随包兼容目录、用户原值，最后留空以搜索系统默认目录。程序继承这个顺序，`TERMINFO` 和 `~/.terminfo` 的优先级不变。`check` 在同样的环境中检查，因此仍需系统的 `infocmp`。

### 系统接口

[文件操作](files.md#整理操作)要求不覆盖目标时，用 `renameat2(RENAME_NOREPLACE)`。内核或文件系统不支持会在实际操作时报错，`check` 只能确认辅助程序能启动。

[定时任务](scheduled-tasks.md#执行与停止)和 [Git](git.md#写操作) 使用独立进程组。停止时先发 SIGTERM，宽限期后发 SIGKILL。脱离原组的后代不在停止范围内。recorder 也有独立进程组，异常退出后先清理同组控制客户端，等输出排空再结算请求，保留组外的 tmux server 和 pane 供恢复。

### 服务

[systemd 示例](../../deploy/systemd/kiteline-agent.service)停止服务或主进程异常退出时会清理整个 cgroup，包括终端和任务。`OOMPolicy=continue` 避免一个终端里的程序因内存不足被杀时，systemd 连带停止整个服务。systemd 读取 `/etc/kiteline-agent.env` 中的全部变量，agent 自行读取时只认两个目录项。

## macOS

### 随包组件

在对应架构的 macOS 主机上构建。[组包检查](../../scripts/build-macos-components.mjs)按[部署目标](../../release/agent-macos.json)核对 Mach-O 文件的最低系统版本，直接依赖只能来自 `/usr/lib` 或 `/System/Library`。随包的 discoteq/flock 必须使用与系统文件锁配套的 `flock(2)`，不能换成 `fcntl` 锁。

### 文件名与进程组

- APFS 默认不区分大小写。请求边界用 `entry-name` 逐段取得[磁盘上的名称](files.md#路径与列表)，防止一个文件被当作两条路径。`.git` 的大小写变体按文件系统对象识别。
- [停止进程组](../../packages/agent/src/process-group.ts)时，`EPERM` 既可能表示组内只剩僵尸，也可能表示仍有活进程但无权结束。须查完整进程表确认只剩僵尸。查不到该组时，还要再次向整组发信号并得到 `ESRCH` 才能确认组已消失。

### LaunchDaemon

[LaunchDaemon 配置](../../deploy/launchd/kiteline-agent.plist)由运维人员管理。安装、升级和卸载不加载、替换或删除 `/Library/LaunchDaemons/` 中的配置。运行中的服务持有使用锁，[维护前须停止](../guide/devices.md#后台运行)。停止 agent 会结束全部终端和正在运行的定时任务。

## Windows

### 组成

agent、recorder 和 pane 启动脚本用原生 Windows Node。tmux 和 PTY 桥共用私有 MSYS2，不修改用户 PATH 或借用用户 Git 的运行时。除[共用补丁](../../native/tmux/README.md)外，[cygwin-outfd.patch](../../native/tmux/cygwin-outfd.patch) 让 tmux 重新打开客户端终端时同时更新输出描述符，控制模式依赖它。[MSYS2 补丁](../../native/msys/conpty.patch)把程序状态查询交给 tmux，从 runtime 所在目录加载固定 ConPTY DLL，由它启动同目录配套的 OpenConsole。

升级 [MSYS2 或 ConPTY](../development/release.md#msys2) 时须同时核对两端。MSYS 的 `HPCON_INTERNAL` 和 ConPTY 的 `PseudoConsole` 依次保存 signal、reference、process 三个句柄。

- 登记 tty 后句柄由 `tty::nat_pipe_owner_pid` 指向的进程持有，只释放 HPCON 指向的堆结构体。移交时先复制到新进程，再关闭旧副本。调尺寸只临时复制首个句柄。
- 最终关闭时 MSYS 重建堆结构体，交给 `ConptyClosePseudoConsole` 释放结构体和三个句柄。不能再关闭 process 句柄。该调用不等待 OpenConsole 退出。

### 进程集合

tmux server、recorder、控制和交互客户端、Git、ripgrep、定时任务及检查命令分别由 [Job](../../packages/shared/src/windows/job.ts) 管理。

- [创建时](../../native/windows/job.cc)就把挂起的主进程放入 Job，再恢复运行，不能留下先运行后加入的间隙。子进程不能脱离，最后一个 Job 句柄关闭时系统终止整个集合。
- 主进程已退出且活动进程数为零才算集合结束。查询、终止或释放 Job 失败时，持有它的 Node 进程报告错误并以 1 退出，避免把活进程当成已清理。
- tmux server 的 Job 由 agent 持有。agent 异常退出会结束全部会话，recorder 出错不会。命令入口另用 Job 管理 Node，Node 退出后仍有进程时结束它们并报错。启动器无法管理 Job 的[退出码](agent-lifecycle.md#中断与退出码)另有约定。

### 终端

recorder 和每个 tmux server 各用独立隐藏控制台，避免停止 agent 的 Ctrl-C 或 Ctrl-Break 打断最后的通知和输出排空。agent 预先启动空 server，后续客户端都用 `-N`，不能自行另起 server。控制客户端使用原始模式的 PTY。远程附着的桥另有自己的 Job，结束它不影响原 server。

[pane 启动脚本](../../packages/shared/src/terminal/pane.ts)让子程序处理 Ctrl-C 和 Ctrl-Break，退出后将 32 位退出码以小端序写入 `pane.exit`。确认 pane 已结束才读取，读不到完整结果时退出码未知。

[CLI 入口](../../installer/kiteline.ps1)负责恢复本机控制台。交互附着排空输出后，Node 将 32 位退出码以小端序写进临时文件再直接退出，避免清理卡在不读取输出的宿主上。入口只接受完整结果。排空超时恢复控制台并返回非零值，宿主完全不读时入口仍可能等待，Node 和远端桥有退出期限。

### 环境

`pane.json` 含启动命令、agent 环境和工作区、会话标识，可能带令牌。目录由 DACL 保护，异常退出后需要[清理遗留的会话文件](../guide/reference.md#清理遗留的终端会话)。启动脚本加入 `TERM`、`TMUX` 和 `TMUX_PANE` 后再传给 PowerShell 或 `here` 指定的程序。

tmux 使用[独立环境](../../packages/shared/src/terminal/node.ts)，PATH 只含 MSYS 的 `usr/bin` 和系统目录，并关闭 MSYS 路径自动转换。Git、ripgrep、任务和诊断走原生路径。内部 Node 启动前移除会影响 Node 的环境变量，入口须保存原值，运行 Shell、Git 和任务时仍要传递用户设置。

### 本机 IPC 与单实例

[命名管道](../../packages/agent/src/local.ts)按用户 SID 和运行目录真实路径命名，允许同一用户跨登录会话连接。受保护的 DACL 只授权 SYSTEM、Administrators 和当前用户。[原生层](../../native/windows/pipe.cc)拒绝远程连接、抢占已有管道名和服务端属主 SID 不符的连接。管道故障只关闭本机入口，运行目录锁仍防止重复启动。

### 安装与目录

[安装根目录](../../native/windows/system.cc)取自 Known Folders，环境变量不能覆盖。程序目录、管理目录、数据目录和运行目录的路径中含重解析点时，安装检查会拒绝。`%ProgramData%\kiteline-agent` 只信任 SYSTEM 或 Administrators 所有、其他账户不可写的目录。会话 socket 长度按 MSYS 路径计算。

### 停止

只有控制台 Ctrl-C 和 Ctrl-Break 进入[正常停止](agent-lifecycle.md#启动与停止)。强制终止跳过清理，Job 仍由系统回收。

### 路径与文件

- 只接受完整的盘符路径或 UNC 路径，拒绝设备路径。包括 UNC 主机和共享名在内，整条路径都要通过[无损 Unicode 校验](files.md#路径模型)。[名称检查](../../packages/shared/src/protocol/index.ts)排除保留名、非法字符以及末尾的点或空格。工作区相对路径仍用 `/`。
- 符号链接和 junction 按链接处理，其他重解析点在列表可见但不可操作。列表用枚举元数据，避免共享占用或属性访问受限阻断整页。无法表示为 UTF-8 的名称不可操作，链接不展示大小。进入目录、读写文件仍按实际权限检查。
- [不覆盖的重命名](../../native/windows/files.cc)用 `MoveFileExW`。覆盖时打开源条目不跟随重解析点，优先用 POSIX 语义替换。如果文件系统返回 `ERROR_INVALID_PARAMETER`，再用 `FileRenameInfo` 原子替换以兼容 SMB。
