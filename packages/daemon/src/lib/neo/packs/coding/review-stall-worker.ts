import type { Database } from '../../../../storage/sqlite-compat.ts';

export type CodingPrComment = { at: number; body: string; login: string; type?: string };

export function readCodingPrComments(db: Database, repo: string, number: string) {
  const subject = `github/${repo}/pull_request/${number}`.toLowerCase();
  return db
    .prepare(`SELECT occurred_at AS at, json_extract(payload_json, '$.body') AS body,
      json_extract(payload_json, '$.actor') AS login,
      json_extract(payload_json, '$.actorType') AS type
    FROM session_external_events
    WHERE source = 'github' AND lower(topic) >= ? AND lower(topic) < ?
      AND json_extract(payload_json, '$.eventType') = 'issue_comment'
      AND json_type(payload_json, '$.body') = 'text'
      AND json_type(payload_json, '$.actor') = 'text'
    ORDER BY occurred_at DESC, rowid DESC`)
    .all(`${subject}.`, `${subject}/`) as CodingPrComment[];
}
