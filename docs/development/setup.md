# 源码开发

构建发布包见[构建与发布](release.md)。

## 环境要求

源码开发使用 Linux（x64 或 arm64）。原生组件的开发构建 `pnpm native:build` 只支持 Linux，Linux 源码 agent 和完整测试依赖它的输出。Windows CI 从同源构建的 agent ZIP 提取原生组件后运行源码测试，构建步骤见[构建与发布](release.md#构建-windows-组件)。

| 工具             | 要求                                                                                    |
| ---------------- | --------------------------------------------------------------------------------------- |
| Node             | 使用 [`package.json`](../../package.json) 的 `engines.node` 指定版本。                  |
| pnpm             | 使用 `package.json` 的 `packageManager` 指定版本，通过 Corepack 启用。                  |
| 原生组件构建     | C 编译器、`make`、`pkg-config`、libevent 与 ncurses 开发文件、`tic`、bison、curl、patch |
| 源码运行的 agent | 与设备相同的前置条件，见[支持的系统与准备](../guide/devices.md#支持的系统与准备)        |
| Docker           | 只在[本地 HTTPS](#本地-https) 和构建发布包时使用                                        |

在 Ubuntu 上安装原生组件构建所需的软件包（需要 root 权限）：

```sh
sudo apt-get update
sudo apt-get install -y build-essential pkg-config libevent-dev libncurses-dev ncurses-bin bison curl patch
```

启用 `package.json` 指定的 pnpm 版本：

```sh
corepack enable pnpm
```

Node 安装在系统目录（如 `/usr/bin`、`/usr/local/bin`）时，以 root 权限执行该命令。

## 安装依赖

在仓库根目录执行：

```sh
pnpm install --frozen-lockfile
pnpm native:build
```

`pnpm native:build` 生成源码 agent 和测试所需的 `dist/native/`；开发构建动态链接系统的 libevent 和 ncurses。

修改原生源码、tmux 补丁、terminfo 或固定的 tmux/rg 输入后，重新运行 `pnpm native:build`。它每次重新编译 tmux，下载缓存见[缓存与清理](release.md#缓存与清理)。

## 本地运行

server 的默认数据目录 `/var/lib/kiteline` 通常不可写，开发时用 `KITELINE_DATA_DIR` 指定一个目录，在仓库根目录执行：

```sh
KITELINE_DATA_DIR=/var/tmp/kiteline-dev/server pnpm dev
```

`pnpm dev` 先编译一次，再持续编译源码、自动重启 `127.0.0.1:8080` 的 server，并在 `http://localhost:5173` 提供工作台热更新和 server 请求代理，入口见 [`scripts/dev/run.mjs`](../../scripts/dev/run.mjs)。本机的 8080 和 5173 端口需要空闲。按 Ctrl-C 或任一子进程退出都会结束整个开发环境。

编译后用 `pnpm cli --help` 查看[远程 CLI](../guide/cli.md) 用法。测试登录、退出时，另开开发终端，执行 `unset KITELINE_URL KITELINE_TOKEN` 和 `export KITELINE_CLI_HOME=/var/tmp/kiteline-dev/cli`，只用开发 server 签发的凭据，以免覆盖或撤销日常凭据。

server 首次启动时在输出中打印 `Kiteline setup token: …`。打开 `http://localhost:5173`，输入该 token 并设置密码。token 过期或丢失时，先停止 `pnpm dev`，再生成新的 token：

```sh
KITELINE_DATA_DIR=/var/tmp/kiteline-dev/server pnpm server setup-token
```

忘记密码时把 `setup-token` 换成 `reset-password`。两个命令的使用条件和效果见[重置初始化 token 与密码](../guide/server.md#重置初始化-token-与密码)。

### 运行源码中的 agent

源码运行的 server 没有发布包中的 `downloads/` 目录，网页上的“复制接入命令”和升级命令无法下载 agent。开发时直接运行源码中的 agent：

1. 在工作台点击“绑定设备”，平台选择 Linux，展开“已安装，仅绑定”。命令中 `printf '%s\n'` 后面引号内的值就是绑定码。
2. 另开一个终端，以当前用户在仓库根目录执行：

   ```sh
   export KITELINE_AGENT_HOME=/var/tmp/kiteline-dev/agent
   pnpm agent check
   pnpm agent bind --if-unbound --server http://localhost:5173
   pnpm agent run
   ```

   首次绑定时在 `Binding code:` 后输入绑定码。已绑定到这个 server 时直接运行 `pnpm agent run`。`run` 在前台运行 agent，按 Ctrl-C 停止。

`pnpm agent` 运行 `packages/agent/dist/main.js`，并从仓库根目录的 `dist/native/` 读取 tmux、rg 等组件。修改 agent 代码后，等 `tsc -b --watch` 完成编译，再停止并重新运行 agent。停止会结束这台设备上的全部终端和正在运行的定时任务。

不设置 `KITELINE_AGENT_HOME` 时，agent 使用 `~/.local/share/kiteline-agent`，与同一用户安装的 agent 的默认数据目录相同。开发时设置单独的目录，避免两者共用设备身份和工作区登记。

## 本地 HTTPS

用 Caddy 在本机提供 `https://localhost:8443`，可以检查工作台经过 HTTPS 反向代理时的行为。[`scripts/dev/Caddyfile`](../../scripts/dev/Caddyfile) 把 server 的路径直接转发到 `127.0.0.1:8080`，其余请求转发到 Vite。

1. 启动开发环境时增加 `KITELINE_TRUST_PROXY_PROTO=1`：

   ```sh
   KITELINE_TRUST_PROXY_PROTO=1 KITELINE_DATA_DIR=/var/tmp/kiteline-dev/server pnpm dev
   ```

   请求没有 `X-Forwarded-Proto` 时，server 按 HTTP 处理，所以 `http://localhost:5173` 入口照常可用。

2. 另开一个终端，在仓库根目录运行 Caddy：

   ```sh
   docker run --rm --name kiteline-dev-caddy --network host \
     -v "$PWD/scripts/dev/Caddyfile:/etc/caddy/Caddyfile:ro" \
     -v /var/tmp/kiteline-dev/caddy:/data caddy:2.10.2
   ```

3. Caddy 启动后在 `/var/tmp/kiteline-dev/caddy/caddy/pki/authorities/local/root.crt` 生成本地根证书。该文件由容器内的 root 用户创建，复制一份当前用户可读的副本：

   ```sh
   sudo install -m 0644 /var/tmp/kiteline-dev/caddy/caddy/pki/authorities/local/root.crt /var/tmp/kiteline-dev/caddy-root.crt
   ```

4. 把 `/var/tmp/kiteline-dev/caddy-root.crt` 导入浏览器或操作系统的受信任根证书，然后打开 `https://localhost:8443`。

5. agent 通过 HTTPS 入口绑定时，Node 也要信任这张根证书。使用单独的 agent 数据目录：

   ```sh
   export KITELINE_AGENT_HOME=/var/tmp/kiteline-dev/agent-https
   export NODE_EXTRA_CA_CERTS=/var/tmp/kiteline-dev/caddy-root.crt
   pnpm agent bind --if-unbound --server https://localhost:8443
   pnpm agent run
   ```

正式部署的反向代理要求见 [HTTPS 与反向代理](../guide/server.md#https-与反向代理)。

## 检查与测试

| 命令                | 内容                               |
| ------------------- | ---------------------------------- |
| `pnpm format:check` | 检查格式；`pnpm format` 会改写文件 |
| `pnpm lint`         | 运行 ESLint                        |
| `pnpm typecheck`    | 检查源码、测试和工作台的类型       |
| `pnpm test`         | 运行常规自动测试，不启动浏览器     |
| `pnpm test:browser` | 先构建，再用真实浏览器检查工作台   |
| `pnpm build`        | 编译各包并构建工作台               |

完整的 `pnpm test` 需要先执行[安装依赖](#安装依赖)中的命令和 `pnpm build`，并使用 Git 2.25.0 及以上版本。需要 root 的安装和维护用例在普通用户下跳过；CI 另以 root 运行这些测试文件，命令见 [`build.yml`](../../.github/workflows/build.yml)。

只运行部分测试时，把文件或目录传给 `pnpm test`，例如 `pnpm test packages/agent/test/git-read.test.ts`。

修改工作台布局、焦点、滚动或[浏览器测试覆盖的流程](../../scripts/browser/workbench.test.ts)后，以及发布验收时，另跑 `pnpm test:browser`。先按[安装依赖](#安装依赖)准备原生组件并安装 Chrome。使用 Chromium 时，可用 `KITELINE_BROWSER` 指定可执行文件的绝对路径。

CI 的检查范围见[GitHub Actions](release.md#github-actions)。

## 手工验证

按改动范围在下表的环境中验证：

| 改动范围                               | 验证环境                                                                                      |
| -------------------------------------- | --------------------------------------------------------------------------------------------- |
| 工作台界面                             | 当前版本的桌面 Chrome 和 Chromium 111；分别检查桌面布局和手机布局，并完整走一遍涉及的操作流程 |
| 终端输入、输入法、软键盘、剪贴板、全屏 | Android 手机上的 Chrome                                                                       |
| Windows 上的文件操作与安装流程         | Windows 11，工作区位于本地 NTFS 卷，使用最终发布包                                            |
| 安装、升级、卸载、原生组件或构建输入   | 每个受影响的平台，使用最终发布包                                                              |

最终发布包指 `pnpm package` 或 CI 完整构建产生的压缩包，构建方法见[构建与发布](release.md)。支持的浏览器见[使用工作台](../guide/usage.md#登录设备与工作区)，Chromium 111 兼容的实现见[浏览器兼容](../design/architecture.md#浏览器兼容)；各平台支持的系统版本见[支持的系统与准备](../guide/devices.md#支持的系统与准备)。
