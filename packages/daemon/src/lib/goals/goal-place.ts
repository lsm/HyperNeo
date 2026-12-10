import { generateUUID } from '@hyperneo/shared';
import type { GoalRoundRepository } from '../../storage/repositories/goal-round-repository.ts';
import type { Job } from '../../storage/repositories/job-queue-repository.ts';

export async function runGoalPlace(job: Job, rounds: GoalRoundRepository) {
  const { goalId } = job.payload as { goalId: string };
  return { goalId, ...(await rounds.place(goalId, generateUUID(), Date.now())) };
}
