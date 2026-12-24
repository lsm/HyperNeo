import { globalExtensionConfigReads } from '../../storage/repositories/global-extension-config-read.ts';
import { gatewayFor } from '../../storage/db-gateway/db-gateway.ts';
import { globalExtensionConfigWrites } from '../../storage/repositories/global-extension-config-write.ts';
import { isRecord } from '../record.ts';
import type { Database as BunDatabase } from '../../storage/sqlite-compat.ts';
import type {
  ExternalEventExtensionConfig,
  ExternalEventExtensionConfigStore as ExternalEventExtensionConfigStoreContract,
} from './types.ts';

export type { ExternalEventExtensionConfig } from './types.ts';

export class ExternalEventExtensionConfigStore
  implements ExternalEventExtensionConfigStoreContract
{
  constructor(private readonly db: BunDatabase) {}

  async getGlobalConfig(source: string): Promise<ExternalEventExtensionConfig> {
    validateSourceId(source);
    return gatewayFor(this.db).run(globalExtensionConfigReads, { source });
  }

  async setGlobalConfig(source: string, config: ExternalEventExtensionConfig): Promise<void> {
    validateSourceId(source);
    validateGlobalConfig(source, config);
    const now = Date.now();
    await gatewayFor(this.db).call(globalExtensionConfigWrites, 'persist', source, config, now);
  }
}

function validateGlobalConfig(source: string, config: ExternalEventExtensionConfig): void {
  if (config.source !== source) {
    throw new Error(
      `Global external-event config source "${config.source}" must match "${source}"`
    );
  }
  if (!isRecord(config.capabilities)) {
    throw new Error('Global external-event config capabilities must be an object');
  }
  if (config.settings !== undefined && !isRecord(config.settings)) {
    throw new Error('Global external-event config settings must be an object when present');
  }
}

function validateSourceId(source: string): void {
  if (!source || source.trim().length === 0 || source !== source.trim()) {
    throw new Error('External event source must be non-empty and must not include edge whitespace');
  }
}
