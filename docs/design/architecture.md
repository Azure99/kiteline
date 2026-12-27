# 架构

本文帮助贡献者和 coding agent 在改代码前了解 Kiteline 的整体结构。进程之间的接口见[通信契约](protocol.md)，各工具的机制见同目录的其他文档。

## 组成

```mermaid
flowchart LR
  B["浏览器：工作台"] -->|"HTTP / WebSocket"| P["反向代理（可选）"]
  B -->|"HTTP / WebSocket"| S["kiteline-server"]
  CLI["kiteline：远程 CLI"] -->|"HTTP / WebSocket：设备操作凭据"| S
  P --> S
  S --> DB[("kiteline.sqlite")]
  A["kiteline-agent"] -->|"控制与数据 WebSocket"| P
  A -->|"控制与数据 WebSocket"| S
  CLI -->|"here：本机 IPC"| A
  C["kiteline-agent 命令行"] -->|"本机 IPC"| A
  C -->|"HTTP：绑定"| P
  C -->|"HTTP：绑定"| S
  A -->|"stdin / stdout JSON 行"| R["terminal-recorder"]
  R -->|"tmux control mode"| T["tmux server：每个终端会话一个"]
  A -->|"TTY 附着 / 结束会话"| T
  A --> H["文件 helper：rename-noreplace、entry-name"]
  A --> G["Git、ripgrep、定时任务命令"]
  A -->|"TCP 127.0.0.1 或 ::1"| D["设备上的开发服务"]
```

箭头表示连接的发起方向，连接建立后双向传输数据。

- **server**（`kiteline-server`）在 Linux 上运行，提供工作台静态文件、`/api/`、WebSocket、[开发服务代理](http-access.md)和 agent 安装资源。server 只监听 HTTP，HTTPS 由反向代理提供。
- **工作台**是浏览器中的单页应用，所有设备操作都经过同源的 server。
- **远程 CLI**（[`kiteline`](../guide/cli.md)）用操作凭据经 server 访问授权设备。短命令走 RPC，交互接续走[终端数据通道](terminal.md#远程交互附着)。`here` 还通过[本机 IPC](protocol.md#本机-ipc) 识别设备和启动程序。
- **agent**（`kiteline-agent run`）以设备上的项目用户身份主动连接 server，不监听 TCP 端口。控制 WebSocket 承载 RPC 和事件。每次文件传输、终端附着或开发服务请求另开一条数据 WebSocket。同一用户的本机命令通过 IPC 访问 agent。
- **recorder**（`terminal-recorder`）是 agent 按需启动的共用子进程。它为每个终端会话运行一个 tmux control 客户端，转发输出并按需取屏。
- **tmux server** 每个终端会话独占一个。程序在其中运行，浏览器断开或 recorder 退出都不会结束它。Windows 使用随包的[私有 MSYS2 环境](platforms.md#windows)。

## 仓库结构

`packages/` 按图中的进程与工作台分包。`shared` 按入口导出内部契约。[协议客户端](../../packages/shared/src/protocol/client.ts)供工作台和 CLI 共用，统一解释 HTTP/RPC 结果，宿主提供传输、请求 ID 和反馈。CLI 和 agent 共用 `shared/node/network` 的代理、TLS 和取消逻辑。浏览器不能导入依赖 Node 的入口，限制见 [ESLint 配置](../../eslint.config.mjs)。

## 状态归属

| 状态                                                             | 持有者                                                | 更新与失效                                                                                               |
| ---------------------------------------------------------------- | ----------------------------------------------------- | -------------------------------------------------------------------------------------------------------- |
| 拥有者、初始化、登录、操作凭据、绑定码和设备登记                 | [server SQLite](../../packages/server/src/store.ts)   | 密码存哈希，令牌和绑定码存摘要。设备元数据按 agent 快照整份替换                                          |
| 设备版本、环境和定时任务摘要                                     | server 内存                                           | 断连保留观察到的版本，丢弃环境和[任务摘要](scheduled-tasks.md#server-摘要)                               |
| 写请求编号和回执                                                 | server 内存                                           | 重启后无法[回查结果](protocol.md#结果语义)                                                               |
| 工作区、快捷方式和终端历史行数                                   | agent 数据目录的 `agent.json`                         | 写盘成功后再发快照                                                                                       |
| 设备凭据、配置和定时任务                                         | 同目录的 `connection.json`、`config.json` 和 `tasks/` | 任务定义、运行记录和输出都留在设备上                                                                     |
| 本机 IPC、每个会话的 tmux socket 和配置                          | agent 运行目录                                        | Windows 的本机 IPC 用命名管道                                                                            |
| 终端会话和最近结束的结果                                         | agent 内存                                            | agent 重启后为空。屏幕和[滚屏历史](terminal.md#输出记录与历史)由各自的 tmux server 持有                  |
| 上次完整的[会话名单](protocol.md#会话名单)、待处理通知与阅读标记 | server 内存                                           | [断线保留，重启丢失](reminders.md)                                                                       |
| 登录、导航、设置、布局和草稿                                     | 浏览器                                                | [登录 Cookie](protocol.md#登录与-cookie) 和[各类页面状态](interaction.md#切换时保留的状态)的作用范围不同 |

文件内容、diff、终端输出、任务命令和输出不写入 server 数据库。转发队列与写入回执可能在内存中短暂保留这些内容。各端默认目录见[文件位置](../guide/reference.md#文件位置)。

## 请求流程

| 流程                   | 入口文件                                                                                                                         | 行为契约                            |
| ---------------------- | -------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------- |
| RPC                    | `packages/web/src/lib/api.ts`、`packages/server/src/api.ts`、`packages/server/src/connections.ts`、`packages/agent/src/agent.ts` | [RPC](protocol.md#rpc)              |
| 数据通道与文件下载     | `packages/server/src/channels.ts`、`packages/agent/src/files/channels.ts`、`packages/agent/src/terminal/channels.ts`             | [数据通道](protocol.md#数据通道)    |
| 开发服务代理           | `packages/server/src/http-proxy.ts`、`packages/agent/src/http/channels.ts`                                                       | [请求转发](http-access.md#请求转发) |
| 本机终端与定时任务命令 | `packages/agent/src/cli/terminal.ts`、`packages/agent/src/cli/tasks.ts`、`packages/agent/src/local.ts`                           | [本机 IPC](protocol.md#本机-ipc)    |

## 协调与失败边界

### 协调规则

- RPC 和数据通道绑定创建时的 `connectionId`，新连接不接收旧连接的回复和通道。
- agent 串行修改元数据，递增 `revision`，写盘前检查完整快照能装进一条控制消息。server [按连接比较版本](protocol.md#控制连接)。元数据整份同步，不放设备私有字段。改结构时要兼顾已有的 `agent.json` 和设备重连前仍供查询的 SQLite 快照。
- [Git 写入](git.md#写操作)按 `commonDir` 串行。agent 内的[文件发布锁](files.md#发布锁)串行保护目录项变更，传输和复制正文在锁外。Git 与文件操作相互影响时看这两处。
- server 限制每台设备的挂起请求和通道，agent 限制传输、终端、游标及任务并发。名额用完时不排队也不挤掉已有操作。新请求返回 `busy`，定时触发的任务记录为已跳过。

### 失败边界

- **浏览器断网、关闭或刷新。** 页面连接断开，终端会话和定时任务继续。server 取消读取和未收齐的传输，对已派发的写入保留回执。原页面可[回查](protocol.md#结果语义)，关闭或刷新后[内存中的文件草稿](interaction.md#切换时保留的状态)会丢失。
- **登录失效。** server 关闭该登录的事件连接和数据通道，向 agent 请求取消进行中的 RPC。其他登录不受影响。
- **控制连接断开或被替换。** server 将未完成的 RPC 记为结果未确认，关闭所属通道。agent 撤销新操作的准入，让已开始的单项写入收尾。取消边界见 [RPC](protocol.md#rpc)、[终端短命令](terminal.md#远程短命令)和[文件写入](protocol.md#结束与取消)。是否重连取决于[握手结果和关闭码](protocol.md#关闭码)。
- **server 重启。** 所有连接断开。数据库中的有效登录保留，设备版本和环境要等重新上报。设备上的会话和计划继续运行。
- **agent 停止。** [正常停止](agent-lifecycle.md#启动与停止)会结束全部终端和正在运行的定时任务。异常退出后分别看[终端清理](terminal.md#资源与清理)和[任务恢复](scheduled-tasks.md#持久化与恢复)。
- **recorder 退出。** 程序继续在 tmux 中运行。agent [恢复录制](terminal.md#记录故障后的恢复)后网页重新附着。
- **删除设备。** server 删除登记并关闭控制连接。agent 停止重连，设备上的终端会话继续。重新接入见[重新绑定](../guide/devices.md#重新绑定)。

## 技术选择

- server 直接用 `node:http` 和 `ws` 流式转发文件与开发服务。SQLite 随 Node 提供，调用同步，因此只用短事务。server 在迁移或签发凭据前取得独占锁。设备侧另用[系统文件锁](agent-lifecycle.md#锁)。
- 密码预先限制为 72 字节，因为 bcrypt 忽略之后的字节。
- tmux 使终端脱离网页独立运行，代价是各平台都要随包携带[打过补丁的 tmux](../../native/tmux/README.md)。
- Node 缺少原子且不覆盖目标的改名操作。Linux 和 macOS 每次需要这种操作时都启动 `rename-noreplace`，macOS 另用 `entry-name` 确认磁盘上的名称。Windows 使用[原生模块](../../native/windows/)。

随包组件的版本见[构建输入](../../release/README.md)，其他依赖见各 `package.json` 和 `pnpm-lock.yaml`。设备的网络环境见[出站代理与证书](../guide/devices-advanced.md#出站代理与证书)。

## 前端约定

每页由 [BrowserConnection](../../packages/web/src/lib/browser-connection.ts) 维护一条事件连接，发布连接状态、设备和会话名单。普通断开只重连事件，探测无回应才一并断开本页终端数据连接。任一事件帧都能证明连接仍活着。[终端自动重连](terminal.md#网页断线和重新连接)由每个终端视图独立判断。断线时保留设备快照，[显示状态](../../packages/web/src/devices/device-display-state.ts)与可操作性分开判断。

常驻读取用 [useRead](../../packages/web/src/lib/use-read.ts) 或直接向[读取控制器](../../packages/web/src/lib/read-controller.ts)登记。功能模块持有输入、数据和分页目标，渲染和依赖读取以快照的 `valid` 为准。

- **首次连通。** HTTP 初值和事件订阅之间可能漏掉变化，靠事件更新的数据要补读。独立快照可用 `initialConnection: "keep-completed"` 沿用初值。
- **重连。** 先取消旧读取并撤销所有前提的有效性，再补读已启用且可见的数据。例如 Git 详情必须等[仓库重新确认](git.md#仓库发现)。仅隐藏视图或同一输入下重读失败时保留已接纳的数据，隐藏期间的补读需求也要保留。
- **写入。** 开始时取消同一资源的在途读取，不阻止新读取。结束后给届时仍启用的读取补读一次。恢复连接不能重放写入。一次性核查和通道建立需在恢复时中止的，用 [requestOnRecovery](../../packages/web/src/lib/recovery-request.ts) 单独处理。
- **报错。** 常驻读取的设备离线和版本不符由设备状态提示。遇到网络故障，等事件连接确认健康后再报错，避免断线时闪出错误。渐进读取须整轮成功才能清掉此前的错误。

第三方组件的样式适配写在 [styles.css](../../packages/web/src/styles.css)。布局、反馈、焦点和文案约定见[界面交互](interaction.md)。

## 浏览器兼容

支持范围见[登录、设备与工作区](../guide/usage.md#登录设备与工作区)。[Vite 的构建目标](../../packages/web/vite.config.ts)只处理语法和样式，不能保证运行时 API 可用。在 Chromium 111 和当前 Chrome 中检查以下改动。

- [升级 Tailwind CSS 或 CodeMirror](../development/release.md#升级固定依赖)、加入全局重置后，检查编辑器选区、光标、行号和搜索面板，以及外部控件与焦点样式。
- 新 CSS 特性要检查主题色、透明色和布局。新增 JavaScript API 要确认兼容性，把不支持的 API 加入 ESLint 禁用列表。

## 扩展清单

### 添加 RPC 方法

在 [RpcMethods 和 rpcTraits](../../packages/shared/src/protocol/rpc.ts) 声明参数、成功与非成功结果、总期限和成功结果超限策略，在 [agent](../../packages/agent/src/agent.ts) 对应领域分派并校验参数。类型检查发现不了以下错误。

- **写入分类。** 改动设备的方法用 `responseLoss: "unknown"`。误标读取会使 server 在 HTTP 断开时取消操作，也不会保留回执。
- **耗时写入。** 等待准入和开始下一项用 `signal`，已开始的写入用 `runningSignal`。控制连接断开只撤销准入，显式取消、适用的操作期限和 agent 停止仍能中止进行中的工作。参见 [RPC](protocol.md#rpc) 和[文件批量操作](../../packages/agent/src/files/operations.ts)。
- **通知变化。** 改动工作区文件时，在实际执行结束后调用 `notifyWritten(workspaceId)`，包括可能已部分生效的失败。agent 在进入领域处理前拒绝请求时不通知。跨页面刷新见[变化监听](files.md#变化监听)。
- **调用入口。** 仅本机命令需用的方法才在 `handleLocal` 开放。网页要随回复取得当前会话名单时登记到 `sessionRosterMethods`。

### 添加事件

在[协议类型](../../packages/shared/src/protocol/index.ts)中声明事件，接收端校验字段。server 按设备权限、订阅或发起登录筛选[接收者](protocol.md#浏览器事件)，只转发允许的字段。网页内部事件另由 [WindowEventMap](../../packages/web/src/lib/events.ts) 维护。

### 添加数据通道种类

声明参数和元数据后，在 [server](../../packages/server/src/channels.ts) 明确公开范围，校验用途、元数据和内容类型。公开预约还需更新协议客户端的 `openChannel`。agent 除了处理 `channel.open`，还要在 `channel.cancel`、断连和停止时安排[资源清理](protocol.md#结束与取消)，明确谁占用和释放名额。

### 添加 HTTP 路由

普通 API 在 [api.ts](../../packages/server/src/api.ts) 声明身份、版本、设备范围和正文策略，使用统一的[准入检查](protocol.md#http-接口)。安装资源、绑定、静态文件、WebSocket 和开发服务由 [app.ts](../../packages/server/src/app.ts) 分流。路径在 `/api/` 之外时检查 Vite 开发代理前缀。

新增[错误码](protocol.md#错误码)要检查两处 HTTP 映射。新增可调配置或用户需要据以作决定的限额时，更新[参考](../guide/reference.md)。
