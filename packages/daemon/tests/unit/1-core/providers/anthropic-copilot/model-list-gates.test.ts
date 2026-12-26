import { describe, expect, it } from 'bun:test';
import type { CopilotClient } from '@github/copilot-sdk';
import { createReasoningSupport } from '../../../../../src/lib/providers/anthropic-copilot/reasoning-effort';
import { sharedSessionConfig } from '../../../../../src/lib/providers/anthropic-copilot/session-config';
import { createVisionGate } from '../../../../../src/lib/providers/anthropic-copilot/vision';
import type { Logger } from '../../../../../src/lib/logger';

const image = { mediaType: 'image/png', bytes: 10 } as never;

function flakyClient() {
  let listings = 0;
  const client = {
    listModels: async () => {
      listings += 1;
      if (listings === 1) throw new Error('offline');
      return [{ id: 'blind', capabilities: { supports: { vision: false } } }];
    },
  } as unknown as CopilotClient;
  return { client, listings: () => listings };
}

describe('Copilot model list gates', () => {
  it('lets images through when listing fails, then lists again and keeps the result', async () => {
    const { client, listings } = flakyClient();
    const gate = createVisionGate(client, () => 0);

    expect(await gate('blind', [image])).toEqual({ keepFrom: 0, limit: 1 });
    expect(await gate('blind', [image])).toEqual({
      error: "Model 'blind' does not support vision input; image content blocks cannot be sent",
    });
    await gate('blind', [image]);
    expect(listings()).toBe(2);
  });

  it('reports no reasoning support when listing fails, then lists again', async () => {
    const { client, listings } = flakyClient();
    const support = createReasoningSupport(client, () => 0);

    expect(await support('blind')).toBeUndefined();
    expect(await support('blind')).toEqual([]);
    expect(await support('unknown')).toBeUndefined();
    expect(listings()).toBe(2);
  });

  it('retries recoverable model errors but never quota errors', () => {
    const config = sharedSessionConfig({
      model: 'm',
      systemMessage: undefined,
      cwd: '/tmp',
      reasoningEffort: undefined,
      userInputAnswer: 'ok',
      logger: { warn: () => {} } as unknown as Logger,
    });
    const handle = (error: string) =>
      config.hooks.onErrorOccurred({
        error,
        errorContext: 'model_call',
        recoverable: true,
      } as never);

    expect(handle('socket closed')).toEqual({ errorHandling: 'retry', retryCount: 2 });
    for (const error of ['HTTP 402', 'No Quota left', 'Quota Exceeded', 'INSUFFICIENT_QUOTA']) {
      expect(handle(error)).toBeUndefined();
    }
  });
});
