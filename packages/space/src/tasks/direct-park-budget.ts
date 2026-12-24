import type { ParkBudget } from '../../../daemon/src/lib/job-handlers/park-budget.ts';

export const DIRECT_TASK_PARK_BUDGET: ParkBudget = {
  maxParks: 60,
  maxParkedMs: 30 * 60_000,
};
