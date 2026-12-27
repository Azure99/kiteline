# Remote CLI

[中文](cli.md)

Use `kiteline` with a [workbench credential](#connect) to operate devices through the server. You can [start in the current local directory](#start-in-the-current-local-directory), [attach to an existing terminal](#attach-to-an-existing-terminal) or [transfer files](#transfer-files). For scripts, see [Command results, exit codes and verification](reference.en.md#command-results-exit-codes-and-verification).

## Download

From [GitHub Releases](https://github.com/Azure99/kiteline/releases), download the `kiteline-cli-<version>-<platform>-<architecture>` archive matching your server version and local system, plus its `.sha256` file. The supported systems and architectures are the same as for the [device agent](devices.en.md#supported-systems-and-prerequisites); Windows uses PowerShell 5.1 or 7.x starting at 7.4. The CLI bundles Node. Operating a remote device requires no local Git, tmux or agent. To [start in the current local directory](#start-in-the-current-local-directory), connect a local agent first.

### Linux and macOS

Replace `X.Y.Z` with the server version. Change `linux` to `macos` on macOS, and `amd64` to `arm64` on ARM64 or Apple Silicon.

```sh
KITELINE_VERSION=X.Y.Z
KITELINE_PLATFORM=linux
KITELINE_ARCH=amd64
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

If devices share a name, verify and rename them first so you can tell them apart. In the workbench, open **Settings → CLI setup → CLI credentials**. Name the credential, select one or more devices, and choose the number of days or **No expiry**. The token is shown only once; the server retains only its digest.

The credential can operate the selected devices with the agent OS user's permissions; a workspace is not a sandbox. It cannot manage device registrations, binding codes or other credentials. The device agent's binding code is a different credential.

### Log in

Interactive login displays the token you paste. Use a private terminal without screen sharing or recording.

```sh
kiteline auth login --server https://desk.example
# Non-interactive input must be explicit:
kiteline auth login --server https://desk.example --token-stdin < credential.txt
kiteline auth status
```

- The first command requires a TTY. Login verifies the credential before saving it.
- Credentials are saved to `~/.kiteline/credentials.json`. `KITELINE_CLI_HOME` selects another directory. New Linux/macOS directories use 0700 and files use 0600; Windows inherits access from the user's directory. Keep credentials outside shared directories and repositories.
- You can also set both `KITELINE_URL` and `KITELINE_TOKEN`. They override saved credentials; setting only one fails instead of combining it with the file.
- The CLI uses `HTTPS_PROXY`, `HTTP_PROXY`, `ALL_PROXY`, `NO_PROXY` (and their lowercase forms), and `NODE_EXTRA_CA_CERTS`. It does not follow redirects; supply the exact workbench address without a path in `--server`.

### Log out and revoke

- `auth logout` revokes the active token and removes its saved credential file. An already invalid token can also be removed locally; an unknown network result retains the file. Logging out an environment token leaves saved credentials intact; remove the environment variables yourself.
- You can revoke any credential in the dialog used to issue it. Revocation closes that credential's connections but keeps shared terminals running and does not undo input already sent. Other credentials keep working.
- [Resetting the owner password](server.en.md#reset-the-setup-token-or-password) invalidates all CLI credentials.

## Working with coding agents

To point an agent to the built-in workflow, copy this into its instructions or a Skill. Kiteline leaves that configuration to you.

Once you allow collaboration, the guide lets the coordinator answer in-task approval prompts with clear targets and effects, choose permissions within your limits (including session-only “always allow”) and merge the task's own branches. State any limits up front. The coordinator should leave persistent grants in approval dialogs to you and report approvals it answered and any environment or permission changes, even temporary ones, with their actual scope and reasons. If a device goes offline, ask its owner to reconnect it. Use each credential only with the server that issued it. These are instructions for the agent. The CLI does not enforce them.

Programs running as the same user can read saved credentials and may send them to a model before opening the guide. Grant access only to the devices needed. Use a separate account or isolated environment for untrusted programs.

```text
Kiteline terminals: to run, watch or coordinate other programs or coding agents on this
or another device, run `kiteline-agent guide` on the device itself or `kiteline guide`
remotely, and follow it. Check remote login with `kiteline auth status`. Do not print
credentials, configuration or the full environment. If the command is missing or signed out, ask me.
```

## Start in the current local directory

Run this in an interactive terminal in the project directory as the same OS user as the online agent. [Log in](#log-in) using the same scheme, host and port the local agent is bound to. The credential must allow access to this device. The standalone CLI uses the matching agent release in the standard installation directory. For a manual extraction, [use the CLI in the agent package](#use-the-cli-in-an-agent-package). Match any custom `KITELINE_AGENT_HOME` or `KITELINE_AGENT_RUN_DIR` settings used by the agent. The `here` command ignores `.kiteline.json`.

```sh
kiteline here
kiteline here --name checkout -- claude --resume
```

- With no arguments, enter a number to resume a live terminal or choose **New Shell** to start in the current directory. If multiple workspaces contain the directory, choose one first. If none does, confirm before registering the current directory as a workspace.
- Passing a program and arguments after `--` starts a new terminal. Its name defaults to the program name. Use `--name` to change it. The program runs in the agent environment. Specify a path or use an executable on the agent's `PATH`. Shell aliases do not apply. On Windows, run `kiteline.ps1 here --name checkout '--' claude.exe --resume`. For a script, specify the interpreter, for example `pwsh.exe -File .\build.ps1`.
- Press `Ctrl+B d` to leave the program running. Use the printed workbench URL or run `kiteline here` again in the same workspace. Resuming with `here` marks [reminders](usage.en.md#reminders-and-system-notifications) from your selection as visited if still current.
- If the launch directory disappeared, resume from another directory in the same workspace. If the workspace root changed, verify the original working tree and terminal before using the suggested `terminal attach` command.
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

Before taking over, use `terminal list` to check reports and recent exits. Questions from ended terminals no longer need answers. Timestamps alone cannot tell you who was typing or whether a task is complete. Use `terminal snapshot` to read the screen.

Put `.kiteline.json` in the current directory to avoid repeating targets:

```json
{ "device": "DEVICE_ID", "workspace": "WORKSPACE_ID", "session": "SESSION_ID" }
```

Save this file as UTF-8; in PowerShell, use `Set-Content -Encoding UTF8`.

The CLI reads this file only in the current directory, without searching parents. Command-line arguments override individual fields without changing the file. Commands that do not need a session ignore its `session`; see each command's `--help` for the rules.

## Operate terminals with short commands

Each command exits after one operation. The terminal and shell state stay on the device. These examples use the [targets in the current directory](#select-targets). Set the device and workspace IDs first, then put the session ID returned by `create` in `session`.

Read the screen before sending. Line breaks in text you send or paste can run commands even without `--enter`. Replace `SESSION_ID` with the target session ID and `EPOCH:INPUTSEQ` with the snapshot’s `input=` value. Leave unfinished input for its author. Omitting `--if-input` can append text to that line. The check detects intervening input, but the program can change its prompt on its own. After a conflict, look again before deciding what to send.

```sh
kiteline terminal create --name work
kiteline terminal snapshot
kiteline terminal send --session SESSION_ID --if-input EPOCH:INPUTSEQ --text 'pwd' --enter
kiteline terminal snapshot --tail 40
kiteline web url
```

- A successful `send` means input was queued. Text and Enter may still arrive after a timeout. Check before sending again. `terminal resize` changes the size for everyone.
- `kiteline web url` prints the workbench link for this terminal. If you see `recording_unavailable`, the program is usually still running. You can [attach to the terminal](#attach-to-an-existing-terminal). Recording recovers automatically. Run the remote command `kiteline terminal recover` to request an immediate check.
- A live screen result over 1 MiB returns `limit_exceeded`. Reduce `--tail`, omit `--attrs` or shrink the terminal and try again.

**Running tests in a script?** See [Command results, exit codes and verification](reference.en.md#command-results-exit-codes-and-verification). `terminal create --wait` also exits 0 if the test fails or the wait times out with a screen. For full output, have the command write to a file. See `kiteline terminal wait --help` for wait modes and fields.

On the device, run `kiteline-agent terminal` as the agent’s OS user without logging in. Inside a Kiteline terminal, `snapshot` and `wait` default to that terminal via `KITELINE_WORKSPACE_ID` and `KITELINE_SESSION_ID`. Specify `--workspace` for `create` and `workspace remove`, and both `--workspace` and `--session` for `send` and `end`. Both CLIs run `terminal end` to [close the session](usage.en.md#create-use-and-resume-terminals) without confirmation. To use Git or [manage scheduled tasks](scheduled-tasks.en.md#command-line), run Git or `kiteline-agent schedule` in a terminal on the device.

## Transfer files

```sh
kiteline files download 'notes/design.md' --output ./design.md
kiteline files upload 'notes/design copy.md' --file ./design.md
kiteline web url --path 'notes/design copy.md'
```

- File links do not check whether the file exists. Remote paths are relative to the selected workspace, use `/` separators, and cannot be absolute or contain `..` segments. Specify the local path with `--output` or `--file`.
- Downloads do not overwrite existing local files. Failure may leave an empty or partial file; do not treat it as complete.
- Create the parent directory before uploading. Upload creates a new file by default. An existing target returns a conflict, with a replacement version in the diagnostic. After deciding to replace it, run `kiteline files upload 'notes/design copy.md' --file ./design.md --replace-version VERSION`. This version is used to check the replacement target; it does not prove that no one changed the file since you downloaded it.
- Upload replaces a symlink itself; download follows it.
- An unknown upload result may have written the file. Download or check through the terminal first; the CLI does not resend automatically.
