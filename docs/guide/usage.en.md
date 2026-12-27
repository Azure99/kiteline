# Use the workbench

[中文](usage.md)

This guide is for owners who have connected devices and want to use the workbench in a browser. See [Connect devices](devices.en.md) for device setup and [Scheduled tasks](scheduled-tasks.en.md) for scheduled commands.

## Browser and interface

### Supported browsers

The workbench requires at least Chromium 111. When accessing it over HTTPS or `localhost`, current Chrome versions can install it as an app from the browser menu.

### Sign-in and language

Origins with different hostnames or schemes, such as `http://192.168.1.10:8080` and `https://kiteline.example.com`, require separate sign-ins. Different ports on the same host and scheme share a login. Preferences such as language are stored separately in the browser per origin, including the port. Signing out asks you to confirm discarding unsaved files. It ends only this browser's login; terminal sessions keep running. For a forgotten password, see [Reset the setup token or password](server.en.md#reset-the-setup-token-or-password).

Language follows the browser by default: Simplified Chinese for Chinese locales, English otherwise. Choose system, light or dark appearance from Settings at the bottom of the left sidebar.

The address bar records the device, workspace, tool and open file, repository and session, so you can use Back, Forward and bookmarks.

After a server upgrade, an already open page shows the Web and Server versions and pauses remote operations. Copy unsaved content before clicking "Reload page".

Wide layouts switch between Work pages, Together and Terminal, and Together shows work pages and a terminal at the same time; narrow layouts show only work pages or a terminal.

Device names, workspaces, files and folders, Git changes, history entries and work page tabs support context menus. In the file and Git changes lists, acting on a selected row affects the entire selection. Acting on an unselected row affects that row alone. Git selections stay within one group.

### If a write loses its connection

The original page checks the result without resubmitting. Once the agent detects a lost connection to the server, it tries to finish the current item. Queued requests and remaining top-level items do not start. For saves and uploads, the device continues processing the current file if it has received the entire file and started checking it. For unknown results, check the actual files, terminal or task before retrying.

Requests to [send a draft](#compose-multiline-input) or redraw the terminal can take effect once the device authorizes them to start. Keystrokes, shortcut keys, direct pastes and window size changes travel over the terminal connection. Input the device has already forwarded can still reach the program after a disconnect. Check the terminal before sending again.

The server blocks duplicate submissions under the same login during the [protection period](reference.en.md#limits) for device writes, saves, uploads, credentials and binding codes. A delayed copy can run again after a server restart, a login change or expiry. Secrets are shown once. If a response is lost, check issued credentials and revoke any unused one. You can generate a new binding code.

### Where settings are stored

| Content                                                                                        | Storage                               |
| ---------------------------------------------------------------------------------------------- | ------------------------------------- |
| Language, appearance, last workspace, terminal font size, file font size, system notifications | Current browser                       |
| Terminal groups, splits, compose drafts, review drafts and commit messages                     | Current browser tab                   |
| Work-page tabs, content mode and Together layout                                               | Current page, per workspace           |
| Unsaved file changes and unfinished diff comments                                              | Current page; lost on reload or close |
| New-session scrollback lines, terminal shortcuts                                               | Device; shared across origins         |
| Device name                                                                                    | Server                                |
| Workspace names and paths                                                                      | Device                                |

## Devices and workspaces

### Devices

For new devices, see [Connect using the web command](devices.en.md#connect-using-the-web-command). For a version mismatch, see [Upgrade the agent](devices.en.md#upgrade-the-agent).

Deleting a device removes its record and binding from the server and immediately disconnects remote access. The agent, terminal sessions, scheduled tasks and files remain on the device, but the agent cannot reconnect without binding again. Deleting the record does not [uninstall the agent](devices.en.md#uninstall).

### Workspaces

A workspace is a registered project directory on a device. Select the project directory in "Add workspace" on an online device. After editing the path, press Enter or "Go to directory"; select the currently listed directory after it loads successfully. The registered path is the real directory after resolving symbolic links. Adding the same directory again returns the existing workspace.

Use Search beside Devices and workspaces to filter registered workspaces by name or path, including those without terminal sessions. Full paths are also available in the object menu and device details.

Removing a workspace deletes only the registration, keeping directories and files. A workspace cannot be removed while the device is offline or it still has terminal sessions. If removal is rejected because of terminal sessions, select "Open workspace terminals", end the sessions, then retry removal.

A workspace is not a sandbox. Terminal, file and Git operations use the project user's permissions and can access any path that user can access.

An existing Git worktree can be registered as a separate workspace. Registration does not create a worktree; deleting the worktree outside Kiteline leaves its workspace registration, which you must remove yourself.

Terminal sessions keep running when you switch tools, workspaces or devices. Unsaved file changes remain until the page closes. Signing out clears saved terminal layouts and commit messages.

## Terminal

Terminal sessions run on the device. Closing the page, losing the network, signing out, restarting the server or deleting the device does not end them. A session ends when its shell or shortcut command exits, you end it, the agent successfully cleans up the session, or the device restarts. If the agent exits abnormally or cleanup fails, see [Clean up leftover terminal sessions](reference.en.md#clean-up-leftover-terminal-sessions). The same session can be open in multiple browsers and local terminals at once. All clients can type directly; simultaneous input is interleaved.

On desktop, you can type ordinary text as soon as you create a terminal or open one from the bell, a badge or a list. Until the connection is ready, arrow keys, Esc, Tab and Ctrl combinations may have no effect. Text or Enter can still go through afterward. For example, pressing Down then Enter may confirm the original option. Wait for the connection and check the screen before selecting, confirming or canceling.

Press Ctrl+Shift+F6 in terminal input to move to the toolbar, then use Tab to navigate the workbench; normal Tab and Escape remain terminal input. If the terminal remains unresponsive, close displays of the same session that you are not using, then try again.

### Online reports

Programs can report status with OSC 7501 or send notifications with OSC 9 or OSC 777, even when no display is open. “Running” means the program reported that it was working. Ordinary notifications leave that status unchanged. Check the terminal output to verify the result.

Waiting takes priority in each terminal. Otherwise, Kiteline shows the latest of the main program’s Running or Done reports and any program’s Error reports. Progress updates and repeated reports leave the order unchanged. When the main program’s newer report takes priority, earlier child errors appear only when you expand the entry while the device is online and the records are still available. An old error may reappear as unread when the main program’s Running or Done report goes away.

When the main program is running, completing a child task triggers no reminder. When the main program returns to Running, including after Waiting, Kiteline clears earlier child completions and keeps child Waiting and Error reports. When the shell explicitly reports a return to its prompt, Kiteline clears earlier Running and Waiting reports and child completions. Errors remain.

The reminder list counts each terminal once, in priority order of Waiting, Error, Done and Notice. Solid numbers count unseen terminals. Once all have been seen, outlined numbers count the terminals still on the list. Known waits and errors stay on the list while a device is offline. Missing status is marked unknown.

All clients share viewing status. Waiting and Error count as seen only when you visit the terminal after that report arrives. If you already have the terminal open, clicking or typing in it also counts. Both stay on the reminder list. Done and Notice count as seen when the terminal has focus in the foreground. They leave the list when you visit.

A visit applies only to reminders that Kiteline can identify at the time of your action. Opening a terminal from a regular URL or switching to it while the device is offline does not count as a visit. Click the terminal once it appears. Opening a system notification registers a visit only for that notification.

To clear an ordinary notification, clear it manually or expand it and send input to the terminal from the same page. The program updates its questions. Visiting the terminal or typing in it cannot confirm an answer.

Restarting the server resets viewing status and pending notifications. For ended sessions still retained on the device, the program report just before exit and the last ordinary notification remain available as history without triggering a reminder. Only a known nonzero exit counts as a failure, and sessions stopped explicitly are excluded. A shell’s `exit` can return the previous command’s exit code.

System notifications are off by default. Enabling them requires a browser that supports notifications, HTTPS or localhost, and browser notification permission. The operating system must also allow the browser to display notifications. The setting applies to all workspaces at this origin and synchronizes across tabs.

System notifications require at least one running, signed-in workbench page. They appear only when all workbench pages are in the background. Each terminal has at most one card. A Waiting report you have yet to visit takes priority over ordinary notifications and new Done or Error reports from the main program. Done and Error reports from child tasks do not trigger system notifications.

The Waiting card closes when you visit the terminal for that question, the program stops waiting or the terminal exits. If several programs ask questions, an earlier question may trigger another alert while it still needs an answer. Resolving a question does not trigger another alert for an ordinary notification it covered. Opening or reloading a workbench page in the background can still trigger alerts for uncleared notifications.

### Create sessions and shortcuts

New sessions start in the workspace directory and inherit the agent's environment (from service configuration when running as a service; see [Run in the background](devices.en.md#run-in-the-background)). Linux and macOS use the project user's login shell; Windows uses PowerShell. See [Shell](reference.en.md#shell) for defaults and configuration.

Ordinary Shell sessions without an explicit name use the first available name Shell, Shell 2, Shell 3, and so on in their workspace. Names can be reused after a session ends.

Shortcuts run one command in the login shell; the session ends when that command exits. Install the AI CLI programs used by the default shortcuts yourself.

"Close display" keeps a running session active. Reopen it through "Select terminal session". When a session ends, copy any output you need before closing the display. After that, only the final screen is available, while the device still retains it. On desktop, split and arrange sessions from the "Terminal area actions" menu; the phone shows one terminal at a time.

### Copy and paste

- Desktop: drag to select text. If a program such as htop handles the mouse, hold Shift while dragging, or Option on macOS. Copy through the context menu, or Cmd-C on macOS. Paste with Ctrl-V, Ctrl-Shift-V, Cmd-V or the context menu. Ctrl-C is sent to the program.
- Phone: tap the terminal to operate program controls that support mouse clicks and open the keyboard. Long-press text or blank space to open the menu and paste; adjust the selection with the handles if needed before copying. Paste appears when the browser supports reading the clipboard.

When copying a command that spans several lines, check the line breaks in an editor before pasting it into a shell. On Windows, copying a wrapped command can add a newline that makes the shell run the first part immediately.

Oversized pastes are not sent and show "Pasted text exceeds the input limit". The web terminal does not display images from programs.

When a program requests a copy through OSC 52, the workbench shows a “Program copy” prompt. Nothing is written to your local clipboard until you click it; dismissing it discards the request.

On desktop, Ctrl-click a URL in terminal output to open it, or Cmd-click on macOS; plain clicks operate the terminal. On a phone, select a complete HTTP(S) URL and choose “Open link” from the selection menu.

The phone shows two rows of terminal keys: a short tap sends a key once, and holding an arrow repeats it. Tap SHIFT, CTRL or ALT once to apply it to the next key, and again to cancel. In the web app, Ctrl-b goes directly to the program; it is not a tmux prefix.

On a phone, tapping Enter may only confirm the word you’re typing. If the keyboard sends a line feed, the program may start a new line or run the command. Check the terminal before deciding whether to press Enter again.

On Android, pasting multiple lines directly into the terminal from the Gboard clipboard can drop line breaks. Pasting a single line break can run the current command. Paste text that contains line breaks into the [multiline composer](#compose-multiline-input) and check it before inserting it.

On all platforms, Shift+Enter and Ctrl+Enter in the web terminal can submit the current line just like Enter. Use Alt+Enter to insert a line break in programs that support it, such as Codex. If unsure, use the [multiline composer](#compose-multiline-input).

When the browser passes them through, Ctrl+/, Ctrl+Shift+Minus and Ctrl+7 all send the same sequence. If the program supports key bindings, record an alternate shortcut in the web terminal. Check which combination the program received to avoid replacing another action.

### Compose multiline input

On desktop, press Ctrl/⌘+Shift+Enter to compose. Insert pastes without Enter. Send or Ctrl/⌘+Enter adds Enter. In a narrow window, insert the text, check it in the terminal, then press Enter yourself. If the terminal receives other input, check the terminal before trying again. Inserting multiple lines in a narrow window requires the program to enable bracketed paste. Wide windows skip this check. With bracketed paste off, line breaks in the draft can run commands immediately.

Append line comments from a diff or a historical file to the workspace review draft in this browser tab. Edit or copy it there, or insert the entire review at the caret in any terminal draft in that workspace. The review remains available until you clear it. Comments you have not added are lost on reload. If the browser cannot save changes to either kind of draft, copy the text before leaving.

Closing the editor keeps its draft so you can continue in the original terminal, including after reloading the same tab. Signing out or clearing browser data clears drafts. Closing the tab usually clears them, but restoring a closed tab may also restore its drafts. They do not sync to another device and may also be lost if a mobile system discards the entire browser. On success, if the draft still starts with the sent text, that prefix is removed and the following content remains; otherwise the entire draft is kept. Failure or an unconfirmed result keeps the draft and error with the original terminal. Check the program's actual input before deciding to resend. Success means tmux handled the input, not that the program finished processing it. A draft remains after its session ends and can be copied, but cannot be sent.

Attachments are saved in the source workspace's [attachment directory](reference.en.md#workspace-attachments). They are not deleted automatically and may contain sensitive information; delete them yourself when needed. When a paste into the terminal or draft contains both text and files, only the text is pasted. Files without text are uploaded as attachments. A drop containing folders is rejected in full, including any regular files in the same drop. Use the file panel's [upload dialog](#upload-and-download) to set a normal file's destination. When a batch finishes, the absolute paths of its successful attachments are inserted together, separated by spaces. With the editor open, paths are inserted at the caret or at the end of its selection. With the editor closed or sending, paths are appended. Paths are inserted as plain text; quote them according to your shell's rules when using them in a shell command.

If an attachment has an unconfirmed result, check the attachment directory before following the [upload retry instructions](#upload-and-download).

### Open files from terminal output

On desktop, Ctrl/Cmd-click a path to open it in Files in the source workspace. On a phone, select the full path with a long press, then choose Open file from the menu. Relative paths always start at the workspace root; they do not follow shell `cd`, SSH or container directories.

Supported forms are `/`-separated relative paths, POSIX absolute paths inside the workspace, and local `file://` URIs. `:line` and `:line:column` position only the line. Ordinary paths containing `..` are not recognized. Desktop detection accepts complete ASCII paths without spaces; an exact phone selection may include spaces and Unicode. Use `./README` for an extensionless name. Windows workspaces accept `/`-separated relative paths, without drive letters or backslashes.

### Search and display

Terminal search covers currently loaded display content, including history, without case sensitivity; choose Search terminal from the "Terminal area actions" menu. You can still browse history loaded before a session ended. If the program exited before the browser connected, the saved final screen contains no history.

"Scrollback lines for new sessions" in "Terminal settings" controls the history retained per session (range in [Limits](reference.en.md#limits)). It affects only sessions created afterward. Increasing it makes terminal loading, reconnection, and heavy output processing slower and can pause other web terminals on the same device. If you need less history, lower it and create a new session.

Each session uses one grid size. Entering a terminal or typing fits it to the current device. Splitting panes, toggling a sidebar, resizing the window or rotating your phone fits all visible terminals on this page, even those in use on another device. Their displays reflow on other clients too, and selections may be cleared.

Reloading, reconnecting, returning to the foreground and automatically restoring the last workspace leave the grid size alone. If the display is clipped, click or tap the terminal to fit it. That click stays local.

Opening or closing the phone keyboard alone leaves the grid size unchanged. If you rotate your phone with the keyboard open, closing it restores the full number of rows that fit on screen unless another client has taken over in the meantime.

If the keyboard covers a program control, close the keyboard, or long-press text and drag a selection handle to bring that area into view.

### Connection and recovery

A device status of "Status unknown" means the page cannot currently reach the server, rather than confirming that the agent is offline. A known agent version mismatch still appears as "Version mismatch". Background reads resume when the connection recovers.

If the terminal list looks stale, use “Refresh sessions” to check it against the device. A missing session does not prove that its command never ran.

Leaving a workspace releases its terminal connections and keeps only the last screen in the current page. Returning reconnects and restores the history; the old screen stays read-only until restoration finishes. Reloading the page clears these retained screens.

On desktop, text typed immediately after opening a terminal from the list is sent when its display and history have been restored. If the connection fails or you switch away, unsent text stays out of other terminals. Wait until the connection is ready before pasting or using shortcuts. If a problem occurs:

- If you see "Connection closed", a visible terminal tries to restore the screen and scrollback when the device is online and the page has received a new message. If the page or device disconnects again, the terminal gets another attempt when the connection returns. Click "Reconnect" if recovery fails. While waiting or after a failed attempt, the last screen remains read-only and can still be scrolled, selected and copied. It is replaced once the new display is fully restored.
- When output outpaces the display, the browser fetches a fresh screen and scrollback. Updates pause while you read history and resume when you return to the bottom. You can still press Ctrl+C to interrupt the program. Save output to a file if you need a complete record. Lines beyond the scrollback limit cannot be recovered.
- If the session cannot be found, the page checks the device for an end result. If the final screen is unavailable, the page keeps any previous display, which may be missing the last output. If that check fails or the session was still active, you can retry. A retry connects to the original session first and never reruns the command.
- The device restores unavailable recording automatically. The page reconnects once recording resumes. The program keeps running and you can recover history still in device scrollback. You may miss notifications and program status changes during the interruption.
- History restoration exceeds capacity or times out: click "Retry with less history" to restore only the current screen; history on the device is unchanged.
- Connected but the display is garbled: use "Redraw program" in the "Terminal area actions" menu. It briefly resizes the program to trigger a redraw, which can change other clients' displays and selections. If that does not help, use "Close display" and reopen it.

You may see "Older history was reduced" when restoring only the current screen or reaching the [size limit](reference.en.md#terminal). Device scrollback stays intact. Ended sessions are read-only and show their exit code.

"End session" in the session menu asks once, then ends the session and every program in it.

If a stopped program leaves the shell display, cursor, or mouse modes unusable, use the [mode recovery commands](#clear-leaked-terminal-modes) below.

### Clear leaked terminal modes

After a program is forcibly stopped and the shell prompt has returned, if the screen is blank, the cursor is hidden, or mouse actions print characters, run the following in that shell to clear the leftover modes.

POSIX shells (such as bash or zsh):

```sh
printf '\033[?1049l\033[?1003l\033[?1006l\033[?1004l\033[?1l\033>\033[?25h'
```

Windows PowerShell 5.1:

```powershell
$escape = [char]27
[Console]::Write("$escape[?1049l$escape[?1003l$escape[?1006l$escape[?1004l$escape[?1l$escape>$escape[?25h")
```

### Continue in CLI

The session menu’s “Continue in CLI” provides a complete command for the current device, workspace and session. Run it in a local terminal logged in to this server. If the CLI is not set up, choose “Install and log in” to open the guide; “CLI setup” in the Settings menu also opens the guide directly. CLI and Web operate the same shell, and the session keeps running after detaching. See [Remote CLI](cli.en.md#attach-to-an-existing-terminal) for keys, installation and credentials. Device-side workspace and session management commands are in the [command reference](reference.en.md#kiteline-agent-commands).

## Files

The Files sidebar browses the current workspace, with paths relative to its directory. Work-page tabs show only filenames; view the full path and source in the tab's context menu. “Copy device absolute path” in Details copies the path text on the device; quote it according to your shell's rules when using it in a shell command.

### Browse

Handle names that are not valid UTF-8, FIFOs, sockets and device nodes in a terminal. Windows reparse points unsupported by the workbench remain listed as “Unsupported type” and cannot be operated on.

The open file and its Git status update automatically. Changes to other files may take until the next periodic refresh to appear. During refresh, the current file adopts the disk version if it has no unsaved content; otherwise, the draft stays and indicates that the disk changed. Adopting different text clears the previous undo and redo history.

### Open and edit

PNG, JPEG, GIF and WebP images are detected by content and previewed; images exceeding preview byte or pixel limits can only be downloaded. Other files open as UTF-8 text. Files containing NUL bytes, invalid UTF-8 or content exceeding editing limits (see [Limits](reference.en.md#limits)) can be downloaded but not edited.

In the editor, Tab indents; press Escape, then immediately press Tab or Shift+Tab to leave. Ctrl+M (Shift+Alt+M on macOS) toggles Tab focus mode.

The file editor and Git diffs highlight syntax by filename. Diffs contain partial context, so multiline comments or strings can be colored incorrectly; use the source text to interpret them.

Choose “Find / replace” from “More file actions” to search the current draft, including unsaved edits. Replacements change the draft; Save writes them to disk.

In the file source toolbar, “Copy line reference” copies the whole lines touched by the selection (or the cursor line when nothing is selected), with the device, workspace, relative path and line numbers. It includes unsaved edits; paste it manually into the target terminal.

The editor preserves the original BOM, line endings and final newline. For mixed line endings, it indicates whether saves will use LF or CRLF. An edit that would exceed the editing limit is rejected in full.

New `.ps1` files on Windows devices use a UTF-8 BOM on their first save so Windows PowerShell 5.1 reads non-ASCII text correctly. Existing files and their saved copies keep their original format. UTF-16 files produced by default redirection in 5.1 can only be downloaded; use `Out-File -Encoding UTF8` when you need to edit the output in the workbench.

Saving replaces the original with a new file, so its parent directory must allow file creation and renaming. Ordinary permission bits are preserved; ownership, group, ACLs and extended attributes follow the rules for new files. Other hard links still point to the old content. Saving through a symbolic link writes to its target.

### Markdown preview

Switch `.md` and `.markdown` files between source and preview. The preview includes unsaved edits and renders `mermaid` code blocks as diagrams. Relative file links open their targets in Files. Raw HTML appears as text; external images in ordinary Markdown appear as links, while external images within diagrams load automatically.

### HTML preview

`.html` and `.htm` files open as source. Preview HTML runs the current draft, including unsaved edits. It supports inline JavaScript, styles, SVG/data images and external CDN resources allowed by the browser. Relative resources do not read neighboring workspace files. For a project server or multiple local resources, use [Access development services](#access-development-services).

The preview is isolated from the workbench, but document and CDN scripts can read and send the entire preview content. Modules, fetch and fonts remain subject to browser CORS rules; localStorage/sessionStorage are unavailable. Links, scripts and meta refresh can navigate within the frame, and browser Back may traverse frame history first. Form submission, new windows and top-level navigation are not enabled.

Switching to source, another draft or workspace, or hiding the content ends the current preview. Showing the preview again runs it anew, resetting form values and chart selections while preserving the source draft and undo history. Save writes the draft, while Download reads the file on disk; interactions inside the preview do not change the source.

### Drafts

File drafts are kept only in the current page's memory:

- They survive switching files, tools, workspaces and devices. "Open files" lets you find open drafts across all devices.
- Closing a file tab with unsaved content offers Cancel, Discard changes, or Save and close.
- With unsaved changes, the browser prompts before reloading, navigating away, or closing the page. Confirming that you want to leave loses the drafts. On mobile, the prompt may be skipped when you close the app or the system discards the page.
- While a device is offline, you can still edit, undo and copy. Save after it comes back online.
- After a device or workspace is deleted, you can still edit, undo and copy, but cannot save, save as or download. Use “Copy text” to create a file in another workspace.
- If a workspace shows a render error, use "Back to devices" to continue navigating. If the entire workbench shows an error page, drafts held in memory cannot be recovered.

During a save, upload or copy, avoid staging unfinished temporary files with `git add -A`. See [Leftover files after writes](reference.en.md#leftover-files-after-writes).

### Save conflicts

While a save or replacement upload is in progress, another one targeting the same file is refused. If Kiteline detects a Git index lock in the worktree, it also blocks saves, even when staging unrelated files. Your draft stays open. Wait for the operation to finish and check the file before trying again.

If Git is missing, its configuration is invalid or it distrusts the repository owner, you can still save text, but Kiteline may miss an index lock. Other programs can change the file after the check. Avoid changing the same file in a terminal while saving.

If the Git index stays locked, wait for Git and related tools to finish. Move aside only the `index.lock` file listed in “Diagnostic details” and only if you can confirm that nothing is using the lock. If in doubt, leave it alone.

If the file changes before you save, compare the draft with the disk version. Cancel to keep your draft. Loading the disk version discards the draft.

Overwrite applies only to the version read in the dialog. If that version changes again, the overwrite is rejected; check again before deciding. Overwrite is unavailable if the read fails. If the conflict dialog shows that the original file no longer exists, choose “Save as” and enter a new path.

If the disk fills up during a save and Kiteline reports a failure, free some space and retry. If the result is unknown, check the original target first. Your draft stays open even if the text matches. The next save still checks against the last confirmed version.

### Search

File search searches the workspace's files on disk by content or file name, with these rules:

- Matches literal text, case-sensitively. Whole word is off by default for content searches; enable it to match complete words only.
- "File name" finds files whose relative paths, including directories, contain the query. Results contain files only.
- Includes hidden files, excludes `.git`, and does not follow any symbolic links, whether to files or directories.
- `.gitignore` applies only inside Git repositories; `.ignore` and `.rgignore` always apply. Check "Include ignored files" to include files excluded by these rules.
- Results and search duration are limited (see [Limits](reference.en.md#limits)). Reaching a limit shows "incomplete results". Results with non-UTF-8 paths are omitted and also mark the results incomplete.

The current page keeps search conditions and successful results for each workspace; refreshing the page or signing out clears them. Opening a content result maps an unchanged disk match to its position in the current draft. If that position cannot be confirmed, the editor opens Find.

### Look up by name

Choose a name in source code and press F12 to open its first possible definition. Shift+F12 finds other occurrences. Lookups always search the working tree, even when you start from a commit. If a matching file has unsaved changes, the editor shows the draft.

Results match case-sensitive name text as complete words, without resolving which symbol each name belongs to or searching ignored files. Namesakes, imports, comments and documentation can appear, so check the path and context.

### Create and rename

"New file" opens an unnamed draft. Enter its path on first save, starting in the directory shown in the file toolbar when you created the draft. "New directory" in a folder's context menu creates inside that folder. The device and Git cannot see the file until it is saved. First saves, directory creation, and renaming fail if the name exists; nothing is overwritten. On file systems that do not support renaming without overwriting (some NFS and 9p mounts), first saves, renames, and uploads, copies and moves that do not replace an existing item can fail; do them in a terminal instead. Open tabs follow renamed or moved paths. The workspace root and files currently being saved cannot be renamed, moved or deleted. Path inputs preserve line breaks in pasted text.

### Upload and download

Choose files from the toolbar or a folder's context menu, or drop them onto Files to upload. Before confirming, you can change the destination paths, which are relative to the workspace root. A drop containing any directory is rejected in full. To upload to another workspace, start a new upload from that workspace. When leaving or refreshing during an upload, choose to stay in the browser's confirmation to continue; after leaving, select the files again.

A reported disconnection stops the remaining uploads, including attachments. Files that never started count as failed. Retry failed uploads manually after reconnecting. If an upload failed because the disk filled up, free some space and retry. Retries skip successful files and files with unknown results. If a result is unknown, check the copy on the device before adding the file again.

Downloads use the browser's download manager; directories cannot be downloaded. Batch downloads start one at a time: keep the page open until all have started, and allow multiple downloads in the browser. If blocked, enable them in the browser's site settings. Error notices include the device, workspace and path, so you can retry individual files from their menus. See [Limits](reference.en.md#limits) for size limits.

### Organize files

A file can remain selected after an edit. If the workbench reports a change, check the file and select it again. If you select both a directory and one of its entries, only the directory is processed. Directory operations act on the entries they encounter. **Deletion can include files added or changed after selection.** A copy may miss files added while it runs. A file changing mid-copy or new files appearing during deletion can leave the operation partially complete.

Select the directory again if another takes its place. If the file system reuses directory IDs and provides no creation time, Kiteline may miss a deletion and recreation under the same name. On Linux systems that block `statx`, writes inside a directory can also invalidate its selection.

- Copies include subdirectories and mounted contents. Symbolic links are copied as links. Hard links become independent files. Check permissions on the copy.
- Moves require a direct rename. Use a terminal if a move across mount points fails. Directories are never overwritten or merged. See [Name conflicts](#name-conflicts).
- Deletion is permanent, including the contents of directories. Unmount filesystems inside the directory first. Deleting a symbolic link removes only the link. The file tool cannot directly copy, move or delete FIFOs, sockets or device nodes.
- Manage linked worktrees with `git worktree`. A direct copy may share the original index. Moving or deleting a worktree directly can invalidate Git's registration. Deleting the main repository also affects other worktrees.

### Name conflicts

When an upload, copy or move destination already exists, click "Resolve name conflict" for the item:

- "Keep both": uses another path. If that path is taken by execution time, the item still fails.
- "Replace": overwrites the file; directories cannot be replaced. If the destination changes after confirmation, replacement does not proceed. For a symbolic link, only the link is replaced; its original target is unchanged.

### Results and cancellation

Results are per top-level selection. An error inside a directory stops work on that directory. Other selections continue. Stopping leaves completed changes in place. If the device loses its server connection, the current selection finishes and the rest do not start. The processed count reflects the last progress report received before disconnection and includes failed items. Check the disk first if a result is unknown. Retry applies only to confirmed failures with a valid selection.

### Symbolic links

Files follows symbolic links accessible to the project user, including links to directories outside the workspace. Opening and saving affect the target file; renaming, moving, deleting and replacing affect only the link.

## Git

Git uses the device's Git installation and the project user's Git configuration, including hooks, signing and credentials. For installation requirements, see [Supported systems and prerequisites](devices.en.md#supported-systems-and-prerequisites).

After Git exits, a hook’s background process can still overwrite files you just saved. Cancelling at that point won’t stop it. Have hooks finish writing to the worktree before they return. Background writes to Git’s output pipes may fail, so send logs to a file. On Windows, stopping or upgrading the agent also ends background processes that belong to that Git invocation, including any gpg-agent it started.

When you pull, stage, discard changes, switch branches, continue or abort in the web app, workbenches connected to the same agent cannot write to the entire worktree until the operation ends. This may affect nested repositories. You can still edit files in worktrees whose directories do not overlap. This can interrupt a directory copy or deletion, or part of a batch upload. Once the Git operation ends, check the files on disk before saving your draft or retrying. Directories cannot be merged, so use a new path when copying again.

Git may report success when switching branches, pulling, continuing or aborting an operation even if it could not update or delete some files. For example, if another program holds a file open on Windows, Git may only print `unable to unlink`. Old files can appear as local changes or untracked files. Staging all changes may include their old contents in your next commit. The workbench may miss a warning if the output was truncated or Git used different wording.

If this happens, release the files and back them up outside the worktree. From the repository root, check `git status --short`, then review unstaged changes with `git --literal-pathspecs diff -- 'PATH'` and staged changes with `git --literal-pathspecs diff --cached -- 'PATH'`. Switching to the same branch again may leave the file unchanged.

- If the file is still in the index, run `git --literal-pathspecs restore --worktree -- 'PATH'` only after confirming that the indexed contents are correct and you can discard your local edits.
- For `??`, inspect the file on disk. It has no indexed version, so both `diff` commands may produce no output. If you confirm that Git should have deleted this file, move it out of the worktree to avoid staging it accidentally.

### Discover and switch repositories

Git scans the workspace directory and its subdirectories, skipping `node_modules`. The list includes initialized submodules and linked worktrees within the workspace (marked `worktree`). Repositories outside the workspace are not used. If the workspace is only a subdirectory of a repository, it shows "No Git repositories found"; add the repository root as a workspace.

With several repositories, switch by path in the repository menu. If "Repository scan incomplete" appears, click "Continue scan"; resolve read errors or continue an incomplete scan before deciding that a repository is missing. Bare repositories are not supported.

### Status and diff

Read all files in a commit or comparison on one continuous page. Staged and unstaged changes have separate pages. Opening another commit replaces the current diff page unless it has an unfinished comment. Choose “Open in new tab” to keep both pages. The browser can only find text that has already loaded.

Diffs exceeding the limit show only part of the raw patch. When the change list has previous or next pages, the Staged changes count covers the whole repository; other group counts cover the current page. An empty group on one page does not mean the whole repository is clean. Entries with non-UTF-8 paths cannot be operated on.

A dot on a change row marks a related unsaved draft. Worktree comparisons read the device disk and index; staged comparisons read the index and HEAD. When a related unsaved draft exists, the diff explains this source and does not read the browser draft. A draft with an unconfirmed save may already be on disk; check it in Files.

Commit and comparison links keep the commit IDs you opened. Anyone with access to the workspace can use the link to read the same commits. A comparison against the worktree reads the current worktree on the device. To check revisions, compare the last reviewed commit to the latest commit. Direct comparison shows the net changes between the two endpoints. Comparing from the common ancestor shows changes on the target branch since the two branches diverged.

Historical files open as read-only source. For a deletion, the file comes from the parent commit. On desktop, line numbers in a commit diff open the corresponding revision. For uncommitted changes they open the worktree file. If the target has an unsaved draft, it opens at its previous reading position.

The review keeps the original file list and the content you are reading. The Git change list shows the current state, so the two lists may differ. Updating refreshes the whole review. Choosing a file that is missing from the open review also requests an update. If the file has disappeared from the new list, the original review stays open. Check the current change list and the confirmation details before discarding changes.

Uncommitted files load as you reach them. If you scroll away and return, you may see newer content. You can finish a comment after updating. It keeps the quote and version you saw when you started writing.

### Stage and commit

Files you read earlier may have changed even if the diff shows no notice. Staging reads the current disk contents, which can differ from the version you reviewed. After staging all changes, check “Staged changes” before committing. If an index entry has changed, select it again. Wait for saves and uploads to finish before staging files to avoid including temporary content.

- “Stage all listed changes” and “Unstage all listed changes” affect only the entries listed in that group on the current page when clicked, including entries out of view.
- “Stage all listed changes” skips nested repository or worktree directories, submodules with only internal changes, and paths that are not valid UTF-8. These entries stay in the list. “Unstage all listed changes” is unavailable if any listed staged path is not valid UTF-8.
- Staging reads disk files without saving browser drafts. If selected files have unsaved drafts, it first asks whether to stage the disk versions. Save first to include browser input; check any unconfirmed save result first.
- An action that would also change unselected paths does not proceed. Those paths and the required preceding actions are listed.
- Unstaging a rename affects both old and new paths. "Unstage the new path only" affects only the new path.

When staging, unstaging or discarding fails, partially completes or has an unconfirmed result, refresh to check the actual state.

The commit includes everything staged in the repository, regardless of the current page or selected rows. Check the branch and staged changes before pressing **Commit**. If someone switches branches or stages a new file or a new version of an existing file while you write, the commit uses those changes as soon as the panel shows the updated state. Reloading the same tab preserves your message.

Before running the commit, the device checks the staged contents, branch, HEAD and merge state against the panel state when you pressed **Commit**. If it detects a difference, it refuses the commit. The panel keeps your message. Check the updated panel before trying again.

Project hooks run as usual. If the commit command fails and HEAD matches its previous value, read the Git output and check the staged changes with `git status` before retrying. A hook or another program can still change the contents after the final check or move HEAD after committing. If the workbench reports a difference, inspect the displayed commit before deciding whether to push.

### Discard changes

"Discard unstaged changes" restores the index version. For a new file marked only with `git add -N`, the index contains no file content, so restoring it empties the file. "Discard all changes" restores the HEAD version. The confirmation lists deletions first, then restorations, with counts and the restore source. Review the actual lists. Deleted files are not moved to the trash.

Pause other writes to the selected files. If the device detects a change during its checks, it stops and leaves completed steps in place. Git can still overwrite changes made by other programs or through another path to the same location.

If a separate file or link occupies the old path of a staged deletion or rename, "Discard all changes" stops the whole batch, even if Git ignores that path. Unstage the deletion or rename to keep the file in place, or move it first to restore the HEAD version. If Git lists it as untracked, "Discard unstaged changes" deletes it and leaves the deletion or rename staged.

Git may list a case-only rename as an addition and a deletion. **Do not unstage just the deletion.** This can leave both names in the index. Before restoring the original name and HEAD version, save any copies you need and check that you can discard both the staged version and the disk contents under the new name.

- On the same page, select both entries and discard all changes. If both names resolve to the same file and it has additional hard links, the workbench blocks the whole batch.
- If the entries are on different pages, changing pages clears the selection. To restore in two steps, choose "Discard all changes" for the addition, refresh, then choose "Discard all changes" for the deletion. **The first step deletes the file from disk. It is not automatically restored if the second step fails.**

### Branches and history

"Branches" lists local branches. "Create branch" in the branch navigation starts from the current HEAD. The action in history details starts from that commit. Branches checked out in other worktrees cannot be switched to or deleted. Deletion runs `git branch -d`. Git checks whether the branch has been merged into its upstream. It checks against HEAD when no upstream is available.

**With sparse checkout, back up important local files outside the worktree before switching branches or choosing "Switch after creating".** Git may overwrite ignored or other untracked files, even replacing an entire independent nested repository with a file of the same name. Include the nested repository's `.git` in your backup.

In a full checkout, an ignored file at the same path can block a switch even if the contents match. If you choose "Switch after creating" and the switch command reports an error, Git keeps the new branch. First refresh and check the current branch and files. If you are still on the original branch, move the conflicting item aside and switch directly to the newly created branch. Older Git versions may leave an `index.lock` when encountering a nested repository. The workbench does not remove this lock automatically.

History file line counts and diffs compare against the same parent commit. For merge commits, you can choose the parent. Binary files do not show line counts.

### Synchronization and authentication

You can select a remote by name for Fetch. If the selected remote shares its name with a group defined by `remotes.<group>`, Git may fetch from several repositories in that group.

The default Fetch, Pull and Push use the device's Git configuration at execution time. Run `git remote -v` in the repository to inspect remote URLs. The URLs or upstream can change after you check them, even if the remote name, current branch and commit stay the same.

**Back up important local files outside the worktree before pulling.** If the remote adds a file at the same path as an ignored file on your machine, such as `.env`, pulling can overwrite your copy without warning. Git can also overwrite changes hidden by filters, cached file information or `assume-unchanged`.

Pull runs `git pull` once, using the default commit message for merges. The worktree remains protected during the fetch. This protection does not cover writes from terminals, other programs or another mount path. Only the page that started the pull can cancel it. Reloading that page or losing the device connection removes that option. If cancellation or a [timeout](reference.en.md#limits) starts termination, writes remain blocked until the device confirms that pull processes have exited. Check for partial changes. The workbench does not undo them.

Even with interactive rebase configured, Git may fast-forward. A pull that needs to launch the interactive rebase editor fails. With autostash enabled, restoring local changes can cause conflicts even after a successful pull. Check the working tree and `git stash list`.

**Push runs `git push`. If forced updates or mirroring are configured, it may rewrite remote history or delete remote refs.** The current branch's upstream does not limit where Git pushes. Git may also push tags or update multiple URLs.

If a new branch has no upstream, you have not set `push.autoSetupRemote`, and the repository has exactly one remote with a single effective push URL, the workbench enables `push.autoSetupRemote` for this push only. The fetch and push URLs can differ. If you specified another push destination or the workbench cannot confirm these conditions, it runs the usual `git push`.

Git applies its own rules when setting the upstream. This can also change how you pull on that branch. For example, `branch.autoSetupRebase=always` switches the branch to rebase on pull even if you disabled it for that branch. Git versions before 2.37 do not support `push.autoSetupRemote`. With the default settings, you still need to run `git push -u <remote> <branch>` in a terminal for the first push on those versions.

To preview a push in a terminal in the target repository, run `git -c push.autoSetupRemote=true push --dry-run --porcelain` when the workbench would enable this setting, or `git push --dry-run --porcelain` otherwise. The preview uses the terminal's environment, contacts the remote and may run the local `pre-push` hook. It does not lock in the commit or destination for a later push.

To update a single remote branch to a specific commit, specify the commit, push URL and destination branch in the terminal. Git configuration can rewrite URLs, so double-check the commit and the actual destination before pushing.

Git operations started by the workbench cannot prompt for credentials. SSH keys, ssh-agent or credential helpers must work without input in the agent's environment. If a credential helper waits for input, the device starts cancellation at the [Git write deadline](reference.en.md#limits). When configuration is needed, open the workspace terminal from "Terminal" in the feedback or "Continue in Terminal" in the operation bar. The Shell keeps its directory and any text already entered. Change to the target repository manually as needed and run the same Git command to finish configuration, such as saving credentials in a helper. If the pull or push succeeds in the terminal, just refresh the workbench. For service agents, see [Run in the background](devices.en.md#run-in-the-background).

### Conflicts and continuation

During merge, rebase, cherry-pick, revert or am, including operations begun in a terminal, the top shows the operation and reason, with "Continue", "Abort" and "Continue in Terminal":

1. Resolve and save conflicts in Files or a terminal.
2. Click the checkmark, "Stage as resolved", on the conflict row in Git to stage its disk content. This does not validate the resolution or check for remaining conflict markers.
3. Once no conflicts remain, review all staged changes before clicking "Continue". Git uses the default commit message, may include unrelated staged changes, and can process further commits in the sequence.

"Abort" asks Git to restore the pre-operation state and can discard uncommitted changes. The device rechecks the current operation, staged changes and conflicts before continuing or aborting, without comparing working tree contents.

During a rebase, pause other operations that could update the original branch. If that branch has moved, back it up in a terminal first. Aborting resets the branch to its pre-rebase commit. With the apply backend, continuing the rebase can also overwrite the new branch tip.

**Aborting a rebase discards conflict resolutions and staged changes.** Pause other writers and back up important work outside the working tree first. Move even untracked files out of submodules before aborting. A regular file at the same path on the original branch can replace the entire submodule directory. An abort may also overwrite untracked or ignored files and edits missing from Git status, such as changes to files marked `assume-unchanged`.

The workbench refuses to abort if Git reports unstaged changes to tracked paths outside the conflicts. Even untracked files inside a submodule can trigger this check.

The web app can continue only rebases consisting of ordinary pick steps. Finish rebases with edit, reword, squash, fixup, exec or other steps, and unrecognized operations, in a terminal, then refresh the web app.

### What to check after an error

Each repository executes one Git write at a time, queuing the rest. Changes can take effect even when Git reports an error. For example, a push might update some branches while others are rejected, or a hook might fail after the branch switch succeeded. Read the Git output and check the affected files, branches and commits. After a push, check which branches changed on the remote as well.

If you see "Committed. Verification was incomplete.", inspect the commit in history to avoid committing twice. Losing the connection, cancelling or reaching the [write deadline](reference.en.md#limits) during an operation can leave the result unknown. Refresh Git and confirm that the operation did not take effect before retrying. The workbench does not retry automatically.

A partially completed multi-step operation retains its known progress and diagnostics. Use a terminal for stash, line staging and similar operations.

## Access development services

The workbench opens HTTP services listening on local device ports, including WebSocket (and hot reload) and SSE. Links require workbench sign-in and are not public shares. Closing a page does not stop the service. Signing out, login expiry or deleting the device disconnects open connections.

### Open a port

Right-click the device name in the left navigation, or use its More menu on a touch interface, choose "Open port", then enter a port. Candidates are a snapshot and may include non-HTTP services; unlisted ports can be entered manually.

The service must listen on `127.0.0.1`, `::1`, `0.0.0.0` or `::` on the agent's machine or container. See [Run in a container](devices-advanced.en.md#run-in-a-container).

In terminal output, `http:` links whose hosts are `localhost`, `127.0.0.1`, `[::1]`, `0.0.0.0` or `[::]` are converted to that device's port address. Ctrl-click on desktop, or Cmd-click on macOS; on phones, long-press to select the full link and tap "Open device port". Other links open their original addresses.

### Two path modes

| Mode           | Address                      | Path received by the service |
| -------------- | ---------------------------- | ---------------------------- |
| "Strip prefix" | `/proxy/DEVICE_ID/PORT/…`    | Prefix removed               |
| "Keep prefix"  | `/absproxy/DEVICE_ID/PORT/…` | Full prefix retained         |

"Strip prefix" suits pages using only relative URLs. If a page references resources with paths starting with `/`, requests go to the workbench root, causing blank pages or MIME-type errors. Use "Keep prefix" for these projects and set the project's base to the `/absproxy/DEVICE_ID/PORT/` shown in the dialog. Also check that application-generated resource and WebSocket URLs use this prefix.

The service receives the workbench address as `Host`, such as `kiteline.example.com:8443`; the workbench login cookie is not forwarded. Find the device ID in its page URL `/devices/DEVICE_ID`, or choose "Keep prefix" and "Copy link".

### Configure Vite

Use "Keep prefix" for Vite and set `vite.config.js`:

```js
export default {
  base: "/absproxy/DEVICE_ID/3000/",
  server: {
    port: 3000,
    strictPort: true,
    allowedHosts: ["kiteline.example.com"],
    proxy: {
      "/absproxy/DEVICE_ID/3000/api": {
        target: "http://127.0.0.1:8000",
        rewrite: (path) => path.replace("/absproxy/DEVICE_ID/3000", ""),
      },
    },
  },
};
```

- Replace `DEVICE_ID` with the device ID and `3000` with the development-service port.
- List every domain used to access the workbench in `allowedHosts`, without ports. This is unnecessary for IP addresses or `localhost`. Missing hosts cause Vite to return 403 and `Blocked request`.
- `server.proxy` keys must include the base prefix, or requests receive `index.html`. The example sends `/api/…` to the backend with the prefix removed.
- HTML resources processed by Vite get the base automatically. Hot reload uses the same address by default and needs no separate setup.

Build application-generated URLs from the base, and give the router the same prefix:

```js
const base = new URL(import.meta.env.BASE_URL, location.origin);
fetch(new URL("api/status", base));
const socketUrl = new URL("socket", base);
socketUrl.protocol = location.protocol === "https:" ? "wss:" : "ws:";
const socket = new WebSocket(socketUrl);
```

### Common errors

- Redirected to sign-in: the browser is not signed in or its login expired. Signing in returns to the original URL automatically.
- The page is still open, but API requests or hot reload return 401: the login has expired. In-page requests do not redirect to sign-in; reload the page to sign in.
- 502: check the target port and actual error shown, whether an HTTP service listens on that port at a reachable address, and the agent container's network.
- 503: device offline; check that device's agent connection. 426: agent/server version mismatch; see [Upgrade the agent](devices.en.md#upgrade-the-agent). 404: device ID does not exist.
- 504 or 429: connection timeout or device connection capacity reached. Retry later.
- Blank page or MIME-type error: use "Keep prefix" and configure the base.

Workbench-generated error pages are in English and show the target device name, port and actual error. Errors returned by the development service appear unchanged.

### Security

Development pages share the workbench's origin (scheme, domain and port). Their scripts can call workbench APIs with your access, including running commands and modifying files on any device. Pages for all projects and ports share `Path=/` cookies, localStorage and Service Workers and can overwrite each other's data. A page's `Clear-Site-Data` response can clear your workbench login. Open only projects you trust, and do not access unfamiliar services this way. See [Security boundary (Chinese)](../design/http-access.md#安全边界).
