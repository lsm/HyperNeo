import type { Database } from '../../../../storage/sqlite-compat.ts';
import { codingPrKey } from './pr-key.ts';

export function readCodingTodoClaims(db: Database) {
  const linked = db
    .prepare(`WITH active AS (
    SELECT t.check_json FROM neo_todos t JOIN neo_matters a ON a.id = t.matter_id
    WHERE a.status = 'open' AND t.state IN ('todo', 'doing', 'blocked')
      AND json_extract(t.check_json, '$.pack') = 'coding')
    SELECT urls.value AS url FROM active, json_each(active.check_json, '$.params.urls') urls
    WHERE urls.type = 'text'
    UNION SELECT json_extract(check_json, '$.params.url') AS url FROM active
    WHERE json_type(check_json, '$.params.url') = 'text'`)
    .all() as { url: string }[];
  return new Set(linked.flatMap(({ url }) => codingPrKey(url) ?? []));
}
