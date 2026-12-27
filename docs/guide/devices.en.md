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

When there are no devices, select "Connect device" on the home page; the device navigation also provides this entry. Choose the device's system, copy the install command, and run it on the device as the project user. On Windows, use a regular, non-administrator PowerShell window; an administrator window is rejected. The command contains a single-use binding code and must run before it expires (see [Limits](reference.en.md#limits)).

The server address in the command is the browser's current origin, which the device must be able to reach. If you opened the workbench through `127.0.0.1`, `localhost` or SSH forwarding, reopen it at an address the device can reach before generating the command. Commands generated from an HTTPS origin download only over HTTPS.

The command downloads the agent release matching the server, verifies SHA-256, and runs `kiteline-agent check` for prerequisites. It then installs the agent, binds it with the binding code, and runs it in the foreground in the current terminal:

- Linux and macOS: installation uses sudo to write to `/opt/kiteline-agent`, with the public launcher at `/usr/local/bin/kiteline-agent`. Root installs directly.
- Windows: after you confirm the UAC prompt, a new administrator PowerShell window installs to `C:\Program Files\kiteline-agent` and adds `kiteline-agent` to the system PATH. Binding and running still happen in the original window. The command temporarily relaxes the PowerShell execution policy for installation and binding, then restores it before starting the agent. You can use `kiteline-agent` in the current window; reopen other existing windows from the Start menu to use it there.

If the device still appears as registered after binding, check whether the setup command is still running. You can add a workspace once the device is online.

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
- `This installation is already bound`: this device is already bound, and the command does not start the agent. Run `kiteline-agent run` directly.
- `A different version is installed`: [upgrade the agent](#upgrade-the-agent) first. If this server doesn't list the device, use the complete package for a [manual upgrade](#manual-upgrade).
- `… belongs to …`: this machine is already installed for another project user. Run the command as that user, or [uninstall](#uninstall) first and connect again.
- If you see `Binding result is unknown` or the device was registered but credentials were not saved, first check the result as described in [Bind again](#bind-again).

### Bind-only command

The binding dialog also provides a bind-only command. It runs `check` and binds using the code, without installing or starting the agent. Use it for a manually installed device or when binding again, then run `kiteline-agent run`.

## Add a workspace

Once the device is online, open "Add workspace" from the binding dialog or device details. When entering a new path, go there before registering it; see [Devices and workspaces](usage.en.md#devices-and-workspaces) for the steps. Register a project directory to open [Terminal](usage.en.md#terminal), Files and Git.

## Run in the background

Kiteline makes terminal processes more likely to be killed by the Linux OOM killer before the user's other processes, reducing the risk of ending the entire agent.

A foreground agent stops when its terminal closes, on Ctrl-C or when the user signs out. To start at boot and keep terminals and scheduled tasks running after the project user signs out, use a service manager: systemd on Linux, launchd on macOS, or WinSW on Windows.

The following steps apply to system installations. Example configurations are in the installation's `deploy/` directory (`/opt/kiteline-agent/deploy/` on Linux and macOS, `C:\Program Files\kiteline-agent\deploy\` on Windows). The project does not install, start or remove services for you. Upgrades replace the whole installation directory, so copy examples elsewhere before editing. Alpine uses OpenRC by default rather than systemd; write a service using the user, directories and environment variables in the systemd example as a reference.

Before configuring a service, complete installation and binding in the foreground, confirm that the agent connects, then stop it with Ctrl-C. Only one agent can use a data directory at a time.

The service environment differs from your login shell:

- Services do not read shell configuration. Put `PATH`, locale and proxy variables needed by the agent, workbench Git and scheduled tasks in the service configuration. `/etc/kiteline-agent.env` supplies only data and runtime directory locations. Terminals and scheduled tasks use different shell startup arguments; see [Shell](reference.en.md#shell).
- Git credentials requiring interactive unlocking, such as passphrase-protected keys loaded only into a desktop session's SSH agent, are unavailable to the service. Use authentication that does not require interaction.
- After starting the service, run `kiteline-agent doctor` as the project user to inspect the running agent's actual environment. Then perform a Fetch in workbench Git to check authentication.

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

Keep the other settings, including `KillMode` and `TimeoutStopSec=45`. Enable and start the service:

```sh
sudo systemctl daemon-reload
sudo systemctl enable --now kiteline-agent
systemctl status kiteline-agent
sudo journalctl -u kiteline-agent -f
```

The service starts at boot, and systemd restarts the agent if it exits abnormally. To stop and start:

```sh
sudo systemctl stop kiteline-agent
sudo systemctl start kiteline-agent
```

### launchd

On macOS, run as an administrator. When configuring another project user, replace `$(id -un)` with that username. The example is a system LaunchDaemon running the agent as the project user:

```sh
sudo cp /opt/kiteline-agent/deploy/kiteline-agent.plist /Library/LaunchDaemons/com.kiteline.agent.plist
sudo sed -i '' "s/YOUR_PROJECT_USER/$(id -un)/g" /Library/LaunchDaemons/com.kiteline.agent.plist
sudo -e /Library/LaunchDaemons/com.kiteline.agent.plist
```

Check `HOME`, `WorkingDirectory` (default `/Users/<username>`), `PATH` and `LANG`. Data and runtime directories come from `/etc/kiteline-agent.env`; do not set `KITELINE_AGENT_HOME` or `KITELINE_AGENT_RUN_DIR` in the plist. When reusing an older plist, first confirm that this file points to the directories currently in use, then remove those two entries. Load it:

```sh
sudo chown root:wheel /Library/LaunchDaemons/com.kiteline.agent.plist
sudo chmod 644 /Library/LaunchDaemons/com.kiteline.agent.plist
plutil -lint /Library/LaunchDaemons/com.kiteline.agent.plist
sudo launchctl bootstrap system /Library/LaunchDaemons/com.kiteline.agent.plist
```

The agent starts immediately and at every boot. launchd does not restart it after an abnormal exit. Logs go to `~/.local/share/kiteline-agent/launchd.log` and `launchd-error.log` under the project user's home directory. macOS privacy controls may deny a background agent access to Desktop, Documents and Downloads; keep project directories outside them.

To stop and start:

```sh
sudo launchctl bootout system /Library/LaunchDaemons/com.kiteline.agent.plist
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
- `PATH`: include Git's `cmd` directory and your project tools; include the PS7 directory when using it.
- Data and runtime directories come from the installation record; do not set `KITELINE_AGENT_HOME` or `KITELINE_AGENT_RUN_DIR` in the XML. When reusing an older XML, first confirm that `dataDir` and `runDir` in `%ProgramData%\kiteline-agent\installation.json` point to the directories currently in use, then remove those two entries.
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

The service starts at boot and writes logs in the service directory. Use `stopwait` to stop it; this waits until the service has actually stopped, whereas `stop` only sends a stop request:

```powershell
& 'C:\Users\PROJECT_USER\kiteline-service\kiteline-agent.exe' stopwait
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

Run with ordinary privileges for daily use. If the project account is itself an administrator and needs those privileges, stop the agent, open PowerShell with “Run as administrator” under that same account, and run `kiteline-agent run`. Terminal, file, Git and scheduled-task operations will then also have administrator privileges. Entering another administrator’s credentials switches accounts and cannot run the original project user’s installation.

### UTF-8 locale

On Linux and macOS, the agent requires a UTF-8 locale. Run `locale charmap`; it should print `UTF-8`. Otherwise, run `locale -a` to list installed locales, then set one in the shell configuration read at project-user login: `~/.bash_profile` for bash, or `~/.profile` if that file does not exist; `~/.zprofile` for zsh; `~/.profile` for Alpine ash.

```sh
export LANG=C.UTF-8      # Ubuntu, Debian, Alpine
export LANG=en_US.UTF-8  # macOS
```

Choose one line. `LC_ALL` and `LC_CTYPE` override `LANG`; change them too if set to non-UTF-8 values. `LANG` is often empty when connecting to macOS over SSH and needs this setting. Background services do not read shell configuration; set it in the service configuration as described in [Run in the background](#run-in-the-background).

## Upgrade the agent

Run upgrades outside Kiteline terminals, for example over SSH; stopping the agent ends its terminals.

The local CLI, agent and server must use the same version. Mixed local commands fail with `version_mismatch`. [Upgrade the server](server.en.md#upgrade-the-server) first, then each device showing "Version mismatch". Verify the active command with `kiteline-agent --version`.

If you run directly from an extracted directory, use [Manual package replacement](#manual-package-replacement). For a system installation, use the web or manual upgrade commands below.

**Windows script execution policy.** Upgrades keep existing tasks and shortcuts. Terminals and scheduled tasks still inherit any process policy you set explicitly when starting the agent. For example, the default `Restricted` policy on Windows clients prevents Windows PowerShell 5.1 from running scripts. A command may resolve to a `.ps1` script installed by npm.

Check the `Shell` entry in `kiteline-agent doctor` to see which [PowerShell](reference.en.md#shell) version the running agent uses. If you start the agent from PowerShell 7, terminals and tasks that use 5.1 may inherit the module paths for 7 and fail to load modules. Even `Get-ExecutionPolicy` can fail. If this happens, stop the foreground agent (this ends all Kiteline terminals and running scheduled tasks on this device), open Windows PowerShell 5.1 from the Start menu and run `kiteline-agent run`.

As the account that runs the agent, use the same PowerShell version to run `Get-ExecutionPolicy` and `Get-ExecutionPolicy -List` to see the effective policy and each scope. Run `Get-Command -All NAME` with the actual command name to check which entry point PowerShell selects.

- If the tool also provides a `.cmd` entry point, check its path with `Get-Command NAME.cmd` and use `NAME.cmd` in the shortcut or task. This leaves the account policy unchanged.
- If you need to run trusted local scripts and accept a less restrictive policy for the whole account, run `Set-ExecutionPolicy -Scope CurrentUser RemoteSigned` in Windows PowerShell 5.1. This persists across all 5.1 sessions for that account and permits unsigned local scripts. Scripts marked as downloaded from the internet still require a trusted signature. Group Policy and process settings take precedence. Check the [effective policy](https://learn.microsoft.com/en-us/powershell/module/microsoft.powershell.core/about/about_execution_policies?view=powershell-5.1) after making the change.

Keep the executable with its package. Upgrading leaves service configuration unchanged. If the service sets its own `PATH`, keep existing entries and add the installed `command` directory as shown in the example. Terminals and tasks need it to find the local command. For an unpacked archive, use the [new package entry](devices-advanced.en.md#manual-installation).

Before upgrading a system installation, stop all processes using it, or the upgrade is rejected (`Agent installation is busy`, or `Installation is busy` on Windows):

- Foreground agent: press Ctrl-C.
- Service: use the stop commands in [Run in the background](#run-in-the-background); these also prevent automatic service-manager restarts.
- Agent instances using other data directories.
- Other running `kiteline-agent` commands and CLI calls using the package: wait for them to finish.

During shutdown, the agent tries to end its terminal sessions and scheduled-task runs. If shutdown reports a cleanup failure, check for [leftover terminal sessions](reference.en.md#clean-up-leftover-terminal-sessions) before proceeding. Binding, configuration, workspaces, task definitions and retained run records are kept.

If the installation is busy, run `kiteline-agent doctor` as the project user for the running agent PID. Check the service manager and other terminals. On Linux, `sudo fuser -v /opt/.kiteline-agent-use.lock` lists processes with the use lock open. On macOS, use `sudo lsof /opt/.kiteline-agent-use.lock`. On Windows, display the Command line column in Task Manager's Details tab and check for processes using the installation. Verify the owner and stop it through its usual manager. Leave lock files in place.

Once stopped, back up the [installation record, directory settings and entire data directory](reference.en.md#file-locations), including `tasks/` and run history. Keep the old archive and checksum and protect the credentials in the backup. Leave automatic restarts disabled until the upgrade succeeds.

### Manual package replacement

Press Ctrl-C to stop the old agent and wait for the command to finish. Follow [Manual installation](devices-advanced.en.md#manual-installation) to download and verify the complete package matching the server, and extract it into a new directory. As the same project user, run `check` and `run` through the new package entry, retaining the original data and runtime directory settings without binding again. Binding, configuration, task definitions and retained run records continue to use the original data; workspace files stay in their original locations.

Use a new directory when re-extracting the same version too, rather than merging files into the old program directory. Once the new package checks and runs successfully, you can delete the old program directory you own.

### Upgrade using the web command

Copy the command from "Upgrade agent" on the device page and run it in an interactive terminal or SSH session on the device. Confirm the platform and startup method. Adapt service examples to your actual service name and path. The command downloads and verifies the agent release matching the server from the current origin: on Linux and macOS, upgrading uses sudo; on Windows, run it in PowerShell and confirm UAC to upgrade in a new administrator window. At `Type yes to continue:`, enter `yes`. If the server version changes after you copy the command, it stops with `The server release changed`; copy a new command.

Upgrading does not change the binding or saved server address. The agent does not start automatically after a successful upgrade (the output includes `not started`). Start it as usual: run `kiteline-agent run` in the foreground, or start its service.

### Manual upgrade

Follow [Manual installation](devices-advanced.en.md#manual-installation) to download and verify the target archive and extract it into a new directory. Skip installation and binding. Run the upgrade from that archive. On Linux and macOS, calling the installed `kiteline-agent upgrade` runs the old release's upgrade code.

On Linux and macOS, keep the `name` variable from the download steps. On Windows, open administrator PowerShell in the download directory and set `$package` to the actual directory name.

```sh
sudo "./$name/bin/kiteline-agent" upgrade --archive "$PWD/$name.tar.gz"
```

```powershell
$package = 'kiteline-agent-X.Y.Z-windows-amd64'
& (Join-Path $PSHOME $(if ($PSVersionTable.PSVersion.Major -eq 5) { 'powershell.exe' } else { 'pwsh.exe' })) -NoProfile -ExecutionPolicy Bypass -File ".\$package\bin\kiteline-agent.ps1" upgrade --archive "$PWD\$package.zip"
```

Add `--yes` to skip confirmation. If publication failed and the previous installation is intact or restored, you can start it directly. If the upgrade applied but cleanup failed, check `kiteline-agent --version` before inspecting the reported backup path.

### Interruption recovery and rollback

After a forced stop, power failure or failed automatic recovery, [stop all users of the installation](#upgrade-the-agent) and preserve the current state separately. Verify the installation, data paths and project account. Keep hidden maintenance directories for inspection. Avoid merging program trees.

**Finish upgrading.** If the system installation record, directory settings and data are intact, repeat the [manual upgrade](#manual-upgrade) from the new package, even if the program directory has been moved away. If the installed launcher is still present, you can also repeat the [web upgrade command](#upgrade-using-the-web-command). Backups in earlier maintenance directories stay in place. For an extracted installation, use [Manual package replacement](#manual-package-replacement). If the installation record is missing or damaged, verify the project account and directory settings against the offline backup and reinstall starting at step 3 below.

**Roll back to an earlier release**

1. Isolate the deployment from the network and [restore the server](server.en.md#roll-back-the-server) and agent backups from the same point in time. Rename the current data directory for safekeeping, then restore the offline copy and permissions to the original path. Exclude locks, sockets and session files. If the directories coincide, exclude only runtime files and locks. Workspace registrations, task changes and run history since the backup will be lost. Manually running a task again can repeat its effects even with the same run ID.
2. Check addresses, credentials and permissions for revoked access. Restoring a backup does not undo changes to projects or external systems. If task effects are uncertain, set `tasks/` aside as a unit until you reconcile them, then stop the agent before restoring it.
3. As administrator, rename each remaining item below in place. Keep sibling locks and service configuration. On Linux and macOS retain `/etc/kiteline-agent.env`. If running directly from an archive, skip the remaining system installation steps and use [Manual package replacement](#manual-package-replacement).
   - Linux and macOS use `/opt/kiteline-agent`, `/usr/local/bin/kiteline-agent` and `/etc/kiteline-agent.json`.
   - Windows uses `%ProgramFiles%\kiteline-agent`, `%ProgramData%\kiteline-agent\kiteline-agent.ps1` and `%ProgramData%\kiteline-agent\installation.json`.
4. Follow [Manual installation](devices-advanced.en.md#manual-installation) to verify the full archive again, extract into an empty directory and run the package entry with `install --user PROJECT_USER`. On Windows, pass any custom `--data-dir` and `--run-dir` from the saved installation record. Verify the paths and account. Keep any existing binding.
5. As the original project user, run `kiteline-agent --version` and `kiteline-agent check`. If the checks pass, run `kiteline-agent run` or start the original service. Verify the device, workspaces, paused schedules and most recent results.

## Uninstall

If you run directly from an extracted directory, press Ctrl-C to stop the agent, then delete the program directory you own. Agent data and workspace files outside it are kept.

For system installations, uninstall removes the entire [program directory](reference.en.md#file-locations), launcher and installation record. Move any files you need out of the program directory and unmount any filesystems inside it first.

Stop all users of the installation as in [Upgrade the agent](#upgrade-the-agent). Note any [data and runtime paths](reference.en.md#agent-environment-variables) set by the service or shell before removing the service manually. The uninstall command lists only the paths from the installation settings.

- systemd: run `sudo systemctl disable --now kiteline-agent`, remove `/etc/systemd/system/kiteline-agent.service`, then run `sudo systemctl daemon-reload`.
- launchd: run `bootout` from the [stop commands](#launchd), then remove `/Library/LaunchDaemons/com.kiteline.agent.plist`.
- WinSW: run `stopwait` and `uninstall` on the service executable in administrator PowerShell, then remove the service directory.

Run the following command on Linux or macOS.

```sh
sudo /usr/local/bin/kiteline-agent uninstall
```

On Windows, in administrator PowerShell:

```powershell
powershell.exe -NoProfile -ExecutionPolicy Bypass -File (Join-Path ([Environment]::GetFolderPath('CommonApplicationData')) 'kiteline-agent/kiteline-agent.ps1') uninstall
```

Save the listed paths and type `yes` to confirm, or add `--yes` to skip confirmation. On Windows the command entry is removed from the system PATH. Reopen any existing windows.

Agent data and runtime files outside the program directory are kept, including device credentials, workspace registrations, scheduled tasks and run records. Uninstalling leaves the server's device record and the separate [CLI credentials](cli.en.md#connect) intact.

- **Reuse saved data.** Before reinstalling, review the saved server address and credentials, enabled schedules and commands. Reinstall for the same project user with the same paths. Linux and macOS reuse `/etc/kiteline-agent.env`. Move it aside or correct its paths before changing users. On Windows, supply custom `--data-dir` and `--run-dir` paths again during [manual installation](devices-advanced.en.md#manual-installation). Enabled tasks can run offline as soon as the agent starts. If you deleted the device in the web app, [bind again](#bind-again) first.
- **Start fresh.** Choose new, empty directories or move the old directories aside after confirming that they are dedicated to this agent and no longer in use. If the runtime directory is inside the data directory, move only the outer directory.
- **Remove old data.** As the project user, review the [retained files](reference.en.md#agent-data-directory), including any separate runtime directory. Stop all processes using these paths and disable automatic restarts. Check backups, project files and mount points before deleting only what you no longer need. Once no commands use the installation and its settings are no longer needed, an administrator can also remove the directory configuration and the [two installation lock files](reference.en.md#file-locations).

## Bind again

Binding again gives the device a new identity. Workspace registrations and scheduled tasks remain in the agent data directory and are retained.

General procedure:

1. Stop the agent (Ctrl-C in the foreground, or stop the service). This ends all Kiteline terminals and running scheduled tasks on this device.
2. Delete `connection.json` from the agent data directory:

   ```sh
   rm ~/.local/share/kiteline-agent/connection.json
   ```

   ```powershell
   Remove-Item "$env:LOCALAPPDATA\kiteline-agent\connection.json"
   ```

   Use the actual path if you customized the data directory.

3. Click "Connect device" in the workbench and run the [bind-only command](#bind-only-command) as the project user.
4. Start the agent.
5. Once you've confirmed that the old device record is no longer in use, choose "Delete device" from that device's menu. When binding a clone, keep the original device's record.

Handling specific cases:

- `Binding result is unknown`: the server may already have processed the request. Use the binding dialog's status:
  - "Waiting for device". Make sure the dialog can refresh the status. Check the address, connection, certificate and [proxy](devices-advanced.en.md#outbound-proxies-and-certificates) on the device as indicated by the error. Once you fix the problem, retry the command if the code is still valid.
  - "Binding code expired": click "Generate again" and run the new command.
  - If the dialog shows the device name or "Registered", check the agent data directory. If it contains `connection.json`, start the agent. Otherwise, delete the newly registered device in the web app, then use a new code with the bind-only command.
- `was registered but its credentials were not saved`: delete that device in the web app and bind using a new code.
- Lost credentials, for example after deleting or changing the data directory: follow the general procedure, skipping the file deletion step.
- Two agent data directories contain the same credentials, for example after cloning a VM, disk or data directory: the later connection replaces the earlier agent, which prints `Remote connection stopped` with reason `connection_replaced` and stops connecting. Follow the general procedure on the copy.
- Device deleted in the web app: the agent prints `Remote connection stopped` and stops connecting. Follow the general procedure to use it again.
- Changed server address or a different server: the agent connects only to its original binding address. Follow the general procedure, generating a code from the new origin that the device can reach.
