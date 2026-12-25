import type { Space } from '@hyperneo/shared';

export function admitSpaceStage(
  space: Space | null
): { value: Space } | { reason: 'space_inactive' } {
  return !space || space.paused || space.stopped || space.status === 'archived'
    ? { reason: 'space_inactive' }
    : { value: space };
}
