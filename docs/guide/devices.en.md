# Connect devices

[中文](devices.md)

This guide explains how to connect Linux, macOS and Windows machines to the workbench and keep the agent running. First follow [Deploy the server](server.en.md) and sign in to the workbench.

For manual download and installation, outbound proxies and certificates, and running in a container, see [Connect devices: advanced setups](devices-advanced.en.md).

## Supported systems and prerequisites

| System                                      | Architecture                         | Agent release package                                  |
| ------------------------------------------- | ------------------------------------ | ------------------------------------------------------ |
| Linux: Ubuntu 24.04, Debian 12, Alpine 3.23 | amd64, arm64                         | `kiteline-agent-<version>-linux-<architecture>.tar.gz` |
| macOS 14 or later                           | amd64 (Intel), arm64 (Apple Silicon) | `kiteline-agent-<version>-macos-<architecture>.tar.gz` |
| Windows 11                                  | x64                                  | `kiteline-agent-<version>-windows-amd64.zip`           |

The listed Linux distributions use the same release package for a given architecture.

The agent runs on the device as the project user: the operating-system account you normally use and that owns your project files. Workbench terminals, file operations, Git and scheduled tasks run with this account's permissions. Installing the agent in system directories, and running `upgrade` or `uninstall` on that installation, require administrator privileges (sudo on Linux and macOS, UAC elevation on Windows). The project user can also extract the complete release package into a directory they own and [run it directly](devices-advanced.en.md#manual-installation), without administrator privileges or running `install`. Binding, running and other `kiteline-agent` commands must be performed by the project user.

When running in the background through WinSW on Windows, the service must use the project account recorded during installation. If that account belongs to Administrators, the agent and its terminals, files, Git and scheduled tasks receive that account's full administrator permissions; the UAC filtering used for an ordinary desktop logon does not apply to a service logon. If the background agent does not need administrator permissions, choose a standard project account before installing and binding, initialize its Windows user profile and grant it access to the project directories.

The package includes Node, tmux, the terminal recorder, terminfo, ripgrep and file-operation helpers. You do not need to install these, npm or a compiler. The device must provide:

- Git 2.25.0 or later.
- The project user's shell: the account's login shell on Linux and macOS, PowerShell on Windows. See [Shell](reference.en.md#shell) for the default selection.
- Linux and macOS: an SSH client (`ssh`) and a UTF-8 locale.
- Linux: `flock` (util-linux), `infocmp` (ncurses), `curl`, `tar`, `gzip`, `sha256sum` and `getent`; installing in system directories also requires sudo access when the project user is not root.
- Tools used by your projects, such as compilers and AI CLIs.

The install command checks the agent's prerequisites and lists missing items; see [Install system dependencies](#install-system-dependencies) for each system's installation steps.

## Connect using the web command

When there are no devices, select "Connect device" on the home page; the device navigation also provides this entry. Choose the device's system, copy the install command, and run it on the device as the project user. Keep the binding dialog open and don’t reload the page until you’ve confirmed the result. On Windows, use a regular, non-administrator PowerShell window; an administrator window is rejected. The command contains a single-use binding code and must run before it expires (see [Limits](reference.en.md#limits)).

The server address in the command is the browser's current origin, which the device must be able to reach. Use an address like `127.0.0.1`, `localhost` or an SSH forwarded port only if the device can reach the same server there. Commands generated from an HTTPS origin download only over HTTPS.

The command downloads the agent release matching the server, verifies SHA-256, and runs `kiteline-agent check` for prerequisites. It then installs the agent, binds it with the binding code, and runs it in the foreground in the current terminal:

- Linux and macOS: installation uses sudo to write to `/opt/kiteline-agent`, with the public launcher at `/usr/local/bin/kiteline-agent`. Root installs directly.
- Windows: after you confirm the UAC prompt, a new administrator PowerShell window installs to `C:\Program Files\kiteline-agent` and adds `kiteline-agent` to the system PATH. Binding and running still happen in the original window. The command temporarily relaxes the PowerShell execution policy for installation and binding, then restores it before starting the agent. You can use `kiteline-agent` in the current window; reopen other existing windows from the Start menu to use it there.

If the device still appears as registered after binding, check whether the setup command is still running. You can [add a workspace](usage.en.md#sign-in-devices-and-workspaces) once the device is online.

Press Ctrl-C to stop a foreground agent. Closing the terminal also requests shutdown on Linux and macOS. The agent tries to end its terminal sessions and active scheduled-task runs. On Windows, closing the PowerShell window directly or signing out forces the agent to exit without cleanup. [Unfinished runs become unknown at startup](scheduled-tasks.en.md#review-after-an-agent-restart). If cleanup fails or is skipped, check for [leftover terminal sessions](reference.en.md#clean-up-leftover-terminal-sessions).

To start again later, no rebinding is needed. Run as the project user:

```sh
kiteline-agent run
```

To keep the agent running after closing the terminal or signing out, see [Run in the background](#run-in-the-background).

### If it fails

- Missing tools or failed checks: the command lists missing items and installation suggestions; see [Install system dependencies](#install-system-dependencies). Fix them and rerun the same command while the binding code remains valid.
- `… uses the installation configuration`: `KITELINE_AGENT_HOME` or `KITELINE_AGENT_RUN_DIR` is set in the current shell. Unset both and retry; use [Manual installation](devices-advanced.en.md#manual-installation) to customize directories.
- Expired code: the dialog shows "Binding code expired". Click "Generate again", copy the new command and run it.
- `This installation is already bound`: the device already has a binding. Use `kiteline-agent run` to keep it or [bind again](#bind-again) to switch servers.
- `A different version is installed`: [upgrade the agent](#upgrade-the-agent) first. If this server doesn't list the device, use the complete package for a [manual upgrade](devices-advanced.en.md#manual-upgrade).
- `… belongs to …`: this machine is already installed for another project user. Run the command as that user, or [uninstall](#uninstall) first and connect again. If Windows reports that your account cannot see the installation record, ask an administrator to check its `user` field before approving installation.
- If you see `Binding result is unknown` or the device was registered but credentials were not saved, first check the result as described in [Bind again](#bind-again).

### Bind-only command

The binding dialog also provides a bind-only command. It runs `check` and binds using the code, without installing or starting the agent. It won't replace existing credentials. To [bind again](#bind-again), follow the steps there first. After binding succeeds, run `kiteline-agent run`.

## Run in the background

A foreground agent stops when its terminal closes, on Ctrl-C or when the user signs out. To start at boot and keep terminals and scheduled tasks running after the project user signs out, use a service manager: systemd on Linux, launchd on macOS, or WinSW on Windows.

The following steps apply to system installations. Example configurations are in the installation's `deploy/` directory (`/opt/kiteline-agent/deploy/` on Linux and macOS, `C:\Program Files\kiteline-agent\deploy\` on Windows). The project does not install, start or remove services for you. Upgrades replace the whole installation directory, so copy examples elsewhere before editing. Alpine uses OpenRC by default rather than systemd; write a service using the user, directories and environment variables in the systemd example as a reference.

Before configuring a service, complete installation and binding in the foreground, confirm that the agent connects, then stop it with Ctrl-C. Stopping the agent ends all Kiteline terminals and running scheduled tasks on this device. Only one agent can use a given data or runtime directory at a time.

The service environment differs from your login shell:

- Services do not read shell configuration. Put `PATH`, locale and proxy variables needed by the agent, workbench Git and scheduled tasks in the service configuration. Use `/etc/kiteline-agent.env` only for data and runtime directory locations. Terminals and scheduled tasks use different shell startup arguments; see [Shell](reference.en.md#shell).
- Git credentials requiring interactive unlocking, such as passphrase-protected keys loaded only into a desktop session's SSH agent, are unavailable to the service. Use authentication that does not require interaction.
- After starting the service, run `kiteline-agent doctor` as the project user. Check that it shows the running agent's PID and actual environment. Then perform a Fetch in workbench Git to check authentication.

### systemd

On Linux, run from an account with sudo access. When configuring another project user, replace `$(id -un)` with that username:

```sh
sudo cp /opt/kiteline-agent/deploy/kiteline-agent.service /etc/systemd/system/kiteline-agent.service
sudo sed -i "s/YOUR_PROJECT_USER/$(id -un)/g" /etc/systemd/system/kiteline-agent.service
sudo -e /etc/systemd/system/kiteline-agent.service
```

Check and adjust in the editor:

- `WorkingDirectory` and `HOME`: the project user's home directory (`/root` for root).
- `PATH`: add directories containing Git and project tools, such as the absolute path to `~/.local/bin`.
- `LANG`: an installed UTF-8 locale.
- Proxy: add lines such as `Environment=HTTPS_PROXY=http://proxy.example.com:3128` as needed; see [Outbound proxies and certificates](devices-advanced.en.md#outbound-proxies-and-certificates).

Keep the other settings, including `OOMPolicy=continue`, `KillMode` and `TimeoutStopSec=45`. Enable and start the service:

```sh
sudo systemctl daemon-reload
sudo systemctl enable --now kiteline-agent
systemctl status kiteline-agent
sudo journalctl -u kiteline-agent -f
```

The service starts at boot, and systemd restarts the agent if it exits abnormally. Stopping the service ends all Kiteline terminals and running scheduled tasks on this device. Run the stop or start command separately as needed.

```sh
sudo systemctl stop kiteline-agent
```

```sh
sudo systemctl start kiteline-agent
```

### launchd

On macOS, run as an administrator. When configuring another project user, replace `$(id -un)` with that username. The example is a system LaunchDaemon running the agent as the project user:

```sh
sudo cp /opt/kiteline-agent/deploy/kiteline-agent.plist /Library/LaunchDaemons/com.kiteline.agent.plist
sudo sed -i '' "s/YOUR_PROJECT_USER/$(id -un)/g" /Library/LaunchDaemons/com.kiteline.agent.plist
sudo -e /Library/LaunchDaemons/com.kiteline.agent.plist
```

Check `HOME`, `WorkingDirectory` (default `/Users/<username>`), `PATH` and `LANG`. Data and runtime directories come from `/etc/kiteline-agent.env`; do not set `KITELINE_AGENT_HOME` or `KITELINE_AGENT_RUN_DIR` in the plist. Load it:

```sh
sudo chown root:wheel /Library/LaunchDaemons/com.kiteline.agent.plist
sudo chmod 644 /Library/LaunchDaemons/com.kiteline.agent.plist
plutil -lint /Library/LaunchDaemons/com.kiteline.agent.plist
sudo launchctl bootstrap system /Library/LaunchDaemons/com.kiteline.agent.plist
```

The agent starts immediately and at every boot. launchd does not restart it after an abnormal exit. Logs go to `~/.local/share/kiteline-agent/launchd.log` and `launchd-error.log` under the project user's home directory. macOS privacy controls may deny a background agent access to Desktop, Documents and Downloads; keep project directories outside them.

Stopping the service ends all Kiteline terminals and running scheduled tasks on this device. Run the stop or start command separately as needed.

```sh
sudo launchctl bootout system /Library/LaunchDaemons/com.kiteline.agent.plist
```

```sh
sudo launchctl bootstrap system /Library/LaunchDaemons/com.kiteline.agent.plist
```

### WinSW

On Windows, use WinSW 2.12 to register the agent as a Windows service. Run these commands in administrator PowerShell. Place the service directory under the project user's home so only that user and administrators can modify its programs:

```powershell
$projectUser = 'PROJECT_USER'  # Replace with the project user's directory name under C:\Users
$service = "C:\Users\$projectUser\kiteline-service"
New-Item -ItemType Directory -Force -Path $service
Invoke-WebRequest -UseBasicParsing 'https://github.com/winsw/winsw/releases/download/v2.12.0/WinSW-x64.exe' -OutFile "$service\kiteline-agent.exe"
(Get-Content (Join-Path ([Environment]::GetFolderPath('ProgramFiles')) 'kiteline-agent/deploy/kiteline-agent.xml') -Raw).Replace('PROJECT_USER', $projectUser) |
  Set-Content "$service\kiteline-agent.xml" -Encoding utf8
notepad "$service\kiteline-agent.xml"
```

WinSW finds configuration by its own filename, so `kiteline-agent.exe` and `kiteline-agent.xml` must share a basename and directory. Check in Notepad:

- Set `executable` to the installed command path returned by `Join-Path ([Environment]::GetFolderPath('ProgramFiles')) 'kiteline-agent/command/kiteline-agent.exe'`. The file with the same name in the service directory is WinSW itself. Set `arguments` to `run`.
- Keep the installed `command` directory in `PATH` so terminals and tasks can find the local command. Include Git's `cmd` directory, your project tools and the PowerShell 7 directory if you use it.
- Data and runtime directories come from the installation record; do not set `KITELINE_AGENT_HOME` or `KITELINE_AGENT_RUN_DIR` in the XML.
- Proxy: add lines such as `<env name="HTTPS_PROXY" value="http://proxy.example.com:3128" />` as needed.
- Keep `<hidewindow>false</hidewindow>`, `<stopparentprocessfirst>true</stopparentprocessfirst>` and `<stoptimeout>45sec</stoptimeout>`. WinSW relies on them to send Ctrl-C to the agent when stopping the service and allow enough time to end terminal sessions and scheduled-task runs.

Save and register the service:

```powershell
& "$service\kiteline-agent.exe" install
```

The service defaults to LocalSystem, which the agent rejects. Open `services.msc`, double-click "Kiteline Agent", choose "This account" on the "Log On" tab, and enter the project user's account (`.\PROJECT_USER` for a local account) and Windows password. For a Microsoft account, use that account's password, not a PIN. Confirm, then start:

```powershell
& "$service\kiteline-agent.exe" start
& "$service\kiteline-agent.exe" status
```

The service starts at boot and writes logs in the service directory. Use `stopwait` to stop it; this waits until the service has actually stopped, whereas `stop` only sends a stop request. Stopping the service ends all Kiteline terminals and running scheduled tasks on this device. Run the stop or start command separately as needed.

```powershell
& 'C:\Users\PROJECT_USER\kiteline-service\kiteline-agent.exe' stopwait
```

```powershell
& 'C:\Users\PROJECT_USER\kiteline-service\kiteline-agent.exe' start
```

## Install system dependencies

### Linux

Run as root, or prefix each command with `sudo` as a regular user.

```sh
# Ubuntu 24.04, Debian 12
apt-get update
apt-get install -y curl ca-certificates tar gzip coreutils git openssh-client ncurses-bin locales util-linux sudo

# Alpine 3.23
apk add curl ca-certificates tar gzip coreutils musl-utils git openssh-client ncurses musl-locales util-linux sudo
```

### macOS

Prepare Git as the project user:

```sh
xcode-select --install
```

This installs Command Line Tools, including Git. You can also use Git 2.25.0 or later from another source. The system provides the SSH client.

### Windows

Windows PowerShell 5.1 and PowerShell 7.x starting at 7.4 are supported. Git for Windows is also required; install it with winget:

```powershell
winget install --id Git.Git --source winget
```

After installation, open a new PowerShell window and check that `git --version` runs. The project user must have signed in to Windows at least once and have a user profile. If the project user is a standard user, enter an administrator's account and password at the installation UAC prompt.

**Stopping the agent ends all Kiteline terminals and running scheduled tasks on this device.** Save your work before changing privileges or startup environments.

Use ordinary privileges for daily work. If your project account is an administrator and you need those privileges, stop the agent, open PowerShell with "Run as administrator" under the same account and execute `kiteline-agent run`. Terminals, file operations, Git and scheduled tasks will have administrator privileges. Entering another administrator's credentials switches accounts and cannot run the original user's installation.

- **Scripts are blocked.** Check the `Shell` entry in `kiteline-agent doctor` for the [PowerShell](reference.en.md#shell) version used by the running agent. Terminals and tasks inherit any process execution policy you set explicitly when starting the agent. Use the same account and PowerShell version to run `Get-ExecutionPolicy`, `Get-ExecutionPolicy -List` and `Get-Command -All NAME` with the actual command name. If policy blocks a `.ps1` script installed by npm and the tool also provides a `.cmd` entry, specify `NAME.cmd` in the shortcut or task. This keeps the account's [execution policy](https://learn.microsoft.com/en-us/powershell/module/microsoft.powershell.core/about/about_execution_policies?view=powershell-5.1) intact. If you choose `RemoteSigned` at `CurrentUser` scope, it allows unsigned local scripts across the account's Windows PowerShell 5.1 sessions. Scripts marked as downloaded from the internet still need a trusted signature. Group Policy and process settings take precedence.
- **PowerShell 5.1 fails to load modules.** If you start the agent from PowerShell 7, terminals and tasks using 5.1 may inherit module paths for 7. Even `Get-ExecutionPolicy` can fail. Stop the foreground agent, open Windows PowerShell 5.1 from the Start menu and run `kiteline-agent run`.
- **Git reports `dubious ownership`.** If this happens after you switch back from elevated to ordinary privileges, check who owns the repository root. Use the command below only for your own repository, when `Administrators` owns its root and you already have `FullControl` there. Run it in ordinary PowerShell at the repository root. It restores ownership of that directory alone, without changing child file owners or adding a Git trust exception.

```powershell
icacls . /setowner ([Security.Principal.WindowsIdentity]::GetCurrent().Name)
```

### UTF-8 locale

On Linux and macOS, the agent requires a UTF-8 locale. Run `locale charmap`; it should print `UTF-8`. Otherwise, run `locale -a` to list installed locales, then set one in the shell configuration read at project-user login: `~/.bash_profile` for bash, or `~/.profile` if that file does not exist; `~/.zprofile` for zsh; `~/.profile` for Alpine ash.

```sh
export LANG=C.UTF-8      # Ubuntu, Debian, Alpine
export LANG=en_US.UTF-8  # macOS
```

Choose one line. `LC_ALL` and `LC_CTYPE` override `LANG`; change them too if set to non-UTF-8 values. `LANG` is often empty when connecting to macOS over SSH and needs this setting. Background services do not read shell configuration; set it in the service configuration as described in [Run in the background](#run-in-the-background).

## Upgrade the agent

[Upgrade the server](server.en.md#upgrade-the-server) first, refresh the web app, then upgrade each device. The local commands, agent and server must all use the same version. Update any separately installed [remote CLI](cli.en.md#download) to match.

Terminals and scheduled tasks keep running while the server is down. **Stopping the agent ends all Kiteline terminals and running scheduled tasks on that device.** Save your work and use a terminal outside Kiteline or an SSH session.

**If you use scripts or scheduled tasks**, decide whether to pause them. Pausing a schedule leaves active runs alone. The agent skips occurrences missed while it was down. Once it starts, a task can run before the device appears online. Check what your scripts or tasks actually did after the upgrade to avoid running them twice.

If you use custom data and runtime directories, keep both outside the program directory. **Upgrading a system installation replaces the entire program directory.**

1. For a system installation, open the workbench at an address the device can reach. Choose "Upgrade agent" from the device menu. Check the operating system and how you run the agent. Stop every agent using this installation. Press Ctrl-C in the foreground or [stop the service](#run-in-the-background). Wait for other commands to exit.
2. For a system installation, run the command from the dialog, check the target version and type `yes`. For an extracted package or a container, follow the dialog to [replace the package](devices-advanced.en.md#manual-package-replacement) or [rebuild the container](devices-advanced.en.md#run-in-a-container).
3. For a system installation, run `kiteline-agent run` as the original project user or start the original service. Check that the device is back online with the matching version. Use the same data directory to keep your binding, configuration, workspaces, tasks and run history.

If you see `… installation is busy`, check services and other terminals. Run `kiteline-agent doctor` as the project user to see the PID of a running agent. Wait for processes using this installation to exit before retrying. Leave lock files in place. After a power failure or forced exit, see [Interrupted upgrades](devices-advanced.en.md#interrupted-upgrades).

## Roll back to the previous version

These steps require **a complete set of backups made with the server and agents stopped before the upgrade**. You need the matching server and agent packages or images, deployment settings, server data and [agent data](reference.en.md#agent-data-directory) for each upgraded device, including the binding, workspace registrations, task definitions and run history. For system installations, identify the original project account, installation record and custom directories. The restored server can also supply matching agent packages. If you lack the matching data, avoid starting an older program against the current data. It may be unable to read it.

Changes to this data since the backup will be lost. **Sessions, credentials and device registrations revoked since then may become valid again.** Project files, pushes and deployments stay as they are. Save any unsaved work from the browser separately. Restrict access to the backups because they contain credentials.

1. Block external access. From outside Kiteline, disable automatic restarts and stop each agent, then stop the server. Stopping an agent ends all Kiteline terminals and running scheduled tasks on that device. Set the current programs and configuration aside without overwriting your backups. The restore steps below keep the current data.
2. Restore the server program and deployment settings. For native installations, replace the whole program directory and run `sudo systemctl daemon-reload` if the systemd configuration changed. For Docker, restore the original `compose.yaml`, `.env` and image. Verify the actual image version and data mount. [Restore the matching server data](server.en.md#restore-from-a-backup) before starting the server. Refresh the web app, check the version, original owner and devices, and revoke any access that should no longer be valid. Keep external access blocked. If you switch back to the data you set aside, also switch to its matching program and configuration before starting the server.
3. On each upgraded device, switch to the matching agent. A system installation requires an intact installation record. If the launcher works and the device can reach the restored web address, choose "Upgrade agent" in the device menu and run the command shown. If the launcher or address is unavailable, [upgrade manually with the matching package](devices-advanced.en.md#manual-upgrade). In both cases, check the target version and **leave the agent stopped**. For an extracted package, unpack into a new directory. For a container, use the original image and mounts. Restore the matching version of any separately installed CLI.
4. Restore each affected device's service configuration, directory settings and account permissions. Rename the current agent data directory and any separate runtime directory for safekeeping. If using a volume, keep it and switch to an empty one. Into an empty directory at the original path, restore only `connection.json`, `agent.json`, `config.json` and `tasks/`, whichever the backup has, with their original owner and permissions. Before starting the agent, check the server address and device ID in `connection.json`, and `task.state` in `tasks/*.json`. `active` means enabled and `paused` means paused. A one-time task can still be `active` after it has run or been missed. If you're unsure which tasks have run, set the entire `tasks/` directory aside. Put it back with the agent stopped after checking the actual results. Running a task again can repeat its effects even with the same run ID.
5. Allow only verified devices to reach the server first. Start the agent as the original project user or restore the original service. Verify that the original device comes online and that you can open a new terminal in its workspace. Check tasks and recent run results. Reopen external access only after verifying permissions.

## Uninstall

Work outside Kiteline. Stop every agent using this installation and wait for other commands to exit. **Stopping the agent ends all Kiteline terminals and running scheduled tasks on this device.** Note any [data and runtime paths](reference.en.md#agent-environment-variables) set by the shell or service. Move anything you need out of the program directory and unmount any filesystems inside it first.

For an extracted package, delete the program directory you own. For a system installation, remove any service you configured first.

- With systemd, run `sudo systemctl disable --now kiteline-agent`, remove `/etc/systemd/system/kiteline-agent.service`, then run `sudo systemctl daemon-reload`.
- With launchd, run the [`bootout` command](#launchd), then remove `/Library/LaunchDaemons/com.kiteline.agent.plist`.
- With WinSW, run `stopwait` and `uninstall` on the service executable in administrator PowerShell, then delete the service directory.

The following commands remove the entire program directory, launcher and installation record. Check the paths and type `yes` to confirm.

Linux and macOS

```sh
sudo /usr/local/bin/kiteline-agent uninstall
```

On Windows, use administrator PowerShell. Reopen existing windows afterwards to pick up the PATH change.

```powershell
powershell.exe -NoProfile -ExecutionPolicy Bypass -File (Join-Path ([Environment]::GetFolderPath('CommonApplicationData')) 'kiteline-agent/kiteline-agent.ps1') uninstall
```

Uninstalling keeps [agent data](reference.en.md#agent-data-directory) and runtime files outside the program directory. The server's device record and [CLI credentials](cli.en.md#connect) remain intact.

- **Reuse saved data.** Reinstall for the original project user with the original paths. Check the saved server address, binding and enabled tasks first. **The agent can execute schedules even offline as soon as it starts.** If you deleted the device in the web app, [bind again](#bind-again) first.
- **Change directories or users.** Choose empty directories for a fresh start. Linux and macOS reuse `/etc/kiteline-agent.env`. Move it aside or correct its paths before changing users. On Windows, specify custom directories again during [manual installation](devices-advanced.en.md#manual-installation).
- **Remove old data.** Disable automatic restarts and stop processes using these directories. Check for backups, project files and mounts. Delete only what you no longer need. When setting data aside, move only the outer directory if the runtime directory is inside it. Once the installation is idle and its settings are no longer needed, an administrator can remove the directory configuration and [installation locks](reference.en.md#file-locations).

## Bind again

**Check an uncertain binding result before deleting credentials.** If you see `Binding result is unknown`, the server may have registered the device. Wait for the original binding dialog to update. If it fails to read the status, retry in that dialog. Reopening it generates a new code.

- For "Waiting for device", follow the error message to check the server address, network, certificate and [proxy](devices-advanced.en.md#outbound-proxies-and-certificates) on the device. For a response format error, confirm that the address points to a Kiteline server. After fixing the problem, retry the original command if the code is still valid. Generate a new code if it expired.
- If the dialog shows a device name or "Registered", check `connection.json` in the actual data directory. If the credentials for this binding are there, start the agent. If they're missing or the command reports `was registered but its credentials were not saved`, delete only the device you can confirm was just registered. Don’t rely on the name alone. Fix any write problem and use a fresh code with the [bind-only command](#bind-only-command).

**If the server address changed, you deleted the device in the web app or you lost its credentials**, bind again as follows. Binding again generates a new device ID. [Authorize the CLI](cli.en.md#connect) for this ID if needed. Update `.kiteline.json`, scripts and bookmarks too. Keeping the original data directory preserves workspace registrations and scheduled tasks.

1. Save any unsaved work from the browser separately. From outside Kiteline, press Ctrl-C in the foreground or [stop the service](#run-in-the-background). **This ends all Kiteline terminals and running scheduled tasks on this device.**
2. As the project user, delete `connection.json` in the [actual data directory](reference.en.md#agent-environment-variables) if present. These commands apply only to the default paths.

   ```sh
   rm ~/.local/share/kiteline-agent/connection.json
   ```

   ```powershell
   Remove-Item "$env:LOCALAPPDATA\kiteline-agent\connection.json"
   ```

3. Open the workbench at the intended address, making sure the device can reach it. Choose "Connect device" and run the [bind-only command](#bind-only-command) with the same user and directory settings. Once binding succeeds, start the agent and check that the new device comes online.
4. Once you're sure no one uses the old record, choose "Delete device" from the old device's menu.

**When binding a clone, keep the original device's record.** If two agents use the same credentials, each new connection displaces the previous one. The displaced agent reports `connection_replaced` and stops reconnecting. Follow steps 1 through 3 on the clone. Before starting it, check that it is safe to run the copied schedules on both devices. If the original agent stopped reconnecting, restart it. This also ends all Kiteline terminals and running scheduled tasks on the original device.
