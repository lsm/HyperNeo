import type { Database } from '../../../../storage/sqlite-compat.ts';
import { gatewayFor } from '../../../../storage/db-gateway/db-gateway.ts';
import { defineRepositoryOp } from '../../../../storage/db-gateway/db-op.ts';

export const MODEL_ROUTING_PACK = 'model-routing';

export type Cooldown = Record<string, unknown>;

class ModelRoutingCooldownRepository {
  constructor(private readonly db: Database) {}

  list(): Cooldown[] {
    return this.db
      .prepare(`SELECT t.id, t.title, t.named, x.id AS worker,
        json_extract(x.config, '$.provider') AS provider,
        json_extract(x.config, '$.model') AS model,
        json_extract(x.config, '$.thinkingLevel') AS thinkingLevel,
        json_extract(x.processing_state, '$.reason') AS reason,
        json_extract(x.processing_state, '$.since') AS since,
        json_extract(x.processing_state, '$.retryAt') AS retryAt,
        json_extract(x.processing_state, '$.manualRetry') AS manualRetry,
        json_extract(f.value_json, '$.since') AS told,
        json_extract(f.value_json, '$.text') AS toldText,
        json_extract(f.value_json, '$.sent') AS sent
      FROM sessions x
      LEFT JOIN neo_todo_sessions s ON json_valid(s.ref)
        AND json_extract(s.ref, '$.id') = x.id
        AND json_extract(s.ref, '$.adapter') = 'hyperneo' AND json_extract(s.ref, '$.daemon') IS NULL
      LEFT JOIN neo_todos t ON t.id = s.todo_id AND t.state = 'doing'
      LEFT JOIN pack_facts f ON f.todo_id = t.id AND f.pack = '${MODEL_ROUTING_PACK}' AND f.key = 'told'
      WHERE x.status NOT IN ('archived', 'ended') AND x.archived_at IS NULL
        AND json_valid(x.processing_state) AND json_valid(x.config)
        AND json_extract(x.processing_state, '$.status') = 'rate_limit_cooldown'`)
      .all() as Cooldown[];
  }
}

export const modelRoutingCooldownReads = defineRepositoryOp(
  'modelRouting.cooldownReads',
  'read',
  ModelRoutingCooldownRepository,
  ['list']
);

export const readCooldowns = (db: Database) =>
  gatewayFor(db).call(modelRoutingCooldownReads, 'list');
