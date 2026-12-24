let copiedClaudeToken: string | undefined;

export function copyClaudeToken(token: string): void {
  copiedClaudeToken = token;
  process.env.CLAUDE_CODE_OAUTH_TOKEN = token;
}

export function withoutCopiedClaudeToken(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const { CLAUDE_CODE_OAUTH_TOKEN: token, ...rest } = env;
  return token === copiedClaudeToken ? rest : env;
}
