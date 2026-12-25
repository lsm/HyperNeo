export function activeDeliveryJobsCtes(sessionFilterSql: string = ''): string {
  const sessionFilter = sessionFilterSql.length > 0 ? `\n    ${sessionFilterSql}` : '';
  return `active_delivery_jobs AS MATERIALIZED (
  SELECT
    jq.rowid AS job_rowid,
    json_extract(jq.payload, '$.sessionId') AS session_id,
    json_extract(jq.payload, '$.messageUuid') AS message_uuid,
    jq.retry_count,
    jq.run_at,
    jq.max_retries
  FROM job_queue jq
  WHERE jq.queue = 'message_delivery'
    AND jq.status IN ('pending', 'processing')${sessionFilter}
),
active_delivery_candidates AS (
  SELECT
    message_uuid,
    session_id,
    job_rowid,
    retry_count,
    run_at,
    max_retries
  FROM active_delivery_jobs
  WHERE message_uuid IS NOT NULL
)`;
}
