export type McpEnablementScopeType = 'space' | 'session';

export interface McpEnablementOverride {
  scopeType: McpEnablementScopeType;
  scopeId: string;
  serverId: string;
  enabled: boolean;
}

export type McpEffectiveEnablementSource = 'session' | 'space' | 'registry';

export interface SessionMcpServerEntry {
  server: import('./app-mcp-server.ts').AppMcpServer;
  enabled: boolean;
  source: McpEffectiveEnablementSource;
  override?: McpEnablementOverride;
}

export interface SessionMcpListRequest {
  sessionId: string;
}

export interface SessionMcpListResponse {
  entries: SessionMcpServerEntry[];
}
