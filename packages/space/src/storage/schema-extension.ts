import type { SchemaExtension } from '../../../daemon/src/storage/schema/extensions.ts';
import { SPACE_DB_OPS } from './db-ops.ts';
import { SPACE_SCHEMA } from './schema/space-schema.ts';

export const SPACE_STORAGE: SchemaExtension = { ...SPACE_SCHEMA, operations: SPACE_DB_OPS };
