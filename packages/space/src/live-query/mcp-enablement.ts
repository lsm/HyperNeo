export const MCP_ENABLEMENT_BY_SPACE_SQL = `
SELECT
  ams.id                                                       AS serverId,
  ams.name                                                     AS name,
  ams.description                                              AS description,
  ams.source_type                                              AS sourceType,
  ams.source                                                   AS source,
  ams.source_path                                              AS sourcePath,
  ams.enabled                                                  AS globallyEnabled,
  CASE WHEN me.enabled IS NOT NULL THEN 1 ELSE 0 END           AS overridden,
  COALESCE(me.enabled, ams.enabled)                            AS enabled
FROM app_mcp_servers ams
LEFT JOIN mcp_enablement me
  ON me.server_id = ams.id
 AND me.scope_type = 'space'
 AND me.scope_id = ?
ORDER BY ams.source ASC, ams.created_at IS NULL, ams.created_at ASC, ams.id ASC
`.trim();

export function mapMcpEnablementBySpaceRow(row: Record<string, unknown>): Record<string, unknown> {
  const sourceRaw = typeof row.source === 'string' ? row.source : null;
  const normalisedSource =
    sourceRaw === 'builtin' || sourceRaw === 'imported' || sourceRaw === 'user'
      ? sourceRaw
      : 'user';
  const out: Record<string, unknown> = {
    serverId: row.serverId,
    name: row.name,
    sourceType: row.sourceType,
    source: normalisedSource,
    globallyEnabled: row.globallyEnabled === 1,
    overridden: row.overridden === 1,
    enabled: row.enabled === 1,
  };
  if (row.description != null) out.description = row.description;
  if (row.sourcePath != null) out.sourcePath = row.sourcePath;
  return out;
}
