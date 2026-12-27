# 开发服务访问

server 把普通 HTTP、WebSocket 和 SSE 经 agent 转发到设备本机。使用方法见[访问开发服务与配置 Vite](../guide/usage.md#访问开发服务与配置-vite)。

## 地址与路径模式

| 入口                                          | 上游收到的请求目标     |
| --------------------------------------------- | ---------------------- |
| 普通路径 `/proxy/<deviceId>/<port>/<rest>`    | `/<rest>`              |
| 保留路径 `/absproxy/<deviceId>/<port>/<rest>` | 原请求目标，含代理前缀 |

[server](../../packages/server/src/http-proxy.ts) 只解析设备和端口前缀，端口用 1 到 65535 的十进制数。其余路径与查询串不解码、不合并斜杠、不处理 `.` 和 `..`，保留空的 `?`。端口后缺少斜杠时，通过登录、权限、Origin 和设备检查后返回 308，补上斜杠并保留查询串。

工作台和终端的本地链接共用[地址转换](../../packages/web/src/lib/device-service.ts)。server 不按 Referer 或当前页面猜测目标。没有代理前缀的 `/script.js` 等绝对路径由工作台处理，可能得到状态 200 的工作台 HTML，导致 MIME 类型错误。

[agent](../../packages/agent/src/http/channels.ts) 只连接自己网络命名空间的回环地址。先连 `127.0.0.1`，仅在建立连接前失败时改试 `::1`，不查 DNS。两者分别有服务时优先到达 IPv4。只在其他网卡地址监听的服务无法访问。[容器内运行](../guide/devices-advanced.md#在容器中运行)时也遵守这一边界。

## 请求转发

1. server 拒绝 CONNECT。其余请求先解析路径、端口和[入口 origin](protocol.md#请求入口)，再检查登录、设备权限和 Origin。只有普通 GET、HEAD 免查 Origin。确认设备存在后才处理补斜杠和升级协议检查。代理不检查浏览器的 `appVersion`。
2. server 为每个请求单独创建内部 `http.proxy` [数据通道](protocol.md#数据通道)，绑定登录、设备和当前控制连接。公开通道接口不能预约或加入。agent 建立数据连接，连上回环端口后才发 `ready`。
3. server 发 `start` 后，双方只传二进制块。到本地服务使用明文 HTTP/1.1，不复用连接。

### 请求头

[头部过滤](../../packages/server/src/proxy-headers.ts)先移除两方向的逐跳头，包括 `Connection` 点名的字段。下列规则适用于其余头及需要重建的字段。

| 头                                   | 转发规则                                                                                                            |
| ------------------------------------ | ------------------------------------------------------------------------------------------------------------------- |
| `Cookie`                             | 删除 `kiteline_session` 和 `kiteline_session_http`，保留项目 Cookie                                                 |
| `Authorization`                      | 按[实际认证方式](protocol.md#设备操作凭据)决定。CLI Bearer 认证时删除，拥有者 Cookie 认证时保留，供开发服务自己认证 |
| `Host`、`Forwarded`、`X-Forwarded-*` | 清除传入的转发信息，按入口重建 `Host`、`X-Forwarded-Host`（含非默认端口）和 `X-Forwarded-Proto`                     |
| 正文长度                             | 保留原 `Content-Length`，没有长度的分块请求重建分块传输                                                             |
| `Origin`、`Referer` 等               | 原样转发                                                                                                            |

### 响应头与正文

| 头                                             | 转发规则                                                           |
| ---------------------------------------------- | ------------------------------------------------------------------ |
| `Set-Cookie`                                   | 删除与两个登录 Cookie 同名的条目                                   |
| `Location`                                     | 仅普通路径模式给以单个 `/` 开头的值补回代理前缀，`//` 开头的值不变 |
| `Service-Worker-Allowed`、`Clear-Site-Data` 等 | 原样转发                                                           |

代理不改写正文。请求不受管理 API 的 JSON 限额或文件上传限额约束。响应头立即发出，正文按序流式转发，背压沿数据通道传递，避免缓存整个响应或让 SSE 等到响应结束。

### WebSocket 升级

客户端要求升级到 `websocket` 以外的协议时返回 501。成功时两方向重建升级头，先向浏览器发送过滤后的 101 响应头，再转发两端随握手到达的字节，最后双向接通。上游拒绝升级时转回过滤后的 HTTP 响应并关闭连接。上游返回其他协议的 101 时按 502 处理。

## 连接寿命

配对超时返回 504。代理没有总时限，进入字节流阶段后也没有空闲超时。[TCP keepalive](protocol.md#心跳与背压)用来发现断开的对端。安静的 WebSocket 和 SSE 仍占用与终端、文件共用的[设备通道名额](../guide/reference.md#限额)，满额只对新请求返回 429。

普通 HTTP 等下游响应完成才释放通道。浏览器取消、登录失效、设备控制连接中断或被替换、agent 停止都会关闭相应通道。断开不会停止开发服务或撤回已完成的操作。代理[不重放请求](protocol.md#结果语义)，长连接由项目客户端决定是否重连。

## 端口建议

`ports.list` 按需读取[本机 TCP 监听快照](../../packages/agent/src/http/ports.ts)，只列通配地址和上述两个回环地址，结果可能截断。agent 不向端口发 HTTP 探测。仅经 NAT 发布、在本网络命名空间没有监听的端口不会出现。名单不限制手工输入。

## 错误响应

发送响应头前，[代理的 failure](../../packages/server/src/http-proxy.ts) 按错误码选择状态，默认 502。代理错误响应不缓存，发送后关闭连接。

- 路径或入口格式错误先于登录检查，即使未登录也返回 400。设备名只有在登录、授权、适用的 Origin 检查通过且找到设备后，才能出现在英文导航错误页中。其他请求用纯文本。
- 未登录的普通页面导航跳到 `/login?returnTo=…`，其他未认证请求返回 401。[登录后跳回](../../packages/web/src/lib/login-return.ts)只接受同源的 `/proxy/…` 或 `/absproxy/…` 设备端口路径。
- 离线设备最近一次连接的 agent [版本不一致](protocol.md#版本匹配)时返回 426。记录只在 server 内存中，重启后再次连接前返回 503。
- 响应头已发出或升级成功后只能断开。上游应用自己的状态码和正文原样转发，包括 401 和 5xx。

## 安全边界

**代理页面与工作台同源，路径不能隔离项目。** 页面脚本可以像工作台一样调用 `/api/…`，浏览器会附带登录 Cookie，同源请求也能通过 Origin 检查。因此脚本拥有当前用户在工作台中的全部能力，包括在其他设备上修改文件或执行命令。过滤登录 Cookie 只能防止它们被直接转给开发服务。

所有项目和端口共用同一 origin 的 `Path=/` Cookie、localStorage、IndexedDB 和 Service Worker。项目可借 `Service-Worker-Allowed` 注册作用于整个 origin 的 Service Worker，也能用 `Clear-Site-Data` 清除包括登录 Cookie 在内的全部 Cookie。

修改代理时须保持登录和设备授权检查。复制出的地址仍需登录。登录 Cookie 既不转给上游，也不接受上游设置同名 Cookie。用 CLI 凭据认证时必须移除 `Authorization`。非 GET、非 HEAD 请求和所有升级都检查 Origin。只经当前设备控制连接建立的通道访问回环地址。agent 不监听 TCP 端口。
