import { existsSync } from 'node:fs';
import type { SpaceDaemonModule } from '../../../space/src/daemon-module.ts';
import { hasSchemaExtension, type SchemaExtension } from '../storage/schema/extensions.ts';
import { readConfigFamily } from './config-file.ts';
import type { DaemonExtensionModule } from './extensions/contract.ts';

const SPACE_SOURCE_PATH = ['..', '..', '..', 'space', 'src'].join('/');

export function isSpaceEnabled(): boolean {
  return readConfigFamily('flags').space;
}

export function extensionWorkerEnv(): { HYPERNEO_SPACE: string } {
  return { HYPERNEO_SPACE: hasSchemaExtension('space') ? 'on' : 'off' };
}

async function loadSpaceSource<T>(file: string): Promise<T> {
  const url = new URL(`${SPACE_SOURCE_PATH}/${file}`, import.meta.url);
  if (!existsSync(url)) {
    throw new Error('This build does not include Space. Unset HYPERNEO_SPACE to start.');
  }
  return (await import(url.href)) as T;
}

export async function loadExtensionModules(): Promise<DaemonExtensionModule[]> {
  if (!isSpaceEnabled()) return [];
  const { spaceDaemonModule } = await loadSpaceSource<{ spaceDaemonModule: SpaceDaemonModule }>(
    'daemon-module.ts'
  );
  return [spaceDaemonModule];
}

export async function loadExtensionSchemas(): Promise<SchemaExtension[]> {
  if (!isSpaceEnabled()) return [];
  const { SPACE_STORAGE } = await loadSpaceSource<{ SPACE_STORAGE: SchemaExtension }>(
    'storage/schema-extension.ts'
  );
  return [SPACE_STORAGE];
}
