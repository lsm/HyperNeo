import { registerSchemaExtension } from '../../../packages/daemon/src/storage/schema/extensions.ts';
import { SPACE_SCHEMA } from '../../../packages/space/src/storage/schema/space-schema.ts';

registerSchemaExtension(SPACE_SCHEMA);
