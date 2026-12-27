# Reference

[中文](reference.md)

This reference covers `kiteline-server` and `kiteline-agent` commands, configuration, limits and troubleshooting for deployers. For procedures, see [Deploy the server](server.en.md), [Connect devices](devices.en.md) and [Use the workbench](usage.en.md).

## kiteline-server commands

```text
kiteline-server [serve | setup-token | reset-password] [--data-dir DIR]
kiteline-server --version
kiteline-server --help
```

| Command or option | Purpose                                                                        |
| ----------------- | ------------------------------------------------------------------------------ |
| `serve`           | Start the server; the default when no subcommand is supplied                   |
| `setup-token`     | Generate a new setup token and print only the token                            |
| `reset-password`  | Reset the owner password and invalidate all login sessions and CLI credentials |
| `--data-dir DIR`  | Data directory for this invocation; overrides `KITELINE_DATA_DIR`              |
| `--version`       | Print the version; cannot be combined with a subcommand or `--data-dir`        |

Run `kiteline-server --help` on its own to see usage. Unknown arguments or subcommands print an error and exit with status 1.

- `serve` stops on `SIGINT` or `SIGTERM`.
- `reset-password` prompts `New password: `. Terminal input is not echoed; you can also pass one password line on stdin.
- Every command except `--version` and `--help` opens the SQLite database exclusively. Stop the server before direct reads or maintenance. See [Reset the setup token or password](server.en.md#reset-the-setup-token-or-password) for usage conditions and Docker and native procedures.

The Docker image's `ENTRYPOINT` is `kiteline-server`, with default argument `serve`, so pass the subcommand after the service name in `docker compose run`. Run in the directory containing `compose.yaml`, with the same `KITELINE_VERSION` and `KITELINE_IMAGE` settings used to start the server.

### Health check

`GET /healthz` returns `{"status":"ok","version":"<version>"}` without sign-in, for monitoring and reverse-proxy health checks.

## kiteline-agent commands

On Linux and macOS, the public launcher is `/usr/local/bin/kiteline-agent`; use this absolute path with `sudo`. On Windows, `kiteline-agent` uses the system installation. To run directly from an extracted archive, use `.\command\kiteline-agent.exe` followed by the subcommand. On any platform, when running from an extracted archive, use the same path in place of `kiteline-agent` in verification commands. Installation, upgrades and uninstallation use separate PowerShell commands; see [Upgrade the agent](devices.en.md#upgrade-the-agent) and [Uninstall](devices.en.md#uninstall). You can also use the full script entry for complex arguments, for example:

```powershell
& (Join-Path $PSHOME $(if ($PSVersionTable.PSVersion.Major -eq 5) { 'powershell.exe' } else { 'pwsh.exe' })) -NoProfile -ExecutionPolicy Bypass -File (Join-Path ([Environment]::GetFolderPath('CommonApplicationData')) 'kiteline-agent/kiteline-agent.ps1') doctor
```

You can use the full invocation above for capture, pipelines or redirection. Use the executable for `run`. Reusing the script arguments above would pass `Bypass` to terminals and scheduled tasks.

Running `kiteline-agent` with no arguments, or with `--help` or `-h` alone, prints a subcommand summary; `--version` alone prints its version. Unknown commands and unsupported arguments exit 2. `check`, `doctor`, `run`, and the workspace, terminal and schedule commands provide offline `--help`; check and doctor also accept `--json`. Arguments for maintenance commands are listed below.

| Command                      | Options                                                                                                                                                        | Run as                | Agent process           |
| ---------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------- | ----------------------- |
| `install`                    | `--user PROJECT_USER`; Windows also accepts `--data-dir PATH`, `--run-dir PATH`                                                                                | root or administrator | Irrelevant              |
| `upgrade`                    | `--archive FILE` (required), `--yes`                                                                                                                           | root or administrator | All must be stopped     |
| `uninstall`                  | `--yes`                                                                                                                                                        | root or administrator | All must be stopped     |
| `check`                      | `--help`, `--json`                                                                                                                                             | Project user          | Irrelevant              |
| `bind`                       | `--server URL` (required), `--if-unbound`                                                                                                                      | Project user          | Must be stopped         |
| `run`                        | `--help`                                                                                                                                                       | Project user          | Started by this command |
| `doctor`                     | `--help`, `--json`                                                                                                                                             | Project user          | Optional                |
| `guide`                      | `--json`                                                                                                                                                       | Project user          | Irrelevant              |
| `targets` / `shortcuts list` | `--json`                                                                                                                                                       | Project user          | Must be running         |
| `workspace add [PATH]`       | `--name NAME`, `--json`                                                                                                                                        | Project user          | Must be running         |
| `workspace remove`           | `--workspace ID`, `--json`                                                                                                                                     | Project user          | Must be running         |
| `workspace list`             | `--json`                                                                                                                                                       | Project user          | Must be running         |
| `terminal list`              | `--workspace WORKSPACE_ID`, `--json`                                                                                                                           | Project user          | Must be running         |
| `terminal create`            | `--workspace`, `--name`, `--shortcut` / `--command`, `--wait`, `--timeout-ms`, `--tail`, `--attrs`, `--json`                                                   | Project user          | Must be running         |
| `terminal end`               | `--workspace`, `--session`, `--json`                                                                                                                           | Project user          | Must be running         |
| `terminal snapshot`          | `--workspace`, `--session`, `--tail N`, `--attrs`, `--json`                                                                                                    | Project user          | Must be running         |
| `terminal send`              | `--workspace`, explicit `--session`, one of `--text`/`--paste`/`--key`, `--enter`, `--if-input EPOCH:INPUTSEQ`, `--timeout-ms N`, `--json`                     | Project user          | Must be running         |
| `terminal wait`              | `--workspace`, `--session`, `--after EPOCH:SEQ`, `--any SID=EPOCH:SEQ,…`, `--contains TEXT`, `--quiet-ms N`, `--timeout-ms N`, `--tail N`, `--attrs`, `--json` | Project user          | Must be running         |
| `schedule …`                 | See [Scheduled tasks: command line](scheduled-tasks.en.md#command-line)                                                                                        | Project user          | Must be running         |

The project user is the account recorded at installation. Other accounts receive `Use project user PROJECT_USER to run this command` after installation.

### Installation and maintenance

For procedures, prerequisites and data effects, see [Manual installation](devices-advanced.en.md#manual-installation), [Upgrade the agent](devices.en.md#upgrade-the-agent) and [Uninstall](devices.en.md#uninstall).

### Binding and running

- `check` checks bundled components, [system prerequisites](devices.en.md#supported-systems-and-prerequisites), data and runtime directory writability, and runtime path length. Success prints `Setup checks passed.` Otherwise it lists failures and exits nonzero.
- `bind --server URL` registers this machine as a device with a single-use binding code. Enter it at `Binding code: ` or supply it on stdin. `URL` must use `http://` or `https://`; the agent stores only the scheme, host and port. The device name comes from its hostname. `--if-unbound` exits with an error if already bound, preserving the existing identity.
- `run` starts the agent in the foreground, connects to the server and begins scheduled-task execution. Linux/macOS stop on `SIGINT`, `SIGTERM` or `SIGHUP`; Windows stops on Ctrl-C or Ctrl-Break. During normal shutdown, the agent tries to end all terminal sessions and active scheduled-task runs. If cleanup fails, check for [leftover terminal sessions](#clean-up-leftover-terminal-sessions). For persistent background use, see [Run in the background](devices.en.md#run-in-the-background).
- `doctor` reports `[ok]`, `[warn]` and `[error]` checks, exiting with status 1 if any is `[error]`. With an agent running, it reports that agent's actual environment: version, server connection, recorder, scheduled tasks, Git configuration sources and `SSH_AUTH_SOCK`. Without one, it checks only installation and configuration files and reports `Runtime environment has not been checked`.

### Terminals and workspaces

- `workspace list` lists workspace IDs, names and paths. `workspace add [PATH]` registers an existing directory (default: cwd); `workspace remove --workspace ID` removes its registration, keeping files. The command returns `busy` while the workspace still has registered terminals.
- `targets` lists the local device ID and its workspaces. `shortcuts list` lists shortcut IDs, names and commands; new devices include `claude`, `codex` and `opencode`.
- `terminal list` separates registered terminals (`sessions`) from recent exits (`ended`). Without `--workspace`, the local command lists all workspaces. Both groups include session and workspace IDs, names and available input and output times (`lastInputAt`, `lastOutputAt`). Exit records also include `endedAt`, `exitCode` and `explicit`. Text shows these times in UTC. JSON uses the device clock in Unix milliseconds.
- Each entry in `sessions` shows registration and recording state. If the device cannot read activity times for a terminal, that entry shows `unavailable` and includes `activityUnavailable: true` in JSON. After a successful read, a missing timestamp means that activity has never occurred. Text shows `never`.
- The browser and both CLIs show the same program report. In JSON, `status` includes its message, source and start time `receivedAt` in Unix milliseconds on the device. An empty `programId` identifies the main program. A nonempty ID identifies a child task. Without program records, text shows `no status reported` and JSON gives `programStatus` as `null` or `{"states":[],"records":0}`.
- Questions appear only in program reports. In `ended`, `status` shows the report in effect just before exit, labeled `Before exit` in text. A question there no longer needs an answer.
- Remote `kiteline` lists pending ordinary notifications under `pendingNotice` in `sessions`. Local `kiteline-agent` and both commands’ exit records use `lastNotice` for the ordinary notification kept by the device. This history can remain after you clear the notification.
- `terminal create` creates a session without requiring an interactive terminal. `--command STRING` passes the string unchanged to the configured login shell; it is mutually exclusive with `--shortcut`. The target agent's environment is used. Caller variables are not transferred, and login startup output shares the screen.
- `terminal create --wait` creates a session and then uses an unfiltered `terminal wait`. As soon as creation is confirmed, it writes `sessionId=ID` to stderr in text and JSON modes. stdout holds only the final result; merging stderr into it breaks JSON parsing. Ended results retain the ID and actual exit information without the stale session state from creation; timeout and partial results keep confirmed session information. Before exit is confirmed, an observation failure after creation returns partial, the ID, the original error, and a verification command. Do not create another copy.
- By default, `terminal wait` waits for process exit. If recording is unavailable, this wait continues until exit or the deadline and reports `recording_unavailable` if recording is still unavailable at timeout. All waits default to 60 seconds. `--timeout-ms` accepts any positive safe integer in milliseconds.
- In every `terminal wait` mode, the timeout covers the entire observation. After the timeout, remote `kiteline` allows up to 5 more seconds for a wait reply and local `kiteline-agent` allows up to 250 more milliseconds. The CLI also exits 0 when the program exits with a nonzero code or the wait times out with a screen. A timeout reply with a screen includes `reason=timeout`, the screen and program status. If the device never replies, the command returns `failed [timeout]` and exits 1. Timeouts and observation failures after session selection include a verification command to continue waiting. The command uses the top-level JSON envelope field `verification`, or the stderr label `Verification command:` in text mode. Execute the printed command unchanged to retain the wait kind, options, and target.
- `--after EPOCH:SEQ` waits for a new report, notice, quiet after output, or exit. Use `--any SID=EPOCH:SEQ,SID=EPOCH:SEQ` for multiple sessions in one workspace on one device. List each session once. Both forms accept `--quiet-ms` from 1 to 10000 milliseconds, default 300. Both local and remote commands accept up to 32 sessions per `--any` call. Each session uses one remote wait slot when run through the server. A full connection returns `busy`. For specific text use `--contains TEXT`. See [examples](cli.en.md#operate-terminals-with-short-commands).
- `terminal end --workspace W --session S` ends the selected session and its programs without confirmation. Both entries require explicit `--session` for send/end. A `partial` result with `ended: true` means the program exited but tmux cleanup failed.
- `guide` prints the version's agent workflow guide in English; it is also available in the remote CLI.

The launcher refuses to run a command if the working directory was moved or replaced during creation. If the agent confirms that the program never started, creation returns `failed` (exit 1) without a verification command.

If creation is unconfirmed (`unknown`, exit 3), the program may have run even if a startup check failed (`unsupported`). Before retrying, run `terminal list`. If you received a session ID, run the second command to look up the retained exit result by ID even if the session is no longer listed. If you used `--wait` at creation, the second command waits for exit using `terminal wait` with your original `--timeout-ms`, `--tail` and `--attrs` options. Otherwise, it uses `terminal snapshot`. Finding neither the session nor an exit result does not prove that the command never ran.

Both verification commands include `--json`. Read them from stderr in text mode or from the top-level JSON fields `verification` and `sessionVerification`, respectively. When the CLI reports a failed startup check (`unsupported`), `verificationNote` gives the retry warning.

Only entries in `sessions` count toward the limit and block workspace removal. After the agent confirms that the program has exited, the entry stays in `sessions` with `state` set to `ended` until cleanup finishes. You can only read the exit result with `terminal snapshot` or `terminal wait`, or repeat `terminal end`. The agent also retries cleanup.

If retries fail, save any exit results you need, then restart the agent to release the registration. Restarting interrupts other terminals and active scheduled tasks and discards exit results held in memory. If shutdown reports a cleanup failure, wait for the old agent to exit before starting it again. The original tmux process may survive a restart. See [Clean up leftover terminal sessions](#clean-up-leftover-terminal-sessions).

Kiteline terminals provide `KITELINE_WORKSPACE_ID` and `KITELINE_SESSION_ID`. Explicit options override these IDs. Local `terminal snapshot` and `terminal wait` can use both defaults. Local `terminal create` and `workspace remove` require `--workspace`. Local `terminal send` and `terminal end` require both `--workspace` and `--session`. Remote `kiteline` reads default targets from cwd `.kiteline.json`, except for [the here command](cli.en.md#start-in-the-current-local-directory). See [the CLI guide](cli.en.md#select-targets).

After confirmed session termination, wait/snapshot can return `ended` with `exitCode` (or null when unknown), `explicit`, an optional final screen, and any `snapshotError` diagnostic. An explicit end can omit final output written after recording stopped; a normal explicit end does not include `snapshotError`. If the recorder cannot confirm that it read the last output before termination, even a returned screen carries a `snapshotError` warning that the end may be incomplete. The agent keeps the last 64 exit results in memory in session removal order. They do not expire until restart. A creation known never to have started a program takes no slot. Each result is limited to 512 KiB of UTF-8 JSON. Oversized screens lose whole rows from the top, reported by `screenOmitted`. Only the final screen is retained, without scrollback; valid `--tail` does not change it. `--attrs` requests retained style attributes. `not_found` does not prove the underlying program exited. `explicit=true` means the program was still running when explicitly terminated; false means no explicit termination of a running program was confirmed, including natural exits and unknown termination causes. Text diagnostics mark a missing final screen with `snapshot=unavailable`. All requests share the retained styled-screen budget, so omitting `--attrs` does not recover discarded rows. Write complete output to a workspace file when needed.

Management calls exit 0 on success, 1 for device failures (including `invalid_argument`) and partial results, 2 for local usage/configuration errors, and 3 for unconfirmed outcomes. The child's `exitCode` is data, not the CLI's exit status. With `--json`, stdout contains `{outcome,result}` or `{outcome,error,result?}`. Text errors use `outcome [code] message` on stderr. Terminal reads and waits return `failed [offline]`, exit 1, and a verification command when the server reports the device offline. Local IPC connection failures are also reported as `offline`. Network I/O failures between the remote CLI and server keep their original I/O error. A sent write request that loses its acknowledgement still returns `unknown` and exits 3. An observation failure after confirmed creation still returns `partial` with session information. Unknown outcomes include a verification command; inspect before repeating. For `recording_unavailable`, see [When recording is unavailable](cli.en.md#when-recording-is-unavailable).

## Server environment variables

| Variable                     | Default             | Description                                          |
| ---------------------------- | ------------------- | ---------------------------------------------------- |
| `KITELINE_LISTEN_ADDR`       | `127.0.0.1:8080`    | Listen address as `HOST:PORT`; IPv6 uses `[::]:8080` |
| `KITELINE_DATA_DIR`          | `/var/lib/kiteline` | Server data directory                                |
| `KITELINE_TRUST_PROXY_PROTO` | `0`                 | `1` uses the reverse proxy's `X-Forwarded-Proto`     |
| `KITELINE_TRUSTED_PROXIES`   | Empty               | Trusted direct proxies for setup/sign-in source IP   |

- Omitting the port in `KITELINE_LISTEN_ADDR` uses port 80. The Docker image sets `0.0.0.0:8080`; the repository's systemd example sets `127.0.0.1:8080`, overridable in `/etc/kiteline-server.env`.
- `KITELINE_TRUST_PROXY_PROTO` accepts only `0` or `1`. Other values prevent startup with `KITELINE_TRUST_PROXY_PROTO must be 0 or 1`. See [HTTPS and reverse proxies](server.en.md#https-and-reverse-proxies) for when to use `1`.
- `KITELINE_TRUSTED_PROXIES` accepts comma-separated IPs/CIDRs and trusts no proxies by default; invalid IP/CIDR entries prevent startup. It controls source identification for setup and sign-in only; `KITELINE_TRUST_PROXY_PROTO` controls the protocol header separately.

The repository's original `deploy/compose.yaml` also reads:

| Variable                     | Default                    | Description                                                                                 |
| ---------------------------- | -------------------------- | ------------------------------------------------------------------------------------------- |
| `KITELINE_VERSION`           | None                       | Image tag: release version for official images, `<version>-<architecture>` for local builds |
| `KITELINE_IMAGE`             | `ghcr.io/azure99/kiteline` | Image path; can be local `kiteline-server` or a fork image                                  |
| `KITELINE_HTTP_BIND`         | `127.0.0.1`                | Host address for the published port                                                         |
| `KITELINE_HTTP_PORT`         | `8080`                     | Host port, mapped to container port 8080                                                    |
| `KITELINE_TRUST_PROXY_PROTO` | `0`                        | Passed to the server inside the container                                                   |
| `KITELINE_TRUSTED_PROXIES`   | Empty                      | Passed to the server inside the container                                                   |

The `compose.yaml` release attachment pins the default `KITELINE_VERSION` to that release. When using the repository's source file directly, you must set it, or Compose reports `Set KITELINE_VERSION to the release version`.

## Agent environment variables

| Variable                 | Default                                                                                                  | Description          |
| ------------------------ | -------------------------------------------------------------------------------------------------------- | -------------------- |
| `KITELINE_AGENT_HOME`    | Linux/macOS: `<project user HOME>/.local/share/kiteline-agent`; Windows: `%LOCALAPPDATA%\kiteline-agent` | Agent data directory |
| `KITELINE_AGENT_RUN_DIR` | `<agent data directory>/run`                                                                             | Runtime directory    |

The installed command resolves directories in this order, with the first value found taking precedence; a command run from the unpacked directory uses only item 1, with defaults based on its own `HOME` on Linux/macOS or the current user's LocalAppData on Windows:

1. Process environment variables `KITELINE_AGENT_HOME` and `KITELINE_AGENT_RUN_DIR`.
2. `/etc/kiteline-agent.env` on Linux/macOS; directories written by `install` in `installation.json` on Windows.
3. The defaults above. On Linux/macOS, HOME comes from the project user in the installation record, regardless of the command's `HOME` environment variable.

`run`, local commands and background services must resolve the same directories, or local commands cannot find the agent. Runtime path length is limited (see [Limits](#limits)); exceeding it reports `KITELINE_AGENT_RUN_DIR is too long`.

Unset both variables in the current shell before running the web-generated install command or Windows upgrade command, or it reports `… uses the installation configuration`. Customize directories through the [directory configuration file](#directory-configuration-file) on Linux/macOS, and `install --data-dir`/`--run-dir` on Windows.

### Directory configuration file

`install` creates this file if absent, writing one comment and `KITELINE_AGENT_HOME`; existing content is unchanged. In either case, it sets owner `root`, group to the project user's primary group, and permissions to `0640`. Editing requires root. The agent reads only `KITELINE_AGENT_HOME` and `KITELINE_AGENT_RUN_DIR`, ignoring other lines:

```sh
# Replace with the actual directories
KITELINE_AGENT_HOME="/srv/kiteline/agent"
KITELINE_AGENT_RUN_DIR="/srv/kiteline/run"
```

Each key may appear at most once. The entire line must be `KEY="/absolute/path"`, starting in the first column, without `export`, with a double-quoted path containing no quotes or backslashes and no trailing comment. An invalid format makes agent commands fail with this rule in the error. Set other service environment variables in the service configuration; see [Run in the background](devices.en.md#run-in-the-background).

### Other variables

| Variable                                                                 | Purpose                                                                                                                                                                                     |
| ------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `HTTPS_PROXY`, `HTTP_PROXY`, `ALL_PROXY`, `NO_PROXY` and lowercase forms | Outbound proxies for agent-to-server connections; see [Outbound proxies and certificates](devices-advanced.en.md#outbound-proxies-and-certificates)                                         |
| `NODE_EXTRA_CA_CERTS`                                                    | CA certificate file for a server certificate issued by a private CA, on Linux/macOS only; see [Outbound proxies and certificates](devices-advanced.en.md#outbound-proxies-and-certificates) |
| `LANG`, `LC_ALL`, `LC_CTYPE`                                             | `check` and `doctor` require UTF-8                                                                                                                                                          |
| `PATH`                                                                   | Used to locate Git, SSH and Windows `pwsh.exe`                                                                                                                                              |
| `SSH_AUTH_SOCK`                                                          | On Linux/macOS, `doctor` checks that it points to an accessible socket; Git uses it for SSH agent access                                                                                    |

Terminal sessions and scheduled tasks inherit the agent process's environment. Restart the agent after environment changes. **Restarting ends all terminals and running scheduled tasks on this device.** Save your work first.

## Agent configuration file

`config.json` is in the agent data directory and is not created automatically. It is a JSON object with optional `shell` and `limits` keys:

```json
{
  "shell": "/bin/bash",
  "limits": {
    "editorBytes": 4194304,
    "taskRunsPerDevice": 8
  }
}
```

`run` reads it only at startup; restart the agent for changes to take effect. **Restarting ends all terminals and running scheduled tasks on this device.** Save your work first. Other commands that read configuration, such as `bind`, `terminal` and `schedule`, also fail if it is invalid. Invalid values report `Invalid <key>`; with no running agent, `doctor` reports a `Configuration on disk` error.

### Shell

`shell` sets the absolute path to the shell for terminal sessions and scheduled tasks. Linux and macOS default to the project user's login shell in the system account database, falling back to `/bin/sh` if unavailable.

On Windows, if you omit `shell`, the agent looks for `pwsh.exe` in `PATH` order. If Windows denies access to file information for a link, the agent skips it and keeps looking. This can affect the app execution alias under `WindowsApps` for the MSIX version of PowerShell 7 installed by WinGet. If no match remains, the agent uses Windows PowerShell 5.1. If the selected program fails to start or its version is unsupported, the agent reports an error. An explicitly configured path never falls back.

Installing or removing pwsh from `PATH` can change the default shell and how existing tasks run after the agent restarts. To keep using PowerShell 7, extract Microsoft's PowerShell 7 ZIP for Windows x64 and set the actual path in `config.json`, for example `"shell": "C:\\Tools\\PowerShell\\pwsh.exe"`.

Avoid both the MSIX app execution alias and the versioned installation path. The alias can fail with `EACCES`. Even if PowerShell starts from the installation path, it and its child processes may keep running after a scheduled task reports “Stopped”.

| Use              | Linux/macOS         | Windows                                             |
| ---------------- | ------------------- | --------------------------------------------------- |
| Terminal session | `SHELL -l`          | `SHELL -NoLogo`                                     |
| Shortcut         | `SHELL -lc COMMAND` | `SHELL -NoLogo -Command COMMAND`                    |
| Scheduled task   | `SHELL -c COMMAND`  | `SHELL -NoProfile -NonInteractive -Command COMMAND` |

Windows PowerShell 5.1 Desktop and PowerShell 7.x starting at 7.4 are supported. Both `check` and agent startup verify this. See [Execution environment](scheduled-tasks.en.md#execution-environment) for scheduled tasks.

### Limit settings

Every `limits` value is an integer of at least 1. Names ending in `Bytes` use bytes; names ending in `Timeout` use milliseconds; `imagePixels` counts pixels; all others are counts. `tasksPerDevice` has a maximum of 300, and timeout values cannot exceed approximately 24.8 days. The maximum for other values is 9,007,199,254,740,991. Unlisted keys are ignored. See [Limits](#limits) for available keys, defaults and meanings.

Lowering `tasksPerDevice` restricts only new tasks; existing tasks remain manageable. Lowering `taskHistoryRuns` removes excess older records and their output at agent startup. Lowering `taskOutputTotalBytes` can make new runs delete older records sooner. Save results you need first.

### Agent-managed files

The agent reads and writes `agent.json`, `connection.json` and `tasks/`; do not edit them manually. Workspace registrations, shortcuts and "Scrollback lines for new sessions" are in `agent.json`; change them through workspace management and "Terminal settings" in the web app.

## Limits

This section lists limits relevant to configuration, capacity and troubleshooting. The configuration column gives keys under `limits` in `config.json` (see [Agent configuration file](#agent-configuration-file)). Non-configurable entries are marked fixed.

### Sign-in and binding

| Item                       | Value                                                      | Configuration |
| -------------------------- | ---------------------------------------------------------- | ------------- |
| Setup token lifetime       | 30 minutes                                                 | Fixed         |
| Binding code lifetime      | 10 minutes                                                 | Fixed         |
| Login lifetime             | 30 days from sign-in, not extended by use                  | Fixed         |
| Owner password             | 8 to 72 bytes (UTF-8)                                      | Fixed         |
| Sign-in and setup attempts | 10 per source per minute, 30 across all sources per minute | Fixed         |
| Binding attempts           | Same as sign-in, counted separately                        | Fixed         |

By default, a source is the TCP peer address, so requests through one reverse-proxy address share an allowance. Setup and sign-in can use client IPs through the [trusted direct proxy setting](server.en.md#https-and-reverse-proxies); binding always counts by TCP peer.

### Terminal

| Item                                            | Value                                   | Configuration               |
| ----------------------------------------------- | --------------------------------------- | --------------------------- |
| Terminal sessions per device                    | 32                                      | `terminalSessionsPerDevice` |
| Web/short-command single paste and queued input | 256 KiB                                 | `terminalInputBytes`        |
| Web live backlog                                | 512 KiB per connection                  | Fixed                       |
| Unconsumed CLI attach output                    | 4 MiB per connection                    | Fixed                       |
| New-session scrollback lines                    | Default 5,000; range 0 to 50,000        | Web "Terminal settings"     |
| Web restore                                     | 16 MiB transferred, 64 MiB decompressed | Fixed                       |
| Current program records per terminal            | 256                                     | Fixed                       |
| Runtime directory path                          | 76 bytes (UTF-8)                        | Fixed                       |
| Program notice title / body                     | 192 / 2048 UTF-8 bytes                  | Fixed                       |

### Files

The file tree marks only the repository selected in the Git panel; when its status exceeds the [limit for one page](#git), the tree shows no Git markers. Files whose names differ from those reported by Git are also unmarked.

| Item                               | Value                                                               | Configuration               |
| ---------------------------------- | ------------------------------------------------------------------- | --------------------------- |
| Open, edit and save text           | 2 MiB, measured with the encoding and line endings used when saving | `editorBytes`               |
| Individual upload or download      | 1 GiB                                                               | `transferBytes`             |
| Concurrent file transfers          | 4                                                                   | `transfersPerDevice`        |
| Image preview                      | 20 MiB and at most 20,000,000 pixels                                | `imageBytes`, `imagePixels` |
| Transfer timeout without progress  | 120 seconds                                                         | Fixed                       |
| One copy, move or delete operation | 500 entries                                                         | Fixed                       |
| Disk search results                | 1,000 entries                                                       | Fixed                       |
| Search duration                    | 10 seconds; returns matches found before timeout                    | `searchTimeout`             |

Content search counts matching lines; file-name search counts files.

Opening text, saving, image previews, uploads and downloads all consume concurrent file-transfer slots.

### Git

| Item                                          | Value                                                                      | Configuration     |
| --------------------------------------------- | -------------------------------------------------------------------------- | ----------------- |
| One page of Git status or changed files       | At most 500 entries and 512 KiB; longer paths can cause earlier pagination | Fixed             |
| Branch comparison menu                        | Up to 500 entries and 256 KiB                                              | Fixed             |
| Paths per stage, unstage or discard operation | 1,000                                                                      | Fixed             |
| One diff                                      | About 512 KiB. Above this, only the first 32 KiB of raw text is shown      | Fixed             |
| Full file at a commit                         | Both the UTF-8 source and the JSON result must fit within 512 KiB          | Fixed             |
| Structured diff display                       | 2,000 lines; beyond this, displays the first 32 KiB of raw text            | Fixed             |
| Git write output                              | First 96 KiB of JSON-encoded stdout and first 32 KiB of stderr             | Fixed             |
| Write deadline                                | 10 minutes                                                                 | `gitWriteTimeout` |
| Read deadline                                 | 30 seconds                                                                 | `rpcTimeout`      |

Branch comparison accepts full ref names of up to 4,096 UTF-16 code units. Longer refs are omitted from the menu. If the default base is too long, the next eligible branch takes its place, which can change the initial comparison. A shortened menu retains the eligible default base and both selected branches. You can only select listed branches in the web app.

Writes include stage, unstage, discard, commit, branch operations, fetch, pull, push, and continuing or aborting an operation in progress. The deadline starts when the device receives the request and includes queue time. Cancellation starts at the deadline. Waiting for processes to exit can take longer.

### Scheduled tasks

| Item                               | Value                            | Configuration          |
| ---------------------------------- | -------------------------------- | ---------------------- |
| Tasks per device                   | 100                              | `tasksPerDevice`       |
| Concurrent runs per device         | 4                                | `taskRunsPerDevice`    |
| Finished records retained per task | 20, including skipped records    | `taskHistoryRuns`      |
| Output per run                     | 1 MiB combined stdout and stderr | `taskOutputBytes`      |
| Total retained output per device   | 128 MiB                          | `taskOutputTotalBytes` |
| Task name                          | 256 bytes (UTF-8)                | Fixed                  |
| Command                            | 16 KiB                           | Fixed                  |
| Cron expression                    | 256 characters                   | Fixed                  |
| Scheduled-time lateness tolerance  | 5 seconds                        | Fixed                  |
| TERM-to-KILL stop grace period     | 5 seconds                        | Fixed                  |

### Connections and requests

| Item                                      | Value                                                                                                                                                                                  | Configuration |
| ----------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------- |
| Web login and initialization status reads | 30 seconds                                                                                                                                                                             | Fixed         |
| General device-operation deadline         | 30 seconds                                                                                                                                                                             | `rpcTimeout`  |
| Concurrent requests per device connection | 32 terminal waits in total and 32 other requests. Local IPC uses neither quota.                                                                                                        | Fixed         |
| Server write protection                   | In progress and for two minutes after settlement. Up to 32,768 IDs across all logins. New writes are refused at capacity. Reply bodies share 8 MiB, with older bodies discarded first. | Fixed         |
| Data channels per device                  | 128 total for terminal displays, file transfers and development-service requests                                                                                                       | Fixed         |
| Management API JSON request body          | 1 MiB; oversized bodies return 413                                                                                                                                                     | Fixed         |

General device operations include file listing and renaming, Git reads, scheduled-task management and local CLI requests. Copy, move and delete have no overall deadline.

## File locations

### Agent on Linux and macOS

| Path                                                | Content                                                                                  |
| --------------------------------------------------- | ---------------------------------------------------------------------------------------- |
| `/opt/kiteline-agent/`                              | Installation directory, owned by root                                                    |
| `/usr/local/bin/kiteline-agent`                     | Public launcher                                                                          |
| `/etc/kiteline-agent.json`                          | Installation record: project user, UID, GID, HOME                                        |
| `/etc/kiteline-agent.env`                           | Directory configuration; see [Agent environment variables](#agent-environment-variables) |
| `/opt/.kiteline-agent-use.lock`                     | Use lock, held by every running `kiteline-agent` command                                 |
| `/opt/.kiteline-agent-install.lock`                 | Mutual-exclusion lock for install, upgrade and uninstall                                 |
| `/opt/kiteline-agent/deploy/kiteline-agent.service` | systemd example (Linux package)                                                          |
| `/opt/kiteline-agent/deploy/kiteline-agent.plist`   | launchd example (macOS package)                                                          |

See [Uninstall](devices.en.md#uninstall) for files retained after removal. If upgrading fails and the old programs cannot be restored automatically, output identifies the backup directory retained under `/opt`.

### Agent on Windows

`%ProgramFiles%` and `%ProgramData%` in this table refer to Windows system directories.

| Path                                                       | Content                                                     |
| ---------------------------------------------------------- | ----------------------------------------------------------- |
| `%ProgramFiles%\kiteline-agent\`                           | Installation directory                                      |
| `%ProgramFiles%\kiteline-agent\command\kiteline-agent.exe` | Daily command entry (Machine PATH)                          |
| `%ProgramData%\kiteline-agent\kiteline-agent.ps1`          | Separate PowerShell script entry                            |
| `%ProgramData%\kiteline-agent\installation.json`           | Installation record, including data and runtime directories |
| `%ProgramData%\kiteline-agent\use.lock`                    | Use lock                                                    |
| `%ProgramData%\kiteline-agent\management.lock`             | Mutual-exclusion lock for install, upgrade and uninstall    |
| `%ProgramFiles%\kiteline-agent\deploy\kiteline-agent.xml`  | WinSW example                                               |
| `%LOCALAPPDATA%\kiteline-agent\`                           | Default agent data directory                                |

### Workspace attachments

Draft attachments are saved in `<workspace root>/.kiteline-attachments/YYYY-MM-DD/original-name` using the device’s local date. A newly created attachment root includes a `.gitignore` containing `*`, so ordinary Git staging ignores new attachments. Duplicate names receive a number, such as `image-2.png`. Names retain international letters; whitespace and symbols become `-`.

### Agent data directory

| File                               | Content                                                                                   |
| ---------------------------------- | ----------------------------------------------------------------------------------------- |
| `agent.json`                       | Workspaces, shortcuts and terminal settings                                               |
| `connection.json`                  | Server address, device ID and credentials; permissions `0600`                             |
| `config.json`                      | Manually created configuration; see [Agent configuration file](#agent-configuration-file) |
| `tasks/`                           | Scheduled tasks: `TASK_ID.json`, `RUN_ID.stdout`, `RUN_ID.stderr`                         |
| `process.lock`                     | Lock held while running or binding the agent                                              |
| `run/`                             | Default runtime directory                                                                 |
| `launchd.log`, `launchd-error.log` | Logs when using the launchd example                                                       |

On Linux and macOS, new data directories have permissions `0700`; existing directories keep their permissions. On Windows, only the project user, SYSTEM and administrators have access. Keep `connection.json`, `agent.json`, `config.json` and `tasks/` when backing up a device.

### Leftover files after writes

An interrupted save, upload or copy can leave `.kiteline-<UUID>.tmp` in the project. Save your work before stopping the agent. This ends all terminals and running scheduled tasks on this device. Check the contents and origin before removing anything.

### Runtime directory

| File                                         | Content                                                                                                                    |
| -------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------- |
| `agent.sock`                                 | Socket used by local commands to reach the agent (Linux/macOS)                                                             |
| `agent.sock.lock`                            | Lock allowing only one agent per runtime directory (Linux/macOS)                                                           |
| `agent.lock`                                 | Lock allowing only one agent per runtime directory (Windows)                                                               |
| `SESSION_ID/tmux.sock`                       | Session's tmux socket                                                                                                      |
| `SESSION_ID/tmux.conf.pending`               | tmux configuration awaiting recorder startup (Linux and macOS)                                                             |
| `SESSION_ID/tmux.conf`                       | Session's tmux configuration                                                                                               |
| `SESSION_ID/pane.allowed` or `pane.rejected` | Result of the working directory check before launch                                                                        |
| `SESSION_ID/pane.json`                       | Working directory, its identity, shell and full arguments including the command. Windows also saves environment variables. |

The agent deletes the `SESSION_ID/` directory after releasing the registration.

### Server

| Path                                       | Content                                                         |
| ------------------------------------------ | --------------------------------------------------------------- |
| `/opt/kiteline-server/`                    | Native package installation directory                           |
| `/opt/kiteline-server/bin/kiteline-server` | Native package launcher                                         |
| `/etc/kiteline-server.env`                 | Native deployment environment file                              |
| `/var/lib/kiteline/kiteline.sqlite`        | WAL-mode database. Back up the entire directory after shutdown. |

With Docker, the server data directory is `/var/lib/kiteline` inside the container, backed by Compose volume `kiteline_server-data`. See [Backup and restore](server.en.md#backup-and-restore).

## Troubleshooting

With the agent running, `kiteline-agent doctor` shows server connection status and the latest connection error. Start there when diagnosing an offline device.

Original errors are in English; this table quotes their key parts.

| Symptom or error                                                                                                                       | Cause                                                                                                            | Action                                                                                                                                              |
| -------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| Device shows "Version mismatch"; agent log says `HTTP 426. agent version … does not match server …`                                    | Agent and server versions differ                                                                                 | [Upgrade the agent](devices.en.md#upgrade-the-agent)                                                                                                |
| Web page says "Web … / Server …: remote operations are paused."                                                                        | The page still has the old version after a server upgrade                                                        | Copy unsaved content, then click "Reload page"                                                                                                      |
| Setup or sign-in says "This request is not allowed." `[forbidden] Origin mismatch`                                                     | `KITELINE_TRUST_PROXY_PROTO=1` is not set, or the proxy rewrites `Host`                                          | Correct it and restart the server; see [HTTPS and reverse proxies](server.en.md#https-and-reverse-proxies)                                          |
| 400 `Invalid X-Forwarded-Proto`                                                                                                        | Proxy appends instead of replacing the header, or the value is not a single `http` or `https`                    | Have the proxy replace it with `https`; see [HTTPS and reverse proxies](server.en.md#https-and-reverse-proxies)                                     |
| Web page opens, but terminals cannot connect and devices stay offline                                                                  | Proxy does not forward WebSocket Upgrade                                                                         | Enable WebSocket forwarding; see [HTTPS and reverse proxies](server.en.md#https-and-reverse-proxies)                                                |
| Downloads or development pages do not respond for a long time; large uploads fail                                                      | Proxy buffers requests/responses or limits upload size                                                           | Disable buffering and allow upload size; see [HTTPS and reverse proxies](server.en.md#https-and-reverse-proxies)                                    |
| 400 `Invalid Host header`                                                                                                              | Multiple Host headers or invalid characters in Host                                                              | Check the proxy's Host settings                                                                                                                     |
| `Setup credentials are invalid or expired`                                                                                             | Token mistyped or expired                                                                                        | Generate another; see [Reset the setup token or password](server.en.md#reset-the-setup-token-or-password)                                           |
| `Already initialized`                                                                                                                  | Owner password already set; `setup-token` is only available beforehand                                           | Use `reset-password`                                                                                                                                |
| `database is locked`                                                                                                                   | Another process has the server database open                                                                     | Stop the running process first                                                                                                                      |
| `Agent directory is already locked`, or on Windows `Agent data directory is already locked` or `Agent run directory is already locked` | An agent already uses the same data or runtime directory                                                         | Stop the running process first                                                                                                                      |
| 429 `Too many attempts; try again later`                                                                                               | Attempts exceed the per-minute limit                                                                             | Wait a minute before retrying                                                                                                                       |
| 400 `Expected one valid X-Real-IP from the trusted proxy`                                                                              | A trusted direct proxy did not supply one valid client IP                                                        | Set the proxy’s `X-Real-IP`; see [proxy setup](server.en.md#https-and-reverse-proxies)                                                              |
| `Binding code is invalid, expired, or already used`                                                                                    | Binding code expired or used                                                                                     | Generate a new command in the web app; see [Connect using the web command](devices.en.md#connect-using-the-web-command)                             |
| `This installation is already bound`                                                                                                   | Install command uses `--if-unbound`, but device is already bound                                                 | Run `kiteline-agent run`; to rebind, see [Bind again](devices.en.md#bind-again)                                                                     |
| `Binding result is unknown`                                                                                                            | Connection lost after sending the binding request                                                                | Check the web device list; see [Bind again](devices.en.md#bind-again)                                                                               |
| `Device is not bound; run kiteline-agent bind`                                                                                         | No `connection.json` in the agent data directory                                                                 | Bind, or check that `KITELINE_AGENT_HOME` points to the original directory                                                                          |
| Agent logs `HTTP 401. Invalid device credentials`, then `Remote connection stopped`                                                    | Device deleted in the web app, or credentials belong to another server                                           | [Bind again](devices.en.md#bind-again)                                                                                                              |
| `Remote connection stopped: … (4003: device_deleted)`                                                                                  | Device deleted in the web app                                                                                    | [Bind again](devices.en.md#bind-again)                                                                                                              |
| `Remote connection stopped: … (4001: connection_replaced)`                                                                             | Another agent with the same credentials connected, often from a machine/container with a copied data directory   | See [Bind again](devices.en.md#bind-again)                                                                                                          |
| `UTF-8 locale: Character map is …`                                                                                                     | Startup locale is not UTF-8                                                                                      | Set an installed UTF-8 locale; see [Supported systems and prerequisites](devices.en.md#supported-systems-and-prerequisites)                         |
| `git: spawn git ENOENT`                                                                                                                | Git absent from startup `PATH`                                                                                   | Install Git or fix `PATH`; see [Supported systems and prerequisites](devices.en.md#supported-systems-and-prerequisites)                             |
| `git: Native executable not found in the current PATH: git`                                                                            | Git absent from Windows startup `PATH`                                                                           | Install Git or fix `PATH`                                                                                                                           |
| `Agent installation is busy`; Windows: `Installation is busy`                                                                          | A `kiteline-agent` process still uses the installation during upgrade/uninstall                                  | Stop `run` and services, wait for other commands to finish, then retry; see [Upgrade the agent](devices.en.md#upgrade-the-agent)                    |
| `Agent installation is being changed`                                                                                                  | This installation is being upgraded or uninstalled                                                               | Wait for the maintenance command to finish, then retry                                                                                              |
| `Another installation operation is running`                                                                                            | Another install, upgrade or uninstall command is running                                                         | Wait for it to finish, then retry                                                                                                                   |
| `Installation lock changed; invoke the current launcher again`                                                                         | The installation was fully uninstalled or reinstalled while the command was starting                             | Run the command again                                                                                                                               |
| `… uses the installation configuration`                                                                                                | Install-command shell has `KITELINE_AGENT_HOME` or `KITELINE_AGENT_RUN_DIR` set                                  | Unset both; see [Agent environment variables](#agent-environment-variables) for customization                                                       |
| A local read command reports `failed [offline]`                                                                                        | The local agent connection is unavailable; the agent may be stopped, or the user or runtime directory may differ | Check the user and [directories](#agent-environment-variables); start the agent if it is not running. See [output rules](#terminals-and-workspaces) |
| `Device channel limit reached`                                                                                                         | Simultaneous terminal displays, file transfers and development requests reach the device limit                   | Close unused terminal displays and pages                                                                                                            |
| Terminal sessions remain after abnormal agent exit                                                                                     | Forced termination or crash does not clean up sessions                                                           | See [Clean up leftover terminal sessions](#clean-up-leftover-terminal-sessions)                                                                     |
| "Scheduling stopped on this device."                                                                                                   | Agent cannot read files in `tasks/`                                                                              | See [Review after an agent restart](scheduled-tasks.en.md#review-after-an-agent-restart)                                                            |

### Clean up leftover terminal sessions

Forced termination or an agent crash, including directly closing a foreground agent's PowerShell window on Windows, does not clean up terminal sessions:

- Linux/macOS: session programs keep running, and a new agent does not take them over. With the example systemd unit or a container whose main process is the agent, such as the example in [Run in a container](devices-advanced.en.md#run-in-a-container), they end with the agent. They remain with foreground execution or launchd.
- Windows: session programs end with the agent, but session directories remain in the runtime directory.

On every platform, a leftover session's `pane.json` may include its startup command. On Windows, it also stores the agent's environment. Check these files before sharing diagnostic material because both can contain sensitive values such as tokens.

Work as the project user running the agent, and check the actual [data and runtime directories](#agent-environment-variables). Before cleanup, stop the agent and its service, if any, using the appropriate instructions in [Run in the background](devices.en.md#run-in-the-background), and confirm that the corresponding agent process has exited. `offline` from a local command only means that the connection is unavailable; it does not prove process exit.

On Linux/macOS, run as the project user:

```sh
RUN_DIR="$HOME/.local/share/kiteline-agent/run"     # Replace with the actual runtime directory
TMUX_BIN=/opt/kiteline-agent/dist/native/bin/tmux   # If not installed, use dist/native/bin/tmux in the extracted directory
if [ -x "$TMUX_BIN" ]; then
  for socket in "$RUN_DIR"/*/tmux.sock; do
    [ -S "$socket" ] || continue
    "$TMUX_BIN" -S "$socket" kill-server 2>/dev/null
    if "$TMUX_BIN" -S "$socket" list-sessions 2>&1 | grep -q 'no server running'; then
      rm -r -- "$(dirname -- "$socket")"
    fi
  done
else
  echo "tmux not found: $TMUX_BIN" >&2
fi
```

`kill-server` ends the programs in the session. The script removes a session directory only after confirming the server is absent (`no server running`). To preserve programs in a session, first attach with `"$TMUX_BIN" -S <socket> attach-session -t kiteline` and handle them, then run the script.

If `tmux.sock` is missing, keep the directory. The original tmux server may still be running. On Linux, verify the server process by checking its user and the `-S` path in its command line. Send `SIGUSR1` to that verified server to recreate the socket, then follow the cleanup steps above. Keep the directory until you can confirm that the server has exited.

On Windows, run in PowerShell as the project user to delete session directories inside the runtime directory:

```powershell
$RunDir = "$env:LOCALAPPDATA\kiteline-agent\run"   # Replace with the actual runtime directory
Get-ChildItem -LiteralPath $RunDir -Directory |
  Where-Object Name -Match '^[0-9a-f]{16}$' |
  Remove-Item -Recurse -Force
```
