import { registerSchemaExtension } from '../../../src/storage/schema/extensions.ts';
import { SPACE_SCHEMA } from '../../../../space/src/storage/schema/space-schema.ts';

registerSchemaExtension(SPACE_SCHEMA);
