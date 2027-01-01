# Use the workbench

[中文](usage.md)

## Sign-in, devices and workspaces

Open the workbench in a recent browser. Chromium-based browsers such as Chrome and Edge must be version 111 or later. Sign in separately for each hostname and protocol. Two addresses for the same server that differ only by port share a login. Each browser stores language, appearance, font sizes, last workspace and system notification preferences separately for each origin, including the port. Forgot your password? See [Reset the setup token or password](server.en.md#reset-the-setup-token-or-password).

A tablet with a mouse can still use touch controls in a narrow window. In a narrow touch layout, wait for the terminal to be ready, then tap it before typing. This also applies after reconnecting and when using an external keyboard. Clicking a file in multi-select mode toggles its selection. After staging a file, check the next row before clicking again. A second click in the same spot can stage another file.

[Connect a device](devices.en.md), then choose “Add workspace” while the device is online. After entering a path, select “Go to directory” and wait for the project directory to load before selecting it. Kiteline registers the actual directory after resolving symbolic links. You can also register an existing Git worktree separately. **A workspace does not limit access.** The terminal, Files and Git use the permissions of the account running the agent. Symbolic links can lead outside the workspace.

- Removing a workspace deletes only its registration. Bring the device online and end that workspace’s terminal sessions first. If you delete a worktree yourself, remove its registration separately.
- Deleting a device revokes its binding and disconnects remote access immediately. Files, the agent, terminals and [scheduled tasks](scheduled-tasks.en.md) stay on the device. Tasks can keep running. To restore access, [bind the device again](devices.en.md#bind-again).

## What you lose when you reload, close a tab or sign out

**Save your files and copy any comments or drafts you’ll need elsewhere.** Drafts survive switching files, tools, workspaces or devices within the workbench. “Open files” lists file drafts across devices. Drafts do not follow you to another computer or phone.

| Action              | File edits and comments you haven’t added to the review draft | Terminal groups and splits, compose drafts, review drafts and commit messages |
| ------------------- | ------------------------------------------------------------- | ----------------------------------------------------------------------------- |
| Reload the same tab | Unsaved work is lost                                          | Usually retained                                                              |
| Close the tab       | Unsaved work is lost                                          | Usually lost, but reopening a closed tab may restore them                     |
| Sign out explicitly | Cleared in the current tab                                    | Cleared in the current tab                                                    |
| Login expires       | Sign in again on the same page to continue                    | Retained                                                                      |

Reloading also drops your work page layout and search results. You can lose drafts if you clear browser data, your phone closes the browser or the whole workbench crashes. Phones may skip the warning before you leave. Copy any text you need if the browser warns that it can’t save a draft or you need to reload after an upgrade.

Signing out ends only the current login in this browser. Other tabs sharing that login also need to sign in again. **Signing out doesn’t clear those tabs’ drafts.** All these actions leave terminals running on the device.

## Create, use and resume terminals

A terminal starts in the workspace directory and inherits the agent’s environment. A [background service](devices.en.md#run-in-the-background) may have a different environment from your interactive login. Linux and macOS use the project account’s login shell. Windows uses PowerShell. See [Shell settings](reference.en.md#shell). A shortcut runs one command and ends the session when it exits. Everyone who connects to this device shares its shortcuts. Install the programs used by the presets yourself.

“End session” closes the terminal and usually interrupts its programs. On Linux and macOS, a program that ignores hangups can keep running. Check before restarting it.

“Close display” keeps the session running. Reopen it through “Select terminal session”. You can also choose “Continue in CLI” from the session menu and run the command in a [remote CLI](cli.en.md#attach-to-an-existing-terminal) signed in to this server. Everyone using the session shares the same terminal, so input can interleave. **Wait for the connection and check the screen before acting.** Arrow keys or Esc may have no effect while the text or Enter that follows still gets through.

### Copy, paste and compose multiple lines

- On desktop, drag to select and right-click to copy. If a program controls the mouse, hold Shift while dragging, or Option on macOS. In the web terminal, Ctrl+C and Ctrl+B go directly to the program. Ctrl+Shift+F6 moves focus out of terminal input. On a phone, long-press for the selection menu. Pasting requires browser support for reading the clipboard.
- Check line breaks before pasting commands. Copying wrapped commands on Windows can add line breaks. Pasting directly from the Gboard clipboard on Android can lose them. Pasting even a single line break may run the current command. Enter on a phone might confirm a word or run the command. Look at the terminal before pressing it again.
- Shift+Enter and Ctrl+Enter can both submit input in the web terminal. If you’re unsure how to start a new line, use “Compose”. On desktop, Ctrl/⌘+Shift+Enter opens it. When the composer offers both “Insert” and “Send”, “Send” or Ctrl/⌘+Enter adds Enter after pasting. **If the program has bracketed paste disabled, even “Insert” can run commands at line breaks in the draft.**
- When you open the composer in a narrow layout, wait for “Reading” to disappear before typing. The draft is read-only during this initial check. On a touchscreen, tap the editor the first time you compose. Narrow layouts offer only “Insert”, and multiple lines require bracketed paste. If other input arrives while you compose, check the terminal before inserting. Review the result in the terminal and press Enter yourself.

Close the composer and return to the same terminal to resume writing. Once the session ends, you can still copy the draft but can’t send it. If a paste contains both text and files, only the text is pasted. Uploaded attachments insert absolute paths on the device into the draft. Use shell quoting for these paths and any paths copied from Files. Attachments may contain sensitive data and stay in the source workspace’s [attachment directory](reference.en.md#workspace-attachments). Delete them yourself when finished.

### Open links and files from terminal output

Ctrl-click a URL or path on desktop, or Cmd-click on macOS. On a phone, long-press to select the whole address or path and open it from the menu. Relative paths start at the workspace root, even after `cd` or when using SSH or containers. Use `/` separators as in `src/main.ts:10` or `./README`, including on Windows. POSIX absolute paths within the workspace and local `file://` URLs also work. Plain paths with `..`, drive letters or backslashes won’t open. Desktop detection accepts ASCII paths without spaces. Phone selections can also include spaces and Unicode. A line and column suffix locates only the line. The web terminal doesn’t display images from program output.

## Reminders and system notifications

To find out whether a program like Claude Code, Codex or OpenCode will alert you when it needs your input, try it in a workbench terminal. Ask it to finish a small task. Then ask it to pause for your answer to a question. Switch to another terminal for each trial and check the bell for “Done” and “Waiting” respectively. Compare the reports with what happened in the first terminal.

**A program can need your attention even if there’s no reminder.** Reports depend on the program, version and settings. A program asking a question while it works may still show “Running”. A newer report from the main program can hide a subtask error. Check the terminal output when taking over. The device can receive program reports even with all workbench pages closed. Scripts can also send ordinary notifications. Try `printf '\033]777;notify;Build;done\007'` in bash or zsh. This tests ordinary notifications only.

- A blue dot to the left of a workspace means a terminal reports “Running”. A gray dot means it was running at the last check and its current status is unknown. With the sidebar collapsed, the dot on the expand button covers all workspaces. Running alone doesn’t count as a reminder.
- Hover over a workspace or tap its dot or number to see the list. Opening the list doesn’t mark reminders as seen. When hover is available, clicking the number with a mouse takes you to the next terminal needing attention.
- Numbers on the bell and beside workspaces count terminals with reminders. Solid numbers count known unseen reminders, one per terminal. Outlined numbers count all terminals with reminders. You may have seen them all, or an offline device may prevent confirmation.
- All clients share seen status. “Waiting” and “Error” count as seen when you actively enter the terminal after the report arrives. Their reminders stay visible. If you already had the terminal open or arrived via a regular URL or while the device was offline, click the terminal once it’s online and showing the report. Opening a system notification registers a visit only for that reminder. The program updates its questions. Typing alone doesn’t confirm an answer.
- “Done” and ordinary notifications count as seen when the terminal has focus in the foreground. They stop counting as reminders when you visit. Clear a notification manually or send input to that terminal from the same page where you expanded it. Restarting the server clears seen status and pending ordinary notifications.

System notifications are off by default. A card may show text from the program and the names of the workspace and terminal. Enable them in “Settings”, connect over HTTPS or `localhost`, and allow notifications in the browser and operating system. **Keep at least one signed-in workbench page running. New notifications can appear only when the browser considers all workbench pages for this site hidden.** For example, switch tabs or minimize the window. If a workbench page is still visible, you won’t get a notification even while using another app. Kiteline picks one card per terminal, giving priority to a waiting report you haven’t visited. The system may keep an older card. Child tasks’ “Done” and “Error” reports do not trigger cards. A previous question or uncleared notification can reappear when questions alternate or you reopen a page in the background.

**After clicking a notification, check the workspace, terminal name and input focus before typing or using a keyboard shortcut.** The window can come to the front before the terminal switches. Early keystrokes may be lost or reach the previous terminal. If the draft still has focus, a notification for the same terminal lets you keep typing at the cursor. If it opens another terminal, click that terminal to start typing. The terminal may treat the Send shortcut as Enter.

## Recover a disconnected terminal or fix its display

- “Status unknown” means the page can’t reach the server. Network outages and server restarts leave terminals running. The last screen stays read-only during reconnection. Retrying a connection won’t rerun a command. Program reports and notifications can be lost during a recording interruption.
- The screen stops updating while you read the scrollback, but keystrokes can still reach the program. Scroll to the bottom before typing. All clients share one grid size. Resizing a window, splitting a view or rotating a phone can reflow other clients’ screens and clear their selections. Click or tap a clipped terminal to fit it. Hide the phone keyboard if it covers a control. If the connection is fine but the screen is garbled, choose “Redraw program” under “Terminal area actions”. This also affects other clients.
- “Search terminal” covers only the screen and history already loaded. “Retry with less history” restores just the screen and leaves scrollback on the device intact. “Scrollback lines for new sessions” applies across clients on that device. Increasing it can slow loading, reconnection and other terminals. **You can’t recover output beyond the scrollback limit. Have the program write to a file for a complete record.**
- When a session ends, copy needed output before closing the display. The device keeps only the last screen for a limited number of recently ended sessions. Questions shown in exit details no longer need a reply in that session. Stopping the agent ends all terminals and running scheduled tasks on the device. If cleanup fails, see [Clean up leftover terminal sessions](reference.en.md#clean-up-leftover-terminal-sessions).

### Screen or mouse problems after forcing a program to quit

If you’re back at the shell prompt but the display is blank, the cursor is hidden or mouse actions print characters, run the appropriate command in that shell.

**POSIX shells such as bash and zsh**

```sh
printf '\033[?1049l\033[?1003l\033[?1006l\033[?1004l\033[?1l\033>\033[?25h'
```

**Windows PowerShell 5.1**

```powershell
$escape = [char]27
[Console]::Write("$escape[?1049l$escape[?1003l$escape[?1006l$escape[?1004l$escape[?1l$escape>$escape[?25h")
```

## Browse, edit and save files

Paths in Files are relative to the workspace directory. The file tree marks changes only for the repository selected in Git. Changes can go unmarked when the status spans multiple pages or the name differs from the one Git reports.

- **Search files on disk** with case-sensitive file search. It includes hidden files and skips `.git` and symbolic links. “File name” searches relative paths, including directory names. Search respects `.ignore` and `.rgignore` by default, plus `.gitignore` in Git repositories. Select “Include ignored files” if needed. Results can be incomplete when you reach a [limit](reference.en.md#limits) or a path has an unsupported encoding.
- **Search the current draft** with “Find / replace”. “Copy line reference” also includes unsaved edits and the path. Check what you’re sharing.
- **Look up a name** by selecting it and pressing F12 for a possible definition or Shift+F12 for other occurrences. Even from a past commit, this searches the current worktree for whole words and skips ignored files. Identical names may refer to different things, and a match may open an unsaved draft.

Download images over the preview limit and files that exceed editing limits, contain NUL or aren’t valid UTF-8. Default redirection in Windows PowerShell 5.1 produces UTF-16 files. Use `Out-File -Encoding UTF8` for output you want to edit in the browser. New `.ps1` files on Windows get a UTF-8 BOM on first save. Existing files and copies made with “Save as” keep their existing BOM setting.

### Resolve save conflicts and Git index locks

You can edit, undo and copy while the device is offline. Save when it’s back online. If the device or workspace was deleted, you can’t save the original draft, save it under a new name or download the file. Copy the text elsewhere.

On automatic refresh, a draft without unsaved edits takes the disk version. Replacing the text clears undo history. If you have edits, compare both versions before choosing. Loading the disk version discards the draft. When a save is unconfirmed, [check the actual file](#check-an-unconfirmed-result) even if the text matches.

**If saves keep failing because the Git index is locked, first wait for Git and related tools to finish.** Even staging another file in this worktree can block a save. If the problem persists, move aside only the `index.lock` file listed in “Diagnostic details” and only when you can confirm that nothing is using the lock. Then save again. If in doubt, leave the lock alone. Kiteline may miss locks if Git is unavailable, misconfigured or distrusts the repository owner. Avoid simultaneous writes to the same file from other tools.

Saving creates a file and replaces the original. The parent directory must allow creation and renaming. Ordinary permission bits are preserved. Ownership, group, ACLs and extended attributes follow the rules for new files. Other hard links still point to the old contents. Opening or saving through a symbolic link acts on the target.

### Preview HTML

**Preview only HTML you trust.** “Preview HTML” runs the current draft. Scripts in the document and scripts from CDNs can read and send the entire content elsewhere, including unsaved edits. The preview is isolated from the workbench. Relative URLs won’t read neighboring project files. Browser cross-origin rules still apply to external resources. Local storage, form submission, new windows and top-level navigation are unavailable. Navigation within the frame can affect browser Back. For projects with multiple files, see [Access development services and configure Vite](#access-development-services-and-configure-vite).

Switching away or hiding the content and returning runs scripts again and resets interactions inside the preview. Save writes the source draft. Download reads the file on disk. Markdown previews show raw HTML as text and external images as links. External images in Mermaid diagrams load automatically.

## Upload, download and organize files

Start uploads in the destination workspace. Paths are relative to its root. Dropping a folder rejects the entire batch. Keep the page open while uploading. If you leave, you’ll have to select the files again. After a disconnect, [check what needs uploading](#check-an-unconfirmed-result). You can’t download directories directly. For batch downloads, allow multiple downloads in the browser and keep the page open until they all start. For large files, see [how to raise the transfer limit](reference.en.md#agent-configuration-file).

Pause other writes and check the selected paths and contents. Acting on a selected row affects the entire selection, including in the Git change list. Check pasted paths for trailing line breaks, which are preserved. A directory replaced under the same name may still be selected. Directories cannot be merged or replaced.

- **Copying a directory** recursively reads mounted contents too and can miss files added during the copy. Hard links become independent files. Symbolic links are copied as links. Check permissions on the copy.
- **Moving, renaming, replacing and deleting** a symbolic link affect only the link. Use a terminal if a move across mounts fails or a mount such as NFS or 9p prevents creation or renaming. Use a terminal for special files and non-UTF-8 names too.
- **Unmount any file systems inside a directory before deleting it.** Deletion is permanent and can include files added or changed after you selected it.
- **Manage linked worktrees** with `git worktree`. Copying one directly may share the index with the original. Moving or deleting one directly may break the registration. Deleting the main repository affects other worktrees too.

## Review changes and send feedback

Git searches the workspace directory and its subdirectories for repositories, skipping `node_modules`. Working tree operations aren’t available for bare repositories. If you registered only part of a repository, add its root as a workspace.

1. To check revisions, choose “Compare from here to HEAD” on the last commit you reviewed. Direct comparison shows the net changes between endpoints. Comparing from the common ancestor shows changes on the target branch since the two branches diverged. Links keep the commit IDs you compared. Comparisons with the worktree read the current files on the device. Opening the full text of a deleted file shows the selected parent commit’s version.
2. Worktree diffs compare files on disk with the index. Staged diffs compare the index with HEAD. Both exclude unsaved browser edits. **Scrolling, clicking, pressing a key or selecting text in the diff pauses automatic updates.** Dragging a selection outside the diff keeps updates paused. Ctrl and ⌘ shortcuts and modifier keys alone don’t pause or resume updates. Updates resume when you work elsewhere, such as in the terminal, or leave the diff and return, unless a line comment box is open. Click the notice at the bottom to update manually.

   Files load as you reach them, so scrolling away and back can show a newer version. Find in page and copying across files include only the files currently loaded. Large diffs may show only part of a patch. Update the review and check the current changes before sending feedback or committing.

3. Click a line in a diff or historical file, write your comment and choose “Add to review draft”. Unfinished comments keep the version and quote you started with. Copy the review draft or open “Compose” in the target terminal in the same workspace. Choose “Add review draft”, then “Add entire draft”. Confirm the program is still waiting for your input. Check the full draft and insertion point. If you’re back at a shell prompt, don’t insert the draft. Line breaks can run commands. The original draft remains available. Clear comments you’ve already sent.

## Stage, commit and discard changes

**“Stage all listed changes” and “Unstage all listed changes” apply only to eligible items in that group on the current page. A commit includes everything staged in the repository.** “Staged changes” gives the repository total. Other groups count only the current page. Staging all skips nested repository and worktree directories, submodules with only internal changes and non-UTF-8 paths.

1. Save any browser edits you want to commit. Staging reads files from disk at that moment. They may have changed since your review. Avoid `git add -A` during saves, uploads or copies to keep unfinished temporary files out of the index.
2. Check the branch and staged contents just before clicking “Commit”. If someone switches branches or stages a new version as you write the message, the commit uses those changes as soon as the panel shows them.
3. Hooks and other programs can still change the actual commit or move HEAD. Check the resulting commit before pushing. **A background process started by a hook can overwrite files you just saved even after Git exits. Cancel won’t stop it then.** Have hooks finish worktree writes before returning. Send background logs to a file as Git’s output pipes can close after it exits. On Windows, stopping the agent also ends background processes from that Git invocation, possibly including gpg-agent.

Unstaging a rename affects both paths by default. Before discarding changes, pause other writes and check the current changes and the confirmation list. After a staged deletion or rename, “Discard unstaged changes” deletes an untracked file that appeared at the old path. **Discarding unstaged changes empties a new file marked only with `git add -N`.**

If Git shows a case-only rename as an addition and a deletion, don’t unstage only the deletion. Both names could end up in the index. Back up any staged and on-disk versions you need. If both entries are on the same page, select both together before discarding all changes. To restore the old name across pages, discard all changes to the addition, refresh, then discard all changes to the deletion. The first step deletes the file on disk. It won’t come back automatically if the second step fails.

## Branches, pulls, pushes and conflicts

With touch controls, choose “Pull” or “Push” from “⋯” in the Git toolbar. Tapping “Push” starts the push immediately using your Git configuration.

**Before pulling, back up important local files outside the worktree.** “Pull” runs `git pull`. If the remote adds a file at the path of an ignored local file, such as `.env`, pulling can overwrite your copy without warning. Git generally can’t recover content it never tracked. Pulling can also overwrite local edits that `git status` doesn’t show, such as content hidden by a filter. Only the page that started a pull can cancel it, and only until you reload it or the device disconnects. With autostash, restoring local changes may cause conflicts after a successful pull. Check the worktree and `git stash list`.

**Switching branches** normally stops at an ignored file with the same path. With sparse checkout, back up untracked files (including ignored files) and nested repositories (including their `.git`) before switching or choosing “Switch after creating”. Git can even replace an entire nested repository with a file at the same path. If “Switch after creating” fails, refresh and check first. The branch may already exist. Deleting a branch runs `git branch -d`. Git first checks whether the branch was merged into its upstream, which may differ from the current branch.

**Push** runs `git push`. Check the URLs with `git remote -v` and review the device’s Git configuration. The upstream doesn’t restrict push destinations. Git can push tags or write to multiple URLs. Forced or mirrored pushes can rewrite history or delete remote refs. To push only a specific commit to one branch, specify the commit, URL and destination branch in a terminal. Check the URL Git actually uses. Even `--dry-run` contacts the remote and may run the local `pre-push` hook. It can’t lock in the actual destination.

For a new branch without an upstream, the workbench enables `push.autoSetupRemote` for this push only if you haven’t configured it, there’s exactly one remote with a single effective push URL, and you haven’t specified a different push target. Fetch and push URLs can differ. Git follows its own rules for setting an upstream, which can change how future pulls work on that branch. With default settings on Git versions before 2.37, run `git push -u <remote> <branch>` in a terminal for the first push.

**Authentication** with SSH keys or a credential helper must work without prompts in the agent’s environment. If you open “Terminal” from the feedback, check any existing shell input and switch to the target repository. If you complete the pull or push there, just refresh the workbench. Don’t run it again.

**Resolve conflicts**, save the files, check for leftover conflict markers and then stage as resolved. Staging doesn’t validate the contents. “Continue” may include unrelated staged changes in a commit with the default message and process further commits. The workbench doesn’t recheck the contents of each file on disk. Review everything staged first. Finish rebases with special steps such as edit or squash in a terminal.

During a rebase, pause other writes to the original branch. If it has advanced, back up the branch in a terminal first. Aborting a rebase or continuing one with the apply backend can overwrite its new tip. Before aborting, save important contents outside the worktree, including untracked files inside submodules. A file on the original branch can replace an entire submodule directory at the same path.

### Git reports success but leaves old files behind

On Windows, if another program holds a file open, switching branches, pulling, continuing or aborting may only print `unable to unlink`. The workbench may miss the warning. Old files can appear as local changes or untracked files. Staging all changes can include them in your next commit. **Hold off on committing.** Release the files and back them up outside the worktree. Run these commands in Bash, zsh or PowerShell at the repository root, replacing the example with the actual file path.

```sh
git status --short
git --literal-pathspecs diff -- 'src/[a].txt'
git --literal-pathspecs diff --cached -- 'src/[a].txt'
```

Files marked `??` have no staged version, so neither diff may show anything. Inspect the file directly. If you confirm it should have been deleted, move it out of the worktree. For files in the index, use the command below only after confirming that the staged contents are correct and your local changes can be discarded. Keep `--literal-pathspecs` so characters such as brackets don’t match other files.

```sh
git --literal-pathspecs restore --worktree -- 'src/[a].txt'
```

## Access development services and configure Vite

To use your phone to access a project at home while you’re away, first sign in to the workbench over [HTTPS](server.en.md#https-and-reverse-proxies) from your phone and check that the home device is online. The development service needs only a local HTTP listener such as `127.0.0.1:3000` or `[::1]:3000` on the agent’s machine or in its [container](devices-advanced.en.md#run-in-a-container). Leave that port closed to the public internet.

**Open only projects you trust.** Development pages share the workbench’s origin. Their scripts can run commands and change files on any device with your access. Projects and ports also share root-path cookies, local storage and service workers and can overwrite each other’s data. A page’s `Clear-Site-Data` response can clear the workbench login.

Choose “Open port” from the device menu and enter the port. Suggestions may include non-HTTP services. You can type an unlisted port. WebSocket and SSE are supported. Local `http:` links in terminal output can also open device ports for hosts including `localhost`, `127.0.0.1`, `[::1]`, `0.0.0.0` and `[::]`.

- **Strip prefix** removes `/proxy/DEVICE_ID/PORT/` and works for pages using only relative URLs. Resource requests starting with `/` go to the workbench root and may cause blank pages or MIME type errors.
- **Keep prefix** passes `/absproxy/DEVICE_ID/PORT/` through to the service. Use the “Project base” shown in the dialog to configure the project, then open or copy the link.

The service receives the workbench address as `Host`. The workbench login cookie is withheld. The link requires sign-in. Closing the page leaves the development service running. Signing out, login expiry or deleting the device closes connections.

### Configure Vite

Development scripts can act on all your devices with your access, so open only trusted projects. Choose “Keep prefix” for Vite. Enter the Vite port in “Open port” and configure the project’s `vite.config.js` using the “Project base” shown. This example also forwards `/api` to local port 8000. Omit `server.proxy` if you don’t use that backend.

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

1. Replace every `DEVICE_ID` and `3000` with the actual device ID and port. Put the domain names you use to reach the workbench in `allowedHosts`, without ports. Omit this when using an IP address or `localhost`. Vite returns 403 and `Blocked request` for disallowed hosts.
2. Include the base prefix in the API proxy key too, or a request may return `index.html`. In the example the backend receives `/api/…` with the prefix removed. Use the same base for URLs your app generates and for your router. This snippet assumes the project also serves `socket` under that base.

```js
const base = new URL(import.meta.env.BASE_URL, location.origin);
fetch(new URL("api/status", base));
const socketUrl = new URL("socket", base);
socketUrl.protocol = location.protocol === "https:" ? "wss:" : "ws:";
const socket = new WebSocket(socketUrl);
```

3. Start or restart the project’s Vite dev server on the device and open the “Keep prefix” link on your phone. Vite automatically adds the base to HTML resources it processes. Hot reload uses the same address by default.

### If the service won’t open

Identify whether the error came from the workbench or the development service. The service’s own errors pass through directly. Use the table for workbench errors.

| Symptom                                                    | What to do                                                                                             |
| ---------------------------------------------------------- | ------------------------------------------------------------------------------------------------------ |
| Redirect to sign-in, or 401 on page requests or hot reload | Sign in to return to the original URL. In-page requests won’t redirect, so reload the page to sign in. |
| 404                                                        | Check the device ID.                                                                                   |
| 426                                                        | Agent and server versions differ. See [Upgrade the agent](devices.en.md#upgrade-the-agent).            |
| 503                                                        | The device is offline. Check the agent connection.                                                     |
| 502                                                        | Check the port, listening address, whether the service uses HTTP and the agent container’s network.    |
| 504 or 429                                                 | The connection timed out or the device reached its connection limit. Try again later.                  |

## Check an unconfirmed result

For writes with receipts, the original page checks the result after a disconnect without repeating the operation. Live terminal keystrokes and pastes have no such receipt. Retrying manually sends a new request. **An operation can take effect before a disconnect, cancellation or timeout.** Once the device detects that it’s lost contact with the server, the current item may still finish. Queued requests and remaining top-level items won’t start. Check what happened and repeat only what you can confirm hasn’t taken effect.

- **For terminals and tasks**, refresh sessions and inspect terminal input and output, task records and actual results. A missing session doesn’t prove the command never ran. Keystrokes, pastes and drafts may have arrived. Even after a successful send, check what the program did.
- **After a save or upload**, check the original destination or attachment directory. A disconnect counts uploads that haven’t started as failures. Retrying skips successful and unconfirmed files. Check unconfirmed files before selecting them again. If a full disk caused a definite failure, free space before retrying.
- **For directories and batches**, the processed count can include failures and may reflect only progress reported before a disconnect. An error inside a directory may leave it partly processed while other items in the batch continue. Stopping leaves completed work in place. Check the source and destination. For a complete copy, use a new, unused path. After an abnormal stop, see [Leftover files after writes](reference.en.md#leftover-files-after-writes).
- **Git errors** may follow partial changes. Read the output, refresh and check files, branches, staged contents and commit history. After pushing, check which remote refs changed. Workbench operations such as pulling or staging temporarily block writes from the same agent’s file tools across the worktree. Terminals and external programs can still write to it.
- **When you issue credentials**, secrets are shown once. If you lose one, check existing credentials and revoke unused ones. You can generate a new binding code.
