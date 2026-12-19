# 终端

本文说明终端会话的机制和必须保持的不变量。界面操作见[使用工作台](../guide/usage.md#终端)，帧格式见[数据通道](protocol.md#数据通道)。

## 组件

- **私有 tmux server**：每个会话一个，socket 为 `<运行目录>/<会话 ID>/tmux.sock`，其中只有一个名为 `kiteline` 的 tmux 会话、一个窗口和一个 pane。它持有真实 PTY 和程序，是会话是否存在的唯一依据。
- **agent 会话表**（`packages/agent/src/terminal/sessions.ts`）：分配 ID、登记会话、发起创建、结束 tmux server、查证存活、发起恢复。
- **recorder**（`packages/terminal-recorder/src/`）：每个 agent 一个 Node 进程；每个会话一个 tmux 控制模式客户端（`tmux -C`）、一个 `@xterm/headless` 模型和一个输入队列。Linux 和 macOS 上 tmux server 由这个客户端的 `new-session` 启动。
- **网页显示**（`packages/web/src/terminal/display.ts`）：每次附着新建一个 xterm.js 实例，恢复画面后接收实时输出，发送输入和尺寸。
- **远程 CLI**（`packages/cli/src/`）：短 RPC 在 recorder 中观察和操作同一终端；`terminal attach` 经 agent 的 PTY 桥运行普通 tmux client，接续已有画面和原始输入。两者结束后终端继续运行。

tmux 使用会话目录下的私有配置，不加载用户的 tmux 配置或插件，并收窄 prefix 键表。具体设置由 `packages/shared/src/terminal/node.ts` 的 `terminalPreset()` 定义。

固定版本：tmux 版本见 [`release/inputs.json`](../../release/inputs.json)，各平台都禁用 Sixel，共用补丁由 [`native/tmux/series`](../../native/tmux/series) 定义。补丁让粘贴遵循 pane 模式，为 recorder 的 `flow-control` 客户端标志提供无损在线背压，并按私有 preset 回答程序状态查询；普通客户端不设置流控标志。xterm.js 及插件版本见 [`packages/web/package.json`](../../packages/web/package.json)、[`packages/terminal-recorder/package.json`](../../packages/terminal-recorder/package.json) 和 [`packages/shared/package.json`](../../packages/shared/package.json)。网页的 xterm.js 带有 [`packages/web/patches/`](../../packages/web/patches/) 中的补丁；维护方法见[构建与发布](../development/release.md#xtermjs)。

网页和 recorder 的共同适配在 `packages/shared/src/terminal/index.ts`，两端必须同步升级。网页还依赖 `packages/web/src/terminal/` 的触控选择和画面保留适配，其中 `auxiliary-input.ts` 直接导入 xterm.js 的私有键盘编码；这些入口也要随升级复核。

## 会话生命周期

### 创建

创建由 `packages/agent/src/terminal/sessions.ts` 协调，必须保持：

- 以 `0700` 独占新建会话目录，已存在的目录从不复用。
- 启动 tmux 之前以 `starting` 状态登记会话及创建时的 `historyLines`。确认创建成功后才变为 `running`。创建成功与记录是否可用分别判断，成功回执不能覆盖已经到达的录制故障。

核实 pane 身份、`flow-control` 标志和存活订阅后，recorder 根据控制连接断开前收到的证据决定创建结果。读取分块不影响这项判断。

- 查询回执或订阅通知已确认目标 pane 自然退出时，即使最后一次存活查询没有回执，创建仍成功，按[结束顺序](#存续与结束)交付终屏和退出码。
- 尚未确认自然退出时，若已收到最后一次查询的完整成功回执，创建成功，另报一次录制故障。若缺少完整回执，则由 agent [查证](#创建结果不确定时)。

与查询回执同次读到的配置错误仍会使[启动检查](#启动检查)拒绝创建。取消、命令失败和超时仍按各自的错误处理。

Linux 和 macOS 上，agent 发送 `create` 前在私有目录内写入待使用的 tmux 配置。recorder 必须先在同一目录将它原子改名为正式配置，才能启动 tmux。这依赖双方独占会话目录，移交后不得重建同名待使用文件。

如果请求没有提交，或 [recorder 回执](protocol.md#recorder-ipc)明确表示尚未启动 tmux 控制客户端，agent 跳过窗格查证，释放登记。Linux 和 macOS 上若已提交但没有收到回复，agent 仍须向 tmux 查证。只有负责本次创建的 recorder 已退出、输出已排空，且仍有待使用的配置而无正式配置和 socket，才能把查证时报告的路径缺失视为未启动。查证失败且仍无确切证据时保留登记。配置已移交后，单凭 socket 缺失无法区分从未启动和路径丢失。

agent 按答复前已取得的证据结算。确认从未启动时返回 `failed`，保留原错误码并附上 recorder 提供的失败原因，不产生程序结束结果。已交付的结果不随迟到的回执改变。

Windows 预先启动的私有 tmux server 既可能还未创建窗格，也可能已清空。查不到窗格或原 socket 时，以 server 进程退出为停止依据。若能确认创建未提交或程序未启动，则直接清理预启动的 Job。见[平台实现](platforms.md#windows)和 [Shell 的选择与执行参数](../guide/reference.md#agent-配置文件)。

### 创建结果不确定时

- 创建期间 recorder 发生故障或退出，既未明确拒绝也不能排除启动时，agent 在私有 socket 上查证。pane 存活则设为 `running`，记录不可用，可以恢复。无法确认时保留 `starting`。确认 server 不存在且创建不会再到达时释放登记。释放后仍可能返回 [`unknown`](protocol.md#结果语义)，因为查证只能说明当前是否存在，不能排除命令已执行。
- 创建结果未确认时，只要还有登记或结束结果，agent 就附上 `sessionId`。查证或清理失败的诊断附在原创建错误之后。并发结束和停机仍各自接收清理错误。
- 调用方停止等待（RPC 取消、超时或控制连接断开）：agent 只停止等待，返回带 `sessionId` 的 `cancelled`、结果未确认，创建在后台继续。
- 超时后，若 agent 在首次确认运行前收到[启动检查](#启动检查)的拒绝，即使查到活 pane 也按拒绝清理。仍在等待的创建方收到原超时错误和拒绝原因。若已确认运行，迟到的拒绝不会撤销成功或终止程序。
- Windows 上创建失败时，如果已提交请求且不能排除启动，agent 发送 `cancelCreate`。recorder 等创建的准备步骤结束、关闭已建立的部分后才应答。得不到应答时，agent 结束 recorder 的整个进程集合。撤销只能防止今后启动，不能证明程序没有运行过。agent 正常停止时也会撤销创建，等待尚未交付的创建确认，最后清理独立 tmux server 和 pane。
- Linux 和 macOS 上创建结果未知且未收到明确拒绝时不会自动撤销，tmux 会话仍可能出现。agent 定期查证记录不可用的会话：查证找到 pane（包括 dead pane）时确认创建已经到达，暂时缺失的结果本身不清除迟到创建的可能性；存活的 `starting` 会话变为 `running`，确认已结束且不会迟到的转入[结束清理](#存续与结束)。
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

会话没有空闲超时。server 重启、退出登录和删除设备只关闭相关的网页和 TTY 附着。控制客户端故障时会话变为记录不可用，可以[恢复](#记录故障后的恢复)。

agent 正常停止（包括停止或重启服务）时，`Agent.close()` 通过各会话的私有 socket 请求结束 tmux server。若清理失败，原 server 可能仍在运行。新启动的 agent 会话表为空，不导入旧会话。停止顺序见[启动与停止](agent-lifecycle.md#启动与停止)，异常退出见[资源与清理](#资源与清理)。

程序退出后，`remain-on-exit on` 让 pane 保留到 agent 读取退出码。受管 pane 必须同时得到子进程退出状态、PTY 读取 EOF 并排空原始输出后才变为 dead，避免慢消费期间提前关闭 PTY 丢失尾部。recorder 订阅 `#{pane_dead}`，在控制流中排在之前的输出之后处理结束：先把结束帧（含退出码）排入每个显示的有序输出，再通知 agent；显示仍受消费信用限制，agent 删除登记可以早于尾部输出和结束帧的实际交付。若 recorder 在交付前退出，agent 会以录制故障关闭仍待交付的网页显示，不影响已保存的结束结果。agent 在私有 socket 上执行 `kill-server`（Windows 还要结束 tmux server 的进程集合并等它清空），删除登记后推送 `sessions.changed`，再删除会话目录。明确结束会话时，agent 先等进行中的创建或恢复，再让 recorder 关闭控制客户端并执行 `kill-server`。退出信息与录制空档诊断的含义见[参考](../guide/reference.md#终端与工作区)。

不变量：

- 会话表只在 agent 内存中。列表的 `starting` 和 `running` 表示登记阶段。程序退出后，agent 仍须确认 tmux server 已停止才能删除登记。录制中断、网页断线或已建立的 socket 路径消失都不能证明 server 已停止。保留登记时的操作限制见[终端与工作区](../guide/reference.md#终端与工作区)。
- 有会话的工作区不能移除（`workspaces.remove` 返回 `busy`）。
- 网页收到 `ended` 或 `error` 帧，或显示通道断开时，立即停止该显示的新输入和尺寸上报，包括从这个终端视图发送的[多行撰写](#本地多行撰写)。只有当前显示在恢复就绪后接受输入；重连期间保留为只读的旧画面和尚未就绪的候选附着（见[恢复动作](#恢复动作)中的“重新连接”）都不接受。粘贴、辅助键和撰写在实际发送前再次确认目标仍是同一个可输入显示。
- 已收到的输出按顺序写完后，显示才转为结束或出错状态；正常结束时关闭程序的鼠标模式，显示变为只读（`freezeMouse`、`retainReadonlyViewport`），仍可滚动、选择和复制，直到用户关闭它。

## 输出记录与历史

recorder 由 agent 在第一次需要时启动，通过标准输入输出交换按行分隔的 JSON（见[通信契约](protocol.md#recorder-ipc)）。

### 顺序与故障

控制流中的 `%output`、`%layout-change` 和存活订阅按到达顺序进入同一个队列：输出写入模型，布局变化调整模型尺寸，存活变化触发结束。以下情况属于记录故障：尚未确认程序结束时控制客户端退出或出现 `%exit`、tmux 命令超过应答期限、出现 `%pause`、`%continue` 或 `%extended-output`、出现意外的 pane 或布局、模型待解析的输出超过 `terminalModelPendingBytes`。记录故障时 recorder 关闭该会话的所有显示（`recording_unavailable`），agent 把会话标为记录不可用并设置 `historyGap`；tmux 中的程序不受影响。整个 recorder 退出时，只有尚未确认结束的会话按此处理。退出提示优先使用 agent 已获知的故障，否则显示实际退出码或信号。

tmux 是终端查询的唯一应答方：headless 模型的应答被丢弃，网页只转发 xterm.js 标记为用户输入的数据（`forwardUserInput`）。

### 检查点与尾段

recorder 为每个会话保存一个检查点和其后的完整尾段：

- 检查点是 `SerializeAddon` 输出的 VT 序列，含屏幕、普通缓冲区的滚屏历史和常用模式，末尾补上它不输出的鼠标编码（SGR 或 SGR-Pixels）和模型最近的窗口标题（OSC 2，去掉控制字符），使新附着的显示不必等程序再次设置标题。尾段是检查点之后依次发生的输出和尺寸变化。
- 只在模型写完一批输出且解析器空闲（ground，即不在未结束的控制序列中）时生成检查点。尾段达到 `terminalCheckpointIntervalBytes` 后，在下一个空闲点生成新检查点并清空尾段。
- 尾段超过 `terminalRecoveryTailBytes` 时丢弃检查点和尾段，之后的附着要等解析器回到空闲状态。
- 序列化结果超过 `terminalSnapshotBytes` 时把滚屏行数减半重试，并给这份副本标记 `historyLimited`；滚屏为 0 仍超过时返回 `limit_exceeded`。缩短只影响这份副本，不改变模型中的历史。
- 序列化在 recorder 的单个线程中同步执行，成本随保留行数、列宽和属性变化增加；大量历史或密集着色输出可能导致秒级停顿。期间同一 recorder 的网页输出、网页输入和短 CLI 输入会等待。

`historyLines`（界面“新会话滚屏行数”，范围见[限额](../guide/reference.md#限额)）在创建时写入会话，同时决定 tmux 的 `history-limit`、recorder 模型和网页 xterm.js 的滚屏行数；修改设置只影响之后新建的会话。tmux 的历史服务远程 TTY 客户端，recorder 的历史服务网页，两者各自淘汰旧行。网页的两种提示：

- “历史存在缺口”（`historyGap`）：本次 agent 运行期间该会话发生过记录故障，部分输出没有进入网页历史。agent 运行期间不清除。
- “已减少较早历史”（`historyLimited`）：本次附着的恢复副本被缩短。

## 附着与恢复

### 网页附着

网页打开显示时建立 `terminal.attach` 数据通道（见[数据通道](protocol.md#数据通道)）。agent 确认会话为 `running` 且记录可用后发送通道就绪帧 `ready{meta}`（带 `terminalInputBytes`；server 读取它，并在创建通道的响应中交给浏览器），收到 `start` 后重新读取会话登记及记录可用状态，再请求 recorder 附着，`history` 为 `retained`（默认）或 `screen`：

- `retained`：解析器空闲且尚无检查点或尾段非空时，先生成新检查点；然后发送检查点和尾段副本。解析器不空闲但有检查点时，直接发送已有检查点和完整尾段，不等程序补完序列。两者都没有时等待下一次输出，`interactionTimeout` 内取不到返回 `busy`。
- `screen`：只在解析器空闲时序列化当前屏幕（滚屏为 0），否则等待，超时返回 `busy`。它不替换检查点，也不改会话的 `historyLines`。

agent 发往该显示的帧依次为：`restore.begin`（尺寸、`historyLines`、副本字节数、`historyLimited`、`historyGap`）、副本的二进制分块、尾段（二进制输出和 `resize`）、恢复完成帧 `ready`，然后是实时的二进制输出和 `resize`，最后是 `ended` 或 `error`（帧名列表见[数据通道](protocol.md#数据通道)）。恢复期间的新输出进入该显示自己的有界队列，超出显示预算则只结束该显示。网页在 `restore.begin` 时新建 xterm.js 实例，副本字节数对不上就放弃该实例；收到恢复完成帧 `ready` 并发出第一次尺寸后才允许输入。

流量控制：二进制输出和有序 JSON 帧共用一份累计信用（计量见 `packages/shared/src/protocol/ipc.ts` 的 `terminalOutputCost()`）。网页将连续输出按顺序提交给 xterm 自带写队列，JSON 控制帧和连接关闭状态等待此前输出解析完成。每个二进制输出在其 xterm 写入回调完成后、有序 JSON 帧在处理完成后，才回报 `consumed.bytes`，不能先确认尚未处理的输出来腾出窗口；未确认量达到 `terminalOutstandingBytes` 后暂停发送。带外的 `error`、`input.error` 不占信用。

每个显示的实时待发量受 `terminalDisplayBytes` 限制，恢复期间也计入。显示停止消费不会暂停会话：待发超限时只结束该显示，重连规则见 [WebSocket 连接](protocol.md#websocket-连接)；不会跳过部分输出后继续显示。

记录器自身的背压只看模型待解析量：达到高水位时暂停读取 control 输出，低于低水位时恢复。`flow-control.patch` 让受管 control 客户端的堵塞阻止 tmux 继续读取真实 PTY，其他客户端不能绕过，也不触发 tmux 的五分钟积压淘汰。因此记录器处理不过来时，程序输出和同会话输入会等待，但输出不丢失、不乱序；已解析的滚屏历史按配置行数淘汰。

网页的设备会话表是终端区、意见目标、角标和设备详情页的共同来源，只有它常驻读取 `sessions.list`。表是否读到过完整列表与读取快照的有效性分开：旧列表仍可显示已知会话，但只有当前有效的完整列表才能确认缺失和清理布局。创建、改名、结束在整台设备的会话表上建立写屏障，成功结果合入表；单项结果保留原有有效性，不使未读全或过期的表变为有效。创建失败后的工作区列表只用于确认指定会话，不能替换整表。恢复终端只轮询自己的状态，不设置设备会话写屏障。

显示在第一次打开时附着。工作区记忆持有打开过的显示和它附着时的名称；当前会话名称来自设备会话表。离开工作区时释放它们的数据连接，等待已接收的输出解析完后裁掉滚屏历史，只在内存里保留最后一屏。返回时先接回只读旧屏，重新附着的候选恢复完成后才替换它；候选失败时旧屏仍可读。关闭显示、主动登出、完整设备快照确认设备或工作区已删除以及页面销毁时清除保留的显示。断开后的自动重连与用户重试规则见 [WebSocket 连接](protocol.md#websocket-连接)。之后成功读取的会话列表中已没有该会话时，出错的显示按已结束处理：保留画面并变为只读，不再提供“重新连接”。同一会话的多个显示各自维护视口、选区和搜索。

网页通过 xterm parser 接收 `ready` 后实时原始输出中的 OSC 52 文本，只在用户明确点击后复制；恢复的副本和尾段不产生请求，查询不读取剪贴板或回复。这是网页对原始输出的本地处理，不改变 tmux 对外层终端的剪贴板策略。

来源设备、工作区和根目录由发起显示的 pane 传入，不从当前 URL 或 Shell 输出推断。本地 file URI 先按 URL 规则标准化，再匹配来源根目录；根目录定义 Files 命名空间，沿用已有软链接语义。

### 远程交互附着

`kiteline terminal attach` 使用已有 CLI 凭据和目标，经 `terminal.attach` 的 `mode:"tty"` 变体接续运行中的会话。agent 收到配对后的 `start` 时重新读取会话登记，才启动 PTY helper 和普通 tmux client；helper 使用 `tmux attach-session -E` 保持原会话环境，仅该 client 使用本机传来的 `TERM`。记录不可用不阻止 TTY 附着，recorder 故障也不关闭 TTY 通道。

helper 持续读取 PTY。agent 在发送前核对累计未消费输出，超过显示预算就结束这个 client，不把显示背压传给原 pane。helper 退出时先排空最后的输出，再发送 `ended{exitCode:0}`；启动、传输或清理失败时发送 `error`。通道结束只关闭自己的 PTY client，清理有期限。Windows 上整个桥进程集合放在一个 Job 中，确认 Job 清空和输出排空后才结束。

CLI 在目标检查和连接成功后才进入 raw 模式，以本机终端实际写完的字节确认消费。脱离或失败后在有限期限内排空输出并恢复本机终端；只有正常脱离且排空、恢复都完成时才退出 0，退出码不代表 pane 中最后一条命令。本机终端完全不读取时复位序列无法生效，POSIX 上恢复 termios 后以非 0 退出；Windows 的处理见[平台实现](platforms.md#终端)。CLI 不自动重连或重放输入，操作见[远程 CLI](../guide/cli.md#接续已有终端)。

### 记录故障后的恢复

`sessions.recover` 为同一个 pane 重建记录，不新建 Shell，也不重启程序：

1. 会话进入 `recovering`；同一会话的恢复串行进行，记录已可用时直接返回。
2. agent 在私有 socket 上查证 pane。pane 已结束按会话结束处理；查证失败时保留原因，回到记录不可用。
3. recorder（必要时重新启动）以控制模式附着原会话，删除遗留的 `kiteline-web-input` 缓冲，在同一 tmux 命令批次读取 `capture-pane -e` 及光标、备用屏幕、应用光标键状态，构造当前屏幕并写入新模型，随后到达的输出和尺寸按序写入同一模型，再生成检查点。新模型的限制：不补录捕获之前的原始输出；不含旧的滚屏历史、窗口标题和其他隐藏模式；捕获点处未结束的转义序列和多字节字符不会延续，之后的输出从初始解析状态开始。
4. recorder 做一次[重绘](#恢复动作)让程序重画，再生成检查点。
5. 会话恢复为记录可用，网页重新附着。失败时保持记录不可用并显示原因，可以再次恢复或用远程 TTY 附着；agent 不自动重试。

## 输入

### 本地多行撰写

Insert 与 Send 都使用既有 `sessions.send` 粘贴操作，分别不附和附加 Enter。

失败或 unknown 保留原稿和原始错误，不自动重发。

### 远程短命令

`sessions.send` 与网页输入使用同一个 recorder 队列和 tmux 注入函数。一次请求是字面文本、粘贴（可附加 Enter）或一个具名按键，不能组合任意动作。粘贴使用与网页相同的规范化和 tmux bracketed paste，方向键按当前应用光标键模式编码。短命令不创建附着，退出不会触发 detach 删除。

可选 `ifInput: {epoch,inputSeq}` 在队列接纳处同步比较；条件不符返回 `failed/conflict`，不接纳输入。短 CLI 和网页每次接纳输入都会递增 `inputSeq`，包括后来因期限或 detach 丢弃的输入；计数不回退。远程 `terminal attach` 的原生输入不经过这个计数。计数不意味着回显、独占或干净提示符：已经接纳但尚未回显的输入仍可与下一次输入混合。

成功回执只表示 tmux 输入操作已处理，包含操作前的输出位置 `before` 和回复时当前输入位置 `input`，不表示前台命令返回。排队到期是明确失败；开始注入后不能确定结果时为 `unknown`。调用方先观察，再决定后续输入；没有请求去重或自动重发。期限与可用按键见 [RPC 类型](../../packages/shared/src/protocol/terminal-observation.ts)。

### 网页输入

网页到 tmux 的路径：

1. 网页只发送用户输入：键盘输入编码为 UTF-8，`onBinary` 的数据按单字节映射，以二进制帧发送。单帧超过 `dataChunkBytes` 或发送缓冲超过 `terminalPendingBytes` 时不发送，显示“终端输入过大或发送积压”。
2. 粘贴走单独的 `paste` 消息（拦截浏览器的 paste 事件，“粘贴”按钮也走这里）。网页先检查规范化后的字节数不超过 `terminalInputBytes`、消息不超过 `controlMessageBytes`，超过时整次拒绝，显示“粘贴内容超过容量”。
3. recorder 只接受已收到 `ready` 的显示的输入，按到达顺序排队。待处理字节（尺寸和重绘各计 32 字节）超过 `terminalInputBytes` 时拒绝（`input.error`，`failed`）。同一显示连续的普通输入合并为一批，同一显示连续的尺寸请求只保留最后一个；合并不跨越粘贴、其他显示或其他类型的请求。
4. 每批用一次独立的 tmux 调用注入：`load-buffer -b kiteline-web-input -` 后接 `paste-buffer -r -d [-p] -b kiteline-web-input -t <pane>`。

要点：

- 粘贴正文由 recorder 规范化（`normalizePaste`）：CRLF 和 LF 变为 CR，ESC 换成可见的 U+241B，正文因此不会被程序当作按键，也不会提前结束括号粘贴。普通输入不做替换。
- 粘贴带 `-p`：程序开启括号粘贴时加起止标记。`paste.patch` 让 tmux 按程序自己的模式（`wp->base.mode`）判断，远程 TTY 客户端处于复制模式时网页粘贴仍带标记。
- 注入失败时网页收到结果未确认的 `input.error`，recorder 只删除自己的 `kiteline-web-input` 缓冲。输入不自动重试；网页在断开和恢复期间不缓存输入。
- 网页输入不经过 tmux 键表，网页中的 Ctrl-b 直接交给程序。远程 TTY 客户端使用 tmux 键表：`Ctrl-b d` 断开，`Ctrl-b Ctrl-b` 发送 Ctrl-b。
- 多个客户端同时输入时按到达顺序交错写入。
- 输出背压期间，输入队列在取出下一项之前等待 control 恢复读取；既有容量内的输入保持 FIFO，不清空或重发。

## 尺寸

真实 PTY 只有一组行列。tmux 使用 `window-size latest`，最近活动的客户端决定尺寸：

- 远程 TTY 客户端按自己终端的尺寸参与。
- 网页通过 recorder 的控制客户端参与：执行 `select-window` 和 `refresh-client -C <列>x<行>`，等控制流报告同样的实际尺寸后再处理队列中的下一项。命令和尺寸等待使用 `interactionTimeout` 的剩余期限，主动背压暂停计时，恢复后继续计时；control 关闭立即使等待失败。实际尺寸经控制流进入模型，再以 `resize` 帧发给所有显示。
- 网页和远程 TTY 的尺寸请求限制在 `terminalMaxCols` × `terminalMaxRows` 以内（`packages/shared/src/protocol/limits.ts`）。没有网页时控制客户端保留最后的尺寸。
- 不使用 `resize-window`，它会把窗口切换为手动尺寸，客户端之后无法再调整。
- 受管 control 输出堵塞时，远程 TTY 客户端的实际尺寸调整也延后，只保留最后尚未执行的目标；恢复后执行该尺寸。已经执行的尺寸及其输出、通知不被丢弃，避免暂停期间布局通知无限积压。

隐藏或尺寸为 0 的显示不发送尺寸；滚动、选择和输出不重复提交尺寸。手机软键盘只缩短可见高度时，宽度和字号不变就保留打开键盘前的行列，终端只在本地裁切并跟随光标，不请求会话改变尺寸；宽度、旋转和字号变化会重新计算。

网页普通缓冲区在用户阅读历史时，尺寸变化以原视口首行的首个逻辑单元格为锚点，重排后显示包含该单元格的行，不按文字匹配位置。视口不能越过当前底部；锚点内容被历史淘汰时显示最早保留内容。锚点只在本次尺寸变化期间存在，由 xterm.js 补丁中的 Buffer 和 BufferReflow 传递；Viewport 同步读取重排后的视口位置。

## 远程观察

`sessions.snapshot` 在 model 的有序解析队列中读取活动屏幕，返回物理行、尺寸、0-based 光标与可见性、normal/alternate、historyGap 和 synchronizedOutput。可选 `tail` 只读 normal buffer 的当前保留历史；`omitted` 是本次未带出的保留行数，不含已淘汰或故障丢失的原文。可选 `attrs` 返回以 cell 列计的具名非默认样式区间，`end` 不含；颜色为 palette 索引或 RGB，文本与样式分离。宽字符和折行不通过删除控制码推断。

每个 model 新建 `epoch`，每次已解析输出或尺寸变化递增 `seq`；相同文字重绘也可能推进 seq。快照始终返回当前完整画面，`position` 只含 epoch 和 seq，与 tail、attrs 选项无关。输入回执 `{epoch,inputSeq}` 单独返回，输入被接受而输出未变时，只有 inputSeq 推进。

终端值规则见 `packages/shared/src/protocol/terminal-observation.ts`。

send、resize、wait 在全部值解析成功后按 timeoutMs 建立一次绝对动作 deadline。编码、IPC 传递、排队和执行继续消费同一个期限；snapshot 没有动作 deadline。

`sessions.wait` 使用相同输出事件和有序队列。quiet 从 recorder 完成已有解析后计时，输出与 resize 重置窗口；change 比较 `after` 的 epoch/seq，能看到请求到达前已发生的变化。总等待始终有限。quiet、changed、timeout、reset 都返回当时完整画面；quiet 只表示近期没有输出活动，不表示业务完成。

`sessions.wait` 的 state 分支接受状态集合，只匹配根记录。带 `after` 时，返回其后保留历史中最新匹配的完整报告，报告可已从当前记录中清除。不带 `after` 时，先检查当前记录；没有匹配才以当前位置为锚点等待新出现，不回放调用前已清除的报告。

recorder 在当前记录之外保存有限的出现 FIFO，容量见[限额](../guide/reference.md#终端)。重复报告及不构成出现的进度更新不占历史；clear、prompt、RIS 只清当前记录，同 epoch 历史仍可查询。`record.appearanceSeq` 与 `snapshot.position` 共用输出序列，同批出现都标记为该批解析完成后的位置。同批多个匹配只返回最后一个，以结果的 `snapshot.position` 续等会从该批之后继续。

淘汰某批的任一出现后，`retainedAfter` 推进到该批位置。查询先返回仍保留的最新匹配；没有匹配且 `after` 早于该边界时才返回 `gap`，等于边界时可查其后的完整批次。其他 epoch 返回 `reset`。历史检查和结果快照在同一有序任务内完成，`gap`、`reset` 也返回当前画面。

本机与远程 CLI 的等待共用观察层。每次观察只有一个总期限，单次读取超时后只能在剩余时间内重试，不能推进位置。设备明确离线或连接失败时立即报告。设备要到动作期限才生成超时画面，因此 CLI 为等待回执另留一次传输时间。所有分段和最终查询共用同一回执期限。创建确认后才开始观察，不因观察失败重发创建请求。

CLI 的退出等待按现有单次请求上限分段。每次根状态等待都携带请求的终屏投影选项，结束回执到达就输出，不再补读；中途 matched、gap、reset 只推进位置，继续等实际退出。记录不可用时等本段结束后再观察，总期限末仍不可用才报告错误，不触发恢复或重发写操作。文本匹配先读取即时 snapshot，以调用方 signal 限制这次读取，不额外等待输出安静，也不为 agent 的 snapshot 增加自身期限。实现见 [CLI 观察](../../packages/shared/src/node/cli/terminal-observe.ts)，默认时限与核查命令见[参考](../guide/reference.md#终端与工作区)。

CLI 的 state 长等待仅在分段 `timeout` 后以结果的 `snapshot.position` 作为下一段 `after`，`matched`、`gap`、`reset` 直接返回。长等待和文本匹配的使用见[用短命令操作终端](../guide/cli.md#用短命令操作终端)。

活会话观察结果超过 `controlMessageBytes` 时返回 `failed/limit_exceeded`，保留终端运行；不截屏、不自动调整尺寸。记录故障造成的 model 关闭以 `recording_unavailable` 结束。显式 `sessions.recover` 后的新 model 使用新 epoch；等待携带旧 epoch 时返回 reset，快照直接返回当前完整画面，不要求先返回错误再抓屏。

可信结束后，recorder 在销毁 model 前沿有序 IPC 只发送一份带样式的终屏，每份结束事件使用独立 owner 的已有待写预算，仍与应答共用同一 FIFO，进行中的观察请求只回复小的结束指示。agent 为这些请求和晚到的 snapshot/wait 投影同一结果；已经匹配的状态等待仍可先返回 matched。终屏仅含活动屏幕，没有滚屏历史。完整 ended JSON 受独立预算约束，直接从顶部丢弃完整物理行并以 `screenOmitted` 计数，尺寸与光标保持原坐标；不先套用活会话观察上限。非行元数据超限或投影失败保留结束事实，以 `snapshotError` 代替快照。结果字段及预算见 [观察类型](../../packages/shared/src/protocol/terminal-observation.ts)。

删除登记前，对仍有录制的会话，agent 等待现有 recorder 的 `end` 应答，确认同一 FIFO 中此前的结束事件已交付；若 recorder 已在停止，则等待其标准输出排空后的退出完成，不为清理启动新 recorder。Windows 明确结束请求到达既有时限时，先独立清理底层 tmux Job，但保留同一次请求的确认通路，直到应答或 recorder 排空；底层程序已停止不等于终屏已交付。Windows 停止 agent 时先完成创建取消和进行中的创建或恢复，再并行关闭 recorder 与等待清理任务，避免清理任务等待排空、关闭操作又等待清理任务的互等。

Sessions 为每个会话持有唯一结束结果和唯一结算入口：首个可信结果到达即结算，不等后续资源释放；所有读取只投影这一份结果，等待只等同一个结算，加本次请求的期限或取消。已经发出的 recorder 读回执为 matched 时仍优先返回 matched；其他回执或失败先检查已结算结果。健康 wait 由 recorder 在原动作期限给出带屏 timeout；生命周期中断后 agent 才按同一期限保护在途观察。snapshot 没有自身动作期限。若取得可信结果的确认动作失败而仍没有结果，只取消这次动作关联的等待，已有读错误的观察保留原错误；目录删除等后续资源错误不唤醒等待，也不覆盖结果。

Windows 上 kill 失败且没有终止证明时，成功停止 Job 本身才构成终止证明；kill 已成功后或已有完整结束结果时，Job 释放与诊断流排空只是资源处理，不延迟已可结算的结果。

agent 在实际删除登记处为同一结束对象建立按工作区和会话查询的保留索引，索引只按删除顺序淘汰，不另存一份结果。它不参与会话列表、名额、输入、结束或恢复，agent 重启后丢失。退出信息的含义见[参考](../guide/reference.md#终端与工作区)。启动失败清理不算显式结束。agent 事后查到程序已结束，不能据此把未确认的创建改为成功。

## 程序报告状态

不改写各 agent 程序的 hook 配置来取得状态：这需要逐家维护适配，用户打断时结束回合的 hook 还可能不触发，留下过期的工作状态。

recorder 持续解析程序主动发送的 OSC 7501，不依赖网页附着。shared 的 `program-status.ts` 实现 [Program Status Protocol rev 0.4](https://www.superlogical.com/rex/docs/build/program-status) 的原子报告解析与记录集合：根与 child 可并存，同 id 的新报告完整替换旧记录，clear 删除所指子树；非法 id 不回落根，未知 state 忽略，文本和尺寸超限拒绝整条报告。新记录、state 变化，或 blocked／done／error 状态下 kind／title／msg 变化视为一次新的状态出现，移到记录顺序的末尾；重复上报、working 的文本与进度和 idle 的文本更新保持原位。超过[当前记录容量](../guide/reference.md#终端)时淘汰当前顺序中最早的一条，因此持续更新进度但不改变状态的记录也可能先被淘汰。

私有 tmux preset 开启默认 off 的 `program-status` 选项。tmux 解析 `OSC 7501;?` 后在同 pane 输入流中固定回复 `OSC 7501;?:states=idle,working,done,blocked,error:kinds=permission,question,auth ST`，同时支持 ST/BEL 终止符；随后 DA1 的应答仍按原顺序到达。应答不包含报告内容，不依赖网页或 recorder 附着；headless 和网页不代答，普通报告不产生应答。

OSC133 A 和顶层 pane 退出删除 working/blocked，保留 idle/done/error；RIS 清空全部，DECSTR 和备用屏切换保留。普通 shell 内子进程退出依赖 producer clear 或新的 shell prompt，不轮询子进程。自然结束的状态清理排在此前输出之后、各显示的 ended 与终屏投影之前；随后 agent 删除会话。

list 小摘要、完整 snapshot/wait 和超限规则见[程序当前记录](protocol.md#程序当前记录)。

## 恢复动作

设备级状态按[共用状态规则](protocol.md#websocket-连接)呈现，会话自身的 missing、ended 事实单独判断。窗格提示及其中显示的操作由 [`TerminalNotice`](../../packages/web/src/terminal/terminal-notice.tsx) 定义。

- 重新连接：确认登录仍有效后，以 `retained` 新建附着。有旧终端画面时将其保留为只读，在同尺寸的隐藏容器中恢复新画面；排完恢复输出并就绪后，才替换并释放旧显示。等待或失败时仍可滚动、选择和复制旧画面，失败只释放候选附着。不触及 recorder、共享历史和程序。
- 恢复终端：调用 `sessions.recover`，`recovering` 期间读取会话列表，变为可用后重新附着（见[记录故障后的恢复](#记录故障后的恢复)）。
- 减少历史后重试：以 `screen` 重新附着，只省略本次的较早滚屏；检查点和 `historyLines` 不变，之后的附着仍取完整历史。
- 重绘程序：调用 `sessions.redraw`，在输入队列中排队，通过临时改变尺寸让程序重画，随后恢复原尺寸。要求记录可用。程序会向所有客户端重画，其他客户端的画面和选区可能改变；请求完成只表示尺寸已恢复。

已释放的显示再次打开会新建附着，不保留原显示的选区和本地历史。程序输出未结束的 OSC 或 DCS 序列时解析器一直不空闲，尾段超过 `terminalRecoveryTailBytes` 后新的附着只能返回 `busy`；以上动作都无法纠正，需要程序输出结束序列或结束会话。

## 资源与清理

- 每个显示的待发队列、未确认窗口和 IPC 积压各有上限。显示超限只关闭该附着，共享 IPC 故障可能影响多个附着。控制命令结果、IPC 单行和本机请求以 `controlMessageBytes` 为上限。超出记录能力时报告记录故障并保留程序。
- `terminalSnapshotBytes` 只限制序列化结果，不限制内存；内存还包括各会话的 tmux 和 headless 网格、尾段和队列。
- 释放显示会取消它尚未注入的输入、帧路由和恢复引用。删除会话登记后再删除 `<运行目录>/<会话 ID>/`。

### 启动检查

tmux 缺少 `flow-control` 标志或配置出错时，recorder 拒绝本次启动。agent 清理新建会话的 server 和程序，清理成功也不改变[创建结果](protocol.md#结果语义)。恢复失败保留原程序。迟到的拒绝见[创建结果不确定时](#创建结果不确定时)。

### agent 异常退出后

agent 被强制结束或崩溃时不执行清理，新启动的 agent 也不导入、不清理旧会话：

- recorder 读到标准输入结束后关闭控制客户端并退出，不结束 tmux server。
- Linux 和 macOS 上 tmux server 是守护进程，不在 agent 的进程组中，它和 pane 中的程序继续运行，会话目录也留在运行目录中；只有按 cgroup 或整个容器结束进程时它们才一并结束（各种运行方式下的情况见[清理遗留的终端会话](../guide/reference.md#清理遗留的终端会话)，示例 systemd 单元见[服务](platforms.md#服务)）。
- Windows 上 tmux server 在 agent 持有的 Job 中，agent 退出时系统结束这些 server 及其中的程序（见[平台实现](platforms.md#windows)）；会话目录（含 `tmux.conf` 和 `pane.json`）留在运行目录中。

清理这些 tmux server 和会话目录的步骤见[清理遗留的终端会话](../guide/reference.md#清理遗留的终端会话)。

## 已知差异

`adaptTerminalProfile()` 在 recorder 与网页中统一适配 xterm.js：`ESC k … ST` 窗口标题进入现有的流式丢弃状态，避免标题文字进入正文；OSC 2 标题仍按原语义处理。这使用 xterm 私有 parser transition table，表在同模块的终端间共享，升级两端依赖时需一起核验。

该 profile 也按 tmux 3.4 的上界处理计数：CSI S、T、L、M 不超过滚动区高度，REP 不超过当前行剩余列数（包含待换行状态），省略或 0 按 1，没有剩余列时直接消费序列；普通屏幕上滚动区从第 0 行开始时，CSI S 让滚出的行进入滚屏历史并保持保存的光标。以下情况远程 TTY 与网页的画面、光标或历史仍可能不同：

- 宽字符或组合字符后的 REP：tmux 遇到 UTF-8 字符时清除可重复的字符，xterm.js 重复整个字形。
- soft hyphen、BOM、未知 CSI 或 ESC 之后的 REP：两边记录的“上一个字符”不同。
- 关闭自动换行时的右边界：画面相同，光标列可能不同。
- 滚动区不从第 0 行开始时的 CSI S：tmux 可能把滚出的行留在历史中，网页不保留。
- 超过 2147483647 的参数：tmux 忽略整条序列，xterm.js 截到该值后执行。

其他行为：网页不显示图片（构建时禁用 Sixel，网页不加载图片插件）；`allow-passthrough off` 阻止程序绕过 tmux 控制外层终端；程序用 OSC 52 写剪贴板的请求被 tmux 拒绝，tmux 自己的复制可以写到支持 OSC 52 的外层终端；记录故障恢复后的画面来自 `capture-pane`，不含故障前的网页历史和全部隐藏模式。适配的回归测试在 `packages/terminal-recorder/test/model.test.ts`。
