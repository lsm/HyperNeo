import { type DbGateway, gatewayFor } from '../db-gateway/db-gateway.ts';
import type { Database } from '../sqlite-compat.ts';
import { type GoalStepRows, goalStepReads, goalStepWrites } from './goal-step-worker.ts';

export type { GoalStep, GoalStepStatus } from './goal-step-worker.ts';

export class GoalStepRepository {
  private readonly gateway: DbGateway;

  constructor(db: Database) {
    this.gateway = gatewayFor(db);
  }

  create(...args: Parameters<GoalStepRows['create']>) {
    return this.gateway.call(goalStepWrites, 'create', ...args);
  }

  get(id: string) {
    return this.gateway.call(goalStepReads, 'get', id);
  }

  listForGoal(goalId: string) {
    return this.gateway.call(goalStepReads, 'listForGoal', goalId);
  }

  saveStatus(...args: Parameters<GoalStepRows['saveStatus']>) {
    return this.gateway.call(goalStepWrites, 'saveStatus', ...args);
  }

  applyReceipt(...args: Parameters<GoalStepRows['applyReceipt']>) {
    return this.gateway.call(goalStepWrites, 'applyReceipt', ...args);
  }
}
