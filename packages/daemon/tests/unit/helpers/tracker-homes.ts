import type { NeoTrackerAdapter, NeoTrackerOwner } from '../../../src/lib/neo/pack-contract.ts';
import { neoTrackerMarker } from '../../../src/lib/neo/tracker-mirror-plan.ts';

export type FixtureTracker = NeoTrackerAdapter & {
  enabled(owner: NeoTrackerOwner): boolean;
  home(): string | null;
};

export const fixtureHomes = (
  tracker: Pick<FixtureTracker, 'enabled' | 'home'>,
  owners: readonly NeoTrackerOwner[]
) =>
  new Map(
    owners
      .filter((owner) => tracker.enabled(owner))
      .map((owner) => [neoTrackerMarker(owner), tracker.home()] as const)
  );

export const fixtureTracker = (tracker: Omit<FixtureTracker, 'homes'>): FixtureTracker => ({
  ...tracker,
  async homes(owners) {
    return fixtureHomes(this as FixtureTracker, owners);
  },
});
