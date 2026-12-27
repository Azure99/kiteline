# 部署 server

[English](server.en.md)

本文面向部署者，说明如何部署和维护 server（`kiteline-server`，提供工作台网页、API、设备连接和开发服务代理）。部署完成后，按[接入设备](devices.md)接入第一台设备。

## 运行环境

- server 运行在 Linux amd64 或 arm64 上，有两种部署方式：
  - Docker 镜像 `ghcr.io/azure99/kiteline:<版本>`，同一标签同时包含 amd64 和 arm64。
  - 原生发布包 `kiteline-server-<版本>-linux-<架构>.tar.gz`，从 [GitHub Releases](https://github.com/Azure99/kiteline/releases) 下载。包内带有官方 Node 运行时（依赖 glibc 的动态链接构建），目标系统是 Ubuntu 24.04。
- server 只提供 HTTP，不处理 TLS 证书。需要 HTTPS 时在前面放一个反向代理，见 [HTTPS 与反向代理](#https-与反向代理)。
- server 默认只在本机地址 `127.0.0.1:8080` 上接受连接。从其他机器访问的设置见[局域网访问与端口](#局域网访问与端口)。
- 拥有者密码、登录会话、CLI 凭据和设备登记都保存在 server 数据目录中（默认 `/var/lib/kiteline`），同一个数据目录同时只能由一个 server 进程使用。
- server 只能部署在入口的根路径上，不支持 `https://example.com/kiteline/` 这样的子路径。
- server 的发布包和镜像内含全部平台的 agent 发布包，设备接入和升级时不需要访问 GitHub。

server 的环境变量见[参考](reference.md#server-环境变量)。

## 使用 Docker 部署

需要 Docker Engine 和 Docker Compose v2 或更高版本（`docker compose` 命令）。以下命令在 server 主机上，以能使用 Docker 的用户（root 或 `docker` 组成员）执行。

1. 创建部署目录，下载最新正式版的 `compose.yaml`：

   ```sh
   mkdir -p ~/kiteline && cd ~/kiteline
   curl -fsSLO https://github.com/Azure99/kiteline/releases/latest/download/compose.yaml
   ```

   下载的文件默认使用该正式版的镜像，之后启动时保持这个版本。后续 `docker compose` 命令都在这个目录中执行。

2. 拉取镜像并启动：

   ```sh
   docker compose up -d
   docker compose logs server
   ```

   日志中 `Kiteline setup token: …` 一行是初始化 token（界面中的“初始化凭据”），下一步要用；`Kiteline listening on http://0.0.0.0:8080` 表示 server 已开始监听。

3. 确认 server 正常响应：

   ```sh
   curl -fsS http://127.0.0.1:8080/healthz
   ```

   响应格式见[健康检查](reference.md#健康检查)。

4. 打开 `http://127.0.0.1:8080`，按[初始化拥有者](#初始化拥有者)设置密码。

需要自定义设置时，在同一目录创建 `.env`，Docker Compose 会自动读取它。可以设置 `KITELINE_HTTP_BIND`、`KITELINE_HTTP_PORT`、`KITELINE_TRUST_PROXY_PROTO` 和 `KITELINE_TRUSTED_PROXIES`，用法见[局域网访问与端口](#局域网访问与端口)和 [HTTPS 与反向代理](#https-与反向代理)，默认值见[参考](reference.md#server-环境变量)。修改 `.env` 后再次执行 `docker compose up -d`，Compose 会用新设置重建容器。

Compose 默认使用官方 GHCR 镜像，Docker 自动选择主机架构。在 `.env` 中设置 `KITELINE_VERSION` 可以覆盖默认版本；使用自建或 fork 镜像时，同时把 `KITELINE_IMAGE` 设为镜像路径，`KITELINE_VERSION` 设为对应标签。本机构建方法和标签见[构建与发布](../development/release.md#构建-linux-包与镜像)。

容器内的 server 以 `kiteline` 用户（UID 1000、GID 1000）运行，数据目录 `/var/lib/kiteline` 位于 Compose 卷 `server-data` 中。Compose 项目名是 `kiteline`，所以 Docker 中的实际卷名是 `kiteline_server-data`。`docker compose down` 保留这个卷；`docker compose down -v` 会删除卷和全部 server 数据。把卷换成宿主机目录挂载时，该目录的属主必须是 `1000:1000`。

## 原生部署

原生部署用 systemd 运行 server。以下命令在 server 主机上，以能使用 sudo 的用户在同一个 Shell 中依次执行，后面的步骤会用到第 1 步设置的变量。

1. 指定版本和架构，安装运行库。把 `X.Y.Z` 换成要部署的版本，ARM64 主机把 `amd64` 改为 `arm64`。

   ```sh
   KITELINE_VERSION=X.Y.Z
   KITELINE_ARCH=amd64
   sudo apt-get update && sudo apt-get install -y curl libstdc++6 libatomic1
   ```

2. 下载发布包和校验文件，校验通过后解压到 `/opt/kiteline-server`。报错时不要继续。

   ```sh
   (
   set -e
   name="kiteline-server-$KITELINE_VERSION-linux-$KITELINE_ARCH"
   curl -fLO "https://github.com/Azure99/kiteline/releases/download/v$KITELINE_VERSION/$name.tar.gz"
   curl -fLO "https://github.com/Azure99/kiteline/releases/download/v$KITELINE_VERSION/$name.tar.gz.sha256"
   sha256sum -c "$name.tar.gz.sha256"
   sudo mkdir -m 755 /opt/kiteline-server
   sudo tar -xzf "$name.tar.gz" --no-same-owner --strip-components=1 -C /opt/kiteline-server
   /opt/kiteline-server/bin/kiteline-server --version
   )
   ```

3. 创建专用系统用户 `kiteline` 和归它所有的数据目录：

   ```sh
   sudo useradd --system --user-group --home-dir /var/lib/kiteline --shell /usr/sbin/nologin kiteline
   sudo install -d -o kiteline -g kiteline -m 700 /var/lib/kiteline
   ```

4. 从同一版本的仓库 tag 取得 systemd unit（server 发布包不含这个文件），创建环境文件，然后启动：

   ```sh
   sudo curl -fsSL -o /etc/systemd/system/kiteline-server.service \
     "https://raw.githubusercontent.com/Azure99/kiteline/v$KITELINE_VERSION/deploy/systemd/kiteline-server.service"
   echo 'KITELINE_TRUST_PROXY_PROTO=0' | sudo tee /etc/kiteline-server.env
   sudo systemctl daemon-reload
   sudo systemctl enable --now kiteline-server
   sudo journalctl -u kiteline-server
   ```

   `/etc/kiteline-server.env` 必须存在，其中的变量覆盖 unit 里的同名设置。日志中 `Kiteline setup token: …` 一行是初始化 token。

5. 用 `curl -fsS http://127.0.0.1:8080/healthz` 确认 server 正常响应，然后打开 `http://127.0.0.1:8080`，按[初始化拥有者](#初始化拥有者)设置密码。

## 初始化拥有者

工作台只有一个账户，即拥有者。在浏览器打开任一入口，用日志中的初始化 token 设置密码。

初始化 token 只在 server 第一次启动时打印一次，有效期有限（见[限额](reference.md#限额)）。重启 server 不会再次打印。token 过期或丢失时，按[重置初始化 token 与密码](#重置初始化-token-与密码)生成新 token。

密码长度范围和登录有效期见[限额](reference.md#限额)，登录作用域见[登录、设备与工作区](usage.md#登录设备与工作区)。

server 在远程主机上、又只监听 `127.0.0.1` 时，可以先用 SSH 端口转发完成初始化：在自己的电脑上执行 `ssh -L 8080:127.0.0.1:8080 USER@SERVER_HOST`，然后打开 `http://127.0.0.1:8080`。这个地址只有你的电脑能访问；接入设备时要从设备也能访问的入口打开工作台，见[用网页命令接入](devices.md#用网页命令接入)。

## 局域网访问与端口

HTTP 直连时，密码、登录 Cookie、终端内容和文件都以明文传输。经过不可信网络时请使用 [HTTPS](#https-与反向代理)。

在可信的局域网内可以直接用 HTTP。把示例中的 `192.168.1.10` 换成 server 主机的局域网地址。

- Docker 发布的端口可能绕过 ufw 或 firewalld 的入站规则。在 `.env` 中设置 `KITELINE_HTTP_BIND=192.168.1.10`，需要换端口时再设置 `KITELINE_HTTP_PORT=9080` 等，然后执行 `docker compose up -d`。
- 原生部署在 `/etc/kiteline-server.env` 中设置 `KITELINE_LISTEN_ADDR=192.168.1.10:8080`，执行 `sudo systemctl restart kiteline-server`，并在主机防火墙上对局域网放行该端口。

之后从其他机器打开 `http://192.168.1.10:8080`（替换为实际地址和端口）。主机有公网 IPv4 地址时，绑定到 `0.0.0.0` 会把端口同时开放到公网。

[`KITELINE_LISTEN_ADDR`](reference.md#server-环境变量) 要写明端口。省略端口时会监听 80，系统限制 1024 以下端口时服务用户可能没有权限。浏览器也会拒绝访问少数端口，例如 6000、6665 至 6669。

## HTTPS 与反向代理

HTTPS 由部署者自己的反向代理（nginx、Caddy 等）提供，反向代理把 HTTPS 请求转发到 server 的 HTTP 端口。

先让 server 信任反向代理传来的协议头：

- Docker：在 `.env` 中设置 `KITELINE_TRUST_PROXY_PROTO=1`，执行 `docker compose up -d`。
- 原生：在 `/etc/kiteline-server.env` 中设置 `KITELINE_TRUST_PROXY_PROTO=1`，执行 `sudo systemctl restart kiteline-server`。

设为 `1` 后，server 也信任直接连接的客户端发来的 `X-Forwarded-Proto`，所以 server 的 HTTP 端口应只让反向代理访问（保持 `127.0.0.1` 绑定，或只在反向代理所在的网络中开放）。

让初始化和登录按客户端 IP 计数时，还需在同一环境文件设置 `KITELINE_TRUSTED_PROXIES`，填入 server 实际看到的直接代理 IP 或 CIDR，多个值用逗号分隔。代理与原生 server 同机且经 IPv4 loopback 连接时可用 `127.0.0.1`；Docker 转发后的对端可能是网桥地址，应按实际网络填写，不要直接信任所有私网地址。宿主机上的反向代理经 `127.0.0.1` 发布端口连接时，对端是 Compose 网络的网关地址，用 `docker network inspect kiteline_default --format '{{range .IPAM.Config}}{{.Gateway}}{{end}}'` 查看；`docker compose down` 会删除这个网络，重建后要重新核对。重启 server 后生效。

下面的示例会覆盖客户端传入的 `X-Real-IP`。只有直接对端受信时，server 才读取该单 IP 头；头缺失或无效会使初始化和登录返回 400。

多个代理或 CDN 串联时，先在最后一跳配置 [nginx realip](https://nginx.org/en/docs/http/ngx_http_realip_module.html) 或 [Caddy trusted proxies](https://caddyserver.com/docs/caddyfile/options#trusted-proxies)，再用可信解析结果覆盖 `X-Real-IP`；Caddy 此时使用 `{client_ip}`；对于追加式 `X-Forwarded-For` 链，使用 2.8 或更新版本并开启 `trusted_proxies_strict`，避免采用客户端伪造的最左地址。

反向代理必须满足以下要求：

1. 把入口的整个根路径 `/` 转发到 server，包括 `/api/`、`/proxy/`、`/absproxy/`、`/downloads/` 和安装脚本，路径和查询参数保持原样。
2. 原样转发 `Host`，包括非默认端口（例如 `kiteline.example.com:8443`）。
3. 用单个值 `https` 覆盖 `X-Forwarded-Proto`，不在已有值后追加。
4. 支持 WebSocket Upgrade。
5. 请求和响应都以流的方式转发，不缓冲：SSE、文件下载和上传都依赖这一点。上传大小不设上限，或不低于 agent 的 `transferBytes`。
6. 读写超时足够长，不短于最长的操作期限（例如 Git 写操作的 `gitWriteTimeout`）。各项数值见[限额](reference.md#限额)。
7. 不自动重试或重放请求，包括复用的上游连接断开后的重试。
8. 原样转发 `Origin`、`Cookie` 和 `Set-Cookie`（反向代理的默认行为即可）。

server 和反向代理不在同一个网络命名空间时，反向代理要能访问 server 的 HTTP 端口：反向代理在另一台主机上时，把 server 绑定到该主机能访问的地址；反向代理是同一 Compose 项目中的另一个容器时，转发到 `http://server:8080`。另一个容器里的 `127.0.0.1` 指向它自己，不是宿主机。

### nginx 示例

```nginx
map $http_upgrade $connection_upgrade {
    default upgrade;
    ''      close;
}

upstream kiteline {
    server 127.0.0.1:8080;
}

server {
    listen 443 ssl;
    server_name kiteline.example.com;
    ssl_certificate     /etc/ssl/kiteline.example.com/fullchain.pem;
    ssl_certificate_key /etc/ssl/kiteline.example.com/privkey.pem;

    client_max_body_size 0;

    location / {
        proxy_pass http://kiteline;
        proxy_http_version 1.1;
        proxy_set_header Host $http_host;
        proxy_set_header X-Forwarded-Proto https;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection $connection_upgrade;
        proxy_buffering off;
        proxy_request_buffering off;
        proxy_read_timeout 1h;
        proxy_send_timeout 1h;
        proxy_next_upstream off;

        location /assets/ {
            proxy_pass http://kiteline;
            gzip on;
            gzip_types text/css text/javascript;
            gzip_vary on;
        }
    }
}
```

`map` 放在 `http` 块中（`conf.d` 下的文件默认就在 `http` 块中）。`Host` 使用 `$http_host` 而不是 `$host`，因为 `$host` 不含端口。

### Caddy 示例

```caddyfile
{
	servers {
		enable_full_duplex
	}
}

kiteline.example.com {
	encode /assets/* gzip
	reverse_proxy 127.0.0.1:8080 {
		header_up X-Real-IP {remote_host}
		flush_interval 10ms
		transport http {
			keepalive off
		}
	}
}
```

Caddy 自动申请证书、原样转发 `Host`、用实际协议覆盖 `X-Forwarded-Proto`，并支持 WebSocket。`flush_interval` 让流式响应及时送达；`keepalive off` 使 Caddy 不复用上游连接，避免在复用连接断开时自动重发请求；`enable_full_duplex` 允许 server 在上传完成前返回响应。

示例需要 Caddy 官方发布的 2.7.4 或更高版本。Ubuntu 24.04 和 Debian 12 软件源中的 Caddy 2.6.2 不支持 `enable_full_duplex`，请从 Caddy 官方软件源安装。

### 多个入口

同一个 server 可以同时有多个入口，例如内网的 `http://192.168.1.10:8080` 和公网的 `https://kiteline.example.com`。给反向代理增加多个站点即可，server 不需要登记入口。登录范围见[登录、设备与工作区](usage.md#登录设备与工作区)；设备只连接它绑定时使用的入口。HTTP 到 HTTPS 的重定向只对浏览器有效，设备绑定时要直接使用 `https://` 地址。

### 常见错误

| 现象或报错                                                         | 检查反向代理                                                                                             |
| ------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------- |
| 初始化或登录时提示“该请求未获允许。” `[forbidden] Origin mismatch` | 保留原始 `Origin` 和含端口的 `Host`。确认 server 已启用 `KITELINE_TRUST_PROXY_PROTO=1`，代理正确传递协议 |
| 400 `Invalid X-Forwarded-Proto`                                    | 用单个 `https` 覆盖这个头，不能追加                                                                      |
| 400 `Invalid Host header`                                          | 只传一个合法的 `Host`                                                                                    |
| 400 `Expected one valid X-Real-IP from the trusted proxy`          | 让受信代理用一个有效的客户端 IP 覆盖 `X-Real-IP`                                                         |
| 网页能打开，但终端连不上或设备一直离线                             | 开启 WebSocket 转发                                                                                      |
| 下载或开发服务页面长时间无响应、大文件上传失败                     | 关闭请求和响应缓冲，检查上传大小限制                                                                     |

## 重置初始化 token 与密码

选择下面对应的一组命令逐行执行。Docker 在原部署目录中操作，原生部署按实际路径填写数据目录。要先停止 server，否则会报 `database is locked`。

**忘记密码。** `reset-password` 提示时输入新密码。成功后所有浏览器登录和 CLI 凭据都会失效，需要重新登录、重新签发凭据。设备绑定不受影响。如果提示 `Not initialized`，请改用下方的初始化步骤。

Docker：

```sh
docker compose stop server
docker compose run --rm --no-deps server reset-password
docker compose up -d server
```

原生：

```sh
sudo systemctl stop kiteline-server
sudo -u kiteline /opt/kiteline-server/bin/kiteline-server reset-password --data-dir /var/lib/kiteline
sudo systemctl start kiteline-server
```

**初始化 token 丢失或过期。** `setup-token` 生成新 token 并替换旧的，有效期与首次打印的 token 相同。如果提示 `Already initialized`，说明已设置拥有者，请使用上方的密码重置步骤。

Docker：

```sh
docker compose stop server
docker compose run --rm --no-deps server setup-token
docker compose up -d server
```

原生：

```sh
sudo systemctl stop kiteline-server
sudo -u kiteline /opt/kiteline-server/bin/kiteline-server setup-token --data-dir /var/lib/kiteline
sudo systemctl start kiteline-server
```

## 备份与恢复

这里备份 server 上的拥有者密码、登录会话、CLI 凭据和设备登记。各设备的绑定凭据、工作区登记和定时任务要另行备份 [agent 数据目录](reference.md#文件位置)。项目文件按原有方式备份。

### 停机备份

下例使用默认数据目录，按部署方式选用一组命令。Docker 命令在部署目录中执行，沿用原 Compose 项目和数据挂载。每次都在主目录下新建私有目录，成功后打印备份的完整路径。

Docker：

```sh
(
set -e
umask 077
dir=$(mktemp -d "$HOME/kiteline-backup.XXXXXX")
docker compose stop server
docker compose run --rm --no-deps -T --entrypoint sh server -ec '
  cd /var/lib/kiteline
  { test ! -L kiteline.sqlite && test -f kiteline.sqlite && test -s kiteline.sqlite; } ||
    { echo "kiteline.sqlite 未通过文件检查，没有生成备份。server 仍处于停止状态。" >&2; exit 1; }
  tar -czf - --exclude="./.kiteline-restore.*" .' > "$dir/data.part"
mv "$dir/data.part" "$dir/data.tar.gz"
echo "$dir/data.tar.gz"
docker compose start server
)
```

原生：

```sh
(
set -e
umask 077
dir=$(mktemp -d "$HOME/kiteline-backup.XXXXXX")
sudo systemctl stop kiteline-server
sudo -u kiteline sh -ec '
  cd /var/lib/kiteline
  { test ! -L kiteline.sqlite && test -f kiteline.sqlite && test -s kiteline.sqlite; } ||
    { echo "kiteline.sqlite 未通过文件检查，没有生成备份。server 仍处于停止状态。" >&2; exit 1; }
  tar -czf - .' > "$dir/data.part"
mv "$dir/data.part" "$dir/data.tar.gz"
echo "$dir/data.tar.gz"
sudo systemctl start kiteline-server
)
```

**报错或未打印路径就停下，不要使用 `data.part`。** 若服务已停，执行这组命令中的 `docker compose start server` 或 `sudo systemctl start kiteline-server` 恢复服务，检查日志后再处理失败原因。

### 从备份恢复

**先隔离外部访问，直到核验完成。** server 数据会回到备份时的状态，当时有效、后来撤销的登录、CLI 凭据和设备可能重新生效。只用可信的停机备份，给新旧两份数据留足空间。

把 `BACKUP` 改成备份文件的完整路径。以下命令在新目录中解压，先检查数据库是非空普通文件，再停机切换。**记下输出的原数据位置**，确认恢复成功前不要删除。解压或检查失败时不会停机。未打印原数据位置就停下，不要继续。

Docker 命令在部署目录中执行，沿用原 Compose 项目和数据挂载。切换在同一卷内完成，后续备份会排除卷中保留的 `.kiteline-restore.*` 目录：

```sh
(
set -e
BACKUP=/path/to/data.tar.gz
target=$(docker compose run --rm --no-deps -T --entrypoint sh server -ec '
  cd /var/lib/kiteline
  new=$(mktemp -d .kiteline-restore.XXXXXX)
  trap "rm -rf -- $new" EXIT
  tar --no-overwrite-dir -xzf - -C "$new"
  db="$new/kiteline.sqlite"
  { test ! -L "$db" && test -f "$db" && test -s "$db"; } ||
    { echo "备份中的 kiteline.sqlite 未通过文件检查。没有停服，也没有替换原数据。" >&2; exit 1; }
  echo "$new"
  trap - EXIT' < "$BACKUP")
docker compose stop server
docker compose run --rm --no-deps -T --entrypoint sh server -ec '
  cd /var/lib/kiteline
  test -f "$1/kiteline.sqlite" ||
    { echo "指定位置没有 kiteline.sqlite，没有移动任何数据。server 仍处于停止状态。" >&2; exit 1; }
  old=$(mktemp -d .kiteline-restore.XXXXXX)
  echo "原数据位置：$old"
  find . -mindepth 1 -maxdepth 1 ! -name ".kiteline-restore.*" -exec mv -t "$old" {} +
  find "$1" -mindepth 1 -maxdepth 1 -exec mv -t . {} +
  rmdir "$1"' sh "$target"
docker compose up -d server
)
```

原生示例需要改名 `/var/lib/kiteline`。如果该目录单独挂载，不能直接改名，请按实际挂载方式切换。

```sh
(
set -e
BACKUP=/path/to/data.tar.gz
target=$(sudo mktemp -d /var/lib/kiteline-restore.XXXXXX)
trap 'sudo rm -rf -- "$target"' EXIT
sudo chown kiteline:kiteline "$target"
sudo -u kiteline tar --no-overwrite-dir -xzf - -C "$target" < "$BACKUP"
db="$target/kiteline.sqlite"
{ sudo test ! -L "$db" && sudo test -f "$db" && sudo test -s "$db"; } ||
  { echo '备份中的 kiteline.sqlite 未通过文件检查。没有停服，也没有替换原数据。' >&2; exit 1; }
trap - EXIT
old=$(sudo mktemp -d /var/lib/kiteline-before.XXXXXX)
echo "原数据位置：$old/data"
sudo systemctl stop kiteline-server
sudo mv -T /var/lib/kiteline "$old/data"
sudo mv -T "$target" /var/lib/kiteline
sudo systemctl start kiteline-server
)
```

**核验。** 查 [`healthz`](reference.md#健康检查) 确认版本，用备份时的拥有者密码重新登录，核对设备列表和 CLI 凭据。若出现初始化页面，不要设置新密码。再次移除不应有权限的设备、撤销不应有效的凭据。要使恢复出来的所有登录和 CLI 凭据失效，可[重置密码](#重置初始化-token-与密码)。确认无误后再开放访问。备份后才绑定的设备需要[重新绑定](devices.md#重新绑定)。

**切回。** 切换已完成，但启动失败或核验不符时，保持隔离。用刚才记下的原数据位置替换下面的示例值，执行对应的一组命令，再核验。若移动文件时就报错，先保持停机，检查新旧目录中的文件是否齐全，不要启动空库。

Docker：

```sh
(
set -e
target=.kiteline-restore.aBC123
docker compose stop server
docker compose run --rm --no-deps -T --entrypoint sh server -ec '
  cd /var/lib/kiteline
  test -f "$1/kiteline.sqlite" ||
    { echo "指定位置没有 kiteline.sqlite，没有移动任何数据。server 仍处于停止状态。" >&2; exit 1; }
  old=$(mktemp -d .kiteline-restore.XXXXXX)
  echo "原数据位置：$old"
  find . -mindepth 1 -maxdepth 1 ! -name ".kiteline-restore.*" -exec mv -t "$old" {} +
  find "$1" -mindepth 1 -maxdepth 1 -exec mv -t . {} +
  rmdir "$1"' sh "$target"
docker compose up -d server
)
```

原生：

```sh
(
set -e
target=/var/lib/kiteline-before.aBC123/data
if ! sudo test -f "$target/kiteline.sqlite"; then
  echo '指定位置没有 kiteline.sqlite。未移动数据，未执行停服。当前服务状态如下。' >&2
  sudo systemctl is-active kiteline-server >&2
  exit 1
fi
old=$(sudo mktemp -d /var/lib/kiteline-before.XXXXXX)
echo "原数据位置：$old/data"
sudo systemctl stop kiteline-server
sudo mv -T /var/lib/kiteline "$old/data"
sudo mv -T "$target" /var/lib/kiteline
sudo systemctl start kiteline-server
)
```

## 换 server 机器

**尽量保留原来的协议、主机名和端口。** 如果设备连接 server 的地址变了，就需要[重新绑定](devices.md#重新绑定)。停止 agent 会结束这台设备上的全部 Kiteline 终端和正在运行的定时任务。

1. 先保存网页里的修改。隔离外部访问，在原机上做[停机备份](#停机备份)。备份命令会重启 server，完成后用 `docker compose stop server` 或 `sudo systemctl stop kiteline-server` 再停一次，保持原机离线。
2. 新机也先隔离外部访问。两种部署都用原机的相同版本。Docker 带上 `compose.yaml` 和 `.env`（有的话），原生带上 `/etc/kiteline-server.env`。按新机调整监听地址后启动一次，不要设置新拥有者。安全传送备份，在新机上[恢复](#从备份恢复)，核对拥有者、设备和权限。
3. 将域名或反向代理指向新机。开放访问后，地址不变的设备会自动重连。地址变了的设备从新入口重新绑定，设备编号会变。按新编号[重新签发 CLI 凭据](cli.md#接入)，用新地址登录，并更新 `.kiteline.json`、脚本和收藏链接。

## 升级 server

保存网页里的修改。**先升级 server，刷新网页，再逐台[升级 agent](devices.md#升级-agent)。** server 停机时远程访问中断，设备上的终端和定时任务继续运行。版本不匹配时无法在网页管理计划，如需暂停请提前处理。停止 agent 会结束相应设备上的全部 Kiteline 终端和正在运行的任务。

Docker 部署在原部署目录中执行下列命令，升级到最新正式版。如果 `.env` 或 Shell 设置了 `KITELINE_VERSION`，先删除该设置或改成目标版本。**下载会替换 `compose.yaml`，命令先在当前目录另存一份原文件。** 如果改过这个文件，先用 `curl -fsSL -o compose.yaml.new` 加下方地址另行下载，合并自定义设置后再替换原文件。保留原 Compose 项目名和数据挂载，再执行下面两条 `docker compose` 命令。

```sh
backup=$(mktemp ./compose.yaml.XXXXXX) &&
cp compose.yaml "$backup" &&
curl -fsSLO https://github.com/Azure99/kiteline/releases/latest/download/compose.yaml &&
docker compose pull &&
docker compose up -d
```

原生部署执行下列命令，把 `X.Y.Z` 换成新版本，ARM64 主机把 `amd64` 改为 `arm64`。改过监听地址时，相应调整健康检查地址。

```sh
(
set -e
KITELINE_VERSION=X.Y.Z
KITELINE_ARCH=amd64
name="kiteline-server-$KITELINE_VERSION-linux-$KITELINE_ARCH"
curl -fLO "https://github.com/Azure99/kiteline/releases/download/v$KITELINE_VERSION/$name.tar.gz"
curl -fLO "https://github.com/Azure99/kiteline/releases/download/v$KITELINE_VERSION/$name.tar.gz.sha256"
sha256sum -c "$name.tar.gz.sha256"
stage=$(sudo mktemp -d /opt/kiteline-server-upgrade.XXXXXX)
echo "$stage"
sudo install -d -m 755 "$stage/new"
sudo tar -xzf "$name.tar.gz" --no-same-owner --strip-components=1 -C "$stage/new"
sudo "$stage/new/bin/kiteline-server" --version
sudo systemctl stop kiteline-server
sudo mv -T /opt/kiteline-server "$stage/previous"
if ! sudo mv -T "$stage/new" /opt/kiteline-server; then
    sudo mv -T "$stage/previous" /opt/kiteline-server
    sudo systemctl start kiteline-server
    exit 1
fi
sudo systemctl start kiteline-server
if ! curl -fs --retry 5 --retry-delay 1 --retry-connrefused http://127.0.0.1:8080/healthz; then
    echo '健康检查失败，请用 sudo journalctl -u kiteline-server 查看启动日志。' >&2
    exit 1
fi
)
```

原生升级会打印暂存目录，原程序保留在其中的 `previous/` 下。确认升级成功后可以删除这个暂存目录。

用 [`healthz`](reference.md#健康检查) 确认目标版本，然后刷新网页。同版本 agent 会自动重连，显示“版本不匹配”的设备需要升级 agent 才能连接。逐台确认设备恢复在线。

## 退回上一版

只在升级前停机保存了整套程序、配置和数据时，才按[退回步骤](devices.md#退回上一版)操作。只换回 server 程序可能读不了现有数据。
