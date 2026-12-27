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

- **server**（`kiteline-server`）：运行在 Linux 上的一个 Node 进程，提供工作台静态文件、`/api/` 接口、浏览器和 agent 的 WebSocket 连接、开发服务代理（`/proxy/`、`/absproxy/`）和 agent 安装资源。server 只监听 HTTP，HTTPS 由反向代理提供。管理数据保存在 server 数据目录的 `kiteline.sqlite` 中。
- **工作台**：server 提供的单页应用。浏览器只与 server 同源通信，从不直接连接设备。
- **远程 CLI**（`kiteline`）：用选定设备的操作凭据经 server 访问设备。`here` 另用[本机 IPC](protocol.md#本机-ipc) 识别设备和启动程序。短命令走设备 RPC，交互接续走[终端数据通道](terminal.md#远程交互附着)，与工作台共用结果解释，与 agent 共用网络传输。使用方法见[远程 CLI](../guide/cli.md)。
- **agent**（`kiteline-agent run`）：每台设备一个 Node 进程，以项目用户身份运行。agent 主动连接 server：一条控制 WebSocket 承载 RPC 和事件，每次文件读写、终端附着和开发服务请求另开一条数据 WebSocket。agent 不监听 TCP 端口；同一用户的本机命令行通过[本机 IPC](protocol.md#本机-ipc) 访问它。
- **recorder**（`terminal-recorder`）：agent 在第一次需要时启动的 Node 子进程，每个 agent 最多一个，通过 stdin 和 stdout 与 agent 通信。它为每个终端会话运行一个 tmux control 客户端，转发输出并按需从 tmux 取屏。
- **tmux server**：每个终端会话一个私有 tmux server，socket 为 `<运行目录>/<sessionId>/tmux.sock`，会话名固定为 `kiteline`（`packages/shared/src/terminal/node.ts` 的 `tmuxSession`）。终端程序运行在其中，浏览器断开或 recorder 退出都不会结束它。Windows 上 tmux 运行在随包的私有 MSYS2 环境中，见[平台实现](platforms.md#windows)。
- **文件 helper**：Linux 和 macOS 上，不覆盖目标的改名由一次性进程 `rename-noreplace` 完成；macOS 另用 `entry-name` 查询目录项在磁盘上的实际名称。Windows 不使用 helper，同类能力由 agent 进程加载的原生 addon（`native/windows/`）提供。

## 仓库结构

`shared` 按入口导出。浏览器不能使用依赖 Node 的入口，具体导入限制由根目录 `eslint.config.mjs` 中针对 `packages/web/src/` 的 `no-restricted-imports` 规则维护。

`shared/protocol/client` 统一 Web 和 CLI 的 HTTP/RPC 结果及错误解释；宿主提供传输、请求 ID 和界面通知。`shared/node/network` 管理代理、TLS、连接取消及响应体消费期间的资源，`shared/node/files` 提供共用的原子 JSON 写入。它们是仓库内部入口。

## 状态归属

| 状态                                                 | 位置                                   | 说明                                                                            |
| ---------------------------------------------------- | -------------------------------------- | ------------------------------------------------------------------------------- |
| 拥有者密码哈希、初始化 token 摘要                    | server SQLite 表 `owner`、`setup`      |                                                                                 |
| 登录与操作凭据                                       | 表 `sessions`                          | 摘要、期限、名称及设备集合                                                      |
| 设备登记、令牌摘要、元数据快照                       | 表 `devices`                           | 快照由 agent 报告，整份替换                                                     |
| 绑定码摘要和绑定结果                                 | 表 `bindings`                          |                                                                                 |
| 定时任务摘要                                         | 设备当前控制连接的内存                 | 断连即丢弃，不含命令和输出                                                      |
| 设备版本观察、设备环境                               | server 内存                            | 环境只在设备在线时存在                                                          |
| 写请求编号和回执                                     | server 内存                            | 重启后无法[回查结果](protocol.md#结果语义)                                      |
| 工作区、快捷方式、终端历史行数                       | agent 数据目录 `agent.json`            | 写盘成功后再报告快照                                                            |
| 设备凭据                                             | `connection.json`                      | server 地址、设备 ID、设备令牌                                                  |
| 可调配置                                             | `config.json`                          |                                                                                 |
| 定时任务定义、运行记录、输出                         | `tasks/`                               |                                                                                 |
| 本机 IPC 端点                                        | 运行目录 `agent.sock`                  | Windows 用命名管道                                                              |
| tmux socket 和配置                                   | 运行目录 `<sessionId>/`                |                                                                                 |
| 终端会话列表和最近结束结果                           | agent 内存                             | agent 重启后为空                                                                |
| 上次完整名单、看过和到过的报告、待处理通知           | server 内存                            | 按终端保留，见[会话名单](protocol.md#会话名单)                                  |
| 终端中运行的程序                                     | tmux server                            |                                                                                 |
| 终端屏幕和滚屏历史                                   | 每会话的 tmux server                   | 见[终端](terminal.md#输出记录与历史)                                            |
| 上次打开的工作区、终端字号、语言、外观、系统通知开关 | 浏览器 `localStorage`                  | 按 origin（含端口）分别保存                                                     |
| 文件字号                                             | 浏览器 `localStorage`                  | 见[文件字号](files.md#打开与编辑)                                               |
| 当前设备、工作区、工具和打开的目标                   | 页面 URL                               | 可刷新、收藏和前进后退                                                          |
| 终端布局、撰写草稿、审阅稿和提交说明                 | 浏览器同tab sessionStorage与工作台内存 | 刷新和页面回收后恢复，退出时清除；见[交互合同](interaction.md#切换时保留的状态) |
| 文件草稿、上传列表、Git 操作状态                     | 浏览器页面内存                         | 刷新或关闭页面后丢失                                                            |
| 登录状态                                             | 浏览器 Cookie                          |                                                                                 |

定时任务摘要的字段见 [server 摘要](scheduled-tasks.md#server-摘要)，登录 Cookie 的规则见[请求入口与认证](protocol.md#请求入口与认证)。

目录的默认位置见[文件位置](../guide/reference.md#文件位置)。

server 不保存文件内容、diff、终端输出、定时任务的命令和输出。这些内容在 agent 与浏览器之间经过 server 转发，只停留在有容量上限的内存队列或写操作回执中（见[数据通道](protocol.md#数据通道)）。

## 请求流程

| 流程                   | 入口文件                                                                                                                         | 行为契约                            |
| ---------------------- | -------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------- |
| RPC                    | `packages/web/src/lib/api.ts`、`packages/server/src/api.ts`、`packages/server/src/connections.ts`、`packages/agent/src/agent.ts` | [RPC](protocol.md#rpc)              |
| 数据通道与文件下载     | `packages/server/src/channels.ts`、`packages/agent/src/files/channels.ts`、`packages/agent/src/terminal/channels.ts`             | [数据通道](protocol.md#数据通道)    |
| 开发服务代理           | `packages/server/src/http-proxy.ts`、`packages/agent/src/http/channels.ts`                                                       | [请求转发](http-access.md#请求转发) |
| 本机终端与定时任务命令 | `packages/agent/src/cli/terminal.ts`、`packages/agent/src/cli/tasks.ts`、`packages/agent/src/local.ts`                           | [本机 IPC](protocol.md#本机-ipc)    |

## 协调与失败边界

### 协调规则

- **连接实例**：server 用 `connectionId` 标识每条控制连接。RPC 和数据通道属于建立它们时的连接；连接断开或被替换时，只有属于旧连接的请求和通道失效，迟到的回复和数据连接被丢弃。
- **元数据**：agent 对 `agent.json` 的修改排队逐个执行。每次修改递增 `revision`，检查完整快照不超过 `controlMessageBytes`，写盘成功后发送 `metadata.snapshot`（server 的接受规则见 [WebSocket 连接](protocol.md#websocket-连接)）。
- **Git 写操作**：同一 `commonDir` 的写方法在 `GitWriteQueue`（`packages/agent/src/git/queue.ts`）中串行执行，见 [Git](git.md#写操作)。
- **文件发布**：agent 内一把发布锁（`packages/agent/src/files/publish.ts`）串行执行改变目录项的步骤，传输和复制正文在锁外进行，见[保存](files.md#保存)。
- **工作区去重**：`workspaces.add` 先解析真实路径；路径与已登记的工作区相同，或指向同一文件系统对象（设备号和 inode 都相同）时，返回已有的工作区。
- **变化通知**：agent 在可见路径变化时发送 `workspace.changed`，自己的写操作结束时也发送，见[变化监听](files.md#变化监听)。
- **每台设备的上限**：server 检查 `pendingRequestsPerDevice` 和 `channelsPerDevice`，agent 检查 `transfersPerDevice`、`terminalSessionsPerDevice`、`taskRunsPerDevice`，数值见[限额](../guide/reference.md#限额)；agent 还限制同时打开的目录和仓库发现游标（`cursorsPerDevice`，`packages/agent/src/limits.ts`）。名额用完时不排队，也不挤掉已有操作。新请求返回 `busy`，定时触发的任务则记录为已跳过。

### 失败边界

- **浏览器关闭、刷新或断网**：该页面的事件连接、终端附着和传输结束，文件草稿在刷新或关闭页面时丢失，终端布局、撰写草稿、审阅稿和提交说明按[交互合同](interaction.md#切换时保留的状态)恢复。server 取消读取和未收齐的传输，保留已派发的写入并短存原回执。原页面可以[回查结果](protocol.md#结果语义)。终端会话和定时任务在设备上继续。
- **退出登录或登录到期**：server 关闭该登录的事件连接和数据通道，取消它进行中的 RPC；其他登录不受影响。
- **控制连接断开或被替换**：server 把该连接上进行中的 RPC 返回为结果未确认，关闭它的数据通道。agent 得知断开时，停止尚未启动的请求，让已开始的单项写入收尾。跨进程排队的[终端请求](terminal.md#远程短命令)由 agent 决定何时开始。文件写入的受理和连接被替换时的取消见[数据通道](protocol.md#结束与取消)。是否重连按 [WebSocket 关闭码](protocol.md#关闭码)决定。终端会话和定时任务继续。
- **server 重启**：所有浏览器和 agent 连接断开，影响同上。登录会话保存在 SQLite 中，重启后仍然有效；设备版本和环境信息在 agent 重连后恢复。
- **agent 停止**：正常停止会结束全部终端会话和正在运行的定时任务，见[启动与停止](agent-lifecycle.md#启动与停止)。异常退出后的终端清理和任务恢复分别见[资源与清理](terminal.md#资源与清理)及[持久化与恢复](scheduled-tasks.md#持久化与恢复)。
- **recorder 退出**。终端程序继续在 tmux 中运行。agent [自动恢复记录](terminal.md#记录故障后的恢复)，网页在恢复后重新附着。
- **设备被删除**：server 删除设备记录，以关闭码 4003 关闭控制连接，agent 停止重连；设备上的终端会话继续运行。重新接入见[重新绑定](../guide/devices.md#重新绑定)。

## 技术选择

| 部分          | 选择                                            | 理由与代价                                                                                                                   |
| ------------- | ----------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| 语言与运行时  | TypeScript（strict、ESM），Node.js              | 各程序共用 `shared` 中的类型，消息在编译时检查。agent 发布包要携带 Node。                                                    |
| server HTTP   | `node:http`、`ws`，不用 Web 框架                | 文件和开发服务直接按流转发。                                                                                                 |
| server 存储   | `node:sqlite`（`DatabaseSync`，WAL）            | 随 Node 提供，无需编译。调用是同步的，所以事务都很短，内容数据不进数据库。                                                   |
| 密码          | `bcryptjs`，cost 12                             | 纯 JavaScript。bcrypt 只使用前 72 字节，所以密码上限为 72 字节。                                                             |
| 进程锁        | SQLite 独占模式、flock、LockFileEx              | server 在迁移或签发凭据前取得数据库独占锁。agent 的状态与运行目录各由系统文件锁保护，见[安装与运行](agent-lifecycle.md#锁)。 |
| agent 出站    | `undici`、`https-proxy-agent`、`proxy-from-env` | 按 `http_proxy`、`no_proxy` 等环境变量走 HTTP 或 HTTPS 代理。                                                                |
| 终端          | tmux、`@xterm/headless`、xterm.js               | 程序不依赖浏览器连接，可远程接续，重连能恢复画面。需随包携带打过补丁的 tmux。                                                |
| 文件改名      | `rename-noreplace`、Windows addon               | Node 没有原子的不覆盖改名。Linux 和 macOS 上每次不覆盖改名要启动一个进程。                                                   |
| 搜索          | 随包 ripgrep，`stream-json` 解析 `rg --json`    | 遵守忽略规则；结果逐条解析，不整份读入内存。                                                                                 |
| 文件监听      | Node fs.watchFile                               | 只观察可见路径和相关 Git 元数据，事件用于提示刷新，见[变化监听](files.md#变化监听)。                                         |
| 定时任务      | Croner，Node 子进程                             | 计划在 agent 内计算，与连接无关；agent 未运行时不触发。                                                                      |
| 编辑器与 diff | CodeMirror；react-diff-view、gitdiff-parser     | diff 直接显示 Git 原生 patch；gitdiff-parser 版本由 pnpm `overrides` 固定。                                                  |

agent 的出站代理规则见[出站代理与证书](../guide/devices-advanced.md#出站代理与证书)。依赖的确切版本见各 `package.json` 和 `pnpm-lock.yaml`，随包组件（Node、tmux、ripgrep）的版本见 [release/README.md](../../release/README.md)。

## 前端约定

- **样式**：主题变量和视觉规则见[视觉](interaction.md#视觉)；第三方组件的样式适配写在 `packages/web/src/styles.css`。
- **文案**：server 和 agent 不接收语言，返回英文诊断；工作台按 `error.code` 显示本地化说明。
- **专业组件**：xterm.js、CodeMirror 和 react-diff-view 直接使用，外面没有通用组件包装。

布局、反馈、焦点和视觉规则见[界面交互](interaction.md)。

## 浏览器兼容

支持的浏览器见[登录、设备与工作区](../guide/usage.md#登录设备与工作区)。实现方式如下：

- **构建目标**：`packages/web/vite.config.ts` 把 `build.target` 和 `build.cssTarget` 设为 `chrome111`，JavaScript 语法和 CSS 都转换到 Chromium 111 可用的形式。
- **运行时补充**：`eslint.config.mjs` 对 Web 和可供浏览器使用的 shared 源码检查既定的不兼容 API，排除仅能在 Node 运行的 shared 模块，并限制 Web 导入这些模块。
- **视口高度**：`packages/web/src/lib/viewport.ts` 为工作台与对话框统一提供测得的可见像素高度，不依赖浏览器是否支持 `dvh`；规则见[输入与焦点](interaction.md#输入与焦点)。

以下改动后要在 Chromium 111 和当前 Chrome 中重新检查：

- 升级 Tailwind CSS 或 CodeMirror，或者加入新的全局重置：检查编辑器的选区、光标、行号栏和搜索面板，以及编辑器外的按钮、输入框和焦点样式。
- 使用新的 CSS 特性：检查主题颜色、透明色和布局的显示。
- 使用新的 JavaScript API：确认 Chromium 111 可用；不可用时加入 ESLint 的禁用列表。

依赖升级的步骤见[升级固定依赖](../development/release.md#升级固定依赖)。

## 扩展清单

### 添加 RPC 方法

在 `packages/shared/src/protocol/rpc.ts` 定义方法、参数及成功与非成功结果类型，并为 `rpcTraits` 填写丢响应分类、总期限和成功结果超限策略。同时在本机入口确定调用权限，在领域执行处确定变化通知时点。

Agent 负责统一准入，拒绝时不进入领域，也不通知工作区变化。文件行为见[文件契约](files.md)。

### 添加事件

在 `packages/shared/src/protocol/index.ts` 定义协议事件，在接收边界检查新增字段，并按接收者构造允许转发的字段。

浏览器与 server 的事件消息见[浏览器事件](protocol.md#浏览器事件)。本地 window 事件的名称和载荷由 `packages/web/src/lib/events.ts` 的 `WindowEventMap` 维护。

### 添加数据通道种类

在 `packages/shared/src/protocol/index.ts` 定义种类、参数和 meta，更新 `packages/server/src/channels.ts` 的公开种类、purpose、meta 和内容类型检查。公开预约同时更新 `shared/protocol/client` 的 `openChannel` 参数与 meta 类型；取消使用 `cancelChannel`。

在 agent 中接入通道的 open 分派，确定取消、断连与关闭时的资源归属，以及是否占用文件传输额度。共用同一资源所有者的通道统一清理。

### 添加 HTTP 路由

普通 API 在 `packages/server/src/api.ts` 中按 method/path 声明身份、版本和正文策略，并在同处实现 handler。统一准入边界执行 Origin、登录、版本，以及匹配路由要求的设备范围和 owner 检查；受认证 JSON 在读完正文后复验同一登录，再解释业务字段。公开接口合同见 [HTTP 接口](protocol.md#http-接口)。

安装资源、Agent 绑定、静态文件及 WebSocket/proxy 入口由 `packages/server/src/app.ts` 分流。路径不在 `/api/` 下时，还须考虑 `packages/web/vite.config.ts` 的开发代理前缀。

### 添加限额或配置项

共用规则复用现有定义；浏览器所需的设备配置通过协议传递。新增可配置项或影响拒绝、截断、操作选择的约束时，更新[用户参考](../guide/reference.md)。
