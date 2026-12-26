import type { DaemonConfigKeyEntry } from '@hyperneo/shared';
import { readConfigSection } from '../../daemon/src/lib/config-file.ts';

interface SpaceEventSettings {
  externalEventDigestIdleDebounceMs: number;
  externalEventDigestCountCap: number;
  externalEventDigestSafetyMs: number;
  externalEventRenderDrainMs: number;
}

const eventSetting = (
  key: keyof SpaceEventSettings,
  value: number,
  legacyEnvName: string,
  description: string
): DaemonConfigKeyEntry => ({
  key,
  family: 'spaceEvents',
  type: 'int',
  default: value,
  min: 1,
  appliesAt: 'live',
  description,
  legacyEnvName,
  envNumber: true,
});

const EVENT_SETTINGS: readonly DaemonConfigKeyEntry[] = [
  eventSetting(
    'externalEventDigestIdleDebounceMs',
    30_000,
    'HYPERNEO_EXTERNAL_EVENT_DIGEST_IDLE_DEBOUNCE_MS',
    'idle debounce before digest pulls'
  ),
  eventSetting(
    'externalEventDigestCountCap',
    50,
    'HYPERNEO_EXTERNAL_EVENT_DIGEST_COUNT_CAP',
    'pending event count that forces a digest pull'
  ),
  eventSetting(
    'externalEventDigestSafetyMs',
    300_000,
    'HYPERNEO_EXTERNAL_EVENT_DIGEST_SAFETY_MS',
    'safety timer that forces a digest pull'
  ),
  eventSetting(
    'externalEventRenderDrainMs',
    30_000,
    'HYPERNEO_EXTERNAL_EVENT_RENDER_DRAIN_MS',
    'shutdown drain window for pending digest renders'
  ),
];

const CONNECTOR_SETTINGS: readonly DaemonConfigKeyEntry[] = [
  {
    key: 'workflowConnectors',
    family: 'flags',
    type: 'boolean',
    default: true,
    appliesAt: 'restart',
    description: 'enable workflow runtime connectors',
    legacyEnvName: 'HYPERNEO_WORKFLOW_CONNECTORS',
    legacyStrings: [['0'], false],
  },
];

export const SPACE_SETTINGS: readonly DaemonConfigKeyEntry[] = [
  ...EVENT_SETTINGS,
  ...CONNECTOR_SETTINGS,
];

export function readSpaceEventSettings(
  env?: Record<string, string | undefined>
): SpaceEventSettings {
  return readConfigSection<SpaceEventSettings>('spaceEvents', EVENT_SETTINGS, env);
}

export function isConnectorsLayerEnabled(): boolean {
  return readConfigSection<{ workflowConnectors: boolean }>('flags', CONNECTOR_SETTINGS)
    .workflowConnectors;
}
