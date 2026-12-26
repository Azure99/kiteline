import { newId } from "../lib/id";
import { useSyncExternalStore } from "react";
import type {
  FileProgress,
  GitWriteArguments,
  GitWriteMethod,
  Outcome,
  RpcArguments,
  RpcResult,
} from "@kiteline/shared/protocol";
import { apiError, ApiError, cancelRequest, rpcReply } from "../lib/api";
import { readController } from "../lib/read-controller";
import type { TextDraft } from "../lib/text-draft";
import type { TabDrafts } from "../workspace/tab-drafts";

export interface GitTarget {
  deviceId: string;
  workspaceId: string;
  repoId: string;
}
export type GitCompletion =
  | {
      method: GitWriteMethod;
      outcome: "succeeded";
      result: RpcResult<GitWriteMethod>;
      error?: never;
    }
  | {
      method: GitWriteMethod;
      outcome: Exclude<Outcome, "succeeded"> | undefined;
      error: Error;
      result?: never;
    };

interface GitActivity {
  message: TextDraft;
  request?: {
    id: string;
    method: GitWriteMethod;
    phase: FileProgress["phase"];
    cancelling: boolean;
    cancelError?: Error;
  };
  completion?: GitCompletion;
}

export class GitActions {
  private entries = new Map<TextDraft, GitActivity>();
  private listeners = new Set<() => void>();
  private version = 0;

  constructor(private readonly drafts: TabDrafts) {}

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);

    return () => {
      this.listeners.delete(listener);
    };
  };

  snapshot = (): number => this.version;

  private notify(): void {
    this.version++;
    for (const listener of this.listeners) {
      listener();
    }
  }

  get(target: GitTarget): GitActivity {
    const message = this.drafts.commitMessage(target);
    let value = this.entries.get(message);

    if (!value) {
      value = { message };
      this.entries.set(message, value);
    }

    return value;
  }

  clear(): void {
    this.entries.clear();
    this.notify();
  }

  async run(
    target: GitTarget,
    ...[method, params]: GitWriteArguments
  ): Promise<GitCompletion | undefined> {
    const value = this.get(target);

    if (value.request) {
      return;
    }

    const finishReads = readController.beginWrite(value);

    const request = {
      id: newId(),
      method,
      phase: "queued" as FileProgress["phase"],
      cancelling: false,
    };

    const submitted = value.message.snapshot();

    value.request = request;
    value.completion = undefined;
    this.notify();

    const progress = (event: WindowEventMap["kiteline:event"]) => {
      const message = event.detail;

      if (
        message.type === "request.progress" &&
        message.id === request.id &&
        message.deviceId === target.deviceId
      ) {
        request.phase = message.phase;
        this.notify();
      }
    };

    window.addEventListener("kiteline:event", progress);
    let completion: GitCompletion;

    try {
      const reply = await rpcReply(target.deviceId, request.id, [
        method,
        { ...params, workspaceId: target.workspaceId, repoId: target.repoId },
      ] as RpcArguments<GitWriteMethod>);

      if (reply.outcome !== "succeeded") {
        throw apiError(reply.error, reply.outcome, reply.result);
      }

      completion = { method, outcome: "succeeded", result: reply.result };
    } catch (reason) {
      const error = reason instanceof Error ? reason : new Error(String(reason));

      completion = {
        method,
        outcome: error instanceof ApiError ? error.outcome : undefined,
        error,
      } as GitCompletion;
    } finally {
      window.removeEventListener("kiteline:event", progress);
      void finishReads();
    }

    value.request = undefined;
    value.completion = completion;
    if (
      completion.outcome === "succeeded" &&
      method === "git.commit" &&
      submitted === value.message.snapshot()
    ) {
      value.message.setText("");
    }

    this.notify();

    return completion;
  }

  dismiss(target: GitTarget) {
    const value = this.get(target);

    if (value.request) {
      return;
    }

    value.completion = undefined;
    this.notify();
  }

  async cancel(target: GitTarget) {
    const value = this.get(target);
    const request = value.request;

    if (!request || request.cancelling) {
      return;
    }

    request.cancelling = true;
    request.cancelError = undefined;
    this.notify();
    try {
      await cancelRequest(target.deviceId, request.id);
    } catch (error) {
      if (value.request !== request) {
        return;
      }

      request.cancelError = error instanceof Error ? error : new Error(String(error));
      request.cancelling = false;
      this.notify();
    }
  }
}

export function useGitActivity(store: GitActions, target: GitTarget): GitActivity {
  useSyncExternalStore(store.subscribe, store.snapshot);

  return store.get(target);
}
