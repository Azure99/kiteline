import { AppError, limits, type Reply } from "@kiteline/shared/protocol";
import { serverLimits } from "./limits.js";

interface Request {
  id: string;
  loginId: string;
  deviceId: string;
  method: string;
}

interface PendingReply {
  resolve: (reply: Reply) => void;
  promise: Promise<Reply>;
}

export function pendingReply(): PendingReply {
  let resolve!: (reply: Reply) => void;

  const promise = new Promise<Reply>((accept) => {
    resolve = accept;
  });

  return { resolve, promise };
}

interface Receipt {
  request?: Request;
  pending?: Promise<Reply>;
  expiresAt?: number;
}

export function unknownResult(id: string): Reply {
  return {
    id,
    outcome: "unknown",
    error: { code: "io_error", message: "The original operation result is unavailable" },
  };
}

export class WriteReceipts {
  private readonly entries = new Map<string, Receipt>();
  // IDs survive eviction. Bodies are ordered by completion, which can differ from admission.
  private readonly bodies = new Map<string, string>();
  private bytes = 0;

  expire(): void {
    const now = performance.now();

    for (const [id, entry] of this.entries) {
      if (entry.expiresAt !== undefined && entry.expiresAt <= now) {
        this.remove(id);
      }
    }
  }

  private remove(id: string): void {
    this.entries.delete(id);
    this.dropBody(id);
  }

  private dropBody(id: string): void {
    const body = this.bodies.get(id);

    if (body) {
      this.bytes -= Buffer.byteLength(body);
      this.bodies.delete(id);
    }
  }

  forget(scope: { loginId: string } | { deviceId: string }): void {
    for (const [id, entry] of this.entries) {
      const request = entry.request;

      if (!request) {
        continue;
      }

      const matches =
        "loginId" in scope
          ? scope.loginId === request.loginId
          : scope.deviceId === request.deviceId;

      if (matches) {
        this.remove(id);
      }
    }
  }

  private requireCapacity(): void {
    if (this.entries.size >= serverLimits.writeIds) {
      throw new AppError("busy", "Too many recent writes; check earlier results before retrying");
    }
  }

  // Issuance is synchronous. Keep only the ID, never the token or binding code.
  reserveIssue(id: string): void {
    if (this.entries.has(id)) {
      throw new AppError("conflict", "Issuance already requested; check before issuing again");
    }

    this.requireCapacity();
    this.entries.set(id, { expiresAt: performance.now() + limits.writeRetentionMs });
  }

  lookup({
    id,
    loginId,
    method,
    deviceId,
  }: Omit<Request, "deviceId"> & { deviceId?: string }): Promise<Reply> | undefined {
    const entry = this.entries.get(id);

    if (!entry) {
      return;
    }

    const original = entry.request;

    if (!original || original.loginId !== loginId || original.method !== method) {
      throw new AppError("conflict", "Request ID already exists");
    }

    if (deviceId !== undefined && original.deviceId !== deviceId) {
      throw new AppError("conflict", "Request ID belongs to another device");
    }

    if (entry.pending) {
      return entry.pending;
    }

    const body = this.bodies.get(id);

    return Promise.resolve(body ? JSON.parse(body) : unknownResult(id));
  }

  register(request: Request): PendingReply {
    this.requireCapacity();
    const { id } = request;
    const { promise, resolve } = pendingReply();
    const entry: Receipt = { request, pending: promise };

    this.entries.set(id, entry);

    const record = (reply: Reply): void => {
      resolve(reply);
      if (this.entries.get(id) !== entry) {
        return;
      }

      entry.pending = undefined;
      entry.expiresAt = performance.now() + limits.writeRetentionMs;
      const body = JSON.stringify(reply);

      this.bodies.set(id, body);
      this.bytes += Buffer.byteLength(body);

      for (const oldest of this.bodies.keys()) {
        if (this.bytes <= serverLimits.writeReceiptBytes) {
          break;
        }

        this.dropBody(oldest);
      }
    };

    return { promise, resolve: record };
  }
}
