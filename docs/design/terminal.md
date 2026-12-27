# 终端

本文说明终端会话的机制和必须保持的不变量。界面操作见[使用工作台](../guide/usage.md#终端)，帧格式见[数据通道](protocol.md#数据通道)。

## 组件

- **私有 tmux server**：每个会话一个，socket 为 `<运行目录>/<会话 ID>/tmux.sock`，其中只有一个名为 `kiteline` 的 tmux 会话、一个窗口和一个 pane。它持有真实 PTY 和程序，是会话是否存在的唯一依据。
- **agent 会话表**（`packages/agent/src/terminal/sessions.ts`）：分配 ID、登记会话、发起创建、结束 tmux server、查证存活、发起恢复。
- **recorder**（`packages/terminal-recorder/src/`）：每个 agent 一个 Node 进程；每个会话一个 tmux 控制模式客户端（`tmux -C`）和一个输入队列。Linux 和 macOS 上 tmux server 由这个客户端的 `new-session` 启动。
- **网页显示**（`packages/web/src/terminal/display.ts`）：每次附着新建一个 xterm.js 实例，恢复画面后接收实时输出，发送输入和尺寸。
- **远程 CLI**（`packages/cli/src/`）：短 RPC 在 recorder 中观察和操作同一终端；`terminal attach` 经 agent 的 PTY 桥运行普通 tmux client，接续已有画面和原始输入。两者结束后终端继续运行。

tmux 使用会话目录下的私有配置，不加载用户的 tmux 配置或插件，并收窄 prefix 键表。具体设置由 `packages/shared/src/terminal/node.ts` 的 `terminalPreset()` 定义。

固定版本：tmux 版本见 [`release/inputs.json`](../../release/inputs.json)，各平台都禁用 Sixel，共用补丁由 [`native/tmux/series`](../../native/tmux/series) 定义。四个补丁的用途与保留条件见 [tmux 补丁说明](../../native/tmux/README.md)。只有 recorder 的控制客户端设置 `flow-control` 标志。xterm.js 及插件版本见 [`packages/web/package.json`](../../packages/web/package.json) 和 [`packages/terminal-recorder/package.json`](../../packages/terminal-recorder/package.json)。网页的 xterm.js 带有 [`packages/web/patches/`](../../packages/web/patches/) 中的补丁；维护方法见[构建与发布](../development/release.md#xtermjs)。

网页和 recorder 的共同适配在 `packages/shared/src/terminal/index.ts`，两端必须同步升级。网页还依赖 `packages/web/src/terminal/` 的触控选择和画面保留适配，其中 `auxiliary-input.ts` 直接导入 xterm.js 的私有键盘编码；这些入口也要随升级复核。

## 会话生命周期

### 创建

创建由 `packages/agent/src/terminal/sessions.ts` 协调，必须保持：

- 以 `0700` 独占新建会话目录，已存在的目录从不复用。
- 启动 tmux 之前以 `starting` 状态登记会话及创建时的 `historyLines`。确认创建成功后才变为 `running`。创建成功与记录是否可用分别判断，成功回执不能覆盖已经到达的录制故障。

agent 在创建开始时打开工作目录并持有句柄，防止删除后原编号立即被复用。三平台共用 `pane.js`，在 tmux 进入工作目录后，核对当前目录与请求路径的设备号、文件号都和原句柄一致。核对通过才启动 Shell 或指定的程序。拒绝标记能证明程序未运行，放行标记只表示允许交接，不能证明命令执行成功。启动包装未确认就退出或丢失回执时，沿用下述查证和未确认结果。

从本机当前目录开工时，命令行通过同版 agent 包的[本机 IPC](protocol.md#本机-ipc) 取得绑定身份与在线连接号，使用已登录的服务核实设备访问权限。工作区登记和指定启动目录及程序参数的创建只通过本机 IPC 发起。设备核对本次连接和目录归属，启动包装同时校验工作区根与实际启动目录。参数逐项交给程序，不经过 Shell 解析。

经服务接回时，CLI 只把本机连接号和所选工作区根的身份交给 TTY 通道核对。设备在启动客户端前确认连接一致，工作区根仍符合创建时和本次选择时的记录，避免旧选择进入同名新目录。子目录在选择期间就可能被清理，接回不依赖它。系统复用目录编号时，身份检查可能无法识别替换。

核实 pane 身份、`flow-control` 标志、存活订阅和启动包装的放行标记后，recorder 根据控制连接断开前收到的证据决定创建结果。读取分块不影响这项判断。

- 查询回执或订阅通知已确认目标 pane 自然退出时，即使最后一次存活查询没有回执，创建仍成功，按[结束顺序](#存续与结束)交付终屏和退出码。
- 尚未确认自然退出时，若已收到最后一次查询的完整成功回执，创建成功，另报一次录制故障。若缺少完整回执，则由 agent [查证](#创建结果不确定时)。

与查询回执同次读到的配置错误仍会使[启动检查](#启动检查)拒绝创建。取消、命令失败和超时仍按各自的错误处理。

Linux 和 macOS 上，agent 发送 `create` 前在私有目录内写入待使用的 tmux 配置。recorder 必须先在同一目录将它原子改名为正式配置，才能启动 tmux。这依赖双方独占会话目录，移交后不得重建同名待使用文件。

如果请求没有提交，或 [recorder 回执](protocol.md#recorder-ipc)明确表示尚未启动 tmux 控制客户端，agent 跳过窗格查证，释放登记。Linux 和 macOS 上若已提交但没有收到回复，agent 仍须向 tmux 查证。只有负责本次创建的 recorder 已退出、输出已排空，且仍有待使用的配置而无正式配置和 socket，才能把查证时报告的路径缺失视为未启动。查证失败且仍无确切证据时保留登记。配置已移交后，单凭 socket 缺失无法区分从未启动和路径丢失。

agent 按答复前已取得的证据结算。确认从未启动时返回 `failed`，保留原错误码并附上 recorder 提供的失败原因，不产生程序结束结果。已交付的结果不随迟到的回执改变。

Windows 预先启动的私有 tmux server 既可能还未创建窗格，也可能已清空。查不到窗格或原 socket 时，以 server 进程退出为停止依据。若能确认创建未提交或程序未启动，则直接清理预启动的 Job。见[平台实现](platforms.md#windows)和 [Shell 的选择与执行参数](../guide/reference.md#agent-配置文件)。

### 创建结果不确定时

- 创建期间 recorder 发生故障或退出，既未明确拒绝也不能排除启动时，agent 在私有 socket 上查证。发现存活的 pane 并且启动包装已确认工作目录，才设为 `running`，随后可恢复录制。等待核验时保留 `starting` 和原目录句柄。确认 server 不存在且创建不会再到达时释放登记。释放后仍可能返回 [`unknown`](protocol.md#结果语义)，因为查证只能说明当前是否存在，不能排除命令已执行。
- 创建结果未确认时，只要还有登记或结束结果，agent 就附上 `sessionId`。查证或清理失败的诊断附在原创建错误之后。并发结束和停机仍各自接收清理错误。
- 调用方停止等待（RPC 取消、超时或控制连接断开）：agent 只停止等待，返回带 `sessionId` 的 `cancelled`、结果未确认，创建在后台继续。
- 超时后，若 agent 在首次确认运行前收到[启动检查](#启动检查)的拒绝，即使查到活 pane 也按拒绝清理。仍在等待的创建方收到原超时错误和拒绝原因。若已确认运行，迟到的拒绝不会撤销成功或终止程序。
- Windows 上创建失败时，如果已提交请求且不能排除启动，agent 发送 `cancelCreate`。recorder 等创建的准备步骤结束、关闭已建立的部分后才应答。得不到应答时，agent 结束 recorder 的整个进程集合。撤销只能防止今后启动，不能证明程序没有运行过。agent 正常停止时也会撤销创建，等待尚未交付的创建确认，最后清理独立 tmux server 和 pane。
- Linux 和 macOS 上创建结果未知且未收到明确拒绝时不会自动撤销，tmux 会话仍可能出现。agent 定期查证记录不可用的会话：查证找到 pane（包括 dead pane）时确认创建已经到达，暂时缺失的结果本身不清除迟到创建的可能性；确认已结束且不会迟到的转入[结束清理](#存续与结束)。启动包装拒绝使用已变化的目录时，不将包装的退出和报错当作用户程序的结果。
- 网页收到带 `sessionId` 的未确认结果后，先按 ID 核查会话列表。列表未能确认该会话时，网页用 `sessions.snapshot` 按 ID 补读一次[保留的结束结果](#远程观察)。新建会话首次附着时，无论是申请通道还是启动显示收到 `not_found` 或 `busy`，也做同样的补读。只有 `reason: "ended"` 确认程序结束。

### 存续与结束

| 事件                                           | 会话                                     |
| ---------------------------------------------- | ---------------------------------------- |
| 网页刷新、关闭、断网，或没有任何客户端附着     | 继续                                     |
| server 重启、控制连接重连、退出登录、删除设备  | 继续                                     |
| 远程 TTY 客户端断开或退出                      | 继续                                     |
| 控制客户端故障、recorder 退出                  | 继续                                     |
| Shell 或快捷方式程序退出                       | 结束                                     |
| 网页“结束会话”或 `kiteline-agent terminal end` | 结束                                     |
| agent 正常停止                                 | 清理成功时结束                           |
| agent 异常退出                                 | 见 [agent 异常退出后](#agent-异常退出后) |
| 设备或容器重启                                 | 结束；会话目录留在运行目录中             |

会话没有空闲超时。server 重启、退出登录和删除设备只关闭相关的网页和 TTY 附着。控制客户端故障时会话变为记录不可用，由 agent [自动恢复](#记录故障后的恢复)。

agent 正常停止（包括停止或重启服务）时，`Agent.close()` 通过各会话的私有 socket 请求结束 tmux server。若清理失败，原 server 可能仍在运行。新启动的 agent 会话表为空，不导入旧会话。停止顺序见[启动与停止](agent-lifecycle.md#启动与停止)，异常退出见[资源与清理](#资源与清理)。

程序退出后，`remain-on-exit on` 让 pane 保留到 recorder 读取末屏并由 agent 查证退出码。受管 pane 必须同时得到子进程退出状态、PTY 读取 EOF 并排空原始输出后才变为 dead，避免慢消费期间提前关闭 PTY 丢失尾部。recorder 订阅 `#{pane_dead}`，在控制流中排在之前的输出之后处理结束：先把结束帧（含退出码）排入每个显示的有序输出，再通知 agent；显示仍受消费信用限制，agent 删除登记可以早于尾部输出和结束帧的实际交付。若 recorder 在交付前退出，agent 会以录制故障关闭仍待交付的网页显示，不影响已保存的结束结果。agent 在私有 socket 上执行 `kill-server`（Windows 还要结束 tmux server 的进程集合并等它清空），删除登记后推送 `sessions.changed`，再删除会话目录。明确结束会话时，agent 先等进行中的创建或恢复，再让 recorder 读取仍在运行的屏幕，关闭控制客户端并执行 `kill-server`。退出信息与录制空档诊断的含义见[参考](../guide/reference.md#终端与工作区)。

不变量：

- 会话表只在 agent 内存中。列表的 `starting` 和 `running` 表示登记阶段。程序退出后，agent 仍须确认 tmux server 已停止才能删除登记。录制中断、网页断线或已建立的 socket 路径消失都不能证明 server 已停止。保留登记时的操作限制见[终端与工作区](../guide/reference.md#终端与工作区)。
- 有会话的工作区不能移除（`workspaces.remove` 返回 `busy`）。
- 网页收到 `ended` 或 `error` 帧，或显示通道断开时，立即停止该显示的新输入和尺寸上报，包括从这个终端视图发送的[多行撰写](#本地多行撰写)。只有当前显示在恢复就绪后接受输入；重连期间保留为只读的旧画面和尚未就绪的候选附着（见[恢复动作](#恢复动作)中的“重新连接”）都不接受。粘贴、辅助键和撰写在实际发送前再次确认目标仍是同一个可输入显示。
- 已收到的输出按顺序写完后，显示才转为结束或出错状态；正常结束时关闭程序的鼠标模式，显示变为只读（`freezeMouse`、`retainReadonlyViewport`），仍可滚动、选择和复制，直到用户关闭它。

## 输出记录与历史

recorder 由 agent 在第一次需要时启动，通过标准输入输出交换按行分隔的 JSON（见[通信契约](protocol.md#recorder-ipc)）。

### 顺序与故障

每个 pane 的屏幕、滚屏和解析状态都由 tmux 保存。recorder 按控制流到达顺序转发原始输出、实际尺寸和退出事件，提取程序通知与状态。终端查询只有 tmux 应答，网页只转发 xterm.js 标记为用户输入的数据（`forwardUserInput`）。

尚未确认程序结束时控制客户端退出、控制命令超时、出现暂停或扩展输出、出现意外的 pane 或布局，均属记录故障。recorder 以 `recording_unavailable` 关闭受影响的显示。整个 recorder 退出时，所有尚未确认结束的会话都按此处理。agent 保留会话登记并[恢复控制连接](#记录故障后的恢复)。

tmux 在按键或粘贴真正向程序排入字节时记下最近输入时刻，在读到程序输出时记下最近输出时刻。原生附着、网页和条件输入共用这两个时刻，调整尺寸和被拒的输入不会刷新它们。recorder 通过同一条控制流按需读取，无需接收画面。结束时刻以 agent 确认结果为准，能取得末屏时一并保留当时的输入输出时刻。

### 有序取屏

tmux 3.4 的 `capture-pane -e` 可以输出已有文字的样式，但即使和模式查询写在同一条命令里，也取不到程序为后续输出设置的样式和保存的光标状态。私有 [tmux 补丁](../../native/tmux/capture.patch)把活动屏、隐藏普通屏、光标、模式、标题、未完成的控制序列或 UTF-8 字符及所需滚屏放在一个控制命令应答内。该应答在前一批原始输出之后、下一批之前。程序报告也按这一顺序送达，recorder 在应答结束处同时读取观察位置和程序状态，或订阅之后的实时输出。转换和压缩不得推迟这个分界点。

`historyLines`（范围见[限额](../guide/reference.md#终端)）在创建时确定，修改设置只影响新会话。tmux 一次淘汰约一成滚屏，私有 `history-limit` 为此预留容量。网页和短命令最多读取最近的配置行数。重接取屏时，优先保留完整画面，再从近到远取整行。历史过密时先尝试 gzip，超出[恢复上限](../guide/reference.md#终端)只缩短本次恢复的历史，标记 `historyLimited`。仅画面已超限则返回 `limit_exceeded`，不修改 tmux。

## 附着与恢复

### 网页附着

网页打开显示时建立 `terminal.attach` 数据通道（见[数据通道](protocol.md#数据通道)）。agent 确认会话为 `running` 且记录可用后发送通道就绪帧 `ready{meta}`（带 `terminalInputBytes`；server 读取它，并在创建通道的响应中交给浏览器），收到 `start` 后重新读取会话登记及记录可用状态，再请求 recorder 附着，`history` 为 `retained`（默认）或 `screen`：

- `retained` 从 tmux 取屏并包含可恢复的滚屏历史。
- `screen` 省略滚屏，只恢复画面。两种方式都能延续取屏时尚未完成的常见控制序列。

首次附着的帧顺序为 `restore.begin`（尺寸、`historyLines`、传输字节数、`historyLimited` 和可选的 `encoding: "gzip"`）、恢复用 VT 二进制分块、`ready`、实时二进制输出与 `resize`，最后是 `ended` 或 `error`。只有接收有效的快照数据或将解压后的数据写入终端才延长首次恢复的等待，空帧和控制消息不延长。网页流式解压时等待前一块写入 xterm 后再读下一块，按解压后字节数限制总量。字节数不符或解压失败时放弃该显示。`ready` 只有在恢复数据全部处理后生效。

实际尺寸变化后，tmux 和 xterm.js 对滚屏和光标行的重排可能不同。recorder 在 `resize` 后按附着时的历史选择再发一轮 `restore.begin` 到 `ready`，同一选择共用取屏结果。后续尺寸可以替换尚未开始发送的重绘。网页保留键盘输入，坐标操作等到 xterm.js 画出新屏。为避免断线时把旧历史片段当成末屏，网页在收齐这一轮重绘后才替换画面。

二进制输出和有序 JSON 帧共用一份累计信用（计量见 `packages/shared/src/protocol/ipc.ts` 的 `terminalOutputCost()`）。网页将连续输出按顺序提交给 xterm 自带写队列，JSON 控制帧和连接关闭状态等待此前输出解析完成。实时输出在其 xterm 写入回调完成后、首次恢复的压缩块在解压流接收后、重绘块存入有上限的快照缓冲后（最后一块等解析完成）、有序 JSON 帧在处理完成后，才回报 `consumed.bytes`，不能先确认尚未处理的输出来腾出窗口；未确认量达到 `terminalOutstandingBytes` 后暂停发送。带外的 `error`、`input.error` 不占信用。

每个显示的实时待发量受 `terminalDisplayBytes` 限制，恢复期间也计入。超限时仅该显示合并未发送的输出，发完进行中的恢复，等已发数据全部确认后按原历史选择重新取屏。新一轮 `restore.begin` 可以不经过 `resize`。取屏边界之后的输出排在新画面之后。若程序先结束，recorder 在释放 tmux 之前就为仍有缺口的显示取屏，`ended` 按原顺序等待发送。

网页翻看历史时暂停改尺寸和解析，回到底部后继续。已交给 xterm 的输出也可能挤掉正在读的行，因此 [xterm 补丁](../../packages/web/patches/)把等待点放在实际解析之前。暂停期间仍能发送输入。断线时解除等待，让已接收的输出排空。

受管客户端启用 [tmux 流控](../../native/tmux/flow-control.patch)。控制管道写满会使 tmux 暂停读取真实 PTY，其他客户端不能绕过这个限制。大屏幕或密集着色的长历史会延长同一 tmux server 上的输入等待，recorder 处理应答时其他会话也可能短暂等待。

终端区、工作区角标、设备详情和远程附着提示共用[设备会话名单](protocol.md#会话名单)。只有当前有效的完整名单才能确认缺失和清理布局。程序结束与退出码由 agent 确认，不能从会话消失推断。

显示在第一次打开时附着。工作区记忆持有打开过的显示和它附着时的名称；当前会话名称来自设备会话表。离开工作区时释放它们的数据连接，等待已接收的输出解析完后裁掉滚屏历史，只在内存里保留最后一屏。返回时先接回只读旧屏，重新附着的候选恢复完成后才替换它；候选失败时旧屏仍可读。关闭显示、主动登出、完整设备快照确认设备或工作区已删除以及页面销毁时清除保留的显示。断开后的自动重连与用户重试规则见 [WebSocket 连接](protocol.md#websocket-连接)。之后成功读取的会话列表中已没有该会话时，出错的显示读取保留的结束结果：保留画面并变为只读，不再提供“重新连接”。同一会话的多个显示各自维护视口、选区和搜索。

网页通过 xterm parser 接收 `ready` 后实时原始输出中的 OSC 52 文本，只在用户明确点击后复制；恢复数据不产生请求，查询不读取剪贴板或回复。这是网页对原始输出的本地处理，不改变 tmux 对外层终端的剪贴板策略。

来源设备、工作区和根目录由发起显示的 pane 传入，不从当前 URL 或 Shell 输出推断。本地 file URI 先按 URL 规则标准化，再匹配来源根目录；根目录定义 Files 命名空间，沿用已有软链接语义。

### 远程交互附着

`kiteline terminal attach` 和 `kiteline here` 使用已有 CLI 凭据和目标，经 `terminal.attach` 的 `mode:"tty"` 变体接续运行中的会话。agent 收到配对后的 `start` 时重新读取会话登记，才启动 PTY helper 和普通 tmux client；helper 使用 `tmux attach-session -E` 保持原会话环境，仅该 client 使用本机传来的 `TERM`。记录不可用不阻止 TTY 附着，recorder 故障也不关闭 TTY 通道。

helper 持续读取 PTY。agent 在发送前核对累计未消费输出，超过 [TTY 独立上限](../../packages/agent/src/terminal/tty.ts)就结束这个 client，不把背压传给原 pane。网页的待发输出上限和未确认窗口均不用于 TTY。helper 退出时先排空最后的输出，再发送 `ended{exitCode:0}`；启动、传输或清理失败时发送 `error`。通道结束只关闭自己的 PTY client，清理有期限。Windows 上整个桥进程集合放在一个 Job 中，确认 Job 清空和输出排空后才结束。

CLI 在目标检查和连接成功后才进入 raw 模式，以本机终端实际写完的字节确认消费。脱离或失败后在有限期限内排空输出并恢复本机终端。`terminal attach` 只有正常脱离且排空、恢复都完成时才退出 0。TTY 通道只报告 tmux 客户端的退出。`here` 通过本机 `sessions.exitResult` 取设备已确认的程序退出结果，包括建立附着前就已结束的程序。清理中等待退出确认，正常脱离时无需取屏，录制故障不会改变脱离结果。接回时首批画面写出后才按选择时的提醒 ID 登记到访。本机终端完全不读取时复位序列无法生效，POSIX 上恢复 termios 后以非 0 退出。Windows 的处理见[平台实现](platforms.md#终端)。CLI 不自动重连或重放输入，操作见[远程 CLI](../guide/cli.md#接续已有终端)。

### 记录故障后的恢复

agent 定期查证记录不可用的会话。`sessions.recover` 也能立即发起同一处理。每个会话同时只恢复一次，查证暂时失败时保留最初的失录诊断，下一轮继续查证。对已确认存活的会话，重新接入失败则报告此次失败原因。

- **pane 存活。** recorder 必要时重启，再以控制模式附着原会话，删除遗留的 `kiteline-web-input` 缓冲。此过程不触发重绘。会话列表重新标为可用后，网页按[自动重连条件](protocol.md#websocket-连接)重新附着。tmux 保留的屏幕和历史仍可读取。故障期间未收到的通知与程序状态变化无法补发，观察位置从新 epoch 开始。
- **pane 已结束。** agent 先等原 recorder 已受理的结束处理排空。没有收到结束结果时，重新接入保留的 dead pane 读取末屏。已确认自然退出但控制连接在取屏时中断，可用同一 socket 单独读取不再变化的末屏。读取失败时保留结束事实和诊断，随后才清理 tmux server。

## 输入

### 本地多行撰写

宽布局用 `sessions.send` 粘贴，只有发送才附加 Enter。窄布局只允许插入，多行时另带 `requireBracketed`，由输入队列核实程序的括号粘贴模式。

窄布局在允许编辑前从 `sessions.snapshot` 取得 `ifInput`。冲突时先提示，用户返回查看终端前重新取一次，再次打开撰写仍用这一次的条件，避免把查看之后的新输入算作已看过。无法核对时保留编辑和复制。

失败或 unknown 保留原稿和原始错误，不自动重发。

### 远程短命令

`sessions.send` 与网页输入使用同一个 recorder 队列和 tmux 注入函数。一次请求是字面文本、粘贴（可附加 Enter）或一个具名按键，不能组合任意动作。粘贴使用与网页相同的规范化和 tmux bracketed paste，方向键按当前应用光标键模式编码。短命令不创建附着，退出不会触发 detach 删除。

控制连接建立时设置本次记录的 `epoch`。tmux 负责 `inputSeq`，在同一命令内检查当前世代、可选的 `ifInput` 和粘贴的 `requireBracketed`，再把本笔全部字节放入 pane 输入队列。世代或位置不符返回 `failed/conflict`，需要括号粘贴但程序未启用时返回 `failed/unsupported`。两者均不写任何字节，包括 Enter。网页、两套短命令和原生附着的实际输入都推进位置。队列中被撤下的请求、空写和 tmux 本地消费的按键不推进位置。网页相邻按键可以合并，不按字符计数。

发送、改尺寸和重绘 RPC 排到本会话队首时，recorder 等待 [agent 的许可](protocol.md#recorder-ipc)。原请求和撤销通知可能分两次读到，仅靠通知无法阻止 recorder 在两次读取之间启动操作。

agent 把许可写入管道时算开始。agent 判定控制连接失联或收到取消请求时就拒绝尚未放行的请求，撤下仍在自己发送队列里的请求或许可。心跳超时和控制通道积压在发起关闭前就撤销该连接的准入，关闭握手期间仍可能收到录制进程的队首请示。已经放行的操作继续执行，仍受其原有期限和关机约束。同一终端的本机请求使用各自的取消信号。

成功回执包含操作前的输出位置 `before` 和本笔入队后 tmux 当场返回的 `input`，不等待前台程序回显或执行。排队到期是明确失败，开始注入后不能确定结果时为 `unknown`。发送方不自动重试。共用终端的操作约定见 [CLI 指南](../guide/cli.md)。

### 网页输入

网页到 tmux 的路径：

1. 网页只发送用户输入：键盘输入编码为 UTF-8，`onBinary` 的数据按单字节映射，以二进制帧发送。单帧超过 `dataChunkBytes` 或发送缓冲超过 `terminalPendingBytes` 时不发送，显示“终端输入过大或发送积压”。
2. 粘贴走单独的 `paste` 消息（拦截浏览器的 paste 事件，“粘贴”按钮也走这里）。网页先检查规范化后的字节数不超过 `terminalInputBytes`、消息不超过 `controlMessageBytes`，超过时整次拒绝，显示“粘贴内容超过容量”。
3. recorder 只接受已收到 `ready` 的显示的输入，按到达顺序排队。待处理字节（尺寸和重绘各计 32 字节）超过 `terminalInputBytes` 时拒绝（`input.error`，`failed`）。同一显示连续的普通输入合并为一批，同一显示连续的尺寸请求只保留最后一个；合并不跨越粘贴、其他显示或其他类型的请求。
4. 每批用一次 tmux 调用加载待输入的内容并做[条件检查和注入](../../packages/terminal-recorder/src/input.ts)。[原生检查](../../native/tmux/input-position.patch)与写入之间不能插入另一个客户端的按键。

要点：

- 粘贴正文由 recorder 规范化（`normalizePaste`）：CRLF 和 LF 变为 CR，ESC 换成可见的 U+241B，避免正文提前结束括号粘贴。程序未启用括号粘贴时仍可将 CR 解释为回车。普通输入不做替换。
- 粘贴带 `-p`：程序开启括号粘贴时加起止标记。`paste.patch` 让 tmux 按程序自己的模式（`wp->base.mode`）判断，远程 TTY 客户端处于复制模式时网页粘贴仍带标记。附加 Enter 时，`-e` 在同一命令内把回车排在结束标记后，避免大粘贴超时让第二次调用被跳过。超时仍无法确认程序收到的字节，不能自动重发。
- 程序禁用输入、输入位置变化或者要求的括号粘贴模式未启用时，tmux 返回明确拒绝标记。网页收到的 `input.error` 区分整笔拒绝和结果未确认。recorder 只删除自己的 `kiteline-web-input` 缓冲。网页断开时不保留待发输入，重连后也不自动重试。[从名单进入时接收的首段文字](interaction.md#输入与焦点)仅用于当前选择的首次连接。
- 普通按键、辅助键、直接粘贴和自动适配尺寸走显示的数据通道。断开时 agent 丢弃尚未写出的附着消息，recorder 收到 `detach` 时移除该显示尚未执行的输入。已经写进管道的数据可能先于 `detach` 生效。
- 网页输入不经过 tmux 键表，网页中的 Ctrl-b 直接交给程序。远程 TTY 客户端使用 tmux 键表：`Ctrl-b d` 断开，`Ctrl-b Ctrl-b` 发送 Ctrl-b。
- 多个客户端同时输入时按到达顺序交错写入。

## 尺寸

真实 PTY 只有一组行列。tmux 使用 `window-size latest`，最近活动的客户端决定尺寸：

- 远程 TTY 客户端按自己终端的尺寸参与。
- 网页通过 recorder 的控制客户端参与：执行 `select-window` 和 `refresh-client -C <列>x<行>`，等控制流报告同样的实际尺寸后再处理队列中的下一项。命令和尺寸等待受 `interactionTimeout` 限制；control 关闭立即使等待失败。实际尺寸经控制流以 `resize` 帧发给所有显示。
- 网页和远程 TTY 的尺寸请求限制在 `terminalMaxCols` × `terminalMaxRows` 以内（`packages/shared/src/protocol/limits.ts`）。没有网页时控制客户端保留最后的尺寸。
- 不使用 `resize-window`，它会把窗口切换为手动尺寸，客户端之后无法再调整。
- 受管 control 输出堵塞时，远程 TTY 客户端的实际尺寸调整也延后，只保留最后尚未执行的目标；恢复后执行该尺寸。已经执行的尺寸及其输出、通知不被丢弃，避免暂停期间布局通知无限积压。

明确进入终端时，即使[查看请求](interaction.md#工作区程序状态)没有带提醒 ID，首次显示仍要适配尺寸。输入或点击也会接手尺寸。需要适配，或开启鼠标的程序停在历史中时，网页消费第一次点击的按下和抬起，待实际尺寸与实时画面可用后再转发点击。

分屏区域共用一次[布局适配](../../packages/web/src/terminal/layout-fit.ts)。可见终端按容器的像素变化判断布局调整，因为别处改动行列也会影响 xterm.js 的格宽取整。为避免拖动时反复传输历史，等布局停稳再一起适配。若此时页面转入后台，离开时就发出请求，避免延迟执行时从别的设备抢回尺寸。适配只发送尺寸，焦点、输入和到访都不变。刷新、重新连接、恢复可见和首页自动恢复只更新本地布局。

另一台设备留下的行数超过本地窗格时，网页只移动可见区域，让光标留在视野内。回看历史会暂停接收画面，所以点击触发适配时要先回到底部，才能显示新尺寸的画面。

触屏没有鼠标时，键盘或浏览器工具栏缩短可见区域，只在本地裁切并跟随光标。宽度改变时重新适配，例如旋转手机。仅收起地址栏不会触发适配。手机工具面板覆盖期间继续参与布局，以便关掉面板时直接看到适配好的画面。

备用屏按当前尺寸显示，普通屏仍由 tmux 在实际退出备用屏时重排。两屏尺寸不同时，取屏在临时网格上调用同一退出逻辑，给出此刻返回普通屏会看到的内容。这样中途缩窄再放宽不会截掉普通屏的行或永久改变保存的光标列。即使只取当前画面，也需要临时复制并重排历史。

实际尺寸变化会触发[重绘](#附着与恢复)，可能再次传输整份历史。

用户在普通缓冲区回看时，xterm.js 的 Buffer 和 BufferReflow 在重排过程中跟踪视口首行首格。网页把重排后相对底部的行距用于新的 tmux 画面。两个排版结果或可恢复历史长度不同时，原位置可能偏移，最多回到现有历史开头。

## 远程观察

`sessions.snapshot` 按[有序取屏](#有序取屏)读取活动屏幕，返回物理行、尺寸、0-based 光标与可见性、normal/alternate 和 synchronizedOutput。可选 `tail` 只读 normal buffer 的当前保留历史；`omitted` 是本次未带出的保留行数，不含已淘汰的行。可选 `attrs` 返回以 cell 列计的具名非默认样式区间，`end` 不含；颜色为 palette 索引或 RGB，文本与样式分离。宽字符和折行不通过删除控制码推断。recorder 仅在观察时用临时 `@xterm/headless` 从取出的行解码格宽、样式和折行，读取后释放。

每次建立记录时新建 `epoch`，每批原始输出或尺寸变化递增 `seq`；相同文字重绘也可能推进 seq。快照始终返回当前完整画面，`position` 只含 epoch 和 seq，与 tail、attrs 选项无关。输入回执 `{epoch,inputSeq}` 单独返回，tmux 排入输入而输出未变时，只有 inputSeq 推进。

终端值规则见 `packages/shared/src/protocol/terminal-observation.ts`。

send、resize、wait 在全部值解析成功后按 timeoutMs 建立一次绝对动作 deadline。编码、IPC 传递、排队和执行继续消费同一个期限；snapshot 没有动作 deadline。

`sessions.wait` 使用相同输出事件和有序队列。quiet 从 recorder 完成已有解析后计时，输出与 resize 重置窗口；change 比较 `after` 的 epoch/seq，能看到请求到达前已发生的变化。总等待始终有限。quiet、changed、timeout、reset 都返回当时完整画面；quiet 只表示近期没有输出活动，不表示业务完成。

`sessions.wait` 的 state 分支接受状态集合，只匹配根记录。带 `after` 时，返回其后保留历史中最新匹配的完整报告，报告可已从当前记录中清除。不带 `after` 时，先检查当前记录；没有匹配才以当前位置为锚点等待新出现，不回放调用前已清除的报告。

recorder 在当前记录之外保存有限的出现 FIFO，容量见[限额](../guide/reference.md#终端)。重复报告及不构成出现的进度更新不占历史；clear、prompt、RIS 只清当前记录，同 epoch 历史仍可查询。`record.appearanceSeq` 与 `snapshot.position` 共用输出序列，同批出现都标记为该批解析完成后的位置。同批多个匹配只返回最后一个，以结果的 `snapshot.position` 续等会从该批之后继续。

淘汰某批的任一出现后，`retainedAfter` 推进到该批位置。查询先返回仍保留的最新匹配；没有匹配且 `after` 早于该边界时才返回 `gap`，等于边界时可查其后的完整批次。其他 epoch 返回 `reset`。历史检查和结果快照在同一有序任务内完成，`gap`、`reset` 也返回当前画面。

本机与远程 CLI 的等待共用观察层。每次观察只有一个总期限，单次读取超时后只能在剩余时间内重试，不能推进位置。设备明确离线或连接失败时立即报告。设备要到动作期限才生成超时画面，因此 CLI 为等待回执另留一次传输时间。所有分段和最终查询共用同一回执期限。创建确认后才开始观察，不因观察失败重发创建请求。

CLI 的退出等待按现有单次请求上限分段。每次根状态等待都携带请求的终屏投影选项，结束回执到达就输出，不再补读；中途 matched、gap、reset 只推进位置，继续等实际退出。记录不可用时等本段结束后再观察，总期限末仍不可用才报告错误，不触发恢复或重发写操作。文本匹配先读取即时 snapshot，以调用方 signal 限制这次读取，不额外等待输出安静，也不为 agent 的 snapshot 增加自身期限。实现见 [CLI 观察](../../packages/shared/src/node/cli/terminal-observe.ts)，默认时限与核查命令见[参考](../guide/reference.md#终端与工作区)。

CLI 的 state 长等待仅在分段 `timeout` 后以结果的 `snapshot.position` 作为下一段 `after`，`matched`、`gap`、`reset` 直接返回。长等待和文本匹配的使用见[用短命令操作终端](../guide/cli.md#用短命令操作终端)。

活会话观察结果超过 `controlMessageBytes` 时返回 `failed/limit_exceeded`，保留终端运行；不截屏、不自动调整尺寸。录制中断时，观察可能收到 `recording_unavailable`。自动恢复或显式 `sessions.recover` 重建录制连接都会更换 `epoch`，仅网页重新附着时不换。等待携带旧 `epoch` 时返回 `reset` 和当前画面，快照直接返回当前画面。

可信结束后，recorder 在清理 pane 前沿有序 IPC 只发送一份带样式的终屏，每份结束事件使用独立 owner 的已有待写预算，仍与应答共用同一 FIFO，进行中的观察请求只回复小的结束指示。agent 为这些请求和晚到的 snapshot/wait 投影同一结果；已经匹配的状态等待仍可先返回 matched。终屏仅含活动屏幕，没有滚屏历史。完整 ended JSON 受独立预算约束，直接从顶部丢弃完整物理行并以 `screenOmitted` 计数，尺寸与光标保持原坐标；不先套用活会话观察上限。非行元数据超限或投影失败保留结束事实，以 `snapshotError` 代替快照。结果字段及预算见 [观察类型](../../packages/shared/src/protocol/terminal-observation.ts)。

删除登记前，对仍有录制的会话，agent 等待现有 recorder 的 `end` 应答，确认同一 FIFO 中此前的结束事件已交付；若 recorder 已在停止，则等待其标准输出排空后的退出完成。这个步骤只排空已有结果。若仍缺少已结束 pane 的末屏，[失录恢复](#记录故障后的恢复)可启动新 recorder 补读。Windows 明确结束请求到达既有时限时，先独立清理底层 tmux Job，但保留同一次请求的确认通路，直到应答或 recorder 排空；底层程序已停止不等于终屏已交付。Windows 停止 agent 时先完成创建取消和进行中的创建或恢复，再并行关闭 recorder 与等待清理任务，避免清理任务等待排空、关闭操作又等待清理任务的互等。

Sessions 为每个会话持有唯一结束结果和唯一结算入口：首个可信结果到达即结算，不等后续资源释放；所有读取只投影这一份结果，等待只等同一个结算，加本次请求的期限或取消。已经发出的 recorder 读回执为 matched 时仍优先返回 matched；其他回执或失败先检查已结算结果。健康 wait 由 recorder 在原动作期限给出带屏 timeout；生命周期中断后 agent 才按同一期限保护在途观察。snapshot 没有自身动作期限。若取得可信结果的确认动作失败而仍没有结果，只取消这次动作关联的等待，已有读错误的观察保留原错误；目录删除等后续资源错误不唤醒等待，也不覆盖结果。

Windows 上 kill 失败且没有终止证明时，成功停止 Job 本身才构成终止证明；kill 已成功后或已有完整结束结果时，Job 释放与诊断流排空只是资源处理，不延迟已可结算的结果。

agent 在实际删除登记处为同一结束对象建立按工作区和会话查询的保留索引，索引只按删除顺序淘汰，不另存一份结果。它不参与会话列表、名额、输入、结束或恢复，agent 重启后丢失。退出信息的含义见[参考](../guide/reference.md#终端与工作区)。启动失败清理不算显式结束。agent 事后查到程序已结束，不能据此把未确认的创建改为成功。

## 程序报告状态

不改写各 agent 程序的 hook 配置来取得状态：这需要逐家维护适配，用户打断时结束回合的 hook 还可能不触发，留下过期的工作状态。

recorder 持续解析程序主动发送的 OSC 7501，不依赖网页附着。shared 的 `program-status.ts` 实现 [Program Status Protocol rev 0.4](https://www.superlogical.com/rex/docs/build/program-status) 的原子报告解析与记录集合：根与 child 可并存，同 id 的新报告完整替换旧记录，clear 删除所指子树；非法 id 不回落根，未知 state 忽略，文本和尺寸超限拒绝整条报告。新记录、state 变化，或 blocked／done／error 状态下 kind／title／msg 变化视为一次新的状态出现，移到记录顺序的末尾；重复上报、working 的文本与进度和 idle 的文本更新保持原位。超过[当前记录容量](../guide/reference.md#终端)时淘汰最早出现的子任务记录，保留主程序报告，避免把仍在运行的主程序误报为完成。

私有 tmux preset 开启默认 off 的 `program-status` 选项。tmux 解析 `OSC 7501;?` 后在同 pane 输入流中固定回复 `OSC 7501;?:states=idle,working,done,blocked,error:kinds=permission,question,auth ST`，同时支持 ST/BEL 终止符；随后 DA1 的应答仍按原顺序到达。应答不包含报告内容，不依赖网页或 recorder 附着；headless 和网页不代答，普通报告不产生应答。

主程序重新开始工作或收到 OSC 133 A 时移除此前子任务的完成记录。只有后者表示回到 Shell，还要结束此前的 working/blocked。顶层 pane 自然退出时，recorder 在此前输出之后、终屏投影之前移除 working/blocked，保留包括子任务完成在内的其余记录。这次清理只影响终屏，不向 agent 发布新状态，否则会覆盖[结束摘要](protocol.md#会话名单)需要的退出前报告。RIS 清空全部，DECSTR 和备用屏切换保留。普通 Shell 内子进程退出依赖程序 clear 或新的 Shell 提示符，不轮询子进程。

list 小摘要、完整 snapshot/wait 和超限规则见[程序当前记录](protocol.md#程序当前记录)。

## 恢复动作

设备级状态按[共用状态规则](protocol.md#websocket-连接)呈现，会话自身的 missing、ended 事实单独判断。窗格提示及其中显示的操作由 [`TerminalNotice`](../../packages/web/src/terminal/terminal-notice.tsx) 定义。

- 重新连接：确认登录仍有效后，以 `retained` 新建附着。有旧终端画面时将其保留为只读，在同尺寸的隐藏容器中恢复新画面；排完恢复输出并就绪后，才替换并释放旧显示。等待或失败时仍可滚动、选择和复制旧画面，失败只释放候选附着。不触及 recorder、共享历史和程序。
- 减少历史后重试：以 `screen` 重新附着，只省略本次的较早滚屏；会话的 `historyLines` 不变，之后的附着仍取完整历史。
- 重绘程序：调用 `sessions.redraw`，在输入队列中排队，通过临时改变尺寸让程序重画，随后恢复原尺寸。要求记录可用。程序会向所有客户端重画，其他客户端的画面和选区可能改变；请求完成只表示尺寸已恢复。

已释放的显示再次打开会新建附着，不保留原显示的选区和本地历史。

## 资源与清理

- 每个显示的待发队列、未确认窗口和 IPC 积压各有上限。共享 IPC 故障可能影响多个附着。取屏以外的控制命令结果、IPC 单行和本机请求以 `controlMessageBytes` 为上限。超出记录能力时报告记录故障并保留程序。
- `terminalSnapshotBytes` 限制恢复数据传输量，`terminalReplayBytes` 限制解压后的 VT 大小。总内存还包括 tmux 的网格、传输队列，以及取屏期间临时生成的行与观察结果。
- 释放显示会清除它的帧路由和恢复引用。该显示的输入如何随 `detach` 撤下，见[网页输入](#网页输入)。删除会话登记后再删除 `<运行目录>/<会话 ID>/`。

### 启动检查

设备启动时在私有目录用随包的启动包装执行内置 Node 的版本查询，再用实际 tmux 和预设创建一次检查会话，验证流控、配置和取屏。失败时停止启动。运行期间控制连接仍检查自身是否取得流控，并把收到的配置错误报告给 agent。agent 清理新建会话的 server 和程序，清理成功也不改变[创建结果](protocol.md#结果语义)。恢复失败保留原程序。迟到的拒绝见[创建结果不确定时](#创建结果不确定时)。

### agent 异常退出后

agent 被强制结束或崩溃时不执行清理，新启动的 agent 也不导入、不清理旧会话：

- recorder 读到标准输入结束后关闭控制客户端并退出，不结束 tmux server。
- Linux 和 macOS 上 tmux server 是守护进程，不在 agent 的进程组中，它和 pane 中的程序继续运行，会话目录也留在运行目录中；只有按 cgroup 或整个容器结束进程时它们才一并结束（各种运行方式下的情况见[清理遗留的终端会话](../guide/reference.md#清理遗留的终端会话)，示例 systemd 单元见[服务](platforms.md#服务)）。
- Windows 上 tmux server 在 agent 持有的 Job 中，agent 退出时系统结束这些 server 及其中的程序（见[平台实现](platforms.md#windows)）；会话目录（含 `tmux.conf` 和 `pane.json`）留在运行目录中。

清理这些 tmux server 和会话目录的步骤见[清理遗留的终端会话](../guide/reference.md#清理遗留的终端会话)。

## 已知差异

tmux、网页和 recorder 的临时观察终端共用[格宽表](../../packages/shared/src/terminal/widths.json)。网页接收程序原始输出，还用 `adaptTerminalProfile()` 处理 xterm.js 和 tmux 的解析差异。recorder 只把 tmux 已解析的网格投影到临时终端。

网页和 tmux 都把零宽组合符附在左边的格子上，行首无格可合并时忽略。网页把 REP 的计数限制到当前行剩余列数，把 CSI S、T、L、M 的计数限制到滚动区高度，避免程序的超大参数阻塞解析。

网页复制和文件链接识别依赖折行边界。程序改写已折行的内容后换行，或在屏幕内搬动整段文字时，原来相邻的行可能分开。沿用失效的折行会让文件名连上下一行，拆开一同移动的行则会截断文件名。升级时用[真实程序录制](../../packages/web/test/terminal-reconnect.test.ts)对照网页持续显示和 tmux 重接，核对文字、颜色、光标和文件链接。

网页的 xterm.js 和 tmux 默认都允许退格回到自动折行前一行的末尾。否则在 `cat` 里连续退格时，网页会留下已经删掉的文字。程序显式发送 `CSI ? 45 l` 时，网页会暂时关闭这种退格，tmux 3.4 不识别这条指令，重接后会恢复默认设置。

主屏滚动增加历史时，要把 xterm 保存的光标维持在原来的屏幕行。`ESC k … ST` 窗口标题由 xterm 流式丢弃，OSC 2 标题仍按原语义处理。这些差异依赖 xterm 的私有写入、滚动和解析器接口，升级时须同时核验网页续写、原生取屏和 CLI 观察。

远程 TTY 与网页仍有以下已知差异。

- 连续网页在备用屏缩窄再放宽后，首行可能保留已滚出内容的折行标志。重接时 tmux 无法提供这个标志。满历史重排时两端淘汰的最早几行也可能不同。
- 恢复只重建当前屏幕和接续常用程序所需的状态。恰好在 REP 前重接、分别在主屏和备用屏保存光标、在滚动区边缘插删行或局部擦除已折行的内容时，后续文字位置或复制出的换行可能与持续显示不同。
- 超过 2147483647 的参数：tmux 忽略整条序列，xterm.js 截到该值后执行。

其他行为：网页不显示图片（构建时禁用 Sixel，网页不加载图片插件）；`allow-passthrough off` 阻止程序绕过 tmux 控制外层终端；程序用 OSC 52 写剪贴板的请求被 tmux 拒绝，tmux 自己的复制可以写到支持 OSC 52 的外层终端。适配的回归测试在 `packages/terminal-recorder/test/model.test.ts`。
