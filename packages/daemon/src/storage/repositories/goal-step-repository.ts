import { type DbGateway, gatewayFor } from '../db-gateway/db-gateway.ts';
import type { Database } from '../sqlite-compat.ts';
import { type GoalStepRows, goalStepReads, goalStepWrites } from './goal-step-worker.ts';

export type { FiledGoalStepHandoff, GoalStep, GoalStepStatus } from './goal-step-worker.ts';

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

  handoffWorker(id: string) {
    return this.gateway.call(goalStepReads, 'handoffWorker', id);
  }

  filedHandoff(...args: Parameters<GoalStepRows['filedHandoff']>) {
    return this.gateway.call(goalStepReads, 'filedHandoff', ...args);
  }

  fileHandoff(...args: Parameters<GoalStepRows['fileHandoff']>) {
    return this.gateway.call(goalStepWrites, 'fileHandoff', ...args);
  }

  applyReceipt(...args: Parameters<GoalStepRows['applyReceipt']>) {
    return this.gateway.call(goalStepWrites, 'applyReceipt', ...args);
  }
}
