import type { ContextInfo } from '@hyperneo/shared';

export { autoCompactReserveTokens, reserveBasedThreshold } from '@hyperneo/shared';

const DEFAULT_COMPACTION_COOLDOWN_MS = 60_000;

export class ContextTracker {
  private currentContextInfo: ContextInfo | null = null;

  private lastCompactionTriggerAt = 0;

  private lastCompactionBudgetKey: number | undefined;

  constructor(
    private sessionId: string,
    private persistContext: (info: ContextInfo) => void
  ) {}

  getContextInfo(): ContextInfo | null {
    return this.currentContextInfo;
  }

  clearUsage(): void {
    this.currentContextInfo = null;
  }

  restoreFromMetadata(savedContext: ContextInfo): void {
    this.currentContextInfo = savedContext;
  }

  updateWithDetailedBreakdown(contextInfo: ContextInfo): void {
    this.currentContextInfo = contextInfo;
    this.persistContext(contextInfo);
  }

  setModel(_model: string): void {}

  markCompactionTriggered(budgetKey?: number): void {
    this.lastCompactionTriggerAt = Date.now();
    this.lastCompactionBudgetKey = budgetKey;
  }

  isCoolingDown(budgetKey?: number, cooldownMs = DEFAULT_COMPACTION_COOLDOWN_MS): boolean {
    if (
      this.lastCompactionBudgetKey !== undefined &&
      budgetKey !== undefined &&
      this.lastCompactionBudgetKey !== budgetKey
    ) {
      return false;
    }
    return Date.now() - this.lastCompactionTriggerAt < cooldownMs;
  }

  clearCompactionCooldown(): void {
    this.lastCompactionTriggerAt = 0;
    this.lastCompactionBudgetKey = undefined;
  }
}
