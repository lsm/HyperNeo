import { existsSync } from 'node:fs';
import type { SpaceDaemonModule } from '../../../space/src/daemon-module.ts';
import type { DbOp } from '../storage/db-gateway/db-op.ts';
import type { SchemaExtension } from '../storage/schema/extensions.ts';

const SPACE_SOURCE_PATH = ['..', '..', '..', 'space', 'src'].join('/');

async function loadSpaceSource<T>(file: string): Promise<T> {
  const url = new URL(`${SPACE_SOURCE_PATH}/${file}`, import.meta.url);
  if (!existsSync(url)) {
    throw new Error('This build does not include Space. Unset HYPERNEO_SPACE to start.');
  }
  return (await import(url.href)) as T;
}

export async function loadSpaceDaemonModule(): Promise<SpaceDaemonModule> {
  const loaded = await loadSpaceSource<{ spaceDaemonModule: SpaceDaemonModule }>(
    'daemon-module.ts'
  );
  return loaded.spaceDaemonModule;
}

export async function loadSpaceStorage(): Promise<{
  ops: ReadonlyMap<string, DbOp<never, unknown>>;
  schema: SchemaExtension;
}> {
  const { SPACE_DB_OPS } = await loadSpaceSource<{
    SPACE_DB_OPS: ReadonlyMap<string, DbOp<never, unknown>>;
  }>('storage/db-ops.ts');
  const { SPACE_SCHEMA } = await loadSpaceSource<{ SPACE_SCHEMA: SchemaExtension }>(
    'storage/schema/space-schema.ts'
  );
  return { ops: SPACE_DB_OPS, schema: SPACE_SCHEMA };
}
