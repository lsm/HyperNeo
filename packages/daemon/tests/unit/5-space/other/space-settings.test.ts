import { afterEach, describe, expect, test } from 'bun:test';
import { parseDaemonConfigValue } from '@hyperneo/shared';
import { SPACE_SETTINGS } from '../../../../../space/src/settings';
import {
  configFileCatalog,
  parseConfigText,
  planMigration,
  registerExtensionSettings,
} from '../../../../src/lib/config-file';

const text = JSON.stringify({
  flags: { workflowConnectors: false },
  spaceEvents: { externalEventDigestCountCap: 2 },
});

afterEach(() => registerExtensionSettings([]));

describe('registerExtensionSettings', () => {
  test('config.json knows the Space settings only after Space registers them', () => {
    expect(parseConfigText(text, configFileCatalog()).problems).toEqual([
      'config.json: unsupported key flags.workflowConnectors',
      'config.json: unsupported section spaceEvents',
    ]);
    registerExtensionSettings(SPACE_SETTINGS);
    expect(parseConfigText(text, configFileCatalog())).toEqual({
      config: JSON.parse(text),
      problems: [],
    });
  });

  test('migrate copies registered settings, reading event times as numbers', () => {
    registerExtensionSettings(SPACE_SETTINGS);
    expect(
      planMigration(
        { HYPERNEO_EXTERNAL_EVENT_DIGEST_SAFETY_MS: '1e3', HYPERNEO_WORKFLOW_CONNECTORS: '0' },
        {}
      ).patch
    ).toEqual({
      spaceEvents: { externalEventDigestSafetyMs: 1000 },
      flags: { workflowConnectors: false },
    });
  });
});

describe('SPACE_SETTINGS', () => {
  test('only an exact 0 turns the connectors off', () => {
    const entry = SPACE_SETTINGS.find(({ key }) => key === 'workflowConnectors')!;
    const read = (raw: unknown) => parseDaemonConfigValue(raw, entry);
    expect(['0', ' 0 ', 'off', 'nope', 0, false].map(read)).toEqual([
      false,
      true,
      true,
      true,
      false,
      false,
    ]);
  });
});
