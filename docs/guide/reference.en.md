# Reference

[中文](reference.md)

For scripts, see [Command results, exit codes and verification](#command-results-exit-codes-and-verification). If a device is offline, start with [Troubleshooting](#troubleshooting). For an upload that exceeds the size limit, see [Files](#files).

## kiteline-server commands

Run `kiteline-server --help` for usage or `--version` for the version. Use either option on its own. The `--data-dir` option overrides `KITELINE_DATA_DIR`. Unknown arguments or subcommands exit with status 1.

| Command           | Purpose                                                                                                                                          |
| ----------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| `serve` (default) | Start the server. It stops on `SIGINT` or `SIGTERM`.                                                                                             |
| `setup-token`     | Generate a new setup token and print only the token.                                                                                             |
| `reset-password`  | Reset the owner password and invalidate all login sessions and CLI credentials. Terminal input is hidden. You can also supply one line on stdin. |

These three commands open the SQLite database exclusively. Stop the server before running either maintenance command or reading the database directly with other tools. See [Reset the setup token or password](server.en.md#reset-the-setup-token-or-password).

The Docker image runs `kiteline-server`. Run `docker compose run` in the directory containing `compose.yaml`, passing the subcommand after the service name. Use the same `KITELINE_VERSION` and `KITELINE_IMAGE` settings as at startup.

### Health check

`GET /healthz` returns `{"status":"ok","version":"<version>"}` without sign-in.

## kiteline-agent commands

Check the version with `kiteline-agent --version`. Use `kiteline-agent --help` for installation, upgrade, uninstall and binding options. Other commands provide offline help with `kiteline-agent <command> --help`. The project user is the OS account specified at installation.

| Command                                                                              | Run as                | Agent state                                                                |
| ------------------------------------------------------------------------------------ | --------------------- | -------------------------------------------------------------------------- |
| [`install`](devices-advanced.en.md#manual-installation)                              | root or administrator | No requirement                                                             |
| [`upgrade`](devices.en.md#upgrade-the-agent), [`uninstall`](devices.en.md#uninstall) | root or administrator | Stop the agent and wait for other commands using the installation to exit. |
| `bind`                                                                               | Project user          | Stop the agent using this data directory.                                  |
| `check`, `doctor`, `guide`                                                           | Project user          | No requirement                                                             |
| `run`                                                                                | Project user          | Starts the agent                                                           |
| Workspace, terminal, scheduled task and other management commands                    | Project user          | The agent must be running.                                                 |

**Stopping the agent ends all terminals and running scheduled tasks on this device.** Save your work first. To stop a foreground agent, use `SIGINT`, `SIGTERM` or `SIGHUP` on Linux and macOS, or Ctrl-C or Ctrl-Break on Windows. For services, see [Run in the background](devices.en.md#run-in-the-background).

- `bind` reads a one-time binding code from the terminal or stdin, stores the server scheme, host and port, and registers the device under its hostname. With `--if-unbound`, an existing binding causes an error and the current identity stays intact.
- `check` verifies bundled components, [system requirements](devices.en.md#supported-systems-and-prerequisites), directory write access and runtime path length. `doctor` can also diagnose a running agent. It exits 1 if any item shows `[error]`.
- On Linux and macOS, use the full path `/usr/local/bin/kiteline-agent` when invoking the installed launcher with `sudo`. Windows uses separate PowerShell scripts for installation, upgrade and removal. See the links in the table.
- When running from an extracted archive, replace `kiteline-agent` in **verification commands** with the same launcher. Use `./bin/kiteline-agent` on Linux and macOS or `.\command\kiteline-agent.exe` on Windows.

On Windows you can also capture, pipe or redirect diagnostic output using the command below. Start the agent with `kiteline-agent run`. Reusing the script arguments below would pass `Bypass` to terminals and scheduled tasks.

```powershell
& (Join-Path $PSHOME $(if ($PSVersionTable.PSVersion.Major -eq 5) { 'powershell.exe' } else { 'pwsh.exe' })) -NoProfile -ExecutionPolicy Bypass -File (Join-Path ([Environment]::GetFolderPath('CommonApplicationData')) 'kiteline-agent/kiteline-agent.ps1') doctor
```

## Command results, exit codes and verification

Management commands in `kiteline` and `kiteline-agent` use the exit codes below. Each command’s `--help` lists its options, default timeouts and result fields.

| Exit code | Meaning                                                                                                                 | What to do                             |
| --------- | ----------------------------------------------------------------------------------------------------------------------- | -------------------------------------- |
| 0         | The call succeeded. **A command that fails inside the terminal or a wait that times out with a screen also returns 0.** | Check the actual result.               |
| 1         | Failure (including `invalid_argument` from a device), offline device or partial result (`partial`).                     | Run any verification command first.    |
| 2         | Usage or local configuration error.                                                                                     | Correct the error and try again.       |
| 3         | Outcome unknown (`unknown`). A write may have taken effect even if the reply was lost.                                  | Verify before repeating the operation. |

**Deploy only if tests pass.** With `terminal create --wait --json`, require CLI exit 0 and valid JSON on stdout meeting all three conditions below. This shell script uses `jq`. The CLI starts its 30-minute wait after the terminal is created. A timeout does not stop the tests. On failure it prints only the fields needed for checking, which keeps terminal screens out of your logs. Put your deployment commands under `then`, replacing the line that prints `Tests passed`.

```sh
if reply=$(kiteline terminal create --device DEVICE_ID --workspace WORKSPACE_ID \
  --command './ci-check.sh' --wait --timeout-ms 1800000 --json) &&
  printf '%s\n' "$reply" | jq -e '
    .outcome == "succeeded" and .result.reason == "ended" and .result.exitCode == 0
  ' >/dev/null
then
  printf '%s\n' 'Tests passed'
else
  printf '%s\n' "$reply" | jq -c '{
    outcome, reason: .result.reason, exitCode: .result.exitCode,
    code: .error.code, sessionId: .result.sessionId,
    verification, sessionVerification, verificationNote
  }' >&2
  exit 1
fi
```

If the check fails, inspect the printed result before deciding whether to wait longer. The test script must propagate failures. For example, `./test.sh | tee log` returns only the status of `tee` by default. Old text on the screen, echoed input, silence and a program’s own completion report cannot establish that tests passed.

- **Output.** With `--json`, stdout holds one object, `{outcome,result}` on success or `{outcome,error,result?}` on failure, with optional verification commands. When you create a terminal and wait, the CLI also writes the session ID to stderr. Keep the streams separate.
- **Waiting.** The program may still be running after `reason=timeout`. A timeout before a screen arrives gives `error.code=timeout` and exit 1. If observation fails after creation is confirmed, the outcome is `partial`. In each case, follow up with the original session ID to avoid starting the command twice.
- **Verification.** Check stderr in text mode or the top-level `verification` field in JSON. For creation, also check `sessionVerification` and `verificationNote`. Run all the suggested checks, including the ID lookup even if the list is empty. A missing record proves neither that the command never ran nor that it exited.
- **Progress.** A successful `terminal send` means the input was queued. Success for `schedule run` means the run was accepted. Success for `schedule status` means a record was found. Check for the run state `succeeded`.
- **Interactive commands.** `kiteline here` returns the program’s exit code, 3 if the code is unknown, or 0 if you cancel a selection or detach normally. A normal detach from `terminal attach` also returns 0.
- **Full output.** Have the command write its output to a file. The agent keeps exit results in memory for the last 64 sessions removed from the list, including the exit code and the final screen if available. Each result is limited to 512 KiB. The screen can be cropped and has no scrollback. Restarting the agent discards these results.

For `KITELINE_URL`, `KITELINE_TOKEN` and `KITELINE_CLI_HOME`, see [CLI login](cli.en.md#log-in). For `KITELINE_WORKSPACE_ID` and `KITELINE_SESSION_ID` in Kiteline terminals, see [local commands](cli.en.md#operate-terminals-with-short-commands). For `KITELINE_TASK_ID` and `KITELINE_TASK_REVISION`, see [scheduled tasks](scheduled-tasks.en.md#create-and-edit-tasks).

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

Keep custom directories outside the program directory. Upgrading or removing a system installation deletes the entire original program directory. `run`, local commands and background services must resolve the same directories, or local commands cannot find the agent. Runtime path length is limited (see [Limits](#limits)); exceeding it reports `KITELINE_AGENT_RUN_DIR is too long`.

Unset both variables in the current shell before running the web-generated install command or Windows upgrade command, or it reports `… uses the installation configuration`. Customize directories through the [directory configuration file](#directory-configuration-file) on Linux/macOS, and `install --data-dir`/`--run-dir` on Windows.

### Directory configuration file

On a new installation, `install` creates this file if absent, writing one comment and `KITELINE_AGENT_HOME`; existing content is unchanged. In either case, it sets owner `root`, group to the project user's primary group, and permissions to `0640`. Editing requires root. The agent reads only `KITELINE_AGENT_HOME` and `KITELINE_AGENT_RUN_DIR`. The bundled systemd example also loads other valid environment variables from this file.

```sh
# Replace with the actual directories
KITELINE_AGENT_HOME="/srv/kiteline/agent"
KITELINE_AGENT_RUN_DIR="/srv/kiteline/run"
```

Each key may appear at most once. The entire line must be `KEY="/absolute/path"`, starting in the first column, without `export`, with a double-quoted path containing no quotes or backslashes and no trailing comment. Set other service environment variables in the service configuration; see [Run in the background](devices.en.md#run-in-the-background).

### Other variables

| Variable                                                                 | Purpose                                                                                                                                                                                     |
| ------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `HTTPS_PROXY`, `HTTP_PROXY`, `ALL_PROXY`, `NO_PROXY` and lowercase forms | Outbound proxies for agent-to-server connections; see [Outbound proxies and certificates](devices-advanced.en.md#outbound-proxies-and-certificates)                                         |
| `NODE_EXTRA_CA_CERTS`                                                    | CA certificate file for a server certificate issued by a private CA, on Linux/macOS only; see [Outbound proxies and certificates](devices-advanced.en.md#outbound-proxies-and-certificates) |
| `LANG`, `LC_ALL`, `LC_CTYPE`                                             | `check` and `doctor` require UTF-8 on Linux and macOS                                                                                                                                       |
| `PATH`                                                                   | Used to locate Git, SSH and Windows `pwsh.exe`                                                                                                                                              |
| `SSH_AUTH_SOCK`                                                          | On Linux/macOS, `doctor` checks that it points to an accessible socket; Git uses it for SSH agent access                                                                                    |

Terminal sessions and scheduled tasks inherit the agent process's environment. Restart the agent after environment changes. **Restarting ends all terminals and running scheduled tasks on this device.** Save your work first.

## Agent configuration file

Create or edit `config.json` in the device’s [agent data directory](#agent-environment-variables). Both `shell` and `limits` are optional. To raise the [upload and download limit](#files) to 4 GiB per file, set `transferBytes` in `limits` in bytes. Keep any other settings in the file.

```json
{
  "limits": {
    "transferBytes": 4294967296
  }
}
```

Restart the agent for changes to take effect. **Restarting ends all terminals and running scheduled tasks on this device.** Save your work first. Invalid configuration also affects commands that read it. When the agent is stopped, use `kiteline-agent doctor` to check the configuration on disk.

The device needs enough space for the complete temporary upload alongside any file it replaces. Large files use bandwidth and occupy a transfer slot for longer. A [reverse proxy](server.en.md#common-errors) may impose its own limit.

### Shell

`shell` sets the absolute path to the shell for terminal sessions and scheduled tasks. Linux and macOS default to the project user's login shell in the system account database, using `/bin/sh` if the account’s shell field is empty.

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

To adjust a limit, use the key in the Configuration column under `limits` in the [agent configuration file](#agent-configuration-file). Check the device’s capacity before increasing concurrency or memory limits.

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

| Item                                            | Value                                                                                                                                   | Configuration               |
| ----------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------- | --------------------------- |
| Terminal sessions per device                    | 32                                                                                                                                      | `terminalSessionsPerDevice` |
| Web/short-command single paste and queued input | 256 KiB                                                                                                                                 | `terminalInputBytes`        |
| New-session scrollback lines                    | Default 5,000; range 0 to 50,000                                                                                                        | Web "Terminal settings"     |
| Runtime directory path                          | 76 bytes (UTF-8)                                                                                                                        | Fixed                       |
| Program notice title / body                     | 192 / 2048 UTF-8 bytes. Oversized fields are truncated in ordinary notices. A program report exceeding either limit is ignored in full. | Fixed                       |

### Files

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

Before raising the limit, see the [configuration example and trade-offs](#agent-configuration-file).

### Git

| Item                                    | Value                                                                          | Configuration     |
| --------------------------------------- | ------------------------------------------------------------------------------ | ----------------- |
| One page of Git status or changed files | At most 500 entries and 512 KiB; longer paths can cause earlier pagination     | Fixed             |
| One diff                                | Above 2,000 lines or about 512 KiB, only the first 32 KiB of raw text is shown | Fixed             |
| Full file at a commit                   | Both the UTF-8 source and the JSON result must fit within 512 KiB              | Fixed             |
| Write deadline                          | 10 minutes                                                                     | `gitWriteTimeout` |

The comparison menu can omit branches if there are too many or their ref names are too long. If the default base has an overlong ref name, the page may select another base. Check both selected branches.

Writes include stage, unstage, discard, commit, branch operations, fetch, pull, push, and continuing or aborting an operation in progress. The deadline starts when the device receives the request and includes queue time. Cancellation starts at the deadline. Waiting for processes to exit can take longer.

### Scheduled tasks

| Item                               | Value                            | Configuration          |
| ---------------------------------- | -------------------------------- | ---------------------- |
| Tasks per device                   | 100                              | `tasksPerDevice`       |
| Concurrent runs per device         | 4                                | `taskRunsPerDevice`    |
| Finished records retained per task | 20, including skipped records    | `taskHistoryRuns`      |
| Output per run                     | 1 MiB combined stdout and stderr | `taskOutputBytes`      |
| Total retained output per device   | 128 MiB                          | `taskOutputTotalBytes` |
| Command                            | 16 KiB                           | Fixed                  |
| Scheduled-time lateness tolerance  | 5 seconds                        | Fixed                  |
| TERM-to-KILL stop grace period     | 5 seconds                        | Fixed                  |

### Connections and requests

| Item                                      | Value                                                                            | Configuration |
| ----------------------------------------- | -------------------------------------------------------------------------------- | ------------- |
| General device-operation deadline         | 30 seconds                                                                       | `rpcTimeout`  |
| Concurrent requests per device connection | 32 terminal waits in total and 32 other requests. Local IPC uses neither quota.  | Fixed         |
| Data channels per device                  | 128 total for terminal displays, file transfers and development-service requests | Fixed         |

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
| `connection.json`                  | Server address, device ID and credentials, with mode `0600` on Linux and macOS            |
| `config.json`                      | Manually created configuration; see [Agent configuration file](#agent-configuration-file) |
| `tasks/`                           | Scheduled tasks: `TASK_ID.json`, `RUN_ID.stdout`, `RUN_ID.stderr`                         |
| `process.lock`                     | Lock held while running or binding the agent                                              |
| `run/`                             | Default runtime directory                                                                 |
| `launchd.log`, `launchd-error.log` | Logs when using the launchd example                                                       |

On Linux and macOS, new data directories have permissions `0700`; existing directories keep their permissions. On Windows, only the project user, SYSTEM and administrators have access. Keep `connection.json`, `agent.json`, `config.json` and `tasks/` when backing up a device.

### Leftover files after writes

An interrupted save, upload or copy can leave `.kiteline-<UUID>.tmp` in the project. Save your work before stopping the agent. This ends all terminals and running scheduled tasks on this device. Check the contents and origin before removing anything.

### Runtime directory

| File                   | Content                                                                                                                    |
| ---------------------- | -------------------------------------------------------------------------------------------------------------------------- |
| `agent.sock`           | Socket used by local commands to reach the agent (Linux/macOS)                                                             |
| `agent.sock.lock`      | Lock allowing only one agent per runtime directory (Linux/macOS)                                                           |
| `agent.lock`           | Lock allowing only one agent per runtime directory (Windows)                                                               |
| `SESSION_ID/tmux.sock` | Session's tmux socket                                                                                                      |
| `SESSION_ID/pane.json` | Working directory, its identity, shell and full arguments including the command. Windows also saves environment variables. |

The agent deletes the `SESSION_ID/` directory after releasing the registration.

### Server

| Path                                       | Content                                                         |
| ------------------------------------------ | --------------------------------------------------------------- |
| `/opt/kiteline-server/`                    | Native package installation directory                           |
| `/opt/kiteline-server/bin/kiteline-server` | Native package launcher                                         |
| `/etc/kiteline-server.env`                 | Native deployment environment file                              |
| `/var/lib/kiteline/kiteline.sqlite`        | WAL-mode database. Back up the entire directory after shutdown. |

With Docker, the server data directory is `/var/lib/kiteline` inside the container, backed by Compose volume `kiteline_server-data` by default. See [Backup and restore](server.en.md#backup-and-restore).

## Troubleshooting

**Device offline?** Run `kiteline-agent doctor` on the device as the project user. For a running agent, check the `server` entry for the connection status and most recent error. If you see `Runtime environment has not been checked`, check the process, OS user and [runtime directory](#agent-environment-variables). If the web page loads but terminals and devices cannot connect, also check the [reverse proxy](server.en.md#common-errors).

| Symptom or error                                                                                                                       | What to do                                                                                                                           |
| -------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| Device shows “Version mismatch” or the log shows `HTTP 426`                                                                            | [Upgrade the agent](devices.en.md#upgrade-the-agent).                                                                                |
| `Device is not bound`                                                                                                                  | Check that `KITELINE_AGENT_HOME` points to the original data directory. [Connect the device](devices.en.md) if it really is unbound. |
| `HTTP 401. Invalid device credentials` or `4003: device_deleted`                                                                       | The device was deleted or its credentials belong to another server. Check the address, then [bind again](devices.en.md#bind-again).  |
| `4001: connection_replaced`                                                                                                            | Another agent used the same credentials. If you cloned a machine or container, [bind the copy again](devices.en.md#bind-again).      |
| `Agent directory is already locked`, or on Windows `Agent data directory is already locked` or `Agent run directory is already locked` | A process is using the same data or runtime directory. Check services and processes before starting another instance.                |
| A local command reports `failed [offline]`                                                                                             | Check for a running agent and verify the account and directories. This error alone cannot confirm that a process exited.             |
| `Device channel limit reached`                                                                                                         | Close unused terminal displays and development service pages. Wait for transfers to finish.                                          |
| A terminal still takes a slot after exit or prevents workspace removal                                                                 | Confirm that `terminal list` shows `ended (cleanup pending)` for that session, then run `terminal end` on it to retry cleanup.       |
| Terminals remain after an agent crash or cleanup failure                                                                               | [Clean up leftover terminal sessions](#clean-up-leftover-terminal-sessions).                                                         |

If terminal cleanup still fails, save any exit results you need, then restart the agent to release the registration. **Restarting ends all terminals and running scheduled tasks on this device and discards exit results held in memory.** If shutdown reports a cleanup failure, wait for the original agent to exit and check for leftover tmux processes.

### Clean up leftover terminal sessions

Forced termination or an agent crash, including directly closing a foreground agent's PowerShell window on Windows, does not clean up terminal sessions:

- Linux/macOS: session programs keep running, and a new agent does not take them over. With the example systemd unit or a container whose main process is the agent, such as the example in [Run in a container](devices-advanced.en.md#run-in-a-container), they end with the agent. They remain with foreground execution or launchd.
- Windows: session programs end with the agent, but session directories remain in the runtime directory.

On every platform, a leftover session's `pane.json` may include its startup command. On Windows, it also stores the agent's environment. Check these files before sharing diagnostic material because both can contain sensitive values such as tokens.

Work as the project user running the agent, and check the actual [data and runtime directories](#agent-environment-variables). **Stopping the agent ends all terminals and running scheduled tasks on this device.** Before cleanup, stop the agent and its service, if any, using the appropriate instructions in [Run in the background](devices.en.md#run-in-the-background), and confirm that the corresponding agent process has exited. `offline` from a local command only means that the connection is unavailable; it does not prove process exit.

Use the bulk cleanup commands below only if the runtime directory is dedicated to this agent.

On Linux and macOS, `kill-server` closes leftover sessions. Programs that ignore hangups may keep running. Check before deleting working files. To preserve work, first attach using the bundled tmux and the actual socket path, as in `tmux -S /path/to/tmux.sock attach-session -t kiteline`.

Set `RUN_DIR` to the actual runtime directory. If the agent isn’t installed, set `TMUX_BIN` to `dist/native/bin/tmux` in the unpacked directory.

```sh
RUN_DIR="$HOME/.local/share/kiteline-agent/run"
TMUX_BIN=/opt/kiteline-agent/dist/native/bin/tmux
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

The script removes a session directory only after confirming the server is absent (`no server running`).

If `tmux.sock` is missing, keep the directory. The original tmux server may still be running. On Linux, verify the server process by checking its user and the `-S` path in its command line. Send `SIGUSR1` to that verified server to recreate the socket, then follow the cleanup steps above. Keep the directory until you can confirm that the server has exited.

On Windows, run in PowerShell as the project user to delete session directories inside the runtime directory:

```powershell
$RunDir = "$env:LOCALAPPDATA\kiteline-agent\run"   # Replace with the actual runtime directory
Get-ChildItem -LiteralPath $RunDir -Directory |
  Where-Object Name -Match '^[0-9a-f]{16}$' |
  Remove-Item -Recurse -Force
```
