import type {
  McpServerConfig,
  Query,
  McpSetServersResult,
  ModelInfo as SDKModelInfo,
  RewindFilesResult,
  SDKControlGetContextUsageResponse,
  SDKControlInterruptResponse,
  SDKControlSetPermissionModeResponse,
  SDKMessage,
  SDKUserMessage,
  SlashCommand,
} from '@hyperneo/shared/sdk';

export type QueryLike = AsyncIterable<SDKMessage> & {
  interrupt(): Promise<SDKControlInterruptResponse | undefined>;
  hasPendingSteer?(id: string): boolean;
  steer?(message: SDKUserMessage): Promise<void> | undefined;
  prepareInterrupt?(): void;
  cancelAsyncMessage?(messageUuid: string): Promise<boolean>;
  close(): void;
  setMcpServers?(servers: Record<string, McpServerConfig>): Promise<McpSetServersResult>;
  sessionId?: string;
  supportedCommands?(): Promise<SlashCommand[]>;
  supportedModels?(): Promise<SDKModelInfo[]>;
  getContextUsage?(): Promise<SDKControlGetContextUsageResponse>;
  setMaxThinkingTokens?(tokens: number | null): Promise<void>;
  setModel?(model?: string): Promise<void>;
  applyFlagSettings?(settings: Parameters<Query['applyFlagSettings']>[0]): Promise<void>;
  setPermissionMode?(mode: string): Promise<SDKControlSetPermissionModeResponse | void>;
  mcpServerStatus?(): Promise<unknown[]>;
  rewindFiles(userMessageId: string, options?: { dryRun?: boolean }): Promise<RewindFilesResult>;
};

export const queryCompactionSettings = new WeakMap<
  QueryLike,
  { autoCompactPercent: number | undefined; hardLimitTokens: number | undefined }
>();
