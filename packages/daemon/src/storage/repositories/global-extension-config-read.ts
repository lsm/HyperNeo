import { defineDbOp } from '../db-gateway/db-op.ts';
import type { Database } from '../sqlite-compat.ts';
import { lookupGlobalExtensionConfig } from './global-extension-config-lookup.ts';

export const globalExtensionConfigReads = defineDbOp({
  name: 'extension.global.config.read',
  mode: 'read',
  run: (db: Database, input: { source: string }) => lookupGlobalExtensionConfig(db, input.source),
});
