# 通信契约

## 契约来源

消息和结果见[协议类型](../../packages/shared/src/protocol/index.ts)。[共用限额](../../packages/shared/src/protocol/limits.ts)、[server 限额](../../packages/server/src/limits.ts)、[agent 限额](../../packages/agent/src/limits.ts)和[设备配置](../../packages/agent/src/config.ts)分别定义各端的约束。

ID 按不透明字符串处理。数字时间戳用 Unix 毫秒，时间字符串用带时区的 ISO 8601 格式。server 和 agent 生成 UTC 时间，Git 作者时间保留原偏移。文件路径见[路径与列表](files.md#路径与列表)。

### 版本匹配

各端使用同一 [appVersion](../../packages/shared/src/version.json)，精确匹配，避免每次协议变更都留下兼容分支。

- agent 控制连接带 `?appVersion=`。版本不符返回 HTTP 426 和 `version_mismatch`，agent 继续退避重连。已有在线设备不受失败握手影响。设备离线时 server 记录尝试连接的版本，变化时广播，工作台据此提示[升级](../guide/devices.md#升级-agent)。最近一次版本不符时，该设备的 RPC 和数据通道请求报告 `version_mismatch`。agent 数据连接归属已校验的控制连接。
- 工作台和 CLI 在 API、事件与终端连接上带版本。除[恢复等入口](#http-接口)外，版本不符返回 426。错误详情区分 `agent`、`web`、`cli`，带双方版本。入口解析成功后的普通 API 响应含 `X-Kiteline-Version`，工作台据此[暂停重连](interaction.md#版本不一致)。

## 结果语义

RPC、文件写入和本机 IPC 的 `Reply` 先看 `outcome`。HTTP 200 只说明拿到了回复。

| `outcome`   | 能确认的事实                        |
| ----------- | ----------------------------------- |
| `succeeded` | 请求目标已完成，内容见 `result`     |
| `failed`    | 目标未完成，准备步骤可能已留下变化  |
| `partial`   | 部分完成，`result` 可带已确认的部分 |
| `unknown`   | 无法确认结果，可能已经生效          |

目标以具体方法为准。例如 `sessions.send` 成功表示输入已排队，`tasks.run` 和 `runs.stop` 成功表示已受理，执行结果要看[运行记录](scheduled-tasks.md#执行与停止)。允许截断的读取可成功返回 `truncated: true`。

**不要重放写入。** 离线排队和自动重试可能重复执行，也可能在用户不知情时执行过期操作。结果未确认时先查回执和实际状态，由拥有者决定是否重试。

- [客户端](../../packages/shared/src/protocol/client.ts)丢失写 RPC 或文件写入的有效回执时按 `io_error`、`unknown` 处理。其他非 GET、非 HEAD 的 HTTP 操作默认同样处理，预约数据通道除外。读取 RPC 的残缺回复按失败处理。本机 IPC 连不上时失败，连上后丢失写入回执即使尚未触发 `finish` 也可能已经执行，见[命令行结果、退出码与核查](../guide/reference.md#命令行结果退出码与核查)。
- 控制连接中断或被替换时，server 将待决 RPC 结算为 `unknown`、`offline`。文件写入以[是否开始发送 end](#结束与取消)为界。
- `rpc.result` 的完整 JSON 超出 `controlMessageBytes` 时，agent 省略正文并报告 `limit_exceeded`。非成功结果保留原 `outcome`，成功结果按 [rpcTraits.oversizedSuccess](../../packages/shared/src/protocol/rpc.ts) 改为 `unknown` 或 `failed`。
- recorder 失联、回执超时和 tmux 终止命令被中断都不能证明操作未执行。见 [recorder IPC](#recorder-ipc) 和[终端创建](terminal.md#创建)。

工作台为写 RPC 和设备改名（`devices.rename`）生成请求 ID，文件 PUT（`file.write`）用 `channelId`。原页面可用 `GET /api/devices/:deviceId/requests/:id?method=…` 回查。写入和查询都要通过登录、授权和版本检查。[server 回执表](../../packages/server/src/write-receipts.ts)核对编号、登录、设备和方法，匹配的重复请求只等原操作或取原回执，不采用第二份正文。

保护限于同一 server 进程和编号保留期。回执正文可先于编号被淘汰，查不到原件时返回 `unknown`。登录结束或设备删除时清除相关回执。远程 CLI 不自动回查，终端实时字节流没有请求号。

### 错误码

对外使用的本地错误码 `error.code` 限于 [errorCodes](../../packages/shared/src/protocol/validation.ts)，对端报告的未知值原样传递。`error.message` 是可为空的英文诊断。新增错误码时补齐工作台的中英文说明，并决定两种 HTTP 错误响应的状态。类型检查不会发现漏填的状态，[管理接口](../../packages/server/src/http.ts)默认 500，[开发服务代理](http-access.md#错误响应)默认 502。映射不改变 `Reply` 的 HTTP 200。

## 请求入口与认证

### 请求入口

[requestOrigin](../../packages/server/src/http.ts) 按每次请求的唯一合法 `Host` 和协议确定入口 origin，保留非默认端口。默认协议为 HTTP。只有 `KITELINE_TRUST_PROXY_PROTO=1` 时才信任 `X-Forwarded-Proto`，缺省为 `http`，只接受单个 `http` 或 `https`。无效入口返回 400。开启后所有直连方都能指定协议，HTTP 端口只能对[反向代理](../guide/server.md#https-与反向代理)和可信客户端开放。

同一 server 可有多个入口。入口决定 Origin 校验、登录 Cookie 和接入、升级命令中的地址。工作台使用绝对路径，部署在 origin 根路径。以下请求必须带与入口完全相同的 `Origin`，否则返回 403。管理接口不开放 CORS。

- 除 `POST /api/agent/bind` 外的非 GET、非 HEAD API 请求。
- 事件和终端客户端的 WebSocket 升级。
- 开发服务代理的非 GET、非 HEAD 请求及所有升级。

### 登录与 Cookie

初始化 token 只能创建唯一拥有者。初始化或密码登录成功后，server 签发随机登录令牌。数据库仅存令牌摘要和绝对到期时间，活动不会续期。

HTTPS 用 `kiteline_session` 并加 `Secure`，HTTP 用 `kiteline_session_http`。两者都设 `HttpOnly; SameSite=Strict; Path=/` 和 `Expires`，不设 `Domain`。同一主机同一协议的不同端口共享登录。

退出、到期或撤销时，server 只关闭该登录的事件连接和数据通道，丢弃回执，并对待决 RPC 发送 `rpc.cancel`。主动退出清除相应 Cookie。[重置密码](../guide/server.md#重置初始化-token-与密码)使全部登录和操作凭据失效。

### 设备操作凭据

登录和操作凭据共用 `sessions` 表。`deviceIds=null` 表示拥有者，数组表示授权设备。CLI 用 `Authorization: Bearer` 提交操作令牌，仍需检查 Origin 和版本。有效拥有者 Cookie 优先，供开发服务保留自己的 Authorization。用 Bearer 认证时[代理必须删除该头](http-access.md#请求头)。操作令牌不能当 Cookie 或设备令牌使用。

- 只有拥有者可管理凭据、签发和查询绑定码、取得升级命令、改名或删除设备。凭据明文只在签发时返回一次，可设绝对期限或不过期。
- 设备列表、任务摘要和事件按授权过滤，订阅、RPC、取消、通道、下载和代理也须检查设备权限。设备内不再按 RPC 方法细分授权，工作区不隔离操作系统权限。撤销不会结束共享 Shell 或撤回已执行的输入。

### 尝试次数限制

初始化与登录共用一组[额度](../guide/reference.md#限额)，绑定单独计数。每组同时限制全局和来源，成功和失败都计入，超限返回 429。默认按 TCP 对端计数。仅初始化与登录在对端匹配 `KITELINE_TRUSTED_PROXIES` 时改用代理覆盖的单个 `X-Real-IP`，缺失或无效返回 400。

### 设备认证

绑定码消费与设备创建必须在同一事务。无效、过期或已消费的码返回 403。已消费的绑定结果可查询到设备被删除。绑定码和操作凭据的签发共用写请求编号保护，只记编号，重复签发返回 `conflict`，不能用回查取出密钥。

agent 把设备身份和令牌保存在 `connection.json`，server 只存摘要。控制与数据连接都要带设备 Bearer 令牌，认证失败返回 401。绑定结果不明时见[重新绑定](../guide/devices.md#重新绑定)。

## HTTP 接口

[app.ts](../../packages/server/src/app.ts) 直接处理开发服务代理、安装资源、`GET /healthz`、`POST /api/agent/bind` 和静态文件。健康检查、绑定和资源获取免登录。安装资源与静态文件只接受 GET、HEAD。工作台 HTML 禁止嵌入，静态响应设 `nosniff`。代理保留上游策略。

其他 `/api/` 请求走 [api.ts](../../packages/server/src/api.ts)。先检查适用的 Origin，再匹配方法和路径。

1. `GET /api/bootstrap`、`POST /api/setup` 和 `POST /api/login` 免登录。其余依次检查登录、版本、设备范围和拥有者身份。未知路径或方法也先查登录和版本，通过后才返回 404。
2. `GET /api/session`、`POST /api/logout`、`GET /api/devices` 和 `GET /api/agent/upgrade-command` 供恢复访问，不查版本。升级命令仍限拥有者。
3. 路径中的设备 ID 和任务查询的设备筛选都要检查范围。消费通道须使用发起时的登录，对其他登录隐藏通道的存在。
4. 受认证的 JSON 请求读完正文后再核对同一登录，避免读取期间登录失效。正文限 `controlMessageBytes`，超限返回 413，接收超时断开，提前响应且正文未收完时关闭连接。

普通 API 响应设 `Cache-Control: no-store`。除成功读取文件外，正文为 JSON。RPC 与文件写入受理后以 HTTP 200 返回 `Reply`，准入错误返回 `{error}` 和[对应状态码](#错误码)。内部异常只在 server 记录详情，对外报告 500 和 `io_error`。响应已经开始时只能断开，不能追加 JSON。

## WebSocket 连接

| 路径                                | 发起方       | 准入                                    |
| ----------------------------------- | ------------ | --------------------------------------- |
| `/api/agent/control`                | agent        | 设备令牌、版本                          |
| `/api/agent/channels/:channelId`    | agent        | 设备令牌、通道与当前连接的归属          |
| `/api/events`                       | 浏览器       | Origin、登录、版本                      |
| `/api/channels/:channelId/terminal` | 浏览器或 CLI | Origin、登录、版本、通道归属与就绪状态  |
| `/proxy/…`、`/absproxy/…`           | 客户端       | [代理升级规则](http-access.md#请求转发) |

server 接收的单条消息限 `controlMessageBytes`。开发服务数据连接两端都限 `dataChunkBytes`，握手文本也受限。server 发往浏览器的完整设备列表允许超过控制消息上限。

### 控制连接

agent 首条消息必须是合法的 `hello`。超时或校验失败不得挤掉在线设备。校验通过才替换连接，先结算旧 RPC、取消旧通道、广播离线，再关闭旧连接。server 登记新快照与连接时间，发送含 `connectionId` 的 `welcome`，广播在线并下发汇总订阅。agent 收到 `welcome` 后发送[会话名单](#会话名单)和[任务摘要](scheduled-tasks.md#server-摘要)。

`metadata.snapshot` 和 `tasks.snapshot` 都是整份替换，同一连接内只接纳递增的 `revision`。server 校验已知事件并仅转发允许的字段。`rpc.result` 和 `request.progress` 先核对请求 ID 和连接归属，再校验其余字段，避免迟到回复影响新连接。已握手后忽略未知消息类型，已知消息校验失败则关闭连接。

### 浏览器事件

server 首先发送 `devices.changed`。浏览器用 `watch.set` 整份替换[监听目标](files.md#变化监听)，空表表示撤销订阅。应用层 `ping` 得到 `pong`。非法订阅或未知消息会关闭连接。断线期间的事件不补发，重连后按[网页读取规则](architecture.md#前端约定)恢复。

| 事件                                                                      | 接收者                           |
| ------------------------------------------------------------------------- | -------------------------------- |
| `devices.changed`                                                         | 各登录分别取得可见设备的完整列表 |
| `tasks.changed`、`sessions.changed`、主程序完成或出错的 `terminal.notice` | 有该设备权限的浏览器             |
| `workspace.changed`                                                       | 在该工作区订阅了目标的浏览器     |
| `request.progress`、文件读取的 `channel.failed`                           | 发起请求的登录                   |

### 会话名单

agent 在每次连接上逐行发送 `sessions.changed`，以 `sessions.ready` 收尾。server 收齐才替换整表。断线或未收齐时上次完整名单标为 `stale`，没有名单则省略 `sessions`。两种情况都不能当成空表清理分屏。

程序退出时登记可先标为 `ended`，清理完再撤下。删除登记用 `info: null`，有结束摘要时同时发 `ended`，淘汰时再发不带摘要的删除。对保留的结束结果，`sessions.snapshot` 和 `sessions.wait` 都成功返回 `reason: "ended"`。网页显示只收到带退出码的结束帧，终屏仍向设备[按需读取](terminal.md#远程观察)。程序报告、普通通知、到访和系统卡的归属见[程序报告与提醒](reminders.md)。

不限工作区的 `sessions.list` 能修复漏报。agent 在取数的同一轮事件循环把完整结果排入控制连接，server 按到达顺序替换名单。局部查询不替换整表。输入、输出时间按需读取，不推动名单更新，取不到与确认为空要区分。

网页从 `GET /api/devices?sessions=1` 取得初值，随后接收整表和单行事件。名单相关的网页 RPC 和回查响应另带 server 当前名单。网页按 server 实例（`epoch`）和每台设备的名单修订号（`revision`）接纳，修订号跨设备重连递增。迟到的操作结果不能覆盖新名单。HTTP 先发现 server 重启时要换掉旧事件连接。

### 心跳与背压

控制连接两端、事件连接的 server 端、终端数据连接上的 server、agent 和 CLI 都发送 [WebSocket 心跳](../../packages/shared/src/protocol/ws.ts)，超时断开。文件和代理数据通道不发心跳。升级后的 socket、agent 数据连接及其到开发服务的 TCP 连接使用 TCP keepalive。

控制和事件发送积压过多时关闭连接。recorder 为并发观察预留独立的回复预算。agent 逐份等 WebSocket 写完再送下一份 snapshot 或 wait 结果，避免同批画面挤断控制连接。

### 关闭码

运行中的 [agent](../../packages/agent/src/agent.ts) 只在控制连接握手返回 HTTP 401、被同设备新连接替换（4001）或设备被删除（4003）时停止重连。本机 IPC、终端和定时任务继续，`doctor` 显示原因。其他断开和 426 触发退避重连，收到 `welcome` 才复位退避。

浏览器不按关闭码决定重连。事件连接断开后先重读设备列表，收到有效 401 才回登录界面。事件连接上的 4003 表示该登录失效。

## RPC

工作台和远程 CLI 用 `POST /api/devices/:deviceId/rpc` 调用。[server](../../packages/server/src/connections.ts) 按 `rpcTraits.responseLoss` 识别写入，先查重再派发。新请求要求设备在线、编号未占用、完整控制消息不超过 `controlMessageBytes`。`sessions.wait` 和其他请求分别有 `pendingRequestsPerDevice` 个名额，多终端等待每个会话各占一个。满额返回 `busy`。

- **准入。** [agent](../../packages/agent/src/agent.ts) 在分派前检查停止与取消，再以 `unsupported` 拒绝未知方法。控制连接断开时撤销准入信号 `signal`，停止读取、排队和下一顶层项。批量文件操作中已获准的当前项和已开始的 Git 写入使用 `runningSignal`，可能继续完成，仍受显式取消、适用的操作期限和 agent 停止约束。
- **取消。** HTTP 提前关闭只取消读取。同一登录可用 `DELETE /api/devices/:deviceId/requests/:requestId` 显式取消。server 转发 `rpc.cancel`，结果以原操作回执为准。[终端发送、改尺寸和重绘](terminal.md#远程短命令)一旦获准开始就不能撤销。
- **期限。** `rpcTraits.deadline` 指定[设备上的总期限](../guide/reference.md#限额)，到期开始取消。`none` 不设 RPC 总期限。
- **进度。** 排队的 Git 写请求用 `waitingFor` 报告当前队首，[文件发布](files.md#发布锁)的 `busy` 只报告当时的占用。[批量文件请求](files.md#批量请求)断线时，server 在 `unknown` 回执中带回已收到的 `completedItems`，没有时网页保留本页收到的进度。项数不能代替逐项成败。

## 数据通道

每个通道独占一条数据 WebSocket，避免大块数据占用控制连接。[公开预约](../../packages/server/src/channels.ts)只允许以下用途，其他类型或用途在检查在线状态和配额前以 `unsupported` 拒绝。

| 类型              | `POST …/channels` 允许的用途   | 客户端加入方式         |
| ----------------- | ------------------------------ | ---------------------- |
| `terminal.attach` | 网页显示、CLI 接续             | WebSocket `…/terminal` |
| `file.read`       | `open`、`text`、`image`        | GET `…/content`        |
| `file.write`      | `save`、`upload`、`attachment` | PUT `…/content`        |

`download` 和 `http.proxy` 分别由下载和[代理请求](http-access.md#请求转发)内部创建。撰写附件按来源工作区上传，设备在发布锁内选定最终名称，网页用成功回执中的相对路径拼出绝对路径，不依赖终端继续存活。

### 建立

server 要求设备在线且完整的 `channel.open` 不超过 `controlMessageBytes`。从登记时起占用设备通道名额，绑定登录、设备和当前 `connectionId`，通过控制连接发送 `channel.open`。agent 带连接 ID 加入，准备完成发 `ready`，失败发 `error`。server 核验文件大小、相对路径及允许预览的内容类型，写入大小须与声明一致。

公开预约返回通道 ID 和元数据，须由同一登录加入。下载和代理以原请求作接收方。等待 agent 就绪、等待客户端加入各有一个 `interactionTimeout`。每端只可加入一次，配对成功后 server 发 `start`。

### 帧

文件和终端通道各方向按序发送。JSON 文本消息限 `controlMessageBytes`，二进制块限 `dataChunkBytes`。

- **读文件。** server 收满 `meta.size` 字节就结束 HTTP 响应，没有成功帧。agent 必须扣住最后一块，等读取与校验全部通过才发。空文件在启动传输后即可结束。数据连接自然关闭时先排空已收帧，字节不足才判失败。
- **写文件。** server 转发 PUT 正文，长度与声明一致才发 `end`。agent 开始保存前可发 `error`，保证目标未变。server 即使已经发出 `end`，收到有效的 `error` 仍判 `failed`。开始保存后只发带 `Reply` 的 `result`，校验和版本计算先于替换目标。
- **终端。** 网页等 recorder 恢复完成才可输入。本机 TTY 用普通 tmux 客户端，二进制帧传原始字节，不使用网页恢复帧或粘贴归一化。帧定义见 [ipc.ts](../../packages/shared/src/protocol/ipc.ts)，时序见[附着与恢复](terminal.md#附着与恢复)。
- **开发服务。** `start` 后只传二进制，文本帧视为错误。正常关闭码为 1000 或未提供关闭码，其他关闭码按失败处理。

### 流控与期限

- 文件按帧串行处理，待处理帧数和字节都有上限，HTTP 背压沿通道传递。超过 `fileIdleTimeout` 无进展即超时。
- 网页终端的二进制输出和有序 JSON 共用累计额度，处理后以 `consumed` 确认。待发输出超限时在原连接重取画面和历史。TTY 只确认已写入本机终端的累计字节，不能回退或超过发送量。它不因等待确认暂停 PTY 读取，未消费输出超限只结束该附着。两种模式的 socket 发送积压超限都会断开。recorder 跟不上时 tmux 还可对原 pane 施加背压。
- 代理按流传递背压。内部块大小不限制 HTTP 正文或完整 WebSocket 消息，时限见[连接寿命](http-access.md#连接寿命)。

### 结束与取消

原 HTTP 请求或终端连接提前关闭会取消通道，正文已收齐的 PUT 继续等回执。控制连接断开或被替换只关闭所属通道，登录结束只取消该登录的通道。主动取消用 `DELETE /api/channels/:channelId`，server 转发 `channel.cancel`，agent 负责清理，包括迟到的连接和句柄。文件读取失败向发起登录发送 `channel.failed`。正常文件和 HTTP 传输等下游响应完成才释放名额。

**写入有两个不同的分界。**

- [agent](../../packages/agent/src/files/channels.ts) 按序处理到 `end` 前断线，丢弃排队的正文，目标不变。进入保存后，普通控制连接或数据连接中断不阻止检查和发布。显式取消、超时、撤权、连接被替换和 agent 停止仍可能中止尚未发布的写入。
- [server](../../packages/server/src/file-transfer.ts) 无法得知 agent 处理到哪里。开始发送 `end` 之前失败记为 `failed`，此后没有有效回执记为 `unknown`。等待回执时丢失数据连接，不再通过控制连接补发取消。

## 本机 IPC

`kiteline-agent` 本机命令与 `kiteline here` 经 [local.ts](../../packages/agent/src/local.ts) 调用同一用户运行的 agent。Unix 用运行目录下的 `agent.sock`（0600），[Windows](platforms.md#windows) 用按用户 SID 和运行目录真实路径区分的私有命名管道。

HTTP/1.1 的 `POST /rpc?appVersion=…` 只分派同版请求。请求和客户端接收的回复限 `controlMessageBytes`。agent 用 `rpcTimeout` 限制本机操作，断连触发取消。客户端另留一段接收回复的时间。开放范围由 [handleLocal](../../packages/agent/src/agent.ts) 单独决定。`metadata.get` 返回的在线连接号用于核对 [here 的目标](terminal.md#远程交互附着)。

`doctor` 仅在连不上 agent 时做[离线检查](agent-lifecycle.md#check-与-doctor)，明确拒绝要报告错误。[绑定](agent-lifecycle.md#绑定与连接)不走运行中的 agent。

## recorder IPC

[agent](../../packages/agent/src/terminal/recorder.ts) 按需启动 recorder，通过 stdin 和 stdout 交换[逐行 JSON](../../packages/shared/src/protocol/stdio.ts)。每行限 `controlMessageBytes`，按附着分别计算积压。需要回执的请求按 ID 配对，独立结算。

- **停止顺序。** agent 发出停止请求后继续读到管道关闭。recorder 先完成已受理的 `end`，再排空输出和结束事件。它的[停机预算](../../packages/shared/src/protocol/ipc.ts)短于 agent 强制终止期限。交付失败写 stderr 并以非零状态退出。
- **回执。** 一般等待 `interactionTimeout`，超时记为 `unknown`。重绘不设这层期限，Windows 显式结束另有[等待规则](terminal.md#远程观察)。recorder 退出时，待决的 `activity`、`snapshot` 和 `wait` 为 `failed`，其他为 `unknown`，均报告 `recording_unavailable`。创建另按[启动证据](terminal.md#创建)查证。
- **观察。** snapshot 和 wait [有序取屏](terminal.md#有序取屏)，超限只影响这次读取。停止等待时先撤下还没发出的 `wait`，已发出的按原队列发送带请求 ID 的 `cancelWait`，免得多终端反复等待时积累监听和取屏。
- **输入。** 附着数据按会话和附着路由，一次粘贴只用一条消息。发送、改尺寸和重绘 RPC 不创建附着。recorder 只为队首请求发 `inputReady`，agent 以 `inputDecision` 允许或拒绝。尚未放行时可提前拒绝。
- **创建。** `create` 的 `failed` 或 `unknown` 回执带内部码 `recorder_startup_check_failed` 时，都表示[启动检查](terminal.md#启动检查)拒绝，不能排除程序已运行。agent 直接答复创建方时返回 `unknown`、`unsupported` 和会话 ID。只有不带此码的 `failed` 回执才表示控制客户端未启动。迟到的回执见[创建结果不确定时](terminal.md#创建结果不确定时)。
- **撤销创建。** `cancelCreate` 成功保证该创建不会再启动 tmux。得不到回复时 agent 停止整个 recorder。`end` 遇到同会话尚未启动的创建，先撤销并等它结算，避免释放 socket 后又启动程序。
