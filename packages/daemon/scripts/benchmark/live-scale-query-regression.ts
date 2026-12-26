import { loadExtensionSchemas } from '../../src/lib/space-module-loader';
import { registerSchemaExtension } from '../../src/storage/schema/extensions';
import { runLiveScaleQueryCli } from './live-scale-query-regression-lib';

if (import.meta.main) {
  for (const schema of await loadExtensionSchemas()) registerSchemaExtension(schema);
  process.exit(runLiveScaleQueryCli(process.argv.slice(2), process.env));
}
