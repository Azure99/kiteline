import { limits } from "@kiteline/shared/protocol";
import { recorderShutdown as budget } from "@kiteline/shared/protocol/ipc";

export class RecorderShutdown {
  private deadline?: number;
  private readonly commands: AbortController = new AbortController();

  get started(): boolean {
    return this.deadline !== undefined;
  }

  get startupDeadline(): AbortSignal {
    return this.commands.signal;
  }

  begin(): void {
    this.deadline = performance.now() + budget.totalMs;
    setTimeout((): void => this.commands.abort(), this.commandBudgetMs()).unref();
  }

  private remainingMs(reserveMs: number): number {
    if (this.deadline === undefined) {
      return Infinity;
    }

    return Math.max(0, Math.ceil(this.deadline - performance.now() - reserveMs));
  }

  private commandBudgetMs(): number {
    return this.remainingMs(budget.controlCloseMs + budget.outputDrainMs);
  }

  commandDeadline(): AbortSignal {
    if (!this.started) {
      // Standalone clients started before shutdown can outlive their control connection.
      return AbortSignal.any([
        AbortSignal.timeout(limits.interactionTimeout),
        this.commands.signal,
      ]);
    }

    // After an event-loop stall the timer may still be queued when a new command is requested.
    if (this.commandBudgetMs() === 0) {
      this.commands.abort();
    }

    return this.commands.signal;
  }

  controlDeadline(): AbortSignal {
    const budgetMs: number = Math.min(
      budget.controlCloseMs,
      this.remainingMs(budget.outputDrainMs),
    );

    return budgetMs > 0 ? AbortSignal.timeout(budgetMs) : AbortSignal.abort();
  }

  outputDrainTimeoutMs(): number {
    return Math.min(budget.outputDrainMs, this.remainingMs(0));
  }
}
