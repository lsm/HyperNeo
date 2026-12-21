export interface ClaudeDesktopPrompt {
  sessionId: string;
  tool: string;
  at: number;
}

export function createClaudeDesktopPromptReader(
  _logsDir: string
): () => Promise<ClaudeDesktopPrompt[]> {
  return async () => [];
}
