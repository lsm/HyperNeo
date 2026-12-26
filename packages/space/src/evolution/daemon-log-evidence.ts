import type { Database } from '../../../daemon/src/storage/database.ts';
import { gatewayFor } from '../../../daemon/src/storage/db-gateway/db-gateway.ts';
import { EvolutionRepository, evolutionLogWrites } from '../storage/evolution-repository.ts';
import { SpaceRepository } from '../storage/space-repository.ts';
import { EvolutionLogEvidenceService } from './log-evidence-service.ts';

export function createSpaceLogEvidence(db: Database): EvolutionLogEvidenceService {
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
}
