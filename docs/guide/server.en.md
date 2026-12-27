# Deploy the server

[中文](server.md)

This guide explains how to deploy and maintain the server (`kiteline-server`), which provides the workbench web app, API, device connections and development-service proxy. Once deployed, follow [Connect devices](devices.en.md) to connect your first device.

## Runtime requirements

- The server runs on Linux amd64 or arm64, with two deployment options:
  - Docker image `ghcr.io/azure99/kiteline:<version>`. Each tag includes both amd64 and arm64.
  - Native release package `kiteline-server-<version>-linux-<architecture>.tar.gz`, available from [GitHub Releases](https://github.com/Azure99/kiteline/releases). It includes the official Node runtime, a dynamically linked build requiring glibc, and targets Ubuntu 24.04.
- The server provides HTTP only and does not manage TLS certificates. For HTTPS, place a reverse proxy in front of it; see [HTTPS and reverse proxies](#https-and-reverse-proxies).
- By default, the server accepts connections only at `127.0.0.1:8080`. For access from other machines, see [LAN access and ports](#lan-access-and-ports).
- The owner password, login sessions, CLI credentials and device registrations are stored in the server data directory (default `/var/lib/kiteline`). Only one server process can use a data directory at a time.
- The server must be deployed at the origin's root path; subpaths such as `https://example.com/kiteline/` are not supported.
- Server release packages and images contain agent release packages for every platform, so devices do not need access to GitHub when connecting or upgrading.

For server environment variables, see [Reference](reference.en.md#server-environment-variables).

## Deploy with Docker

Docker Engine and Docker Compose v2 or later (the `docker compose` command) are required. Run these commands on the server host as a user with Docker access (root or a member of the `docker` group).

1. Create a deployment directory and download `compose.yaml` from the latest stable release:

   ```sh
   mkdir -p ~/kiteline && cd ~/kiteline
   curl -fsSLO https://github.com/Azure99/kiteline/releases/latest/download/compose.yaml
   ```

   The downloaded file defaults to that release's image and keeps using that version on subsequent starts. Run all subsequent `docker compose` commands here.

2. Pull the image and start it:

   ```sh
   docker compose up -d
   docker compose logs server
   ```

   The `Kiteline setup token: …` log line contains the setup token (the UI's "Setup token"), needed for the next step. `Kiteline listening on http://0.0.0.0:8080` means the server has started listening.

3. Check that the server responds:

   ```sh
   curl -fsS http://127.0.0.1:8080/healthz
   ```

   See [Health check](reference.en.md#health-check) for the response format.

4. Open `http://127.0.0.1:8080` and set a password as described in [Set up the owner](#set-up-the-owner).

For custom settings, create `.env` in the same directory; Docker Compose reads it automatically. You can set `KITELINE_HTTP_BIND`, `KITELINE_HTTP_PORT`, `KITELINE_TRUST_PROXY_PROTO` and `KITELINE_TRUSTED_PROXIES` there. See [LAN access and ports](#lan-access-and-ports) and [HTTPS and reverse proxies](#https-and-reverse-proxies) for usage, and [Reference](reference.en.md#server-environment-variables) for defaults. After changing `.env`, run `docker compose up -d` again; Compose recreates the container with the new settings.

Compose uses the official GHCR image by default, and Docker selects the host architecture automatically. Set `KITELINE_VERSION` in `.env` to override the default version. For a locally built or fork image, also set `KITELINE_IMAGE` to its image path and `KITELINE_VERSION` to its tag. See [Build and release (Chinese)](../development/release.md#构建-linux-包与镜像) for local builds and tags.

Inside the container, the server runs as `kiteline` (UID 1000, GID 1000). Its data directory `/var/lib/kiteline` is in the Compose volume `server-data`. The Compose project is named `kiteline`, so Docker's actual volume name is `kiteline_server-data`. `docker compose down` keeps this volume; `docker compose down -v` deletes it and all server data. If you replace the volume with a host directory mount, that directory must be owned by `1000:1000`.

## Native deployment

Native deployment runs the server with systemd. Run the following commands in order, in the same shell on the server host, as a user with sudo access. Later steps use the variables set in step 1.

1. Select the release version and architecture, then install the runtime libraries. Replace `X.Y.Z` with the version to deploy, and `amd64` with `arm64` on an ARM64 host.

   ```sh
   KITELINE_VERSION=X.Y.Z
   KITELINE_ARCH=amd64
   sudo apt-get update && sudo apt-get install -y curl libstdc++6 libatomic1
   ```

2. Download the package and its checksum. Extract it into `/opt/kiteline-server` only if verification succeeds. Stop here on error.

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

3. Create a dedicated system user, `kiteline`, and a data directory it owns:

   ```sh
   sudo useradd --system --user-group --home-dir /var/lib/kiteline --shell /usr/sbin/nologin kiteline
   sudo install -d -o kiteline -g kiteline -m 700 /var/lib/kiteline
   ```

4. Download the systemd unit from the same repository tag (it is not included in the server release package), create the environment file, and start the server:

   ```sh
   sudo curl -fsSL -o /etc/systemd/system/kiteline-server.service \
     "https://raw.githubusercontent.com/Azure99/kiteline/v$KITELINE_VERSION/deploy/systemd/kiteline-server.service"
   echo 'KITELINE_TRUST_PROXY_PROTO=0' | sudo tee /etc/kiteline-server.env
   sudo systemctl daemon-reload
   sudo systemctl enable --now kiteline-server
   sudo journalctl -u kiteline-server
   ```

   `/etc/kiteline-server.env` must exist; its variables override settings with the same names in the unit. The `Kiteline setup token: …` log line contains the setup token.

5. Check the response with `curl -fsS http://127.0.0.1:8080/healthz`, then open `http://127.0.0.1:8080` and follow [Set up the owner](#set-up-the-owner).

## Set up the owner

The workbench has one account, the owner. Open any origin in a browser and use the setup token from the logs to set a password.

The setup token is printed only once, on the server's first startup, and expires after a limited time (see [Limits](reference.en.md#limits)). Restarting the server does not print it again. If it expires or is lost, generate another as described in [Reset the setup token or password](#reset-the-setup-token-or-password).

See [Limits](reference.en.md#limits) for the allowed password length and login lifetime, and [Sign in, devices and workspaces](usage.en.md#sign-in-devices-and-workspaces) for login scope.

If the server is on a remote host and listens only on `127.0.0.1`, you can use SSH port forwarding for initial setup: run `ssh -L 8080:127.0.0.1:8080 USER@SERVER_HOST` on your computer, then open `http://127.0.0.1:8080`. This address is accessible only from your computer. When connecting devices, open the workbench through an origin those devices can also reach; see [Connect using the web command](devices.en.md#connect-using-the-web-command).

## LAN access and ports

Direct HTTP sends passwords, login cookies, terminal content and files in plain text. Use [HTTPS](#https-and-reverse-proxies) on untrusted networks.

To allow HTTP access on a trusted LAN, bind to the server's LAN address. Replace `192.168.1.10` with that address.

- Docker publishes ports in a way that can bypass ufw or firewalld rules. Set `KITELINE_HTTP_BIND=192.168.1.10` in `.env` and run `docker compose up -d`. To change the port, also set `KITELINE_HTTP_PORT`, for example to `9080`.
- Native deployments use `KITELINE_LISTEN_ADDR=192.168.1.10:8080` in `/etc/kiteline-server.env`. Run `sudo systemctl restart kiteline-server` and allow the port through the firewall for your LAN.

Open `http://192.168.1.10:8080` from another machine, using the actual address and port. Binding to `0.0.0.0` also exposes the port on any public IPv4 interface.

Include the port in [`KITELINE_LISTEN_ADDR`](reference.en.md#server-environment-variables). Omitting it selects port 80. On systems that restrict ports below 1024, the service user may lack permission to bind to it. Browsers also block some ports, including 6000 and 6665 through 6669.

## HTTPS and reverse proxies

Provide HTTPS through your own reverse proxy, such as nginx or Caddy, forwarding HTTPS requests to the server's HTTP port.

First configure the server to trust the protocol header from the reverse proxy:

- Docker: set `KITELINE_TRUST_PROXY_PROTO=1` in `.env` and run `docker compose up -d`.
- Native: set `KITELINE_TRUST_PROXY_PROTO=1` in `/etc/kiteline-server.env` and run `sudo systemctl restart kiteline-server`.

With this set to `1`, the server also trusts `X-Forwarded-Proto` sent by directly connected clients. Therefore, only the reverse proxy should be able to access the HTTP port: keep the `127.0.0.1` binding or expose it only within the proxy's network.

To count setup and sign-in attempts by client IP, also set `KITELINE_TRUSTED_PROXIES` in the same environment file to the direct proxy IPs or CIDRs seen by the server, separated by commas. Use `127.0.0.1` when a proxy on the same host connects to a native server over IPv4 loopback. With Docker port forwarding, the peer may be a bridge address; use the actual network address rather than trusting all private networks. When a reverse proxy on the host connects through the port published on `127.0.0.1`, the peer is the gateway address of the Compose network; check it with `docker network inspect kiteline_default --format '{{range .IPAM.Config}}{{.Gateway}}{{end}}'`. `docker compose down` deletes this network, so check the address again after it is recreated. Restart the server after changing this setting.

The examples below overwrite the client's `X-Real-IP`. The server reads this single IP only from a trusted direct peer; a missing or invalid header makes setup and sign-in return 400.

For multiple proxies or a CDN, first configure [nginx realip](https://nginx.org/en/docs/http/ngx_http_realip_module.html) or [Caddy trusted proxies](https://caddyserver.com/docs/caddyfile/options#trusted-proxies) on the final proxy, then overwrite `X-Real-IP` with the trusted result; Caddy uses `{client_ip}` in that case. For appended `X-Forwarded-For` chains, use Caddy 2.8 or later and enable `trusted_proxies_strict` to avoid selecting a client-supplied leftmost address.

The reverse proxy must meet these requirements:

1. Forward the origin's entire root path `/`, including `/api/`, `/proxy/`, `/absproxy/`, `/downloads/` and installation scripts, preserving paths and query parameters.
2. Preserve `Host`, including non-default ports such as `kiteline.example.com:8443`.
3. Replace `X-Forwarded-Proto` with the single value `https`; do not append to an existing value.
4. Support WebSocket Upgrade.
5. Stream both requests and responses without buffering. SSE, downloads and uploads depend on this. Do not limit upload size, or set the limit no lower than the agent's `transferBytes`.
6. Set read and write timeouts no shorter than the longest operation deadline, such as `gitWriteTimeout` for Git writes. See [Limits](reference.en.md#limits) for values.
7. Do not automatically retry or replay requests, including after a reused upstream connection closes.
8. Preserve `Origin`, `Cookie` and `Set-Cookie` (the proxy's default behavior is sufficient).

If the server and proxy are in different network namespaces, the proxy must be able to reach the server's HTTP port. For a proxy on another host, bind the server to an address that host can reach. For a proxy in another container in the same Compose project, forward to `http://server:8080`. `127.0.0.1` inside another container refers to that container, not the host.

### nginx example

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

Place `map` in the `http` block (files under `conf.d` are inside it by default). Use `$http_host` for `Host`, because `$host` omits the port.

### Caddy example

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

Caddy obtains certificates automatically, preserves `Host`, replaces `X-Forwarded-Proto` with the actual scheme, and supports WebSocket. `flush_interval` delivers streaming responses promptly. `keepalive off` prevents upstream connection reuse, avoiding automatic request replay when a reused connection closes. `enable_full_duplex` lets the server respond before an upload completes.

This example requires an official Caddy release of 2.7.4 or later. Caddy 2.6.2 from the Ubuntu 24.04 and Debian 12 repositories does not support `enable_full_duplex`; install from Caddy's official repository.

### Multiple origins

One server can have several origins at once, such as `http://192.168.1.10:8080` on a LAN and `https://kiteline.example.com` publicly. Add sites to the reverse proxy; origins do not need to be registered with the server. See [Sign in, devices and workspaces](usage.en.md#sign-in-devices-and-workspaces) for login scope. A device connects only to the origin used when binding it. HTTP-to-HTTPS redirects work only for browsers; use the `https://` address directly when binding a device.

### Common errors

| Symptom or error                                                                    | What to check on the reverse proxy                                                                                                                                  |
| ----------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Setup or sign-in shows “This request is not allowed.” `[forbidden] Origin mismatch` | Preserve `Origin` and the original `Host`, including the port. Check that the server uses `KITELINE_TRUST_PROXY_PROTO=1` and the proxy forwards the correct scheme. |
| 400 `Invalid X-Forwarded-Proto`                                                     | Replace the header with a single `https` value. Do not append to it.                                                                                                |
| 400 `Invalid Host header`                                                           | Forward a single valid `Host` header.                                                                                                                               |
| 400 `Expected one valid X-Real-IP from the trusted proxy`                           | Have the trusted proxy overwrite `X-Real-IP` with a single valid client IP address.                                                                                 |
| The web app opens but terminals cannot connect or devices stay offline              | Enable WebSocket forwarding.                                                                                                                                        |
| Downloads or development pages hang, or large uploads fail                          | Disable request and response buffering and check the upload size limit.                                                                                             |

## Reset the setup token or password

Choose one block below and run it line by line. For Docker, use the original deployment directory. For a native installation, use the actual data directory. Stop the server first to avoid `database is locked`.

**Forgotten password.** Enter a new password when `reset-password` prompts you. A successful reset invalidates all browser sessions and CLI credentials. Sign in again and issue new credentials. Device bindings remain valid. If you see `Not initialized`, use the setup steps below.

Docker

```sh
docker compose stop server
docker compose run --rm --no-deps server reset-password
docker compose up -d server
```

Native

```sh
sudo systemctl stop kiteline-server
sudo -u kiteline /opt/kiteline-server/bin/kiteline-server reset-password --data-dir /var/lib/kiteline
sudo systemctl start kiteline-server
```

**Missing or expired setup token.** `setup-token` replaces the token with a new one that has the same lifetime as the initial token. If you see `Already initialized`, the owner already has a password. Use the password reset steps above.

Docker

```sh
docker compose stop server
docker compose run --rm --no-deps server setup-token
docker compose up -d server
```

Native

```sh
sudo systemctl stop kiteline-server
sudo -u kiteline /opt/kiteline-server/bin/kiteline-server setup-token --data-dir /var/lib/kiteline
sudo systemctl start kiteline-server
```

## Backup and restore

These commands back up the owner password, login sessions, CLI credentials and device registrations on the server. Back up each device's [agent data directory](reference.en.md#file-locations) separately for its binding credentials, workspaces and scheduled tasks. Use your usual backup process for project files.

### Back up with the server stopped

Choose the block for your installation. Both assume the default data directory. For Docker, run it in your deployment directory with the same Compose project and data mount. Each backup gets a new private directory under your home directory. The command prints the full path to the completed archive.

Docker

```sh
(
set -e
umask 077
dir=$(mktemp -d "$HOME/kiteline-backup.XXXXXX")
docker compose stop server
docker compose run --rm --no-deps -T --entrypoint sh server -ec '
  cd /var/lib/kiteline
  { test ! -L kiteline.sqlite && test -f kiteline.sqlite && test -s kiteline.sqlite; } ||
    { echo "kiteline.sqlite failed the file check. No backup was created. The server is still stopped." >&2; exit 1; }
  tar -czf - --exclude="./.kiteline-restore.*" .' > "$dir/data.part"
mv "$dir/data.part" "$dir/data.tar.gz"
echo "$dir/data.tar.gz"
docker compose start server
)
```

Native

```sh
(
set -e
umask 077
dir=$(mktemp -d "$HOME/kiteline-backup.XXXXXX")
sudo systemctl stop kiteline-server
sudo -u kiteline sh -ec '
  cd /var/lib/kiteline
  { test ! -L kiteline.sqlite && test -f kiteline.sqlite && test -s kiteline.sqlite; } ||
    { echo "kiteline.sqlite failed the file check. No backup was created. The server is still stopped." >&2; exit 1; }
  tar -czf - .' > "$dir/data.part"
mv "$dir/data.part" "$dir/data.tar.gz"
echo "$dir/data.tar.gz"
sudo systemctl start kiteline-server
)
```

**Stop on error or if no path is printed. Never use `data.part` as a backup.** If the server is down, run `docker compose start server` or `sudo systemctl start kiteline-server` to bring it back up. Check the logs to diagnose the failure.

### Restore from a backup

**Block external access until you finish verification.** Restoring reverts the server data to its state at backup time. Logins, CLI credentials and devices revoked since then may regain access. Use only a trusted offline backup and allow space for both copies.

Set `BACKUP` to the full path of your archive. The commands extract into a new directory and check for a nonempty regular database file before stopping the server. **Record the location printed for the original data.** Keep it until you confirm the restore. If extraction or the file check fails, the server stays up. Do not proceed if no location was printed.

For Docker, run the commands in your deployment directory with the same Compose project and data mount. Both copies stay on that volume. Subsequent backups exclude the saved `.kiteline-restore.*` directories.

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
    { echo "kiteline.sqlite in the backup failed the file check. The service was not stopped and the original data was not replaced." >&2; exit 1; }
  echo "$new"
  trap - EXIT' < "$BACKUP")
docker compose stop server
docker compose run --rm --no-deps -T --entrypoint sh server -ec '
  cd /var/lib/kiteline
  test -f "$1/kiteline.sqlite" ||
    { echo "kiteline.sqlite was not found there. No data was moved. The server is still stopped." >&2; exit 1; }
  old=$(mktemp -d .kiteline-restore.XXXXXX)
  echo "Original data: $old"
  find . -mindepth 1 -maxdepth 1 ! -name ".kiteline-restore.*" -exec mv -t "$old" {} +
  find "$1" -mindepth 1 -maxdepth 1 -exec mv -t . {} +
  rmdir "$1"' sh "$target"
docker compose up -d server
)
```

The native example renames `/var/lib/kiteline`. If this directory is a separate mount point, switch mounts as appropriate for your system instead.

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
  { echo 'kiteline.sqlite in the backup failed the file check. The service was not stopped and the original data was not replaced.' >&2; exit 1; }
trap - EXIT
old=$(sudo mktemp -d /var/lib/kiteline-before.XXXXXX)
echo "Original data: $old/data"
sudo systemctl stop kiteline-server
sudo mv -T /var/lib/kiteline "$old/data"
sudo mv -T "$target" /var/lib/kiteline
sudo systemctl start kiteline-server
)
```

**Verify the restore.** Check the version with [`healthz`](reference.en.md#health-check). Sign in again with the owner password from the time of the backup and check the device list and CLI credentials. If you see the setup page, do not set a new password. Remove devices and revoke credentials that should no longer have access. To invalidate all restored sessions and CLI credentials, [reset the password](#reset-the-setup-token-or-password). Reopen access only after verification. Devices first bound after the backup must be [bound again](devices.en.md#bind-again).

**Switch back.** If the switch completed but startup or verification failed, keep external access blocked. Substitute the original data location you recorded for the example value below. Run the matching block and verify again. If a file move itself failed, keep the server stopped and inspect both directories for missing files before starting it. Otherwise the server could start with an empty database.

Docker

```sh
(
set -e
target=.kiteline-restore.aBC123
docker compose stop server
docker compose run --rm --no-deps -T --entrypoint sh server -ec '
  cd /var/lib/kiteline
  test -f "$1/kiteline.sqlite" ||
    { echo "kiteline.sqlite was not found there. No data was moved. The server is still stopped." >&2; exit 1; }
  old=$(mktemp -d .kiteline-restore.XXXXXX)
  echo "Original data: $old"
  find . -mindepth 1 -maxdepth 1 ! -name ".kiteline-restore.*" -exec mv -t "$old" {} +
  find "$1" -mindepth 1 -maxdepth 1 -exec mv -t . {} +
  rmdir "$1"' sh "$target"
docker compose up -d server
)
```

Native

```sh
(
set -e
target=/var/lib/kiteline-before.aBC123/data
if ! sudo test -f "$target/kiteline.sqlite"; then
  echo 'kiteline.sqlite was not found there. No data was moved and no stop command was issued. Current service state follows.' >&2
  sudo systemctl is-active kiteline-server >&2
  exit 1
fi
old=$(sudo mktemp -d /var/lib/kiteline-before.XXXXXX)
echo "Original data: $old/data"
sudo systemctl stop kiteline-server
sudo mv -T /var/lib/kiteline "$old/data"
sudo mv -T "$target" /var/lib/kiteline
sudo systemctl start kiteline-server
)
```

## Move the server to another machine

**Keep the same scheme, hostname and port if you can.** If a device's address for the server changes, you must [bind the device again](devices.en.md#bind-again). Stopping the agent ends all Kiteline terminals and running scheduled tasks on that device.

1. Save unsaved work in the browser. Block external access and take an [offline backup](#back-up-with-the-server-stopped) on the original machine. The backup command restarts the server. Stop it again with `docker compose stop server` or `sudo systemctl stop kiteline-server` and keep it offline.
2. Keep external access to the new machine blocked. Use the same version as the original machine. For Docker, bring `compose.yaml` and `.env` if you have one. For a native deployment, bring `/etc/kiteline-server.env`. Adjust the listen address for the new machine, then start the server once without setting up a new owner. Transfer the backup privately, [restore it](#restore-from-a-backup) and verify the owner, devices and access permissions.
3. Point DNS or the reverse proxy at the new machine. Devices still using the same address reconnect automatically when you reopen access. For each changed address, use the new address to bind again. This gives the device a new ID. [Issue CLI credentials](cli.en.md#connect) for the new IDs and log in at the new address. Update `.kiteline.json`, scripts and bookmarks.

## Upgrade the server

Save any unsaved work in the browser. **Upgrade the server, reload the page, then [upgrade each agent](devices.en.md#upgrade-the-agent).** While the server is down, remote access stops but terminals and scheduled tasks keep running on the devices. You can’t manage schedules in the web app while versions differ. If you need to pause them, do so beforehand. Stopping an agent ends all Kiteline terminals and running tasks on its device.

For Docker, run the following commands in the original deployment directory to upgrade to the latest stable release. Remove any `KITELINE_VERSION` override in `.env` or the shell, or set it to the target version. **The download replaces `compose.yaml`. The command first saves a copy of the original in the current directory.** If you customized it, use `curl -fsSL -o compose.yaml.new` with the URL below instead. Merge your changes before replacing the original file. Keep the same project name and data mount, then run the two `docker compose` commands below.

```sh
backup=$(mktemp ./compose.yaml.XXXXXX) &&
cp compose.yaml "$backup" &&
curl -fsSLO https://github.com/Azure99/kiteline/releases/latest/download/compose.yaml &&
docker compose pull &&
docker compose up -d
```

For a native installation, run the following commands. Replace `X.Y.Z` with the new version, and `amd64` with `arm64` on an ARM64 host. Adjust the health check URL if you changed the listen address.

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
    echo 'Health check failed. Check startup logs with sudo journalctl -u kiteline-server.' >&2
    exit 1
fi
)
```

The native upgrade leaves the previous program in `previous/` under the printed staging directory. You can remove the staging directory once the upgrade is confirmed.

Check the target version at [`healthz`](reference.en.md#health-check) and reload the page. Agents on the same version reconnect automatically. Devices showing “Version mismatch” cannot reconnect until you upgrade their agents. Confirm that each device comes back online.

## Roll back to the previous version

Follow the [rollback steps](devices.en.md#roll-back-to-the-previous-version) only if you saved a complete offline copy of the programs, configuration and data before upgrading. An older server may be unable to read the current data.
