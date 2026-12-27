# 通信契约

本文是 server、agent、recorder、工作台和本机命令行之间接口的参考，供修改其中任何一方的人阅读。字段定义见 `packages/shared/src/protocol/` 中的类型，这里不重复字段表；各工具请求的业务含义见对应的 design 文档。

## 契约来源

- 通信双方使用[共用限额](../../packages/shared/src/protocol/limits.ts)。[server](../../packages/server/src/limits.ts) 和 [agent](../../packages/agent/src/limits.ts) 各有固定限额，设备可调项见 [agent 配置](../../packages/agent/src/config.ts)。
- `packages/shared/src/version.json`：产品版本号。

JSON 字段使用 camelCase。ID 是不透明字符串。数字时间戳表示 Unix 毫秒，例如终端的输入、输出、报告和结束时刻。字符串时间戳使用带时区的 ISO 8601 格式。server 和 agent 生成的时间字符串使用 UTC，Git 作者时间保留原时区偏移。文件路径的约定见[路径与列表](files.md#路径与列表)。

### 版本匹配

server、agent、工作台和远程 CLI 使用同一个产品版本 `appVersion`，版本必须完全相同。未采用新旧版本共存，因为每次协议变更都会增加需要长期维护的兼容分支。

- agent 连接控制 WebSocket 时带 `?appVersion=`。版本不同时，server 返回 HTTP 426 和 `version_mismatch`，`details` 为 `{component: "agent", clientVersion, serverVersion}`。agent 记录原因并按退避间隔继续重连。设备离线时 server 记下尝试连接的 agent 版本（`Device.release`），仅在版本变化时再次广播。一次失败的握手不影响已在线的设备。工作台据此提示[升级 agent](../guide/devices.md#升级-agent)。最近一次观察的版本不同时，发往该设备的 RPC 和数据通道返回 `version_mismatch`，不返回 `offline`。
- 工作台的每个 `/api/` 请求、事件连接和终端连接都带 `?appVersion=`。版本检查之后的接口在版本不同时返回 426（`component: "web"`）；登录和升级引导用到的接口不检查版本，见 [HTTP 接口](#http-接口)。
- 入口地址解析成功后的普通 `/api/` HTTP 响应（包括错误响应）带 `X-Kiteline-Version: <server 版本>`。工作台发现它与自身版本不同时，停止事件连接并显示版本提示。
- agent 的数据通道连接不检查版本，它属于已经通过检查的控制连接。

## 结果语义

不为写操作设置离线队列：重放需要处理顺序和过期，还可能在用户不知情时执行旧操作；失败或结果未确认直接报告给调用方。

RPC、文件写入和本机 IPC 返回 `Reply`，字段定义见 `packages/shared/src/protocol/index.ts`。调用方必须先按 `outcome` 区分以下结果，不能只根据是否收到错误判断有无副作用。

| `outcome`   | 含义                                      |
| ----------- | ----------------------------------------- |
| `succeeded` | 请求的目标已经完成，`result` 是成功结果   |
| `failed`    | 目标未完成，准备步骤可能已留下变化        |
| `partial`   | 一部分已经完成，`result` 带能够确认的部分 |
| `unknown`   | 结果未确认：请求可能已经执行，也可能没有  |

`tasks.run` 和 `runs.stop` 的 `succeeded` 表示 agent 已经接受启动或停止请求，命令本身的结果在运行记录中，见[执行与停止](scheduled-tasks.md#执行与停止)。允许截断的读取（如文件搜索）可返回 `succeeded` 和 `truncated: true`。需要完整内容的读取超限时会失败。

以下情况产生结果未确认：

- 控制连接在 RPC 返回前断开或被替换：server 返回 `unknown` 和 `offline`。
- 包含 agent 成功结果的完整 `rpc.result` JSON 信封超过 `controlMessageBytes`：agent 返回 `unknown` 和 `limit_exceeded`，不返回结果正文；`sessions.list`、`sessions.snapshot` 和 `sessions.wait` 是例外，超限时返回 `failed` 和 `limit_exceeded`。包含非成功结果的完整信封超限时，agent 保留该结果的 `outcome`，同样返回 `limit_exceeded`。
- 文件写入在 server 开始发送 `end` 后通道失败，且未收到有效的 `result` 或 `error` 帧。开始发送 `end` 之前失败为 `failed`。见[数据通道](#数据通道)。
- recorder 请求超时，或 recorder 退出时仍在等待操作结果。退出时未完成的 `activity`、`snapshot` 和 `wait` 以 `failed` 结束。创建请求由 agent 按[启动事实](terminal.md#创建)查证后答复。
- [启动检查](terminal.md#启动检查)拒绝创建时，程序可能已经执行。`sessions.create` 的 `unknown`、`unsupported` 和 `result.sessionId` 三者同时出现，专指 agent 收到这类拒绝并直接答复创建方。
- agent 或 recorder 发出的终止命令超时或被信号中断时，tmux 仍可能执行排队中的命令。如果无法确认终止结果，报告 `unknown`，并保留超时或信号诊断。
- HTTP RPC 没有收到可解析的响应（网络中断、反向代理返回非 JSON 错误页）时，`rpcTraits.responseLoss` 为 `unknown` 的方法记为 `io_error` 和 `unknown`。其他非 GET、非 HEAD 请求也按此处理；打开数据通道的 POST 仅预约通道，不按此处理。本机命令行提交请求后，连接一旦建立，丢失写入回执就按结果未确认处理。设备可能在客户端触发 `finish` 前已收到请求并断开。没有连上时仍按失败处理。命令行错误分类见[命令行结果、退出码与核查](../guide/reference.md#命令行结果退出码与核查)。
- 文件写入收到 2xx 但回执不完整时，记为 `io_error` 和 `unknown`；HTTP RPC 收到的回复信封不完整时，`rpcTraits.responseLoss` 为 `unknown` 的方法记为 `io_error` 和 `unknown`，其他方法记为 `io_error` 和 `failed`。判定见 [`client.ts`](../../packages/shared/src/protocol/client.ts)。

**不自动重放。** server、agent、工作台和命令行都不会自动重发写请求：结果为 `failed` 或 `unknown` 时不重发，连接恢复后也不补发。结果未确认时，先重新读取实际状态，再由拥有者决定是否重试。客户端用失败来源决定读取是否可以重试，写入是否已确认仍由 `outcome` 表达；判定见 [`client.ts`](../../packages/shared/src/protocol/client.ts)。

工作台在写 RPC 或提交设备改名之前生成 `id`。设备改名的 PATCH 由 server 直接处理，使用 `devices.rename` 回查。完整文件的 PUT 以一次性 `channelId` 为编号。server 的[回执表](../../packages/server/src/write-receipts.ts)以登录、设备、方法和编号认领同一笔写入，重发只等原操作或取原回执，不收第二份正文。原页面在传输中断后通过 `GET /api/devices/:deviceId/requests/:id?method=…` 回查，文件用 `file.write`。查询和写入均检查当前登录、设备权限和版本，不匹配的编号不会交付原结果。登录结束或设备删除时丢弃相关回执。没有原件就返回 `unknown`。编号的保护期见[共用限额](../../packages/shared/src/protocol/limits.ts)，回执容量见 [server 限额](../../packages/server/src/limits.ts)。容量不足时可先淘汰回执正文，保留编号。

这项保护只在同一 server 进程内有效。代理和客户端不能主动重试写请求。终端实时字节流不分配请求号，远程 CLI 不自动回查。

### 错误码

本地产生的 `error.code` 只使用下列值，由 `packages/shared/src/protocol/validation.ts` 的 `errorCodes` 约束；对端报告的未知值原样透传，按表外错误映射状态码。`error.message` 是英文诊断，可以为空字符串；工作台按 `code` 显示本地化说明。“状态码”列只适用于管理接口（`/api/`）的 HTTP 错误响应（`errorStatus`，`packages/server/src/http.ts`）。HTTP 200 返回的 `Reply` 中也可以有错误，调用方按 `outcome` 判断结果。开发服务代理使用另一张表（例如 `unsupported` 为 501，表外的错误为 502），见[错误响应](http-access.md#错误响应)。

| `code`                  | 含义                                                 | 状态码 |
| ----------------------- | ---------------------------------------------------- | ------ |
| `invalid_argument`      | 请求格式或参数无效                                   | 400    |
| `unsupported`           | 不支持的方法、通道种类或操作                         | 400    |
| `unauthenticated`       | 未登录、登录已过期或设备凭据无效                     | 401    |
| `forbidden`             | Origin 不匹配、绑定码或初始化 token 无效、通道已失效 | 403    |
| `permission_denied`     | 设备上的权限不足                                     | 403    |
| `not_found`             | 目标不存在                                           | 404    |
| `conflict`              | 目标已存在或状态已变化                               | 409    |
| `source_changed`        | 选中的源或目录已经变化                               | 500    |
| `directory_not_empty`   | 待删除的目录仍有内容                                 | 500    |
| `cross_device`          | 无法跨文件系统直接改名移动                           | 500    |
| `index_locked`          | 保存时检测到 Git 索引锁                              | 500    |
| `limit_exceeded`        | 超过大小或数量限额                                   | 413    |
| `version_mismatch`      | 版本不一致                                           | 426    |
| `busy`                  | 达到并发上限、目标正忙或尝试次数过多                 | 429    |
| `offline`               | 设备不在线或连接中断                                 | 503    |
| `timeout`               | 超过期限                                             | 504    |
| `cancelled`             | 已取消                                               | 500    |
| `io_error`              | 读写失败或 server 内部错误                           | 500    |
| `command_failed`        | tmux 命令执行失败                                    | 500    |
| `recording_unavailable` | 终端记录不可用，终端程序可能仍在运行                 | 500    |

## 请求入口与认证

### 请求入口

server 为每个 HTTP 请求和 WebSocket 升级确定一个入口 origin（`requestOrigin`）：

- **协议**：默认为 `http`。只有 `KITELINE_TRUST_PROXY_PROTO=1` 时才读取 `X-Forwarded-Proto`：值必须恰好是 `http` 或 `https`，缺失时为 `http`，其他值（包括 `https, http` 这样的多个值）返回 400 `invalid_argument`。开启后 server 信任任何能直接访问它的客户端发送的这个头，所以 HTTP 端口只能对反向代理和可信客户端开放。
- **主机**：取 `Host` 头。请求必须只有一个 `Host` 头，值中不能有空白和 `/ @ ? # , \`，否则返回 400。非默认端口保留在 origin 中。server 不读取 `Forwarded`、`X-Forwarded-Host` 或客户端 IP。

入口 origin 用于 Origin 检查、选择 Cookie 名称，以及生成接入命令、升级命令和脚本中的地址。一个 server 可以同时通过多个入口访问，每个请求按自己的入口 origin 处理。工作台使用绝对路径（`/api/`、`/proxy/` 等），只能部署在 origin 的根路径。

**Origin 检查**：请求的 `Origin` 头必须与入口 origin 完全相同，否则返回 403 `forbidden`（`Origin mismatch`）。适用于除 `POST /api/agent/bind` 以外所有非 GET、非 HEAD 的 `/api/` 请求，事件和终端 WebSocket 的升级，以及开发服务代理的非 GET、非 HEAD 请求和升级。server 不发送 CORS 响应头。反向代理的配置要求见 [HTTPS 与反向代理](../guide/server.md#https-与反向代理)。

### 登录与 Cookie

- `POST /api/setup` 用初始化 token 创建唯一的拥有者并登录；token 无效或过期返回 403，已经初始化返回 409。初始化 token 只以摘要和到期时间保存，有效期为 `setupTokenLifetime`。
- `POST /api/login` 校验拥有者密码，密码错误返回 401。
- 登录成功后，server 生成 32 字节随机令牌，数据库只保存它的 SHA-256 摘要和绝对到期时间（`loginLifetime`），使用期间不延长。
- Cookie 名称按入口协议选择：HTTPS 入口用 `kiteline_session` 并加 `Secure`，HTTP 入口用 `kiteline_session_http`。两者都是 `HttpOnly; SameSite=Strict; Path=/`，不设 `Domain`（只属于当前主机），带 `Expires`。不同主机各自登录；同一主机的 HTTP 和 HTTPS 入口使用不同的 Cookie；Cookie 不区分端口，同一主机、同一协议的不同端口共享登录。
- server 每秒清理一次到期的登录会话，效果与退出登录相同。

**退出登录**（`POST /api/logout`）只删除当前登录会话：server 以关闭码 4003 关闭该登录的事件连接，取消它的全部数据通道，对它进行中的 RPC 发送 `rpc.cancel`，并用 `Max-Age=0` 清除 Cookie。其他登录不受影响。重置密码会删除全部登录会话，见[重置初始化 token 与密码](../guide/server.md#重置初始化-token-与密码)。

### 设备操作凭据

Web owner 在 `POST /api/credentials` 提交 `{id, name, deviceIds, expiresAt}`，至少选择一台已登记设备；`expiresAt` 为将来的绝对时间，显式 `null` 表示无到期。回复 `{token, credential}`，只有这一次返回原文。`GET /api/credentials` 列出摘要信息，`DELETE /api/credentials/:id` 定向撤销。三者均要求 owner 登录和版本匹配，写请求还要求 Origin。

凭据与登录共用 `sessions` 表、32 字节随机值和 SHA-256 摘要；`deviceIds=null` 表示 owner 登录，数组表示操作凭据。CLI 发送 `Authorization: Bearer <token>`，仍遵守 Origin 和版本检查；版本错误的 component 为 `cli`。有效 owner Cookie 优先，以保留开发服务自己的 Authorization 认证；没有 owner Cookie 时才检查操作 Bearer。操作 token 不能用作 Cookie 或 agent 凭据。

操作凭据仅能访问选定设备：HTTP 清单、task 摘要、事件初始/后续广播过滤设备，watch 订阅、设备 RPC/取消、文件/终端通道、下载和开发服务代理校验设备范围。通道消费仍绑定同一登录。设备内 RPC 不增加方法级 ACL；工作区不是 OS 沙箱。设备改名/删除、绑定码、升级命令与凭据管理只开放给 owner。开发服务代理移除用于 Kiteline 认证的 Bearer，不向项目服务泄露该 token。

`GET /api/session` 对操作 token 返回 `{kind:"cli", id, name, deviceIds, expiresAt}`。凭据自行 `POST /api/logout`、被 owner 撤销或到期时，按[退出登录](#登录与-cookie)的规则只取消该凭据的请求和通道，不结束共享 Shell，已执行的输入不会回滚。无到期凭据持续有效，直到撤销或重置密码；凭据不续期。

### 尝试次数限制

`/api/setup` 和 `/api/login` 共用一个限制器，`/api/agent/bind` 使用另一个。每个限制器分别统计全局和每个来源的尝试次数，成功和失败都计数，超过后返回 429 `busy`。默认来源是 TCP 连接的对端地址。初始化和登录在直接对端匹配 `KITELINE_TRUSTED_PROXIES` 时，改用代理覆盖的单个 `X-Real-IP`；该头缺失或无效时返回 400。设备绑定始终按 TCP 对端计数，全局额度仍分别检查。数值见[限额](../guide/reference.md#限额)。

### 设备认证

- `POST /api/agent/bind` 接收 `{code, name}`，返回 `{deviceId, deviceToken}`。绑定码的消费和设备的创建在同一个事务中完成；绑定码无效、过期或已经使用时返回 403。这个接口不需要登录，也不检查 Origin。
- `deviceToken` 是 32 字节随机值，server 只保存摘要，agent 把它保存在 `connection.json`。
- agent 的所有连接都发送 `Authorization: Bearer <deviceToken>`。令牌无效时返回 401，agent 随后停止重连。
- `POST /api/bindings` 提交 `{id}` 生成绑定码，有效期为 `bindingLifetime`。`GET /api/bindings/:bindingId` 返回 `pending`、`consumed` 或 `expired`，`consumed` 时带 `deviceId`；已消费的记录随设备一起删除。绑定结果不明时的处理见[重新绑定](../guide/devices.md#重新绑定)。

绑定码与操作凭据签发共用写请求的编号保护。重复签发返回 `conflict`，回执表只记编号，不保存或回传密钥。

## HTTP 接口

`packages/server/src/app.ts` 先按路径分流：`/proxy/`、`/absproxy/` 进入开发服务代理；安装资源、`GET /healthz`（返回 `{status, version}`）和 `POST /api/agent/bind` 由它直接处理；其余 `/api/` 交给 `packages/server/src/api.ts`；其他路径是工作台静态文件。`api.ts` 的 `matchApi` 按方法和路径为每条路由声明 `identity`（`public`、`password`、`login`、`owner`）、`version`（`required`、`recovery`）和 `body`（`json`、`none`），路径带设备 ID 的路由还声明 `rawDeviceId`。各路由的检查以这些声明为准，所有路由共同遵守以下规则：

- **免登录**：`GET /api/bootstrap`，`POST /api/setup` 与 `POST /api/login`（按[尝试次数限制](#尝试次数限制)计数），以及 `api.ts` 之外的 `/healthz`、`POST /api/agent/bind`、安装资源和静态文件。
- **准入顺序**：`api.ts` 对非 GET、非 HEAD 请求先做 Origin 检查，再匹配路由；需要登录的路由先检查登录，再做版本、设备范围和 owner 检查。“登录”指有效的 owner Cookie 或设备操作 Bearer token，“owner”仅指有效的 owner Cookie。JSON 请求体读完后，server 再次确认仍是同一登录，否则返回 401。
- **版本**：`GET /api/session`、`POST /api/logout`、`GET /api/devices`、`GET /api/agent/upgrade-command` 声明为 `recovery`，不检查版本，供登录和升级引导使用。其余需要登录的路由要求 `appVersion` 查询参数与 server 相同。
- **设备范围**：路径带 `:deviceId` 的路由统一检查凭据是否包含该设备。`/api/channels/:channelId` 下的路由只接受发起通道的同一登录，其他登录的通道按不存在处理。只开放给 owner 的操作见[设备操作凭据](#设备操作凭据)。
- 安装资源为脚本 `/connect.sh`、`/connect.ps1`、`/upgrade.sh`、`/upgrade.ps1`（按本次入口和当前版本生成）和 `/install.sh`、`/install.ps1`，以及 `/downloads/agent/<版本>/<文件名>` 下的 agent 发布包和 `.sha256`。安装资源和静态文件接受 GET 和 HEAD，其他方法返回 405 和 `Allow: GET, HEAD`。
- `/api/tasks` 可用 `deviceId` 查询参数筛选，该设备同样受设备范围检查；下载用 `workspaceId` 和 `path` 查询参数指定文件。
- 开发服务代理要求登录，非 GET、非 HEAD 请求和升级还要通过 Origin 检查，不检查版本。路径格式为 `/proxy/:deviceId/:port/…` 和 `/absproxy/:deviceId/:port/…`，见[开发服务访问](http-access.md)。
- 未匹配的 `/api/` 方法或路径按需要登录和版本处理：未登录时返回 401，通过检查后才返回 404。

**响应**：普通 `/api/` HTTP 响应带 `Cache-Control: no-store`，除成功的文件读取外都返回 JSON，错误响应为 `{error: {code, message, details?}}`，状态码见[错误码](#错误码)。`POST …/rpc` 和 `PUT …/content` 在请求到达 agent 后总是以 HTTP 200 返回 `Reply`，非 2xx 响应表示 server 在转发前拒绝了请求。响应已经开始发送后出错时，server 断开连接，不追加 JSON。非预期的内部异常返回 500 和 `io_error`（`Internal server error`），详细信息只写入 server 日志。

**请求体**：JSON 请求体不能超过 `controlMessageBytes`，否则返回 413；从开始读取起 30 秒内必须接收完毕，超时后 server 断开连接。server 在请求体读完之前结束响应时，带上 `Connection: close`。

**静态文件**：所有成功静态响应带 `X-Content-Type-Options: nosniff`。工作台 HTML 与 SPA fallback 带 `Content-Security-Policy: frame-ancestors 'none'`，禁止同源及跨源嵌入；开发代理保留上游策略。

## WebSocket 连接

事件连接的拥有者统一发布连接状态、设备快照与入站帧，终端直接读取同一快照并请求探测；每个终端的自动重连资格由各自的恢复对象判断。工作台的事件连接与终端数据连接分别恢复。事件连接显式关闭不影响仍然打开的终端；事件探测判死才关闭本页全部终端数据连接。任意事件入站帧证明连接仍活着，终端就绪后再收到 `pong` 时恢复自动重连资格。事件连接断开或设备转为离线时也重新授予资格，避免上一次尝试用掉下一次断线后的机会。回到工作区打开保留的终端会获得一次重试机会，录制由不可用转为可用也允许再试一次。事件断开期间，设备快照保留，展示状态为“无法确认”（已知 agent 版本不匹配优先），操作仍按原设备数据判断。网页与 server 版本不兼容也算断开；首次连接尝试出结果前不算断开。设备显示规则由 `packages/web/src/devices/device-display-state.ts` 的纯函数统一给出。

网页常驻服务器数据读取的取消、晚到结果、恢复补读和读取错误统一归[读取控制器](../../packages/web/src/lib/read-controller.ts)。每个读取是一个完整异步函数；功能持有数据、实际输入、选择、分页和写入结果，React 组件通过同一个 hook 登记读取，其他所有者直接使用同一个登记接口。订阅快照中的 `valid` 是唯一的结果有效性，渲染不读取快照之外的许可状态。渐进结果由当前读取同步交付，整轮成功才清除旧错误；局部失败后继续取得的结果不清除本轮错误。

读取的业务前提失效会撤销结果有效性；仅隐藏视图时保留已接纳结果和未完成需求。仓库发现因此在文件树隐藏重开时保留确认，不重新扫描。前台生命周期只安排新增需求，不吞掉恢复时已经等待的补读。

连接中断后的恢复先同步取消旧读取并撤销其结果有效性，再补读当前启用、可见的读取。事件连接拥有者区分首次成功连通和重连；首次连通时，依靠事件保持新鲜的读取补读，以覆盖 HTTP 初值取得至事件订阅建立之间的变化；完整独立读取可以沿用初值。HTTP 初值不等待事件连接建立。Git 内容读取必须先有当前有效的对应仓库确认，由当前工作区 Git 状态对象启闭。程序记录从[当前会话名单](#会话名单)按需读取。一次同输入的读取失败不撤销已接纳的结果；完整发现结果确认仓库不再存在时，Git 状态对象撤销该仓库的确认。

常驻读取收到 `offline` 或 `version_mismatch` 不提示；网络错误及非 JSON 的 502–504 等事件连接健康确认后才显示，实际断连时不先闪错误。其他 server 错误照常显示。一次性用户核查和通道建立不进入常驻读取控制器，共用连接恢复时中止的普通请求逻辑，失败照常交给原来的错误位置。写操作的前置检查和完成确认跟随原操作，不因恢复取消或重放。代码和语言资源的加载重试独立于服务器数据读取。

未完成的分页目标供恢复继续，已显示页与访问记录只随有效结果同步提交；成功后从已显示页推导位置。目录游标的归还责任见[分页与游标](files.md#分页与游标)。

写操作开始时取消同资源的在途常驻请求，保留此前已接纳结果的有效性；写完给当时仍启用的读取补读一次，不阻止写期间新发起的请求。文件资源按设备覆盖列表、正文和磁盘观察等受影响读取。

终端会在传输断开、`offline` 或 `recording_unavailable` 时自动重连。自动重连需要该终端正在显示、设备在线，并且出错后收到过事件帧；事件连接中途断开会作废此前收到过帧的事实，必须在重新连上后再收到帧。触发一次自动重连后，须重新取得上述资格或由用户重试。终端恢复使用新显示，完成后才替换保留的旧屏。

| 路径                                | 发起方       | 检查               |
| ----------------------------------- | ------------ | ------------------ |
| `/api/agent/control`                | agent        | Bearer，然后版本   |
| `/api/agent/channels/:channelId`    | agent        | Bearer、通道归属   |
| `/api/events`                       | 浏览器       | Origin、登录、版本 |
| `/api/channels/:channelId/terminal` | 浏览器或 CLI | Origin、登录、版本 |
| `/proxy/…`、`/absproxy/…`           | 浏览器       | 与 HTTP 请求相同   |

- server 在控制连接、事件连接以及文件和终端数据连接上接收的单条消息不超过 `controlMessageBytes`；`http.proxy` 的 agent 与 server 数据连接两端接收的单条消息不超过 `dataChunkBytes`，包括 `ready`、`error`、`start` 握手文本。
- server 向浏览器发送的 `devices.changed` 是当前登录可见的完整设备列表，可超过 `controlMessageBytes`。
- `/api/agent/channels/:channelId` 带 `?connectionId=`：通道必须属于该设备的当前控制连接且尚未有 agent 加入，否则返回 403。
- `/api/channels/:channelId/terminal` 要求通道是该登录的 `terminal.attach`、agent 已经就绪、尚未有浏览器加入；通道不存在返回 404，不能加入返回 409。
- 其他路径的升级返回 404。上述 API 升级未通过准入检查时，server 返回对应的 HTTP 状态码和 JSON `{error}`，并关闭连接。代理的错误响应见[开发服务访问](http-access.md#错误响应)。
- 浏览器按页面协议选择 `ws` 或 `wss`，agent 按保存的 server 地址选择。

### 控制连接

1. agent 带 Bearer 和 `appVersion` 连接 `/api/agent/control`，握手期限为 `interactionTimeout`。
2. 连接打开后，agent 发送 `hello`。
3. server 在 30 秒内没有收到 hello 时，以 1008 `hello_timeout` 关闭连接；hello 不合法时以 1008 `invalid_control_message` 关闭，同一设备已有的连接不受影响。hello 全部校验通过后，如同一设备已有连接，server 先将旧连接的 RPC 返回为 `unknown`/`offline`、取消旧通道并广播设备离线，再以 4001 `connection_replaced` 关闭旧连接。随后登记新连接、保存快照和 `lastSeenAt`，发送 `welcome`、广播设备在线，再发送 `watch.set`。RPC 和数据通道都关联新的 `connectionId`。
4. agent 收到 welcome 后发送[会话名单](#会话名单)和 `tasks.snapshot`。

控制消息的类型和字段见 `packages/shared/src/protocol/index.ts` 的 `AgentControlMessage` 与 `ServerControlMessage`。

- `metadata.snapshot` 是完整快照，server 只接受同一连接中 `revision` 更大的快照。`tasks.snapshot` 同样按连接内递增的 `revision` 接受，每条连接的第一份直接替换；server 只保留白名单字段，见 [server 摘要](scheduled-tasks.md#server-摘要)。
- `watch.set` 汇总所有浏览器在该设备上订阅的路径和仓库，详见[变化监听](files.md#变化监听)。
- server 校验已知事件的字段，只转发白名单中的字段。[浏览器事件](#浏览器事件)列出各事件的接收者。`workspace.changed` 只指定工作区，统一触发该工作区的文件和 Git 刷新。`rpc.result` 和 `request.progress` 先校验请求 ID，仅当请求属于当前控制连接时才校验并消费其余字段。需要校验的字段不合法时，server 以 1008 `invalid_control_message` 关闭连接。hello 完成后不认识的类型被忽略，hello 之前的其他消息则关闭连接。
- agent 收到不合法的消息时同样以 1008 `invalid_control_message` 关闭连接。

### 浏览器事件

连接建立后，server 立即发送包含[会话名单](#会话名单)的 `devices.changed`。浏览器用 `watch.set` 替换本页的[监听列表](files.md#变化监听)，传空列表即可取消全部监听。浏览器还可发送 `ping`，server 回 `pong`。消息定义见 `BrowserControlMessage`。监听目标无效、数量超限或收到其他消息时，server 以 1008 `invalid_event_message` 关闭连接。

| 事件                                            | 接收者                     |
| ----------------------------------------------- | -------------------------- |
| `devices.changed`（当前登录可见的完整设备列表） | 所有浏览器                 |
| `tasks.changed`、`sessions.changed`             | 有该设备权限的浏览器       |
| `terminal.notice`（主程序完成或出错）           | 有该设备权限的浏览器       |
| `workspace.changed`                             | 订阅该工作区内目标的浏览器 |
| `request.progress`                              | 发起请求的登录             |
| `channel.failed`                                | 发起文件读取的登录         |

重连以当前名单为准，断线期间的事件不补发。

### 在线终端报告

程序通过 OSC 7501 更新[当前记录](#程序当前记录)。等待只随名单里的程序报告变化。recorder 用 `terminal.notice` 通路传递两种消息。OSC 9 和 `OSC 777;notify;title;body` 是普通通知，不带 `state`。主程序新报告完成或出错时，另发带 `done` 或 `error` 的实时事件，只供已连接的浏览器弹卡，不保留或补发。两种消息都独立于终端显示和工作区 watch。

recorder 给每次新出现的报告分配独立身份和设备收到时的 Unix 毫秒时间。一次输出可能包含多条报告，不能用屏幕位置、时刻或文案作为身份。主程序事件复用程序报告的身份和时间。恢复 capture 不产生新报告。发出通知前去除 Unicode 方向控制字符，按[通知限额](../../packages/shared/src/protocol/terminal-notice.ts)保留完整 UTF-8 前缀。agent 从会话记录补工作区和会话名称，server 按已认证的连接补设备 ID，按设备权限分发。不能用程序提供的 app、id 或路径作为来源。通知超限时丢弃并记录原因，不中断终端记录。

server 在内存中按设备、工作区和会话保留最新一条待处理的普通通知。通知可能先于首份名单到达，也可能在会话结束或设备断线后仍待处理。设备淘汰终端或结束结果、删除设备和 server 重启都会移除相应通知。

网页用 `POST /api/devices/:deviceId/notices/activate` 提交 `{workspaceId, sessionId, noticeId}`，发送规则见[工作区程序状态](interaction.md#工作区程序状态)。server 只清除身份仍匹配的普通通知并更新名单。不匹配时也返回 `{}`。

**系统通知卡。** 每个终端至多一张。网页从已接纳的名单选取当前未到访的等待，优先于主程序的实时事件和待处理普通通知。网页比较前后两份名单的报告身份，被等待盖住的普通通知也参与比较，避免解除等待时重新弹出。旧提问重新成为当前问题时，只有它的到访身份还在才能抑制再次提醒。

网页取到名单后，把整组目标身份和新增卡片一起交给 worker。断线时别的页面可能换过系统卡，重连后即使本页的报告身份没变，也会重新核对当前等待。worker 收回已不在目标中的等待和普通通知卡，没有可见工作台时才补上缺少的卡片。主程序实时事件的卡片可以保留到被替换或关闭。系统通知开关的保存位置见[状态归属](architecture.md#状态归属)。实际开启值还取决于实时权限。页面与 worker 可能在更新期间交错，启用时在原 scope 更新脚本，等新 worker 激活后再同步。

主动退出登录成功后清本页显示，并请求关闭本浏览器的全部系统通知卡。登录失效只清本页显示。两者都保留 server 上的待处理通知。

### 会话名单

agent 每次连接逐行发送 `sessions.changed`，以 `sessions.ready` 收尾。会话登记带名称、登记状态、记录可用性与[程序状态](#程序当前记录)。agent 确认程序退出就发送 `state: "ended"`、`webStatus: "unavailable"` 的登记，撤下活动程序报告和提醒。此时可能仍在等 tmux 清理。

登记删除时 `info` 为 `null`，有保留结果的同时给出 `ended`。结束摘要与登记分列，淘汰时按原工作区和会话 ID 发送不带 `ended` 的删除。结束摘要中的 `status` 是退出前按[共用规则](#程序当前记录)选出的程序报告，`lastNotice` 是设备保留的普通通知。两者都可在 server 重启后查看，不会恢复提醒。终屏仍按需向设备读取。

server 只在收齐后替换上次完整名单。离线或收齐前，最后的名单标记 `stale`，没有已知名单时省略 `sessions`。两种情况都不能当作空表清理分屏。

网页首次读取 `GET /api/devices?sessions=1`，随后用 `devices.changed` 中的整表和 `sessions.changed` 的单行更新。手工核查用不限工作区的 `sessions.list`。agent 在取数的同一轮事件循环把结果排入控制连接，server 严格按到达顺序以完整结果替换投影，补齐漏报和删除。限定工作区的查询不能替换整表。

限定工作区的查询和本机 CLI 的 `sessions.list` 并行读取最近输入、输出时间，共用一次等待期限。某个终端取不到时只给该行标 `activityUnavailable`，以区分正常读到的空记录。底层只读请求沿用录制连接本身的期限和回复顺序，迟到的读数不更新名单。网页展开用 `sessions.activity` 单独读取。时间不触发名单更新。

查询名单以及创建、改名、结束会话的网页响应附带 server 当前名单，回查写入时也取当时的名单，避免只靠事件连接等候变化。业务结果只用于这次操作。网页按 server 实例和每台设备跨重连递增的版本接纳名单，迟到的回执不能把旧名称或已删除的会话写回去。两个通道中 HTTP 先遇到重启后的 server 时，网页关闭旧事件流并重连。

网页和 here 用 `POST /api/devices/:deviceId/sessions/view` 提交 `{workspaceId, sessionId, reportIds, viewed}`。身份取自[操作时确认的提醒](interaction.md#工作区程序状态)，程序报告和普通通知各至多一个。系统通知卡只带自己的 ID。server 逐项核对身份，只对仍匹配的提醒记录 `visited`（主动到访）。`seen`（前台聚焦）只对完成和普通通知生效，不能覆盖到访。等待和出错必须到访才算看过。到访不清除通知，清除通知不抹去程序报告的访问记录。设备断线保留这些标记，活动登记移除或 server 重启后失效。

server 按等待、出错、未到访的完成、未到访的普通通知依次确定网页名单里的 `reminder`。只有当前各项都看过才有 `viewed`，都到过才为 `visited`。普通通知可以在等待期间到达，所以网页判断等待卡时用 `programVisited` 单独核对这次程序报告是否已到访。通知、阅读和处理引起的名单变化也通过带版本的 `sessions.changed` 发布，设备离线期间的更新保留 `stale`。

### 程序当前记录

`sessions.list` 的 `Session.programStatus` 包含按各类别最近一次出现从新到旧排列的去重 `states` 和记录总数 `records`，保留同终端同时存在的状态，不解释为 agent 数量。摘要变化会触发 `sessions.changed`；同类别记录之间的次序、正文或进度变化可能不改变摘要，不保证广播。缺少摘要或空记录表示没有可用报告，不能推断 idle、unsupported 或任务完成。`sessions.snapshot` 的完整结果及 `sessions.wait` 的完整 screen 带按状态出现顺序从早到晚排列的 `programStatus` 记录数组。出现的判定、记录字段和生命周期见[程序报告状态](terminal.md#程序报告与提醒)。

设备只选一条程序报告 `status`，网页与两种命令行共用它的正文、来源、`reportId` 和 `receivedAt`。优先取最近出现的等待。没有等待时，在主程序的运行、完成和所有程序的出错中取最近出现的一条。都没有时，先取最近出现的子任务运行，再取最近出现的子任务完成。网页名单和远程 `sessions.list` 的登记另带待处理普通通知 `pendingNotice`。本机命令无须连接 server。工作台用 `sessions.snapshot` 按需读取全部当前记录，见[工作区程序状态](interaction.md#工作区程序状态)。

recorder 通过 IPC `program.status` 发送摘要和选中报告，同一终端未送出的旧摘要被新摘要替代。recorder 故障保留已观察摘要并将 recording 标为 unavailable。当前记录不持久化。完整 JSON 仍受 `controlMessageBytes` 限制；超限读取明确返回 `failed/limit_exceeded`，不裁剪 records，之后缩小记录仍可读取。

`sessions.snapshot` 与 `sessions.wait` 对保留的结束结果返回同一 `reason: "ended"` 形状，包含退出码及结束操作所见状态的 `explicit`，快照与投影诊断均可选；不是 RPC 失败。有效观察参数仍须校验，`attrs` 按请求投影，晚到的 `tail` 不增加历史。recorder 到 agent 的完整结束事件只走一次可靠 IPC，不发往网页显示；显示继续使用带退出码的小 ended 帧。结束结果的所有权、裁行和清理期间读取见[远程观察](terminal.md#远程观察)。

### 心跳与背压

- 控制连接两端、事件连接的 server 端以及终端数据连接上的 server、agent 和 CLI 都按 `heartbeatInterval` 发送 WebSocket ping，超过 `heartbeatTimeout` 没有收到 pong 时强制断开。文件和开发服务的数据连接不发送 ping。
- 升级后的 socket 和 agent 的数据连接启用 TCP keepalive，间隔由 `tcpKeepAliveDelayMs` 决定。
- server 的控制和事件消息、agent 的控制消息发送前检查当时已有的发送积压；超过 `controlMessageBytes * 2` 时，发送方以 1013 `control_backpressure` 关闭连接。 录制器为两组并发观察预留独立的 IPC 回复预算，agent 按 WebSocket 写完的回调逐份传送 snapshot 和 wait 结果，避免同批大画面挤断控制连接。

### 关闭码

| 关闭码 | 原因                      | 发送方          | 对端行为                       |
| ------ | ------------------------- | --------------- | ------------------------------ |
| 1000   | 正常关闭                  | 任一方          | 控制和事件连接仍可重连         |
| 1008   | `hello_timeout`           | server          | agent 重连                     |
| 1008   | `invalid_control_message` | server 或 agent | agent 重连                     |
| 1008   | `invalid_event_message`   | server          | 工作台重连                     |
| 1013   | `control_backpressure`    | server 或 agent | 重连                           |
| 4001   | `connection_replaced`     | server          | agent 停止重连                 |
| 4003   | `session_expired`         | server          | 工作台重读设备列表，401 时登录 |
| 4003   | `device_deleted`          | server          | agent 停止重连                 |

`session_expired` 用于事件连接，`device_deleted` 用于控制连接。agent 的重连间隔从 1 秒开始翻倍，最长 30 秒，每次另加 0 至 300 毫秒随机延迟，收到 welcome 后复位。agent 收到 HTTP 401、关闭码 4001 或 4003 后停止重连，进程继续运行，本机 IPC 和定时任务照常工作，`kiteline-agent doctor` 显示断开原因。HTTP 426 不会停止重连。

## RPC

1. 工作台通过 `POST /api/devices/:deviceId/rpc` 发送 RPC 请求。
2. server 按 `rpcTraits.responseLoss` 识别写入，先查重再派发。新请求要求设备在线、编号未被占用、控制信封长度不超过 `controlMessageBytes`。每条连接的 `sessions.wait` 和其他请求分别使用 `pendingRequestsPerDevice` 个名额，满额返回 `busy`。多终端等待中，每个会话各占一个等待名额。
3. agent 先检查停止和取消，再对未知方法返回 `unsupported`，通过准入后执行请求。
4. 只有同一登录可用 `DELETE /api/devices/:deviceId/requests/:requestId` 显式取消。HTTP 提前关闭只取消读取。server 向 agent 发送 `rpc.cancel`，以原操作返回的 `Reply` 为准。设备控制连接断开时，agent 撤销准入，停止读取、排队和下一顶层条目。已开始的文件或 Git 写入仍受显式取消、适用的操作期限和 agent 停止约束。[终端发送、改尺寸和重绘](terminal.md#远程短命令)一旦获准开始就不能撤销。
5. 长操作通过 `request.progress` 报告排队或执行进度，只通知发起请求的登录，字段见 `FileProgress`。排队的 Git 写请求通过 `waitingFor` 获知当前队首的操作名，队首更换时更新。[文件发布](files.md#发布锁)受阻时，`busy` 的 `details.waitingFor` 使用相同的值。受阻回执只说明当时的占用，不随进度更新。设备断控前，若 agent 已向 server 报告[批量文件操作](files.md#批量请求)处理了至少一项，server 会在 `unknown` 回执的 `error.details.completedItems` 中带回最后收到的已处理项数。工作台取不到该计数时保留本页已收到的进度。每项的成败只能由逐项结果确认。

Agent 根据 `rpcTraits.deadline` 选择 `rpcTimeout`、`searchTimeout` 或 `gitWriteTimeout`，到期时以 `timeout` 开始取消；`none` 不设置 RPC 总期限。期限的数值见[限额](../guide/reference.md#限额)。方法、参数和结果类型以 `packages/shared/src/protocol/rpc.ts` 的 `RpcMethods` 为准；`files.copy`、`files.move`、`files.delete` 的非成功 `result` 可包含逐项文件结果。

终端短 RPC 中，list、activity、snapshot、wait 为读取，send、resize、redraw、recover 为写入。各方法的业务规则见相应的终端、文件、Git、定时任务和开发服务访问文档。

## 数据通道

数据通道是一条独立的 WebSocket，用于传输文件内容、终端数据和开发服务字节流，不占用控制连接。

- `terminal.attach`：由 `POST …/channels` 创建，浏览器或 CLI 用 WebSocket `/api/channels/:channelId/terminal` 加入；agent 处理代码为 `packages/agent/src/terminal/channels.ts`。
- `file.read`：`purpose` 为 `open`、`text`、`image` 时由 `POST …/channels` 创建，浏览器用 `GET /api/channels/:channelId/content` 接收；`purpose` 为 `download` 时由 `GET /api/devices/:deviceId/download` 在内部创建。agent 处理代码为 `packages/agent/src/files/channels.ts`。
- `file.write`：`purpose` 为 `save`、`upload`、`attachment`，由 `POST …/channels` 创建，浏览器用 `PUT /api/channels/:channelId/content` 发送。
- `http.proxy`：由 `/proxy/`、`/absproxy/` 请求在内部创建；agent 处理代码为 `packages/agent/src/http/channels.ts`。

公开的 `POST …/channels` 只接受前三种。文件 purpose 必须是字符串：读取接受 `open`、`text`、`image`，写入接受 `save`、`upload`、`attachment`；`download` 只由下载入口创建。不支持的 kind 或 purpose 在检查设备在线状态和通道配额前以 `unsupported` 拒绝。参数见 `packages/shared/src/protocol/index.ts` 的 `ChannelParams`，`meta` 见同文件的 `TerminalMeta` 和 `FileMeta`。

撰写附件复用 `file.write` 的 `attachment` 用途：网页传工作区、原名及大小，设备按本地日期选择附件目录，在已有发布锁内为同名文件加序号；最终相对路径以成功回执为准，不依赖会话存续。网页用来源工作区的绝对目录拼接回执路径后插入草稿。

### 建立

1. server 登记通道：设备必须在线，完整 `channel.open` JSON 信封不超过 `controlMessageBytes`，该连接的通道数少于 `channelsPerDevice`（从登记时开始计数）。通道绑定发起的登录、设备和当前 `connectionId`，然后发送 `channel.open`。
2. agent 连接 `/api/agent/channels/:channelId`，准备完成后发送 `ready`，失败时发送 `error`。从登记到 `ready` 的期限为 `interactionTimeout`。
3. server 校验 `meta`：文件通道的 `size` 为非负整数，`targetPath` 为不含 `..` 的相对路径；`file.write` 的 `size` 必须等于声明的大小；`open` 和 `image` 的内容类型只允许 `image/png`、`image/jpeg`、`image/webp`、`image/gif`，`open` 另允许 `text/plain; charset=utf-8`。
4. 由 POST 创建的通道：server 在 POST 响应中返回通道 ID 和元数据，浏览器必须在下一个 `interactionTimeout` 内用同一登录加入一次。下载和代理请求本身就是接收方，没有这一步。
5. 两侧就绪后，server 向 agent 发送 `start`，开始传输。

### 帧

文件和终端数据通道的完整 JSON 文本帧不超过 `controlMessageBytes`，二进制数据块不超过 `dataChunkBytes`。每个方向只有一个发送者，按顺序发送。

- **`file.read`**：agent 发送二进制数据块，总长度等于 `meta.size`，没有表示成功的帧。agent 留住最后一块，直到读取完成且检查全部通过才发出；失败时改发 `error` 并关闭。server 收到恰好 `meta.size` 字节时结束 HTTP 响应；数据连接自然关闭时，先排空已收到的帧再判断长度是否不足，字节不足按读取失败处理。细节见[上传与下载](files.md#上传与下载)。
- **`file.write`**：server 把 PUT 请求体分块转发，请求体长度等于声明大小后发送 `end`。agent 只在开始保存前发送 `error`，表示目标文件未改动。server 校验该帧后按 `failed` 答复，即使已发出 `end`。agent 开始保存后只发 `result`，server 把其中的 `Reply` 作为 PUT 的响应返回。保存所需的校验和版本计算都在替换目标前完成。若无法发送结果，agent 关闭通道，server 记为 `unknown`。
- **`terminal.attach`**：agent 校验目标后发送通道就绪帧 `ready`，收到 `start` 后开始输出。省略 `mode` 或 `mode:"web"` 使用 recorder 恢复，帧和输入类型为 `TerminalFrame`、`BrowserTerminalInput`；恢复完成前不允许输入。`mode:"tty"` 带本机 `cols/rows/term`，启动普通 tmux client 的 PTY；双向二进制帧为原始字节，JSON 仅使用 `TtyInput`、`TtyFrame`，没有 Web 恢复帧或粘贴归一化。类型位于 `packages/shared/src/protocol/ipc.ts`，行为见[附着与恢复](terminal.md#附着与恢复)。
- **`http.proxy`**：`ready` 的 `meta` 为空对象。`start` 之后通道只传二进制帧，收到文本帧按失败处理；连接以 1000 或无关闭码关闭表示正常结束，其他关闭码表示失败。见[请求转发](http-access.md#请求转发)。

### 流控与期限

- **文件**：接收端处理完一帧才读取下一帧，未处理的帧最多 `filePendingFrames` 帧、`filePendingBytes`，超过时以 `limit_exceeded` 结束；HTTP 一侧的写入背压同样传到数据通道。传输开始后，在 `fileIdleTimeout` 内没有进展时以 `timeout` 结束。
- **终端**的 Web 二进制输出与有序 JSON 共用累计信用，浏览器完成处理后用 `consumed` 推进。TTY 的 `consumed.bytes` 是从零开始、已写入本机终端的累计二进制字节数，必须单调且不超过已发送量。Web 待发输出超过[显示上限](../../packages/shared/src/protocol/limits.ts)时在同一连接中重取画面和历史。TTY 只计尚未消费的输出，超限只结束该附着。TTY 不因等待 ACK 暂停 PTY 读取。录制进程跟不上输出时，tmux 的控制连接可对原 pane 施加背压。server 和 agent 每条 socket 的发送积压超过 `terminalPendingBytes` 时，以 `limit_exceeded` 关闭异常附着。计量和暂停规则见[附着与恢复](terminal.md#附着与恢复)。
- **开发服务**：使用 WebSocket 流的背压，按 `dataChunkBytes` 分块；内部数据块上限不限制代理业务的 HTTP 正文或完整 WebSocket 消息，见[请求转发](http-access.md#请求转发)和[WebSocket 升级](http-access.md#websocket-升级)。不设空闲期限，见[连接寿命](http-access.md#连接寿命)。

### 结束与取消

- 显式 `DELETE /api/channels/:channelId` 取消通道。POST、GET、终端 WebSocket 或正文尚未收齐的 PUT 提前关闭时也取消。完整 PUT 独立等待设备回执，原 HTTP 关闭不再触发取消。
- 登录结束时，server 取消该登录的全部通道（`unauthenticated`）。控制连接断开或被替换时，server 关闭属于它的通道（`offline`）。
- 主动取消时，server 向 agent 发送 `channel.cancel` 并关闭两侧连接。终端的浏览器一侧尚未收到 `ended` 或 `error` 时，先收到一条 `error` 帧。agent 收到 `channel.cancel` 后停止仍在进行的准备，迟到的连接和文件句柄直接关闭。
- `file.write` 由 agent 按序处理到 `end`、确认正文收齐时受理。控制连接或数据连接中断时，agent 丢弃排队的帧，已经受理的文件继续检查和发布。server 发出 `end` 后若在等待回执时停机或丢失数据连接，结果记为 `unknown`，不再通过控制连接发送取消。显式取消、超时、撤权、连接被替换和 agent 停止仍可中止尚未发布的写入。
- `file.read` 失败（包括设备离线、通道已满）时，server 向发起的登录发送 `channel.failed`。
- 文件和普通 HTTP 请求正常完成时，server 在下游响应 finish 后释放通道，并以 1000 关闭 agent 一侧；收到完整内容与下游完成是不同的时点。HTTP 完整响应和升级的结束条件见[连接寿命](http-access.md#连接寿命)。

## 本机 IPC

`kiteline-agent` 的本机命令和 `kiteline here` 通过本机 IPC 调用正在运行的 agent（`packages/agent/src/local.ts`）。

- **端点**：Linux 和 macOS 为 Unix socket `<运行目录>/agent.sock`，权限 0600，agent 启动时重新创建。Windows 为命名管道 `\\.\pipe\kiteline-<哈希>`，哈希是用户 SID 和运行目录真实路径的 SHA-256，访问控制见 [Windows](platforms.md#windows)。本机 IPC 不使用 TCP。
- **协议**：在端点上使用 HTTP/1.1，只执行来自 `POST /rpc?appVersion=…` 的同版请求。请求体不超过 `controlMessageBytes`；响应是 `id` 为 `"local"` 的 `Reply`。每次调用在 agent 内的期限为 `rpcTimeout`（定时任务方法也一样），连接断开时取消；命令行最多等待 `rpcTimeout` 加 1 秒，其中 `doctor` 发起本机请求时使用默认的 `rpcTimeout`。

允许的本机操作以 `packages/agent/src/agent.ts` 的 `handleLocal()` 为准；它只开放本机诊断、工作区和终端管理及定时任务操作，不是全部远端 RPC 的镜像。

- 其他方法返回 `unsupported`，agent 正在停止时返回 `cancelled`。终端会话方法使用 workspaceId 和 sessionId 共同选择目标。
- `metadata.get` 返回绑定的设备 ID、server 地址、在线时的连接 ID 及 agent 内存中的元数据，结果类型为 `shared/protocol/ipc.ts` 的 LocalMetadata。连接 ID 用于核对[本机启动和接回](terminal.md#远程交互附着)的目标。
- `doctor` 连接不到 agent 时以当前 CLI 环境生成离线检查结果。agent 明确拒绝请求时直接报告错误。运行态检查范围及提示见 [check 与 doctor](agent-lifecycle.md#check-与-doctor)。
- `kiteline-agent bind` 不使用本机 IPC，它只在 agent 停止时写入凭据，见[绑定与连接](agent-lifecycle.md#绑定与连接)。

## recorder IPC

agent 按需启动 recorder，并通过 `RecorderConfig` 传入配置；Windows 上 recorder 运行在 Job 对象中。消息类型见 `packages/shared/src/protocol/ipc.ts` 的 `RecorderRequest` 和 `RecorderMessage`，启动入口见 `packages/agent/src/terminal/recorder.ts`，终端行为见[终端](terminal.md)。

- **传输。** agent 写 recorder 的 stdin，recorder 写 stdout，每行一条 JSON，每行不超过 `controlMessageBytes`（`packages/shared/src/protocol/stdio.ts`）。发送队列按附着分别计量：某个附着的积压超过 `terminalPendingBytes` 时，发往该附着的新消息被拒绝（agent 一侧返回 `limit_exceeded`），其他附着不受影响。
- **停止。** agent 请求 recorder 停止后继续读取 stdout，直到管道关闭。recorder 先完成已受理的 `end` 请求，再按顺序交付输出，包括各会话的结束事件。recorder 的[停机预算](../../packages/shared/src/protocol/ipc.ts)为排空输出预留时间，并短于 agent 强制终止它的期限。管道出错或限时内未能写完时，recorder 向 stderr 报告交付失败并以非零状态退出。
- **请求结果。** 需要回复的请求带 `id`，recorder 用 `reply` 返回 `Reply`。除 `redraw` 与 Windows 明确结束会话时的 `end` 外，agent 最多等待 `interactionTimeout`，超时按 `timeout` 和结果未确认处理。Windows `end` 的等待规则见[远程观察](terminal.md#远程观察)。recorder 退出时，等待中的 `activity`、`snapshot` 和 `wait` 以 `failed/recording_unavailable` 结束，其余请求仍以 `recording_unavailable` 和结果未确认结束。
- **等待撤销。** 调用方停止等待时，agent 先尝试从 IPC 发送队列取回尚未提交的 `wait`。已发出的请求沿同一 FIFO 按原请求 ID 发送 `cancelWait`，让 recorder 释放对应的监听和定时器。已经完成的读取不受影响。多个终端并发等待时，已取消的读取若一直留到本段截止，会在后续轮次叠加并触发无用取屏。
- **附着数据。** 终端帧和输出按会话、附着路由到浏览器。普通输入、粘贴、尺寸和消费确认不等待独立回复；一次粘贴始终是一条消息，不能拆成普通输入。
- **取屏。** snapshot/wait 通过 recorder 向 tmux [有序取屏](terminal.md#有序取屏)。超大快照仅该次请求返回 `limit_exceeded`，不会使 recording 进入故障。
- **输入队列。** `sessions.send`、`sessions.resize` 和 `sessions.redraw` 不创建附着。recorder 只为队首请求发 `inputReady`。agent 用 `inputDecision` 按原请求号放行或拒绝，取消和超时可以提前拒绝。每笔请求仍以独立的 `reply` 结算。
- **创建。** Linux 和 macOS 的 `create` 请求需要先准备[会话配置](terminal.md#创建)。各平台在启动控制客户端后仍未确认创建结果时，recorder 用 `unknown` 返回控制故障。内部回执的 `recorder_startup_check_failed` 表示[启动检查](terminal.md#启动检查)拒绝创建。其他 `failed` 回执才表示尚未启动控制客户端。agent 按原请求处理迟到的回复和 recorder 退出，见[创建结果不确定时](terminal.md#创建结果不确定时)。
- **撤销创建。** `cancelCreate` 的成功回复表示所指向的创建不会再启动 tmux；得不到回复时，agent 停止整个 recorder。若 `end` 先于已受理的同会话创建启动，recorder 会取消并等该创建结算后才回复，避免 agent 释放 socket 后又启动程序。随后的查证规则见[会话生命周期](terminal.md#会话生命周期)。
