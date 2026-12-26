import { existsSync } from "node:fs";
import { realpath } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { createInterface } from "node:readline";
import { pathToFileURL } from "node:url";
import {
  AppError,
  OperationError,
  appVersion,
  asError,
  terminalReminderIds,
  type HereDirectory,
  type HereWorkspace,
  type Reply,
  type Session,
  type Workspace,
} from "@kiteline/shared/protocol";
import { ApiError } from "@kiteline/shared/protocol/client";
import type { HereAgentModule, HereLocalClient } from "@kiteline/shared/protocol/ipc";
import { workspacePath } from "@kiteline/shared/protocol/navigation";
import {
  installedUnixAgentDirectory,
  installedWindowsAgentName,
} from "@kiteline/shared/node/paths";
import {
  CliInputError,
  activityTime,
  commandLine,
  reportLabel,
  terminalLabel,
  type HerePlan,
} from "@kiteline/shared/node/cli";
import { includesDirectory, workspaceIdentity } from "@kiteline/shared/terminal/node";
import { attachSelected, attachmentFailure, finishAttachment } from "./attach.js";
import type { Credentials } from "./config.js";
import { client, remote } from "./client.js";

async function openAgentClient(): Promise<HereLocalClient> {
  const modulePath = "agent/dist/local.js";
  let path = join(import.meta.dirname, "../..", modulePath);

  if (!existsSync(path)) {
    let installed = installedUnixAgentDirectory;

    if (process.platform === "win32") {
      const programFiles = process.env.ProgramFiles;

      if (!programFiles || !isAbsolute(programFiles)) {
        throw new CliInputError("not_found", "Use kiteline.ps1 from the agent package.");
      }

      installed = join(programFiles, installedWindowsAgentName);
    }

    path = join(installed, modulePath);
    if (!existsSync(path)) {
      throw new CliInputError(
        "not_found",
        "Install the local agent or use kiteline from its package.",
      );
    }
  }

  const agent: HereAgentModule = await import(pathToFileURL(path).href);

  if (agent.appVersion !== appVersion) {
    throw new CliInputError(
      "version_mismatch",
      "Use kiteline from the same release as the local agent.",
    );
  }

  return agent.openLocalClient();
}

function localResult<T>(reply: Reply<T>): T {
  if (reply.outcome === "succeeded") {
    return reply.result;
  }

  throw OperationError.from(reply.error, reply.outcome, reply.result);
}

function ask(question: string): Promise<string> {
  const prompt = createInterface({ input: process.stdin, output: process.stderr });

  return new Promise<string>((resolve) => {
    prompt.once("close", () => resolve(""));
    prompt.once("SIGINT", () => prompt.close());

    prompt.question(question, (answer: string): void => {
      resolve(answer.trim());
      prompt.close();
    });
  });
}

async function choose<T>(
  title: string,
  rows: T[],
  display: (row: T) => string,
): Promise<T | undefined> {
  process.stderr.write(title + "\n");

  for (const [index, row] of rows.entries()) {
    process.stderr.write(`  ${index + 1}. ${display(row)}\n`);
  }

  const answer = await ask("Choose a number, or press Enter to cancel: ");

  if (!answer || answer === "q") {
    return;
  }

  const selected = rows[Number(answer) - 1];

  if (!selected) {
    throw new CliInputError("invalid_argument", "Invalid selection");
  }

  return selected;
}

function terminalLine(session: Session | "new"): string {
  if (session === "new") {
    return "New Shell";
  }

  const fields: string[] = [terminalLabel(session.name), session.id];

  if (session.status) {
    fields.push(reportLabel[session.status.state]);
  }

  if (session.pendingNotice) {
    fields.push(session.status ? `+ ${reportLabel.notice}` : reportLabel.notice);
  }

  fields.push(`last output: ${activityTime(session, "lastOutputAt")}`);

  return fields.join("  ");
}

interface WorkspaceMatch extends Workspace {
  identity: string;
}

async function chooseWorkspace(
  workspaces: Workspace[],
  path: string,
): Promise<WorkspaceMatch | "register" | undefined> {
  const matches: WorkspaceMatch[] = [];

  for (const workspace of workspaces) {
    if (includesDirectory(workspace.path, path)) {
      matches.push({ ...workspace, identity: workspaceIdentity(workspace.path) });
    }
  }

  if (matches.length === 0) {
    const answer: string = await ask(`Register ${terminalLabel(path)} as a workspace? [y/N] `);

    if (/^y(es)?$/i.test(answer)) {
      return "register";
    }

    return;
  }

  if (matches.length === 1) {
    return matches[0];
  }

  return choose(
    "Workspaces",
    matches,
    (workspace: Workspace): string =>
      `${terminalLabel(workspace.name)}  ${terminalLabel(workspace.path)}`,
  );
}

export async function here(
  plan: HerePlan,
  api: ReturnType<typeof client>,
  credentials: Credentials,
): Promise<void> {
  const directory: HereDirectory = { identity: workspaceIdentity("."), path: await realpath(".") };
  const local = await openAgentClient();
  const { device, snapshot } = localResult(await local("metadata.get", {}));

  if (device.server !== credentials.server) {
    throw new CliInputError("invalid_argument", "Log in to the server used by the local agent.");
  }

  if (!device.connectionId) {
    throw new AppError(
      "offline",
      "The local agent is offline. Connect it before running kiteline here.",
    );
  }

  const selected = await chooseWorkspace(snapshot.workspaces, directory.path);

  if (!selected) {
    return;
  }

  const workspaceId = selected === "register" ? undefined : selected.id;
  const { sessions } = await remote(api.rpc(device.id, "sessions.list", { workspaceId }));

  let workspace: WorkspaceMatch;

  if (selected === "register") {
    const added = localResult(
      await local("workspaces.add", {
        connectionId: device.connectionId,
        absolutePath: directory.path,
        directoryIdentity: directory.identity,
      }),
    );

    workspace = { ...added, identity: directory.identity };
  } else {
    workspace = selected;
  }

  const selection: HereWorkspace = {
    connectionId: device.connectionId,
    workspaceIdentity: workspace.identity,
  };

  let choice: Session | "new" | undefined = "new";

  if (!plan.program) {
    const active = sessions.filter(
      (session: Session): boolean =>
        session.workspaceId === workspace.id && session.state === "running",
    );

    choice = await choose(
      `Terminals in ${terminalLabel(workspace.name)}`,
      [...active, "new"],
      terminalLine,
    );
  }

  if (!choice) {
    return;
  }

  const reportIds: string[] = choice === "new" ? [] : terminalReminderIds(choice);

  if (choice === "new") {
    choice = localResult(
      await local("sessions.create", {
        workspaceId: workspace.id,
        name: plan.name,
        program: plan.program,
        here: { ...selection, directory },
      }),
    );
  }

  return attachHere(api, credentials, local, {
    deviceId: device.id,
    session: choice,
    selection,
    reportIds,
  });
}

interface HereAttachment {
  deviceId: string;
  session: Session;
  selection: HereWorkspace;
  reportIds: string[];
}

async function attachHere(
  api: ReturnType<typeof client>,
  credentials: Credentials,
  local: HereLocalClient,
  { deviceId, session, selection, reportIds }: HereAttachment,
): Promise<void> {
  const target = { workspaceId: session.workspaceId, sessionId: session.id };

  const url = new URL(
    workspacePath(deviceId, session.workspaceId, "terminal", { session: session.id }),
    credentials.server,
  );

  const reconnect: string = commandLine("remote", ["here"]);
  const detail: string = `${terminalLabel(session.name)}  ${session.id}\r\n${url.href}\r\nReconnect: ${reconnect}`;
  let failure: unknown;
  let viewed: Promise<void> | undefined;

  function markSelectionVisited(): void {
    if (!reportIds.length) {
      return;
    }

    viewed = api
      .post<void>(`/api/devices/${encodeURIComponent(deviceId)}/sessions/view`, {
        ...target,
        reportIds,
        viewed: "visited",
      })
      .catch((error: unknown): void => {
        process.stderr.write(`Could not register visit: ${asError(error).message}\r\n`);
      });
  }

  try {
    const stream = await attachSelected(
      api,
      credentials,
      { deviceId, ...target },
      { selection, onDisplay: markSelectionVisited },
    );

    failure = stream.error;
  } catch (error) {
    failure = error;
  }

  await viewed;
  if (failure instanceof ApiError && failure.code === "source_changed") {
    const { code, diagnostic } = attachmentFailure(failure);

    const attach: string = commandLine("remote", ["terminal", "attach"], {
      device: deviceId,
      workspace: session.workspaceId,
      session: session.id,
    });

    return finishAttachment({
      code,
      diagnostic: `${diagnostic}\r\nCheck the original workspace before attaching by ID.\r\n${attach}`,
    });
  }

  const result = await local("sessions.exitResult", target);

  if (result.outcome === "succeeded" && result.result) {
    const { exitCode, snapshot, explicit, snapshotError } = result.result;

    const screen = snapshot?.screen
      .map((line) => line.text)
      .join("\r\n")
      .trimEnd();

    const messages = [`${explicit ? "Stopped" : "Exited"} (exit code: ${exitCode ?? "unknown"})`];

    if (snapshotError) {
      messages.push(snapshotError.message);
    }

    return finishAttachment({ code: exitCode ?? 3, diagnostic: messages.join("\r\n"), screen });
  }

  if (failure) {
    const error = attachmentFailure(failure);

    return finishAttachment({ code: error.code, diagnostic: `${error.diagnostic}\r\n${detail}` });
  }

  if (result.outcome !== "succeeded") {
    return finishAttachment({
      code: 3,
      diagnostic: `Exit status unknown: ${result.error.message}\r\n${detail}`,
    });
  }

  return finishAttachment({ code: 0, diagnostic: `Detached: ${detail}` });
}
