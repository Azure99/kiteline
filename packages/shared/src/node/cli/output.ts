import {
  OperationError,
  AppError,
  asError,
  stripBidiControls,
  type Outcome,
  type ScreenLine,
  type ScreenOptions,
  type Session,
  type TerminalActivity,
  type TerminalReport,
  type EndedSession,
  type Workspace,
  type Shortcut,
  type SnapshotResult,
  type ScreenWaitResult,
  type TerminalScreen,
} from "../../protocol/index.js";
import { ApiError } from "../../protocol/client.js";

export interface OutputOptions {
  json?: boolean;
  verification?: string;
  verificationNote?: string;
}
export interface FailureOptions<T> extends OutputOptions {
  continuation?: string;
  result?: T;
  sessionVerification?: string;
}
export class CliInputError extends AppError {
  static from(error: unknown): CliInputError {
    if (error instanceof CliInputError) {
      return error;
    }

    const detail = asError(error);

    return new CliInputError(detail.code, detail.message, detail.details);
  }
}

export function cliRequestFailure(error: unknown, responseLoss: "read-error" | "unknown"): unknown {
  if (!(error instanceof ApiError) || error.code !== "offline") {
    return error;
  }

  return new ApiError(
    "offline",
    "Device connection is unavailable; reconnect and run the verification command.",
    responseLoss === "read-error" ? "failed" : error.outcome,
    error.details,
    error.result,
  );
}

function nextCommandLines(options: OutputOptions & { sessionVerification?: string }): string[] {
  if (!options.verification) {
    return [];
  }

  const lines = [`Verification command: ${options.verification}`];

  if (options.sessionVerification) {
    lines.push(`Session verification command: ${options.sessionVerification}`);
  }

  if (options.verificationNote) {
    lines.push(options.verificationNote);
  }

  return lines;
}

export type ScreenObservation =
  | SnapshotResult
  | ScreenWaitResult
  | { reason: "matched"; snapshot: TerminalScreen };

export function optionRequested(args: string[], ...names: string[]): boolean {
  const end = args.indexOf("--");

  return args.slice(0, end === -1 ? undefined : end).some((arg) => names.includes(arg));
}

export function jsonRequested(args: string[]): boolean {
  return optionRequested(args, "--json");
}

export function writeResult<T>(value: T, text: string, options: OutputOptions): void {
  if (options.json) {
    process.stdout.write(
      JSON.stringify({
        outcome: "succeeded",
        result: value,
        ...(options.verification ? { verification: options.verification } : {}),
        ...(options.verificationNote ? { verificationNote: options.verificationNote } : {}),
      }) + "\n",
    );
  } else {
    process.stdout.write(text + "\n");
    const lines = nextCommandLines(options);

    if (lines.length) {
      process.stderr.write(lines.join("\n") + "\n");
    }
  }
}

export interface CliFailure {
  outcome: Outcome;
  detail: Pick<ApiError, "code" | "message" | "details">;
  result?: unknown;
}

export function describeFailure(error: unknown): CliFailure {
  if (error instanceof OperationError || error instanceof ApiError) {
    return {
      outcome: error.outcome ?? "failed",
      detail: { code: error.code, message: error.message, details: error.details },
      result: error.result,
    };
  }

  return { outcome: "failed", detail: asError(error) };
}

export function reportFailure<T>(error: unknown, options: FailureOptions<T>): void {
  const { outcome, detail, result }: CliFailure = describeFailure(error);
  const partial: unknown = result !== undefined ? result : options.result;
  const { sessionVerification } = options;

  let verification: string | undefined = options.continuation;

  const checkOutcome: boolean = outcome === "unknown" || outcome === "partial";

  if (checkOutcome || detail.code === "offline" || detail.code === "recording_unavailable") {
    verification ??= options.verification;
  }

  const verificationNote: string | undefined = verification ? options.verificationNote : undefined;

  if (options.json) {
    process.stdout.write(
      JSON.stringify({
        outcome,
        error: detail,
        result: partial,
        verification,
        sessionVerification,
        verificationNote,
      }) + "\n",
    );
  } else {
    const lines = [`${outcome} [${detail.code}] ${detail.message}`];

    if (detail.details !== undefined) {
      lines.push(JSON.stringify(detail.details));
    }

    if (partial !== undefined) {
      lines.push(`result=${JSON.stringify(partial)}`);
    }

    lines.push(...nextCommandLines({ verification, sessionVerification, verificationNote }));
    process.stderr.write(lines.join("\n") + "\n");
  }

  if (outcome === "unknown") {
    process.exitCode = 3;
  } else if (error instanceof CliInputError) {
    process.exitCode = 2;
  } else {
    process.exitCode = 1;
  }
}

type ListedSession = Omit<Session, "programStatus"> & {
  programStatus: NonNullable<Session["programStatus"]> | null;
};

export function sessionResult(
  sessions: Session[],
  ended: EndedSession[],
): { sessions: ListedSession[]; ended: EndedSession[] } {
  return {
    sessions: sessions.map((session) => ({
      ...session,
      programStatus: session.programStatus ?? null,
    })),
    ended,
  };
}

export function terminalLabel(value: string): string {
  return JSON.stringify(stripBidiControls(value));
}

export const reportLabel: Record<TerminalReport["state"], string> = {
  blocked: "Waiting",
  done: "Done",
  error: "Error",
  working: "Running",
  notice: "Notice",
};

export function activityTime(
  activity: TerminalActivity,
  field: "lastInputAt" | "lastOutputAt",
): string {
  if (activity.activityUnavailable) {
    return "unavailable";
  }

  const time: number | undefined = activity[field];

  return time === undefined ? "never" : new Date(time).toISOString();
}

function reportLine(
  report: TerminalReport,
  source: "program" | "pending" | "history" | "beforeExit",
): string {
  const fields: string[] = [];

  if (source === "beforeExit") {
    fields.push("Before exit");
  } else if (source === "history") {
    fields.push("History");
  }

  fields.push(source === "pending" ? "Pending notice" : reportLabel[report.state]);
  if (report.programId !== undefined) {
    fields.push(report.programId ? `child ${terminalLabel(report.programId)}` : "main");
  }

  if (report.app) {
    fields.push(terminalLabel(report.app));
  }

  if (report.kind) {
    fields.push(report.kind);
  }

  fields.push(new Date(report.receivedAt).toISOString());
  if (report.title) {
    fields.push(terminalLabel(report.title));
  }

  if (report.body) {
    fields.push(terminalLabel(report.body));
  }

  return `  ${fields.join("  ")}`;
}

export function sessionDescription(session: Session): string {
  const fields: string[] = [
    session.id,
    session.workspaceId,
    terminalLabel(session.name),
    session.state === "starting" ? "starting" : "live",
    `recording ${session.webStatus}`,
  ];

  if (session.webReason) {
    fields.push(terminalLabel(session.webReason));
  }

  const lines: string[] = [fields.join("  ")];

  if (session.status) {
    lines.push(reportLine(session.status, "program"));
  } else if (!session.programStatus?.records) {
    lines.push("  no status reported");
  }

  if (session.pendingNotice) {
    lines.push(reportLine(session.pendingNotice, "pending"));
  }

  if (session.lastNotice) {
    lines.push(reportLine(session.lastNotice, "history"));
  }

  return lines.join("\n");
}

export function sessionLines(sessions: Session[], ended: EndedSession[] = []): string {
  const lines: string[] = [];

  for (const session of sessions) {
    const input: string = activityTime(session, "lastInputAt");
    const output: string = activityTime(session, "lastOutputAt");

    lines.push(sessionDescription(session), `  last input: ${input}  last output: ${output}`);
  }

  for (const session of ended) {
    const fields: string[] = [
      session.id,
      session.workspaceId,
      terminalLabel(session.name),
      session.explicit ? "stopped" : "ended",
      `exit code: ${session.exitCode ?? "unknown"}`,
      new Date(session.endedAt).toISOString(),
    ];

    if (session.lastInputAt !== undefined) {
      fields.push(`last input: ${activityTime(session, "lastInputAt")}`);
    }

    if (session.lastOutputAt !== undefined) {
      fields.push(`last output: ${activityTime(session, "lastOutputAt")}`);
    }

    lines.push(fields.join("  "));
    if (session.status) {
      lines.push(reportLine(session.status, "beforeExit"));
    }

    if (session.lastNotice) {
      lines.push(reportLine(session.lastNotice, "history"));
    }
  }

  return lines.join("\n") || "No terminals.";
}

export function workspaceLines(workspaces: { id: string; name: string; path: string }[]): string {
  if (!workspaces.length) {
    return "No workspaces.";
  }

  return workspaces
    .map((workspace) => `${workspace.id}  ${workspace.name}  ${workspace.path}`)
    .join("\n");
}

export interface TargetDevice {
  id: string;
  name?: string;
  status?: "online" | "offline";
  lastSeenAt?: string | null;
  workspaceSource?: "device_snapshot";
  workspaces: Workspace[];
}
export function targetLines(devices: TargetDevice[]): string {
  if (!devices.length) {
    return "No authorized devices.";
  }

  return devices
    .map((device) => {
      const heading = [device.id, device.name, device.status]
        .filter((field) => field !== undefined)
        .join("  ");

      const source = device.workspaceSource ? " (device snapshot)" : "";

      const workspaces = workspaceLines(device.workspaces)
        .split("\n")
        .map((line) => `  ${line}`)
        .join("\n");

      return `${heading}\n  Workspaces${source}:\n${workspaces}`;
    })
    .join("\n");
}

export function shortcutLines(shortcuts: Shortcut[]): string {
  return (
    shortcuts
      .map((shortcut) => `${shortcut.id}  ${shortcut.name}  ${shortcut.command}`)
      .join("\n") || "No shortcuts."
  );
}

function textLines(lines: ScreenLine[]): string[] {
  let end = lines.length;

  while (end && lines[end - 1]?.text === "") {
    end--;
  }

  return lines.slice(0, end).map((line) => line.text);
}

export function writeScreenResult(
  value: ScreenObservation,
  options: OutputOptions & Pick<ScreenOptions, "attrs">,
): void {
  if (options.json) {
    writeResult(value, "", options);

    return;
  }

  const metadata = [`reason=${value.reason}`];

  if ("sessionId" in value) {
    metadata.push(`sessionId=${value.sessionId}`);
  }

  let snapshot: TerminalScreen | undefined;

  if (value.reason === "ended") {
    metadata.push(
      `exitCode=${value.exitCode === null ? "unknown" : value.exitCode}`,
      `explicit=${value.explicit}`,
    );

    if (value.snapshotError) {
      metadata.push(`snapshotError=${JSON.stringify(value.snapshotError)}`);
    }

    snapshot = value.snapshot;
    if (!snapshot) {
      metadata.push("snapshot=unavailable");
    }
  } else if ("snapshot" in value) {
    snapshot = value.snapshot;
  } else {
    snapshot = value;
  }

  if (snapshot) {
    metadata.push(
      `position=${snapshot.position.epoch}:${snapshot.position.seq}`,
      `input=${snapshot.input.epoch}:${snapshot.input.inputSeq}`,
    );

    const tailCount = snapshot.tail?.lines.length ?? 0;
    const lines = textLines([...(snapshot.tail?.lines ?? []), ...snapshot.screen]);

    if (lines.length) {
      process.stdout.write(lines.join("\n") + "\n");
    }

    const status = snapshot.programStatus.length
      ? JSON.stringify(snapshot.programStatus)
      : "no status reported";

    metadata.push(
      `programStatus=${status}`,
      `dims=${snapshot.cols}x${snapshot.rows}`,
      `cursor=${snapshot.cursor.x},${snapshot.cursor.y} visible=${snapshot.cursor.visible}`,
      `active=${snapshot.active}`,
      `synchronizedOutput=${snapshot.synchronizedOutput}`,
      `screen=${snapshot.screen.length} printed=${Math.max(0, lines.length - tailCount)}`,
    );

    if (snapshot.screenOmitted) {
      metadata.push(`screenOmitted=${snapshot.screenOmitted}`);
    }

    if (snapshot.tail) {
      metadata.push(
        `tail=${tailCount} printed=${Math.min(tailCount, lines.length)} omitted=${snapshot.tail.omitted}`,
      );
    }

    for (const [part, partLines] of [
      ["tail", snapshot.tail?.lines],
      ["screen", snapshot.screen],
    ] as const) {
      if (!partLines) {
        continue;
      }

      const wrapped: number[] = [];
      const styled: { line: number; attrs: NonNullable<ScreenLine["attrs"]> }[] = [];

      for (const [index, line] of partLines.entries()) {
        if (line.wrapped) {
          wrapped.push(index);
        }

        if (line.attrs?.length) {
          styled.push({ line: index, attrs: line.attrs });
        }
      }

      metadata.push(`${part}.wrapped=${JSON.stringify(wrapped)}`);
      if (options.attrs) {
        metadata.push(`${part}.attrs=${JSON.stringify(styled)}`);
      }
    }
  }

  if ("record" in value) {
    metadata.push(`record=${JSON.stringify(value.record)}`);
  }

  if ("notice" in value && value.notice) {
    metadata.push(`notice=${JSON.stringify(value.notice)}`);
  }

  process.stderr.write(metadata.join("\n") + "\n");
  const lines = nextCommandLines(options);

  if (lines.length) {
    process.stderr.write(lines.join("\n") + "\n");
  }
}
