import { activityStore } from '../lib/activity-store.ts';

export { workerActivityLabel, type WorkerActivity } from '../lib/activity-store.ts';

export function useWorkerActivity(enabled: boolean) {
  return enabled ? activityStore.workerActivity.value : undefined;
}
