import type { Database } from '../../daemon/src/storage/database.ts';
import { gatewayFor } from '../../daemon/src/storage/db-gateway/db-gateway.ts';
import type { ReactiveDatabase } from '../../daemon/src/storage/reactive-database.ts';
import { EvolutionRepository, evolutionLogWrites } from './storage/evolution-repository.ts';
import { SpaceRepository } from './storage/space-repository.ts';
import { SPACE_SCHEMA } from './storage/schema/space-schema.ts';
import type { Database as BunDatabase } from '../../daemon/src/storage/sqlite-compat.ts';
import { createSpaceDefaultOperations } from './tasks/catalog-operations.ts';
import { captureDirectMailboxAdmission } from './tasks/direct-mailbox-admission.ts';
import { createSpaceClientEvents } from './client-events.ts';
import { SPACE_LIVE_QUERIES } from './live-query/registry.ts';
import { createSpaceDaemonExtension } from './daemon-extension.ts';
import { EvolutionLogEvidenceService } from './evolution/log-evidence-service.ts';
import { createSpaceExternalEvents } from './external-event-wiring.ts';
import { SpaceManager } from './managers/space-manager.ts';
import { createSpaceRpc } from './rpc/space-setup.ts';

export const spaceDaemonModule = {
  schema: SPACE_SCHEMA,
  defaultOperations: createSpaceDefaultOperations,
  captureMailboxAdmission: captureDirectMailboxAdmission,
  liveQueries: SPACE_LIVE_QUERIES,
  createClientEvents: createSpaceClientEvents,
  createExternalEvents: createSpaceExternalEvents,
  createRpc: createSpaceRpc,
  createDaemonExtension: createSpaceDaemonExtension,
  createSpaceManager: (db: BunDatabase, reactiveDb: ReactiveDatabase) =>
    new SpaceManager(db, reactiveDb),
  createLogEvidenceService: (db: Database) => {
    const sqlite = db.getDatabase();
    const gateway = gatewayFor(sqlite);
    return new EvolutionLogEvidenceService({
      evolutionRepo: new EvolutionRepository(sqlite),
      spaceRepo: new SpaceRepository(sqlite),
      writes: {
        createScope: (params) => gateway.call(evolutionLogWrites, 'createScope', params),
        createEvidence: (params) => gateway.call(evolutionLogWrites, 'createEvidence', params),
        updateEvidence: (id, params) =>
          gateway.call(evolutionLogWrites, 'updateEvidence', id, params),
      },
    });
  },
};

export type SpaceDaemonModule = typeof spaceDaemonModule;
