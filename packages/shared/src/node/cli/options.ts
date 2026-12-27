import { scheduleCommands, scheduleHelp } from "./schedule.js";
import { CliInputError } from "./output.js";
import { parseArgs } from "node:util";
import { basename, posix } from "node:path";
import {
  AppError,
  defaultTerminalOperationTimeoutMs,
  defaultTerminalQuietMs,
  limits,
  maxTerminalQuietMs,
  maxTerminalTimeoutMs,
  parseInputPosition,
  parseTerminalCols,
  parseTerminalKey,
  parseTerminalPosition,
  parseTerminalQuietMs,
  parseTerminalRows,
  parseTerminalTail,
  parseTerminalTimeoutMs,
  string,
  terminalKeys,
  type RpcParams,
  type ScreenOptions,
  type TerminalPosition,
} from "../../protocol/index.js";

const options = {
  help: { type: "boolean" },
  version: { type: "boolean" },
  json: { type: "boolean" },
  server: { type: "string" },
  "token-stdin": { type: "boolean" },
  device: { type: "string" },
  workspace: { type: "string" },
  session: { type: "string" },
  path: { type: "string" },
  file: { type: "string" },
  output: { type: "string" },
  "replace-version": { type: "string" },
  name: { type: "string" },
  shortcut: { type: "string" },
  command: { type: "string" },
  wait: { type: "boolean" },
  contains: { type: "string" },
  tail: { type: "string" },
  attrs: { type: "boolean" },
  text: { type: "string" },
  paste: { type: "string" },
  enter: { type: "boolean" },
  key: { type: "string" },
  "if-input": { type: "string" },
  "timeout-ms": { type: "string" },
  any: { type: "string" },
  after: { type: "string" },
  "quiet-ms": { type: "string" },
  cols: { type: "string" },
  rows: { type: "string" },
} as const;

const screen = ["tail", "attrs"] as const;

export type Transport = "local" | "remote";
export const defaultCliObservationTimeoutMs = 60_000;
const both = ["local", "remote"] as const;
const remote = ["remote"] as const;
const local = ["local"] as const;

const terminalListHelp = `Both sessions (registered) and ended (recent exits) list id, workspaceId and name.
In sessions, state tracks the terminal and webStatus tracks recording. A terminal
with state=ended still occupies a slot until cleanup finishes.
status is the program report, with state, title, body, receivedAt and optional app.
An empty programId means the main program. Other IDs identify subtasks.
In sessions, programStatus=null or programStatus.records=0 means no current report.
In ended, status is history. There is no question left to answer. Check endedAt,
exitCode (null if unknown) and explicit (true if the pane was alive when
the session was explicitly ended).
lastInputAt and lastOutputAt show the latest activity. In sessions, a missing time
means "never" unless activityUnavailable is true. Activity, report and exit times
use UTC in text and the device's Unix timestamps in milliseconds in JSON.
`;

const waitOutcomeHelp = `The CLI exits 0 even if the program fails or the wait returns reason=timeout
with a screen. Check result.reason. Only ended gives result.exitCode.
A timeout without a screen reply (error.code=timeout) exits 1.
Timing out does not stop the program.
--timeout-ms sets the total wait (default ${defaultCliObservationTimeoutMs}ms). Use a positive safe
integer. Each device wait lasts at most ${maxTerminalTimeoutMs}ms.
`;

const observationHelp = `A program can report done even if the task failed, or be busy without a report.
Text stdout contains only physical terminal lines, tail first. Metadata, positions,
wrapped 0-based line indices and requested named attrs go to stderr. --json keeps
all lines and metadata in one structured stdout result. Attributes use cell columns.
--tail N includes up to N lines of normal scrollback (0..${limits.terminalHistoryLines}).
--attrs includes non-default styles.
With reason=ended, exitCode is null if unknown. explicit=true means the pane was
alive when the session was explicitly ended. It does not prove all processes
exited. explicit=false includes unknown causes of exit.
Only the final screen is retained. --tail has no effect. screenOmitted counts
discarded rows at the top. Text diagnostics show snapshot=unavailable if missing.
snapshotError warns of incomplete output. An explicit stop can also miss the
last output without an error. Write full output to a workspace file if needed.
`;

const fileTargetHelp = `Use --device D --workspace W, or defaults in cwd .kiteline.json.
Ignores a cwd default session; rejects explicit --session.
PATH is workspace-relative, uses / separators and cannot contain .. segments.
`;

export interface WorkspaceSelection {
  kind: "workspace";
  device?: string;
  workspace?: string;
}
export interface SessionSelection {
  kind: "session";
  device?: string;
  workspace?: string;
  session?: string;
}
export interface DeviceSelection {
  kind: "device";
  device?: string;
}
export type TargetSelection = WorkspaceSelection | SessionSelection | DeviceSelection;

interface TargetDefinition<T> {
  options: Readonly<Record<Transport, readonly OptionName[]>>;
  help?: Readonly<Record<Transport, string>>;
  select(raw: RawOptions, transport: Transport, command: string): T;
}

interface DescribedTarget<T> extends TargetDefinition<T> {
  help: Readonly<Record<Transport, string>>;
}

const noTarget: TargetDefinition<undefined> = {
  options: { local: [], remote: [] },
  select: () => undefined,
};

const deviceTarget: TargetDefinition<DeviceSelection> = {
  options: { local: [], remote: ["device"] },
  select: (raw) => ({ kind: "device", device: raw.device }),
};

function requireLocalWorkspace(raw: RawOptions, transport: Transport, command: string): void {
  if (transport === "local" && raw.workspace === undefined) {
    throw new CliInputError("invalid_argument", `${command} requires an explicit --workspace.`);
  }
}

const workspaceTarget: DescribedTarget<WorkspaceSelection> = {
  options: { local: ["workspace"], remote: ["device", "workspace"] },
  help: {
    local: "Requires explicit --workspace W.\n",
    remote: "Use --device D --workspace W, or defaults in cwd .kiteline.json.\n",
  },
  select: (raw, transport, command) => {
    requireLocalWorkspace(raw, transport, command);

    return { kind: "workspace", device: raw.device, workspace: raw.workspace };
  },
};

const listTarget: TargetDefinition<WorkspaceSelection | { kind: "allLocal" }> = {
  ...workspaceTarget,
  help: {
    local: "Use --workspace W to list one workspace; omitting it lists all local terminals.\n",
    remote: workspaceTarget.help.remote,
  },
  select: (raw, transport, command) => {
    if (transport === "local" && raw.workspace === undefined) {
      return { kind: "allLocal" };
    }

    return workspaceTarget.select(raw, transport, command);
  },
};

const sessionTarget: DescribedTarget<SessionSelection> = {
  options: { local: ["workspace", "session"], remote: ["device", "workspace", "session"] },
  help: {
    local: `Use --workspace W --session S. Workspace defaults to KITELINE_WORKSPACE_ID.
Session reads default to KITELINE_SESSION_ID.
Environment IDs identify a pane; they are not credentials. No --device is accepted.
`,
    remote: `Use --device D --workspace W --session S, or defaults in cwd .kiteline.json.
Full IDs come from targets and terminal list. Explicit options override this call.
`,
  },
  select: (raw) => ({
    kind: "session",
    device: raw.device,
    workspace: raw.workspace,
    session: raw.session,
  }),
};

const explicitSessionHelp =
  "Requires explicit --session; saved and environment session IDs cannot select this action.\n";

const explicitSessionTarget: TargetDefinition<SessionSelection> = {
  ...sessionTarget,
  help: {
    local: "Requires explicit --workspace W --session S.\n",
    remote: sessionTarget.help.remote + explicitSessionHelp,
  },
  select: (raw, transport, command) => {
    if (raw.session === undefined) {
      throw new CliInputError("invalid_argument", `${command} requires an explicit --session.`);
    }

    requireLocalWorkspace(raw, transport, command);

    return sessionTarget.select(raw, transport, command);
  },
};

const webTarget: TargetDefinition<WorkspaceSelection | SessionSelection> = {
  ...sessionTarget,
  select: (raw, transport, command) => {
    if (raw.path === undefined) {
      return sessionTarget.select(raw, transport, command);
    }

    if (raw.session !== undefined) {
      throw new CliInputError("invalid_argument", "--path cannot be combined with --session");
    }

    return workspaceTarget.select(raw, transport, command);
  },
};

const fileTarget: TargetDefinition<WorkspaceSelection> = {
  ...workspaceTarget,
  help: { local: fileTargetHelp, remote: fileTargetHelp },
};

const localMaintenanceHelp =
  process.platform === "win32"
    ? `Windows maintenance (PowerShell, use absolute paths for both directories):
  powershell.exe -NoProfile -ExecutionPolicy Bypass -File NEW_PACKAGE\\bin\\kiteline-agent.ps1 install --user USER [--data-dir PATH] [--run-dir PATH]
  powershell.exe -NoProfile -ExecutionPolicy Bypass -File NEW_PACKAGE\\bin\\kiteline-agent.ps1 upgrade --archive RELEASE.zip [--yes]
  powershell.exe -NoProfile -ExecutionPolicy Bypass -File (Join-Path ([Environment]::GetFolderPath('CommonApplicationData')) 'kiteline-agent/kiteline-agent.ps1') uninstall [--yes]`
    : `  NEW_PACKAGE/bin/kiteline-agent install --user USER
  NEW_PACKAGE/bin/kiteline-agent upgrade --archive RELEASE.tar.gz [--yes]
  kiteline-agent uninstall [--yes]`;

export const cliEntries = {
  local: {
    launcher: "kiteline-agent",
    description: "local access through the running agent's IPC",
    versionAlone: true,
    rootHelpAlias: "-h",
    help: `No command starts the agent except run.
Terminal list includes all local terminals unless --workspace is given.
Create and workspace removal require --workspace. Send and end require --workspace and --session.
Snapshot and wait default to KITELINE_WORKSPACE_ID and KITELINE_SESSION_ID.
Local IPC authenticates the OS user; environment IDs are not credentials.`,
    footer: `
These commands have no --help or --json option. --yes skips confirmation.
For upgrade, keep the matching .sha256 file next to the archive.
Usage: kiteline-agent bind --server HTTP_OR_HTTPS_ORIGIN [--if-unbound]
${localMaintenanceHelp}
`,
  },
  remote: {
    launcher: "kiteline",
    description: "remote access to shared workspaces",
    versionAlone: false,
    rootHelpAlias: undefined,
    help: `Use targets to find authorized device and workspace IDs, including offline devices.
Only cwd .kiteline.json supplies defaults: {"device":"D","workspace":"W","session":"S"}.
Explicit options override them for one call. The here command ignores this file
and returns the program's exit code (3 if unknown, 0 on detach or cancellation).
Settings → CLI setup → CLI credentials issues tokens. KITELINE_URL and
KITELINE_TOKEN must be supplied together; they override ~/.kiteline/credentials.json.
KITELINE_CLI_HOME changes that directory. Logout revokes the active token.`,
    footer: "",
  },
};

export interface CommandHelp {
  transports: readonly Transport[];
  description: string;
  syntax: string | Readonly<Record<Transport, string>>;
  details: string;
  json?: false;
  localDetails?: string;
}

type CommandRoute =
  | "auth"
  | "metadata"
  | "workspace"
  | "terminal"
  | "attach"
  | "here"
  | "files"
  | "web"
  | "runtime"
  | "guide";

type OptionName = keyof typeof options;

type ParsedCommand<C extends string, R extends CommandRoute, T, P> = P & {
  command: C;
  route: R;
  target: T;
  json?: boolean;
};

interface Command<C extends string, R extends CommandRoute, T, P> extends CommandHelp {
  name: C;
  route: R;
  target: TargetDefinition<T>;
  options: readonly OptionName[];
  positional?: "optional" | "required" | "program";
  parse(raw: RawOptions, positionals: string[], transport: Transport): ParsedCommand<C, R, T, P>;
}

function defineCommand<
  const C extends string,
  const R extends CommandRoute,
  T,
  const O extends readonly OptionName[],
  P,
>(
  name: C,
  definition: CommandHelp & {
    route: R;
    target: TargetDefinition<T>;
    options: O;
    positional?: "optional" | "required" | "program";
    parameters(raw: Pick<RawOptions, O[number]>, positionals: string[]): P;
  },
): Command<C, R, T, P> {
  return {
    ...definition,
    name,
    parse(raw, positionals, transport) {
      return {
        ...definition.parameters(raw, positionals),
        command: name,
        route: definition.route,
        target: definition.target.select(raw, transport, name),
        json: raw.json,
      };
    },
  };
}

function emptyParameters(): { params?: never } {
  return {};
}

export const commands = [
  defineCommand("auth login", {
    route: "auth",
    transports: remote,
    target: noTarget,
    options: ["server", "token-stdin"],
    description: "Import a Web-issued CLI credential",

    syntax: `auth login --server ORIGIN [--token-stdin]`,
    details: `Import a token from Settings → CLI setup → CLI credentials. Use a private TTY:
the prompt displays your token. Use --token-stdin for a pipe.
The result describes the saved credential (source=file). KITELINE_URL and
KITELINE_TOKEN override it. Use auth status to check the active credential.
`,
    parameters: (raw) => ({ server: raw.server, tokenStdin: raw["token-stdin"] }),
  }),
  defineCommand("auth status", {
    route: "auth",
    transports: remote,
    target: noTarget,
    options: [],
    description: "Inspect current access",

    syntax: `auth status`,
    details: `Show the active credential's server, source (file or environment), id, name,
deviceIds and expiresAt (null for no expiry).
`,
    parameters: emptyParameters,
  }),
  defineCommand("auth logout", {
    route: "auth",
    transports: remote,
    target: noTarget,
    options: [],
    description: "Revoke current access",

    syntax: `auth logout`,
    details: `Revoke the active credential. A successful result includes revoked=true and
source. With source=file, the saved credential is removed. With source=environment,
clear KITELINE_URL and KITELINE_TOKEN yourself. Any saved credential remains.
`,
    parameters: emptyParameters,
  }),
  defineCommand("targets", {
    route: "metadata",
    transports: both,
    target: noTarget,
    options: [],
    description: "List device and workspace IDs",

    syntax: `targets`,
    details: `List authorized devices, including offline devices. Each entry in result.devices
has an id, name and status. Its workspaces (id, name and path) come from the
last device snapshot.
`,
    localDetails: `List the local device in result.devices with its id and workspaces
(id, name and path).
`,
    parameters: emptyParameters,
  }),
  defineCommand("guide", {
    route: "guide",
    transports: both,
    target: noTarget,
    options: [],
    description: "Read the agent workflow guide",

    syntax: "guide",
    details: "Read the workflow guide shipped with this binary. --json returns result.markdown.\n",
    parameters: emptyParameters,
  }),
  defineCommand("workspace list", {
    route: "workspace",
    transports: both,
    target: deviceTarget,
    options: [],
    description: "List workspaces",

    syntax: { local: "workspace list", remote: "workspace list [--device D]" },
    details: `List id, name and path for each entry in result.workspaces. Remote results
come from the device snapshot, including offline devices.
`,
    parameters: emptyParameters,
  }),
  defineCommand("workspace add", {
    route: "workspace",
    transports: local,
    target: noTarget,
    options: ["name"],
    description: "Register an existing directory",

    syntax: "workspace add [PATH] [--name NAME]",
    details: `Register an existing directory, defaulting to the current directory.
Returns id, name and path. Does not create a worktree.
`,
    parameters: (raw, positionals) => ({ path: positionals[2], name: raw.name }),
    positional: "optional",
  }),
  defineCommand("workspace remove", {
    route: "workspace",
    transports: local,
    target: workspaceTarget,
    options: [],
    description: "Remove a workspace registration",

    syntax: "workspace remove --workspace W",
    details: `Remove the registration and keep the files. Returns result.removed on success or
busy while the workspace has registered terminals.
`,
    parameters: emptyParameters,
  }),
  defineCommand("shortcuts list", {
    route: "metadata",
    transports: both,
    target: deviceTarget,
    options: [],
    description: "List terminal shortcuts",

    syntax: { local: "shortcuts list", remote: "shortcuts list [--device D]" },
    details: "List id, name and command for each entry in result.shortcuts.\n",
    parameters: emptyParameters,
  }),
  defineCommand("terminal list", {
    route: "terminal",
    transports: both,
    target: listTarget,
    options: [],
    description: "List active and recently ended terminals",

    syntax: `terminal list`,
    details: `Ignores a cwd default session and rejects explicit --session.
${terminalListHelp}In sessions, pendingNotice is an outstanding notification. In ended, lastNotice
is history and may already have been cleared.
`,
    localDetails: `${terminalListHelp}lastNotice is history and may already have been cleared.\n`,
    parameters: emptyParameters,
  }),
  defineCommand("terminal create", {
    route: "terminal",
    transports: both,
    target: workspaceTarget,
    options: ["name", "shortcut", "command", "wait", "timeout-ms", ...screen],
    description: "Create a terminal; optionally wait for its exit",

    syntax: `terminal create [--name NAME] [--shortcut ID | --command STRING]
                [--wait [--timeout-ms N] [--tail N] [--attrs]]`,
    details: `Quote STRING for the calling shell. The device passes it unchanged to the
configured shell (POSIX login shell -lc, PowerShell -NoLogo -Command on Windows).
It uses the agent's environment. Caller variables are not sent. Startup output
shares the screen with command output. Without --wait, result.id is the session ID.

--wait waits for terminal exit. It prints sessionId=ID to stderr as soon as creation
is confirmed. Keep stderr separate from JSON stdout, which holds the final result.
${waitOutcomeHelp}For a successful command, require CLI exit 0, outcome=succeeded, result.reason=ended
and result.exitCode=0. Only the final screen is retained after exit. See terminal
wait --help for --tail, --attrs and screen fields.

If observation fails after creation, outcome is partial. Both timeout and partial
keep result.sessionId and result.session. Run the printed verification command to
continue waiting. Repeating create could start a second copy.
If creation returns unknown, the program may have run even with error code
unsupported. Run both printed checks when available, even if terminal list is
empty. The session check uses terminal wait if you requested --wait, otherwise
terminal snapshot. In JSON, look for verification, sessionVerification and
verificationNote at the top level.
`,
    parameters: parseCreate,
  }),
  defineCommand("terminal end", {
    route: "terminal",
    transports: both,
    target: explicitSessionTarget,
    options: [],
    description: "End an explicitly selected terminal without confirmation",

    syntax: `terminal end --session S`,
    details: `End the session immediately, without confirmation. On Linux and macOS,
programs that ignore hangups can keep running. Check before restarting them.
If the outcome is partial and result.ended is true, the session ended
but tmux cleanup failed. Run terminal end again to retry cleanup.
`,
    parameters: emptyParameters,
  }),
  defineCommand("here", {
    route: "here",
    transports: remote,
    target: noTarget,
    options: ["name"],
    positional: "program",
    description: "Start or resume a terminal in the current local project",
    json: false,
    syntax: "here\nhere [--name NAME] -- PROGRAM [ARG...]",
    details: `Requires a local agent, a CLI login to its server, and stdin and stdout TTYs.
Select a workspace and a terminal or new Shell. Ignore .kiteline.json.
Resume from anywhere inside the same workspace, even if the launch folder is gone.
After --, run PROGRAM with its exact arguments in the agent environment.
Ctrl+B d detaches. Detaching or cancelling the selection returns 0.
When the program ends, here returns its exit code or 3 if the code is unknown.
Run here again to reconnect.
`,
    parameters: (raw, positionals) => {
      const [, executable, ...args] = positionals;

      if (executable === undefined) {
        if (raw.name !== undefined) {
          throw new AppError("invalid_argument", "--name requires -- PROGRAM [ARG...]");
        }

        return {};
      }

      const name = raw.name ?? basename(executable);

      return {
        name: string(name, "terminal name", limits.nameLength),
        program: { executable: string(executable, "program"), args },
      };
    },
  }),
  defineCommand("terminal attach", {
    route: "attach",
    transports: remote,
    target: sessionTarget,
    options: [],
    description: "Interact with an existing terminal",
    json: false,

    syntax: `terminal attach`,
    details: `Interact with an existing running terminal. Requires stdin and stdout TTYs.\nCtrl+B d detaches; Ctrl+B [ opens tmux history; Ctrl+B Ctrl+B sends the prefix.\nInput and size are shared with Web. Attached input advances --if-input.\nSlow output can end this connection; run attach again to reconnect.\nExit 0 means detached and local output drained, not the last remote command status.\n`,
    parameters: emptyParameters,
  }),
  defineCommand("terminal snapshot", {
    route: "terminal",
    transports: both,
    target: sessionTarget,
    options: [...screen],
    description: "Read the screen and reported program status",

    syntax: `terminal snapshot [--tail N] [--attrs]`,
    details: `With reason=full, use result.position (EPOCH:SEQ) for wait --after and
result.input (EPOCH:INPUTSEQ) for send --if-input. Read result.programStatus
for current reports. On recording_unavailable, the device restores recording
automatically.
${observationHelp}`,
    parameters: (raw) => ({ params: parseScreen(raw) }),
  }),
  defineCommand("terminal send", {
    route: "terminal",
    transports: both,
    target: explicitSessionTarget,
    options: ["text", "paste", "enter", "key", "if-input", "timeout-ms"],
    description: "Send explicitly targeted input",

    syntax: `terminal send (--text TEXT | --paste TEXT) [--enter] [--if-input EPOCH:INPUTSEQ] [--timeout-ms N]\nterminal send --key KEY [--if-input EPOCH:INPUTSEQ] [--timeout-ms N]`,
    details: `Keys: ${terminalKeys.join(", ")}. --key cannot use --enter.
--text sends literal text. --paste uses bracketed paste when enabled. Line breaks
can run commands even without --enter, which appends Enter to the same input.
No stdin is read. For prompts in interactive editors, try --paste with --enter
and check that the program accepted the prompt.
Read the screen and leave other people's drafts alone. Use --if-input EPOCH:INPUTSEQ
from this session's snapshot.input. Web, CLI and attached tmux input count. A stale
condition rejects the entire request, including Enter. On conflict read the new
screen before deciding what to do. Never advance the position just to retry.
Success means the input was queued. Check the screen for acceptance and completion.
Use result.input for the new input position and result.before (EPOCH:SEQ) for
terminal wait --after.
Timeout: 1..${maxTerminalTimeoutMs}ms, default ${defaultTerminalOperationTimeoutMs}ms.
Even on timeout or an unknown result, input may have been sent. Check before retrying.
No automatic resend or waiting. recording_unavailable starts recovery on the device.
`,
    parameters: (raw) => ({ params: parseSend(raw) }),
  }),
  defineCommand("terminal wait", {
    route: "terminal",
    transports: both,
    target: sessionTarget,
    options: [...screen, "after", "any", "quiet-ms", "timeout-ms", "contains"],
    description: "Wait for activity, reported status or exit",

    syntax: `terminal wait [--timeout-ms N] [--tail N] [--attrs]
terminal wait --after EPOCH:SEQ [--quiet-ms N] [--timeout-ms N] [--tail N] [--attrs]
terminal wait --any SID=EPOCH:SEQ,SID=EPOCH:SEQ [--quiet-ms N] [--timeout-ms N] [--tail N] [--attrs]
terminal wait --contains TEXT [--timeout-ms N] [--tail N] [--attrs]`,
    details: `By default, wait for terminal exit. Only this mode keeps waiting through
recording_unavailable. A device reported offline fails immediately.
${waitOutcomeHelp}After a timeout or observation failure, use the printed verification command
to continue from the original position.

--after starts at result.before from send or result.position from snapshot.
Look for report (result.record), notice (result.notice), quiet or ended.
A report may include a notice too. Reports can be withdrawn. Check
result.snapshot.programStatus and the screen for the current state.
quiet means output after the position followed by silence for --quiet-ms
(${defaultTerminalQuietMs}ms by default, 1..${maxTerminalQuietMs}ms). It does not prove completion.
After handling an event, wait from result.snapshot.position to avoid repeats.
On reset, the recording changed. Inspect the new screen before continuing.

--any waits on up to ${limits.pendingRequestsPerDevice} distinct sessions in one workspace on one device.
Give each its own position. Omit --session and --after. The first reply ends
the wait, even on error. Advance only the position for result.sessionId. Drop
ended sessions. Remote waits use one request slot per session and return busy
when all slots are in use.

--contains returns matched for text on the current screen, including old text
or echoed input. Soft wraps are joined. Overwritten text can be missed.
Do not combine it with --after, --any or --quiet-ms.

${observationHelp}`,
    parameters: parseWait,
  }),
  defineCommand("terminal resize", {
    route: "terminal",
    transports: remote,
    target: sessionTarget,
    options: ["cols", "rows", "timeout-ms"],
    description: "Resize the shared terminal",

    syntax: `terminal resize --cols N --rows N [--timeout-ms N]`,
    details: `Resize the terminal for everyone. Returns cols (1..${limits.terminalMaxCols}) and rows (1..${limits.terminalMaxRows}).
--timeout-ms accepts 1..${maxTerminalTimeoutMs}ms, default ${defaultTerminalOperationTimeoutMs}ms.
If the outcome is unknown, check the terminal size before retrying.
`,
    parameters: (raw) => ({ params: parseResize(raw) }),
  }),
  defineCommand("terminal recover", {
    route: "terminal",
    transports: remote,
    target: sessionTarget,
    options: [],
    description: "Request recorder recovery",

    syntax: `terminal recover`,
    details: `The device recovers recording automatically. Request an immediate check and
show the current webStatus. Use terminal list or snapshot to check availability
afterward. Rebuilding the recording changes epoch. Recovery never resends input.
`,
    parameters: emptyParameters,
  }),
  defineCommand("files download", {
    route: "files",
    transports: remote,
    target: fileTarget,
    options: ["output"],
    description: "Download into a new local file",

    syntax: `files download PATH --output LOCAL`,
    details: `Stream the remote file into a new local file; an existing LOCAL is never overwritten.\nFailure may leave an empty or partial LOCAL. Download follows a leaf symlink.\nSuccess returns path, output and size; file bytes are not JSON output.\n`,
    parameters: parseDownload,
    positional: "required",
  }),
  defineCommand("files upload", {
    route: "files",
    transports: remote,
    target: fileTarget,
    options: ["file", "replace-version"],
    description: "Create or explicitly replace a remote file",

    syntax: `files upload PATH --file LOCAL [--replace-version VERSION]`,
    details: `Stream a local regular file. The remote parent directory must exist.
By default, create only. An existing target conflicts.
To choose replacement after conflict, copy error.details.current.targetVersion
from the error into --replace-version. VERSION is not a download revision.
Replacement checks the current target. A leaf symlink is replaced, not followed.
An unknown result may have published the file. Check through the terminal or
download before deciding to repeat. Success returns path and size.
`,
    parameters: parseUpload,
    positional: "required",
  }),
  defineCommand("web url", {
    route: "web",
    transports: remote,
    target: webTarget,
    options: ["path"],
    description: "Print a terminal or file Web URL",

    syntax: `web url [--path PATH]`,
    details: `Print the terminal's web address (result.url in JSON) after checking its workspace
and session. Open it and click the terminal display to focus input.
With --path, check the workspace and print a file link without checking file
existence or version. Use a workspace-relative path with / separators and no ..
segments. --path ignores a default session and rejects explicit --session.
This command does not open a browser or change focus.
`,
    parameters: (raw) => ({ path: filePath(raw.path) }),
  }),
  defineCommand("check", {
    route: "runtime",
    transports: local,
    target: noTarget,
    options: [],
    description: "Check prerequisites",
    syntax: "check",
    details: "Check prerequisites without starting the agent. Success returns passed=true.\n",
    parameters: emptyParameters,
  }),
  defineCommand("doctor", {
    route: "runtime",
    transports: local,
    target: noTarget,
    options: [],
    description: "Diagnose the running local agent",

    syntax: "doctor",
    details: `Check the installation and configuration. If the agent is reachable, check
its runtime, connection and terminal recorder too. Each entry in result.items
has a name, status (ok, warn or error) and detail. An item with status=error
makes doctor exit 1.
`,
    parameters: emptyParameters,
  }),
  defineCommand("run", {
    route: "runtime",
    transports: local,
    target: noTarget,
    options: [],
    description: "Run the device agent",
    json: false,
    syntax: "run",
    details: "Run the device agent in the foreground.\n",
    parameters: emptyParameters,
  }),
] as const;

export type CommandPlan =
  | ReturnType<(typeof commands)[number]["parse"]>
  | { command: "help"; requestedCommand: string }
  | { command: "version" };
export type TerminalPlan = Extract<CommandPlan, { route: "terminal" }>;
export type CreatePlan = Extract<TerminalPlan, { command: "terminal create" }>;
export type HerePlan = Extract<CommandPlan, { command: "here" }>;
export type AttachPlan = Extract<CommandPlan, { route: "attach" }>;
export type FilePlan = Extract<CommandPlan, { route: "files" }>;
export type WebUrlPlan = Extract<CommandPlan, { route: "web" }>;

type SessionParams<M extends "sessions.snapshot" | "sessions.send" | "sessions.resize"> = Omit<
  RpcParams<M>,
  "workspaceId" | "sessionId"
>;

type TimedScreen = ScreenOptions & { timeoutMs: number };

export type WaitParameters = TimedScreen &
  (
    | { mode: "exit" }
    | { mode: "contains"; contains: string }
    | { mode: "attention"; after: TerminalPosition; quietMs: number }
  );

export interface WaitAnchor {
  sessionId: string;
  after: TerminalPosition;
}

export type WaitAny = TimedScreen & {
  mode: "any";
  anchors: WaitAnchor[];
  quietMs: number;
};

function filePath(value: string | undefined): string | undefined {
  if (value === undefined) {
    return undefined;
  }

  const path = string(value, "PATH");

  if (posix.isAbsolute(path) || path.split("/").includes("..")) {
    throw new AppError(
      "invalid_argument",
      "PATH must be relative to the workspace without .. segments",
    );
  }

  return posix.normalize(path).replace(/\/$/, "") || ".";
}

function optionValue<T>(name: string, parseValue: () => T): T {
  try {
    return parseValue();
  } catch (error) {
    if (error instanceof AppError) {
      throw new AppError(error.code, `--${name}: ${error.message}`, error.details);
    }

    throw error;
  }
}

function numberOption(value: string, name: string, parseValue: (value: unknown) => number): number;
function numberOption(
  value: string | undefined,
  name: string,
  parseValue: (value: unknown) => number,
): number | undefined;

function numberOption(
  value: string | undefined,
  name: string,
  parseValue: (value: unknown) => number,
): number | undefined {
  if (value === undefined) {
    return undefined;
  }

  if (!/^\d+$/.test(value)) {
    throw new AppError("invalid_argument", `--${name} must contain only decimal digits`);
  }

  return optionValue(name, () => parseValue(Number(value)));
}

function positionParts(value: string): { epoch: string; seq: number } {
  const match = /^([^:]+):(\d+)$/.exec(value);

  if (!match) {
    throw new AppError("invalid_argument", "Expected a position in EPOCH:SEQ format");
  }

  return { epoch: match[1]!, seq: Number(match[2]) };
}

function inputPosition(value: string): ReturnType<typeof parseInputPosition> {
  return optionValue("if-input", () => {
    const { epoch, seq } = positionParts(value);

    return parseInputPosition({ epoch, inputSeq: seq });
  });
}

type ParsedArguments = ReturnType<
  typeof parseArgs<{
    args: string[];
    options: typeof options;
    allowPositionals: true;
    tokens: true;
  }>
>;

function parseArguments(argv: string[]): ParsedArguments {
  let parsed;

  try {
    parsed = parseArgs({ args: argv, options, allowPositionals: true, tokens: true });
  } catch (error) {
    throw new AppError("invalid_argument", error instanceof Error ? error.message : String(error));
  }

  return parsed;
}

type RawOptions = ParsedArguments["values"];

function parseSend(raw: RawOptions): SessionParams<"sessions.send"> {
  if (raw.key !== undefined && raw.enter) {
    throw new AppError("invalid_argument", "--enter cannot be combined with --key");
  }

  const inputs: RpcParams<"sessions.send">["input"][] = [];

  if (raw.key !== undefined) {
    inputs.push({ type: "key", key: optionValue("key", () => parseTerminalKey(raw.key)) });
  }

  if (raw.paste !== undefined) {
    inputs.push({ type: "paste", text: raw.paste, enter: raw.enter });
  }

  if (raw.text !== undefined) {
    inputs.push({ type: "text", text: raw.text, enter: raw.enter });
  }

  const input = inputs[0];

  if (inputs.length !== 1 || !input) {
    throw new AppError(
      "invalid_argument",
      "send requires exactly one of --text, --paste, or --key",
    );
  }

  return {
    input,
    ifInput: raw["if-input"] === undefined ? undefined : inputPosition(raw["if-input"]),
    timeoutMs: numberOption(raw["timeout-ms"], "timeout-ms", parseTerminalTimeoutMs),
  };
}

function observationTimeout(value: unknown): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1) {
    throw new AppError(
      "invalid_argument",
      "Observation timeout must be a positive safe integer in ms",
    );
  }

  return value;
}

function parseAnchors(value: string): WaitAnchor[] {
  const anchors = string(value, "--any")
    .split(",")
    .map((entry) => {
      const [sessionId, position, extra] = entry.split("=");

      if (!sessionId || !position || extra !== undefined) {
        throw new AppError("invalid_argument", "--any requires SID=EPOCH:SEQ per session");
      }

      return {
        sessionId: string(sessionId, "session ID"),
        after: optionValue("any", () => parseTerminalPosition(positionParts(position))),
      };
    });

  if (anchors.length > limits.pendingRequestsPerDevice) {
    throw new AppError(
      "invalid_argument",
      `--any accepts at most ${limits.pendingRequestsPerDevice} sessions`,
    );
  }

  if (new Set(anchors.map(({ sessionId }) => sessionId)).size !== anchors.length) {
    throw new AppError("invalid_argument", "Duplicate session in --any");
  }

  return anchors;
}

function parseWait(raw: RawOptions): { params: WaitParameters } | { any: WaitAny } {
  const observation = {
    ...parseScreen(raw),
    timeoutMs:
      numberOption(raw["timeout-ms"], "timeout-ms", observationTimeout) ??
      defaultCliObservationTimeoutMs,
  };

  if (raw.any !== undefined && (raw.session !== undefined || raw.after !== undefined)) {
    throw new AppError("invalid_argument", "--any rejects --session and --after");
  }

  if (raw.contains !== undefined) {
    if (raw.after !== undefined || raw.any !== undefined || raw["quiet-ms"] !== undefined) {
      throw new AppError("invalid_argument", "--contains rejects --after, --any and --quiet-ms");
    }

    return {
      params: { mode: "contains", contains: string(raw.contains, "--contains"), ...observation },
    };
  }

  const quietMs =
    numberOption(raw["quiet-ms"], "quiet-ms", parseTerminalQuietMs) ?? defaultTerminalQuietMs;

  if (raw.any !== undefined) {
    return { any: { mode: "any", anchors: parseAnchors(raw.any), quietMs, ...observation } };
  }

  if (raw.after !== undefined) {
    const after = raw.after;

    return {
      params: {
        mode: "attention",
        after: optionValue("after", () => parseTerminalPosition(positionParts(after))),
        quietMs,
        ...observation,
      },
    };
  }

  if (raw["quiet-ms"] !== undefined) {
    throw new AppError("invalid_argument", "--quiet-ms requires --after or --any");
  }

  return { params: { mode: "exit", ...observation } };
}

function parseResize(raw: RawOptions): SessionParams<"sessions.resize"> {
  if (raw.cols === undefined || raw.rows === undefined) {
    throw new AppError("invalid_argument", "resize requires --cols and --rows");
  }

  return {
    cols: numberOption(raw.cols, "cols", parseTerminalCols),
    rows: numberOption(raw.rows, "rows", parseTerminalRows),
    timeoutMs: numberOption(raw["timeout-ms"], "timeout-ms", parseTerminalTimeoutMs),
  };
}

function parseScreen(raw: RawOptions): SessionParams<"sessions.snapshot"> {
  return { tail: numberOption(raw.tail, "tail", parseTerminalTail), attrs: raw.attrs };
}

function parseCreate(raw: RawOptions): {
  params: Omit<RpcParams<"sessions.create">, "workspaceId">;
  wait?: boolean;
  observation: { timeoutMs: number; tail?: number; attrs?: boolean };
} {
  if (raw.command !== undefined && raw.shortcut !== undefined) {
    throw new AppError("invalid_argument", "--command cannot be combined with --shortcut");
  }

  const observation = {
    ...parseScreen(raw),
    timeoutMs: numberOption(raw["timeout-ms"], "timeout-ms", observationTimeout),
  };

  if (
    !raw.wait &&
    (observation.timeoutMs !== undefined ||
      observation.tail !== undefined ||
      observation.attrs !== undefined)
  ) {
    throw new AppError("invalid_argument", "--timeout-ms, --tail and --attrs require --wait");
  }

  return {
    params: { name: raw.name, shortcutId: raw.shortcut, command: raw.command },
    wait: raw.wait,
    observation: {
      ...observation,
      timeoutMs: observation.timeoutMs ?? defaultCliObservationTimeoutMs,
    },
  };
}

function parseDownload(raw: RawOptions, positionals: string[]): { path: string; output: string } {
  return { path: string(filePath(positionals[2]), "PATH"), output: string(raw.output, "--output") };
}

function parseUpload(
  raw: RawOptions,
  positionals: string[],
): { path: string; file: string; replaceVersion?: string } {
  return {
    path: string(filePath(positionals[2]), "PATH"),
    file: string(raw.file, "--file"),
    replaceVersion:
      raw["replace-version"] === undefined
        ? undefined
        : string(raw["replace-version"], "--replace-version"),
  };
}

export function parse(argv: string[], transport: Transport = "remote"): CommandPlan {
  try {
    return parseCommand(argv, transport);
  } catch (error) {
    throw CliInputError.from(error);
  }
}

function parseCommand(argv: string[], transport: Transport): CommandPlan {
  const entry = cliEntries[transport];
  const normalized = argv.length === 1 && argv[0] === entry.rootHelpAlias ? ["--help"] : argv;
  const { values: raw, positionals, tokens } = parseArguments(normalized);

  const definition = commands.find((entry) => {
    if (!entry.transports.includes(transport)) {
      return false;
    }

    const command = entry.positional
      ? positionals.slice(0, entry.name.split(" ").length)
      : positionals;

    return command.join(" ") === entry.name;
  });

  const requestedCommand = definition?.name ?? positionals.join(" ");

  if (raw.help && raw.version) {
    throw new AppError("invalid_argument", "--help cannot be combined with --version");
  }

  if (raw.version && entry.versionAlone && argv.length !== 1) {
    throw new AppError("invalid_argument", "--version must be used by itself");
  }

  if (raw.help || argv.length === 0) {
    return { command: "help", requestedCommand };
  }

  if (raw.version && !positionals.length) {
    return { command: "version" };
  }

  if (!definition) {
    throw new AppError(
      "invalid_argument",
      `Unknown command: ${requestedCommand || "(none)"}. Use --help.`,
    );
  }

  const seen = new Set<OptionName>();

  for (const token of tokens) {
    if (token.kind !== "option") {
      continue;
    }

    if (seen.has(token.name)) {
      throw new AppError("invalid_argument", `--${token.name} may only be specified once`);
    }

    seen.add(token.name);
    if (
      token.name !== "json" &&
      !definition.options.includes(token.name) &&
      !definition.target.options[transport].includes(token.name)
    ) {
      throw new AppError(
        "invalid_argument",
        `--${token.name} is not valid for ${requestedCommand}`,
      );
    }
  }

  if (
    definition.positional === "optional" &&
    positionals.length > definition.name.split(" ").length + 1
  ) {
    throw new AppError("invalid_argument", `${definition.name} accepts at most one PATH`);
  }

  if (
    definition.positional === "required" &&
    positionals.length !== definition.name.split(" ").length + 1
  ) {
    throw new AppError("invalid_argument", `${definition.name} requires exactly one PATH`);
  }

  if (definition.positional === "program") {
    const separator = tokens.findIndex((token) => token.kind === "option-terminator");
    const before = separator === -1 ? tokens : tokens.slice(0, separator);
    const words = before.filter((token) => token.kind === "positional");

    if (words.length !== 1 || (separator !== -1 && positionals.length === 1)) {
      throw new AppError("invalid_argument", "Use here [--name NAME] -- PROGRAM [ARG...]");
    }
  }

  if (definition.json === false && raw.json) {
    throw new AppError("invalid_argument", `${definition.name} does not accept --json`);
  }

  return definition.parse(raw, positionals, transport);
}

export function help(command = "", transport: Transport = "remote"): string {
  const available: [string, CommandHelp][] = commands
    .filter((definition) => definition.transports.includes(transport))
    .map((definition) => [definition.name, definition]);

  if (transport === "local") {
    available.push(...Object.entries(scheduleCommands));
  }

  const entry = cliEntries[transport];
  const title = entry.launcher;
  const exact = available.find(([name]) => name === command);

  if (exact) {
    if (command.startsWith("schedule ")) {
      return scheduleHelp(command.slice(9));
    }

    const definition = exact[1];
    const selection = commands.find((definition) => definition.name === command)?.target;
    const target = selection?.help?.[transport] ?? "";

    const details =
      transport === "local" ? (definition.localDetails ?? definition.details) : definition.details;

    const formatHelp =
      definition.json === false
        ? "\n--json is not supported. Help works offline.\n"
        : "\nUse --json for structured results. Help works offline.\n";

    const syntax =
      typeof definition.syntax === "string" ? definition.syntax : definition.syntax[transport];

    return syntax + "\n" + target + details + formatHelp;
  }

  if (command && !available.some(([name]) => name.startsWith(command + " "))) {
    throw new CliInputError("invalid_argument", `Unknown command: ${command}. Use --help.`);
  }

  const lines = available.filter(([name]) => !command || name.startsWith(command + " "));

  return `Agent workflows: run ${title} guide.
Kiteline — ${entry.description}

Commands:
${lines.map(([name, definition]) => `  ${name.padEnd(22)} ${definition.description}`).join("\n")}

Use COMMAND --help for parameters. Management calls support --json.
Read outcome and result on success, or outcome, error and any partial result
on failure. Run any verification commands before repeating an unconfirmed write.
Help and --version work offline. ${entry.help}
Exit: 0 management call success; 1 failed/partial; 2 usage/configuration error; 3 unknown.
Management results go to stdout. Prompts and diagnostics go to stderr.
The CLI never retries a write automatically.
${command ? "" : entry.footer}`;
}
