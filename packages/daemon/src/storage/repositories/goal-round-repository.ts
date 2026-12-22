import { type DbGateway, gatewayFor } from '../db-gateway/db-gateway.ts';
import type { Database } from '../sqlite-compat.ts';
import { type GoalRoundRows, goalRoundReads, goalRoundWrites } from './goal-round-worker.ts';

export type { GoalCardQuestion, GoalEvent, GoalQuestion, GoalRound } from './goal-round-worker.ts';

export class GoalRoundRepository {
  private readonly gateway: DbGateway;

  constructor(db: Database) {
    this.gateway = gatewayFor(db);
  }

  get(id: string) {
    return this.gateway.call(goalRoundReads, 'get', id);
  }

  before(...args: Parameters<GoalRoundRows['before']>) {
    return this.gateway.call(goalRoundReads, 'before', ...args);
  }

  readingSources(goalId: string, seqs: readonly number[]) {
    return this.gateway.call(goalRoundReads, 'readingSources', goalId, seqs);
  }

  eventsAfter(...args: Parameters<GoalRoundRows['eventsAfter']>) {
    return this.gateway.call(goalRoundReads, 'eventsAfter', ...args);
  }

  actFacts(...args: Parameters<GoalRoundRows['actFacts']>) {
    return this.gateway.call(goalRoundReads, 'actFacts', ...args);
  }

  sink(goalId: string) {
    return this.gateway.call(goalRoundReads, 'sink', goalId);
  }

  startFacts(roundId: string) {
    return this.gateway.call(goalRoundReads, 'startFacts', roundId);
  }

  deliveryPending(sessionId: string) {
    return this.gateway.call(goalRoundReads, 'deliveryPending', sessionId);
  }

  promptFailed(sessionId: string, roundId: string) {
    return this.gateway.call(goalRoundReads, 'promptFailed', sessionId, roundId);
  }

  openLinked() {
    return this.gateway.call(goalRoundReads, 'openLinked');
  }

  openBySession(sessionId: string) {
    return this.gateway.call(goalRoundReads, 'openBySession', sessionId);
  }

  link(roundId: string, sessionId: string) {
    return this.gateway.call(goalRoundWrites, 'link', roundId, sessionId);
  }

  end(...args: Parameters<GoalRoundRows['end']>) {
    return this.gateway.call(goalRoundWrites, 'end', ...args);
  }

  place(...args: Parameters<GoalRoundRows['place']>) {
    return this.gateway.call(goalRoundWrites, 'place', ...args);
  }

  placeFacts(goalId: string) {
    return this.gateway.call(goalRoundReads, 'placeFacts', goalId);
  }

  question(...args: Parameters<GoalRoundRows['question']>) {
    return this.gateway.call(goalRoundReads, 'question', ...args);
  }

  questionsSince(goalId: string, since: number) {
    return this.gateway.call(goalRoundReads, 'questionsSince', goalId, since);
  }

  answer(...args: Parameters<GoalRoundRows['answer']>) {
    return this.gateway.call(goalRoundWrites, 'answer', ...args);
  }

  act(...args: Parameters<GoalRoundRows['act']>) {
    return this.gateway.call(goalRoundWrites, 'act', ...args);
  }
}
