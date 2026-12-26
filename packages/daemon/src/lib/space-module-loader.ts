import { existsSync } from 'node:fs';
import type { SpaceDaemonModule } from '../../../space/src/daemon-module.ts';
import {
  SPACE_ADAPTER_ID,
  SPACE_ADAPTER_TRAITS,
} from '../../../space/src/drivers/space-adapter-traits.ts';
import {
  hasSchemaExtension,
  registerWorkAdapter,
  type SchemaExtension,
} from '../storage/schema/extensions.ts';
import type { DaemonConfigKeyEntry } from '@hyperneo/shared';
import { readConfigFamily, registerExtensionSettings } from './config-file.ts';
import type { DaemonExtensionModule } from './extensions/contract.ts';

const SPACE_SOURCE_PATH = ['..', '..', '..', 'space', 'src'].join('/');

export function isSpaceEnabled(): boolean {
  return readConfigFamily('flags').space;
}

export function extensionWorkerEnv(): { HYPERNEO_SPACE: string } {
  return { HYPERNEO_SPACE: hasSchemaExtension('space') ? 'on' : 'off' };
}

async function findSpaceSource<T>(file: string): Promise<T | null> {
  const url = new URL(`${SPACE_SOURCE_PATH}/${file}`, import.meta.url);
  return existsSync(url) ? ((await import(url.href)) as T) : null;
}

async function loadSpaceSource<T>(file: string): Promise<T> {
  const source = await findSpaceSource<T>(file);
  if (!source) {
    throw new Error('This build does not include Space. Unset HYPERNEO_SPACE to start.');
  }
  return source;
}

export async function loadExtensionSettings(): Promise<void> {
  if (!isSpaceEnabled()) return;
  const source = await findSpaceSource<{ SPACE_SETTINGS: readonly DaemonConfigKeyEntry[] }>(
    'settings.ts'
  );
  if (source) registerExtensionSettings(source.SPACE_SETTINGS);
}

export async function loadExtensionModules(): Promise<DaemonExtensionModule[]> {
  registerWorkAdapter(SPACE_ADAPTER_ID, SPACE_ADAPTER_TRAITS);
  if (!isSpaceEnabled()) return [];
  const { spaceDaemonModule } = await loadSpaceSource<{ spaceDaemonModule: SpaceDaemonModule }>(
    'daemon-module.ts'
  );
  return [spaceDaemonModule];
}

export async function loadExtensionSchemas(): Promise<SchemaExtension[]> {
  registerWorkAdapter(SPACE_ADAPTER_ID, SPACE_ADAPTER_TRAITS);
  if (!isSpaceEnabled()) return [];
  const { SPACE_STORAGE } = await loadSpaceSource<{ SPACE_STORAGE: SchemaExtension }>(
    'storage/schema-extension.ts'
  );
  return [SPACE_STORAGE];
}
