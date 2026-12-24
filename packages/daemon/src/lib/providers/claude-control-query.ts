import type { Options, Query, SDKUserMessage } from '@anthropic-ai/claude-agent-sdk';
import { isRunningUnderBun } from '../agent/sdk-cli-resolver.js';
import { withSdkTranscriptRetention } from '../agent/sdk-transcript-retention.ts';

export const USAGE_QUERY_TIMEOUT_MS = 20_000;

export async function runClaudeControlQuery<T>(
  options: Pick<
    Options,
    'cwd' | 'env' | 'pathToClaudeCodeExecutable' | 'persistSession' | 'settingSources'
  >,
  read: (query: Query) => Promise<T>,
  timeout = USAGE_QUERY_TIMEOUT_MS
): Promise<T> {
  const { query } = await import('@anthropic-ai/claude-agent-sdk');
  const sdkQuery = query({
    prompt: new ReadableStream<SDKUserMessage>(),
    options: {
      model: 'default',
      maxTurns: 0,
      settingSources: [],
      strictMcpConfig: true,
      executable: isRunningUnderBun() ? 'bun' : undefined,
      settings: withSdkTranscriptRetention(),
      ...options,
    },
  });
  try {
    return await Promise.race([
      read(sdkQuery),
      new Promise<never>((_, reject) => {
        setTimeout(() => reject(new Error('SDK control request timeout')), timeout).unref();
      }),
    ]);
  } finally {
    sdkQuery.close();
  }
}
