import {
  gitBlocker,
  gitReportedError,
  type FileProgress,
  type GitWriteMethod,
} from "@kiteline/shared/protocol";
import { ApiError } from "@kiteline/shared/protocol/client";
import type { TFunction } from "i18next";
import { gitFileUpdateWarning, type GitOutcome } from "../git/outcome";
import type { en } from "./en";

const actionNames = {
  "git.stage": "stage",
  "git.unstage": "unstage",
  "git.commit": "commit",
  "git.discard": "discard",
  "git.branch.create": "createBranch",
  "git.branch.switch": "switchBranch",
  "git.branch.delete": "deleteBranch",
  "git.continue": "continue",
  "git.abort": "abort",
  "git.fetch": "fetch",
  "git.pull": "pull",
  "git.push": "push",
} satisfies Record<GitWriteMethod, keyof typeof en.git>;

function gitAction(t: TFunction, method: GitWriteMethod): string {
  return t(($) => $.git[actionNames[method]]);
}

export function gitBlockedLabel(
  t: TFunction,
  waitingFor: GitWriteMethod,
  context?: "save" | "check",
): string {
  const reason: string = t(($) => $.git.pathWasBusy, { action: gitAction(t, waitingFor) });

  if (context === "check") {
    return reason;
  }

  return t(($) => (context === "save" ? $.git.saveBlocked : $.git.writeBlocked), { reason });
}

export function gitProgressLabel(
  t: TFunction,
  request: FileProgress & { method: GitWriteMethod },
): string {
  const action = gitAction(t, request.method);

  if (request.waitingFor) {
    return t(($) => $.git.actionWaitingFor, {
      action,
      waitingFor: gitAction(t, request.waitingFor),
    });
  }

  return t(($) => (request.phase === "queued" ? $.git.actionQueued : $.git.actionRunning), {
    action,
  });
}

export function gitResultLabel(t: TFunction, completion: GitOutcome): string {
  const { method, outcome, error } = completion;
  const failure: ApiError | undefined = error instanceof ApiError ? error : undefined;
  const waitingFor: GitWriteMethod | undefined = failure && gitBlocker(failure);

  if (waitingFor) {
    return gitBlockedLabel(t, waitingFor);
  }

  const rejected: boolean = !!failure && gitReportedError(failure);
  const timedOut: boolean = failure?.code === "timeout";

  if (method === "git.pull" && !rejected) {
    if (outcome === "unknown") {
      const stopped: string = t(($) => (timedOut ? $.git.pullTimedOut : $.files.unknown));

      return t(($) => $.git.pullCheckFiles, { stopped });
    }

    if (outcome === "failed" && (timedOut || failure?.code === "cancelled")) {
      const stopped: string = t(($) => (timedOut ? $.git.pullTimedOut : $.common.cancelled));

      return t(($) => $.git.pullNotStarted, { stopped });
    }
  }

  let action: string = gitAction(t, method);
  const known: unknown = failure?.result;

  if (known && typeof known === "object") {
    if ("committed" in known && known.committed === true) {
      return t(($) => $.git.committedUnchecked);
    }

    if ("created" in known && known.created === true) {
      const switched: boolean = "switched" in known && known.switched === true;

      action = t(($) => (switched ? $.git.branchCreatedAndSwitched : $.git.branchCreated));
    }
  }

  let result: string | undefined = outcome && t(($) => $.files[outcome]);

  if (rejected) {
    result = t(($) => $.git.commandError);
    if (outcome === "partial" && method !== "git.branch.create") {
      result = [t(($) => $.files.partial), result].join(" · ");
    }
  } else if (gitFileUpdateWarning(completion)) {
    result = t(($) => $.git.filesNotUpdated);
  }

  return [action, result].filter(Boolean).join(" · ");
}
