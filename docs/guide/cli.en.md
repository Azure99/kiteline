# Remote CLI

[中文](cli.md)

This guide is for owners operating workbench devices from a terminal on their own computer. `kiteline` connects to selected devices through the server, using credentials issued in the workbench. Use `kiteline-agent` to run and maintain the device agent, and `kiteline-server` for server administration.

## Working with coding agents

To point an agent to the built-in workflow, copy this into its instructions or a Skill. Kiteline leaves that configuration to you.

Once you allow collaboration, the guide lets the coordinator answer in-task approval prompts with clear targets and effects, choose permissions within your limits and merge the task's own branches. State any limits up front. The coordinator should leave persistent grants in approval dialogs to you and report approvals it answered and any environment or permission changes, even temporary ones, with their actual scope and reasons. If a device goes offline, ask its owner to reconnect it. Use each credential only with the server that issued it. These are instructions for the agent. The CLI does not enforce them.

Programs running as the same user can read saved credentials and may send them to a model before opening the guide. Grant access only to the devices needed. Use a separate account or isolated environment for untrusted programs.

```text
Kiteline terminals: to run, watch or coordinate other programs or coding agents on this
or another device, run `kiteline-agent guide` on the device itself or `kiteline guide`
remotely, and follow it. Check remote login with `kiteline auth status`. Do not print
credentials, configuration or the full environment. If the command is missing or signed out, ask me.
```

## Download

From [GitHub Releases](https://github.com/Azure99/kiteline/releases), download the `kiteline-cli-<version>-<platform>-<architecture>` archive matching your server version and local system, plus its `.sha256` file. The supported systems and architectures are the same as for the [device agent](devices.en.md#supported-systems-and-prerequisites); Windows uses PowerShell 5.1 or 7.x starting at 7.4. The CLI bundles Node. Operating a remote device requires no local Git, tmux or agent. To [start in the current local directory](#start-in-the-current-local-directory), connect a local agent first.

### Linux and macOS

```sh
KITELINE_VERSION=X.Y.Z  # Replace with the server version
KITELINE_PLATFORM=linux # Use macos for macOS
KITELINE_ARCH=amd64     # Use arm64 for ARM64 and Apple Silicon
name="kiteline-cli-$KITELINE_VERSION-$KITELINE_PLATFORM-$KITELINE_ARCH"
url="https://github.com/Azure99/kiteline/releases/download/v$KITELINE_VERSION"
curl -fLO "$url/$name.tar.gz" &&
  curl -fLO "$url/$name.tar.gz.sha256" &&
  if [ "$KITELINE_PLATFORM" = macos ]; then
    shasum -a 256 -c "$name.tar.gz.sha256"
  else
    sha256sum -c "$name.tar.gz.sha256"
  fi &&
  tar -xpzf "$name.tar.gz" --no-same-owner &&
  export PATH="$PWD/$name/bin:$PATH" &&
  kiteline --version
```

The PATH setting applies to this terminal. In a new terminal, set it again or use the full launcher path. Keep the whole package directory; the launcher uses its bundled runtime. For a macOS browser download blocked by quarantine, follow [manual installation](devices-advanced.en.md#manual-installation) to remove the quarantine attribute.

### Windows

Run in PowerShell:

```powershell
$version = 'X.Y.Z' # Replace with the server version
$package = "kiteline-cli-$version-windows-amd64"
$url = "https://github.com/Azure99/kiteline/releases/download/v$version"
& {
  $ErrorActionPreference = 'Stop'
  Invoke-WebRequest -UseBasicParsing "$url/$package.zip" -OutFile "$package.zip"
  Invoke-WebRequest -UseBasicParsing "$url/$package.zip.sha256" -OutFile "$package.zip.sha256"
  $expected = (Get-Content "$package.zip.sha256" -Raw).Trim().Split(' ')[0]
  if ((Get-FileHash "$package.zip" -Algorithm SHA256).Hash -ine $expected) { throw 'Checksum mismatch' }
  Expand-Archive -LiteralPath "$package.zip" -DestinationPath .
  Set-ExecutionPolicy -Scope Process Bypass -Force
  $env:Path = (Resolve-Path -LiteralPath ".\$package\bin").Path + ';' + $env:Path
  kiteline.ps1 --help
}
```

These settings apply to the current PowerShell session and its child processes. To keep the original execution policy for the device agent, start it in a new PowerShell window from the Start menu. Replace `kiteline` in the commands below with `kiteline.ps1` on Windows; no administrator privileges are needed. Interactive attach must use the `.ps1` entry, which restores local terminal state.

A PowerShell token pipeline must start a separate PowerShell process so that the token becomes CLI stdin; do not pipe directly to the script. Pass text or JSON arguments directly to `& $cli` to avoid an outer PowerShell process parsing their quotes again:

```powershell
$cli = 'C:\package-directory\bin\kiteline.ps1'
$shell = (Get-Process -Id $PID).Path
Get-Content -Raw credential.txt | & $shell -NoProfile -ExecutionPolicy Bypass -File $cli auth login --server https://desk.example --token-stdin
$reply = & $cli targets --json
$reply | ConvertFrom-Json
```

### Use the CLI in an agent package

Agent packages also contain the same CLI at `bin/kiteline` (`bin/kiteline.ps1` on Windows), sharing Node with the agent. After agent installation, it is at `/opt/kiteline-agent/bin/kiteline`, or `C:\Program Files\kiteline-agent\bin\kiteline.ps1` on Windows. It is upgraded and removed with the agent package, without registering a global `kiteline` command. Wait for CLI calls using the package to finish before upgrading or uninstalling the agent. Removing the package does not revoke CLI credentials.

To upgrade the standalone CLI, verify and extract a new archive, switch to its launcher, and delete the old directory.

## Connect

### Issue a credential

In the workbench, open **Settings → CLI setup → CLI credentials**. Enter a name, select one or more devices, and choose the number of days or **No expiry**. The token is shown only once; the server retains only its digest.

The credential can operate the selected devices with the agent OS user's permissions; a workspace is not a sandbox. It cannot manage device registrations, binding codes or other credentials. The device agent's binding code is a different credential.

### Log in

```sh
kiteline auth login --server https://desk.example
# Non-interactive input must be explicit:
kiteline auth login --server https://desk.example --token-stdin < credential.txt
kiteline auth status
```

- The first command prompts to paste a token only on a TTY; without one it fails immediately. It verifies the credential before saving it.
- Credentials are saved to `~/.kiteline/credentials.json`; `KITELINE_CLI_HOME` selects another directory. New Linux/macOS directories use 0700 and files use 0600; Windows inherits access from the user's directory. Keep credentials outside shared directories and repositories.
- You can also set both `KITELINE_URL` and `KITELINE_TOKEN`. They override saved credentials; setting only one fails instead of combining it with the file.
- The CLI uses `HTTPS_PROXY`, `HTTP_PROXY`, `ALL_PROXY`, `NO_PROXY` (and their lowercase forms), and `NODE_EXTRA_CA_CERTS`. It does not follow redirects; supply the exact workbench address in `--server`.

### Log out and revoke

- `auth logout` revokes the active token and removes its saved credential file. An already invalid token can also be removed locally; an unknown network result retains the file. Logging out an environment token leaves saved credentials intact; remove the environment variables yourself.
- You can revoke any credential in the dialog used to issue it. Revocation closes that credential's connections but keeps shared terminals running and does not undo input already sent. Other credentials keep working.
- [Resetting the owner password](server.en.md#reset-the-setup-token-or-password) invalidates all CLI credentials.

## Start in the current local directory

Run this in an interactive terminal in the project directory as the same OS user as the online agent. [Log in](#log-in) to the same server with a credential that permits access to this device. The standalone CLI uses the matching agent release in the standard installation directory. For a manual extraction, [use the CLI in the agent package](#use-the-cli-in-an-agent-package). Match any custom `KITELINE_AGENT_HOME` or `KITELINE_AGENT_RUN_DIR` settings used by the agent. The `here` command ignores `.kiteline.json`.

```sh
kiteline here
kiteline here --name checkout -- claude --resume
```

- With no arguments, enter a number to resume a live terminal or choose **New Shell** to start in the current directory. If multiple workspaces contain the directory, choose one first. If none does, confirm before registering the current directory as a workspace.
- Passing a program and arguments after `--` starts a new terminal. Its name defaults to the program name. Use `--name` to change it. The program runs in the agent environment. Specify a path or use an executable on the agent's `PATH`. Shell aliases do not apply. On Windows, run `kiteline.ps1 here --name checkout '--' claude.exe --resume`. For a script, specify the interpreter, for example `pwsh.exe -File .\build.ps1`.
- Press `Ctrl+B d` to leave the program running. Use the printed URL in the workbench or run `kiteline here` again in the same workspace. Resuming with `here` marks reminders from your selection as visited if they are still current. Opening the URL follows the [workbench rules for visits](usage.en.md#reminders-and-system-notifications).
- If the launch subdirectory was removed or recreated, resume from another directory in the same workspace. If `here` detects that the workspace root moved or was replaced, it refuses to reconnect. Verify the original working tree and terminal before using the suggested `terminal attach` command to connect by ID.
- Press Enter to cancel a selection. Cancelling or detaching normally returns 0. When the program exits, the CLI prints and returns its exit code. If that code is unknown, the CLI reports `unknown` and returns 3. Both stdin and stdout must be TTYs. This command does not accept `--json`.

## Attach to an existing terminal

In the workbench session menu, choose “Continue in CLI” and copy the command with full target IDs. Run it in a local terminal logged in to this server. “Install and log in” opens setup when needed. You can also specify targets manually:

```sh
kiteline terminal attach --device DEVICE_ID --workspace WORKSPACE_ID --session SESSION_ID
# With .kiteline.json in the current directory:
kiteline terminal attach
```

- Run in a real terminal: both stdin and stdout must be TTYs, and `--json` is not accepted. It does not create a shell.
- Type directly after connecting. `Ctrl+C` goes to the remote program, `Ctrl+B d` detaches, `Ctrl+B [` opens tmux history copy mode, and `Ctrl+B Ctrl+B` sends Ctrl+B.
- Input and terminal size are shared with the workbench. There is no exclusive input control; simultaneous input interleaves.
- Detaching or losing the connection ends only this connection; the session keeps running. If the local terminal cannot keep up with output for too long, the connection ends with an error. Run attach again to resume the current screen. On Windows, the entry may keep waiting if the host terminal never reads output.
- Normal detach returns 0; this is not the remote command's exit status.

## Select targets

```sh
kiteline targets
kiteline workspace list --device DEVICE_ID
kiteline terminal list --device DEVICE_ID --workspace WORKSPACE_ID
```

`targets` lists full device and workspace IDs, names, online status and paths. Workspace paths for offline devices come from the last snapshot. `workspace list` lists one device's workspace metadata; `terminal list` requires an online device. Distinguish identical names by full IDs; the CLI does not guess by name.

When taking over existing work, start with `terminal list --json` to see current reports and recent exits. See [fields and retention](reference.en.md#terminals-and-workspaces). If there was recent input or output, check the screen with `terminal snapshot`. Timestamps alone cannot tell you who was typing or whether a task is complete.

Put `.kiteline.json` in the current directory to avoid repeating targets:

```json
{ "device": "DEVICE_ID", "workspace": "WORKSPACE_ID", "session": "SESSION_ID" }
```

Save this file as UTF-8; in PowerShell, use `Set-Content -Encoding UTF8`.

The CLI reads this file only in the current directory, without searching parents. Command-line arguments override individual fields without changing the file. Commands that do not need a session ignore its `session`; see each command's `--help` for the rules.

## Operate terminals with short commands

```sh
kiteline terminal create --name work
# Put the returned session ID in cwd .kiteline.json, then:
kiteline terminal snapshot
kiteline terminal send --session SESSION_ID --text 'pwd; git status --short' --enter
kiteline terminal wait --after EPOCH:SEQ
kiteline terminal snapshot --tail 40
kiteline web url
```

Each call is a separate short command; terminal and shell state remain on the device. Target rules are in the [reference](reference.en.md#terminals-and-workspaces).

For a finite command, use `kiteline terminal create --command './ci-check.sh' --wait --json`. The CLI also exits 0 if the command fails or the wait times out with a screen. Check that `result.reason` is `ended` before reading `result.exitCode`. See the [reference](reference.en.md#terminals-and-workspaces) for management call exit codes. If observation fails after creation but before confirmed exit, keep the `partial` result's session ID and observe it instead of starting another command.

- A successful `terminal send` queues the input. Use `snapshot` or `wait` to check the result. If a timeout returns `unknown`, even a single character and an appended Enter can still arrive later. The CLI does not resend input automatically. Check the screen and the actual result before sending anything again.
- `terminal wait` waits for process exit by default. On timeout, execute the printed verification command unchanged until ended. For a long-lived program, use `--after` or `--any` to check for new activity.
- `terminal resize` changes the shared terminal size for every client.
- Remote `kiteline` has no Git or scheduled-task commands. Use Git and `kiteline-agent schedule` in a terminal on the device.
- `kiteline web url` returns the same terminal's workbench link. `web url --path PATH` returns a file link without checking existence.

Before sending to a shared terminal, inspect the screen and leave any unfinished draft for its author. Pass `--if-input EPOCH:INPUTSEQ` from the latest snapshot’s `input` field for that session. The entire request is rejected if a web, CLI or attached client has written since then, or if recording has restarted. On conflict, inspect the screen again. A single answer can advance the prompt. A brief pause between keystrokes is no invitation to take over. An unconditional send does not check for drafts.

For conditional input (`--if-input`), style intervals (`--attrs`) and deadlines, see `kiteline terminal <command> --help`. The mechanisms are described in [Remote observation (Chinese)](../design/terminal.md#远程观察).

For a long-lived program, wait for the next reason to check its screen. Build `EPOCH:SEQ` from `result.before` in the last `terminal send --json` reply or `result.position` from `terminal snapshot --json`.

```sh
kiteline terminal wait --session SESSION_ID --after EPOCH:SEQ --json
kiteline terminal wait --any FIRST_ID=FIRST_EPOCH:SEQ,SECOND_ID=SECOND_EPOCH:SEQ --json
```

Use each session’s own position. Check `result.sessionId` and `result.reason`. For the next wait, advance only the session that returned to `result.snapshot.position`. Keep the other positions unchanged.

- `report` or `notice` signals a new program report or ordinary notice. Look at `result.record` and `result.notice`. Both can appear in one output batch. Check the returned screen and current `programStatus` to see what the program needs now.
- `quiet` means output followed by a quiet period since the supplied position. Neither silence nor a done report proves success.
- `ended` means the session ended. Check `exitCode` and the [exit result](reference.en.md#terminals-and-workspaces). Remove this session from the next wait.
- For `timeout`, you can repeat the printed verification command. For `reset`, inspect the screen before deciding whether to continue from the new position.

### Local terminal commands

Use the running local agent on the device without remote credentials. This example sends a command to a target at a POSIX shell prompt, then waits for the marker it prints:

```sh
kiteline-agent terminal snapshot --workspace WORKSPACE_ID --session SESSION_ID --json
kiteline-agent terminal send --workspace WORKSPACE_ID --session SESSION_ID --text 'printf "%s%s\n" kiteline- ready' --enter
kiteline-agent terminal wait --workspace WORKSPACE_ID --session SESSION_ID --contains 'kiteline-ready' --timeout-ms 30000 --json
```

All three commands select the same workspace and session. `kiteline-agent terminal --help` does not need a running agent. Target defaults, output and timeout limits are listed in [the reference](reference.en.md#terminals-and-workspaces). Use `terminal create --shortcut ID` with either entry to start a shortcut.

### When recording is unavailable

The default exit wait keeps waiting while recording is unavailable. See the [reference](reference.en.md#terminals-and-workspaces). When another observation command returns `recording_unavailable`, the terminal program is usually still running and attach remains available. The device automatically restores recording and retains device scrollback. To start recovery immediately, run the remote `kiteline terminal recover` command. Use `kiteline terminal snapshot` to check availability afterward. There is no local `recover` command.

Live-session observations over 1 MiB return `limit_exceeded` while the terminal keeps running. Retry with less `--tail`, without `--attrs`, or with a smaller terminal size. For retained results of ended sessions, see the [reference](reference.en.md#terminals-and-workspaces).

## Transfer files

```sh
kiteline files download 'notes/design.md' --output ./design.md
kiteline files upload 'notes/design copy.md' --file ./design.md
kiteline web url --path 'notes/design copy.md'
```

- Remote paths are relative to the selected workspace, use `/` separators, and cannot be absolute or contain `..` segments. Specify the local path with `--output` or `--file`.
- Downloads do not overwrite existing local files. Failure may leave an empty or partial file; do not treat it as complete.
- Upload creates a new file by default. An existing target returns a conflict, with a replacement version in the diagnostic. After deciding to replace it, run `kiteline files upload 'notes/design copy.md' --file ./design.md --replace-version VERSION`. This version is used to check the replacement target; it does not prove that no one changed the file since you downloaded it.
- Upload replaces a symlink itself; download follows it.
- An unknown upload result may have written the file. Download or check through the terminal first; the CLI does not resend automatically.

## Output and exit codes

See the [terminal and workspace reference](reference.en.md#terminals-and-workspaces) for management call exit codes, explicit targets, ended results, and verification command fields. File transfers end after 120 consecutive seconds without progress. Help and version checks do not require a server connection.
