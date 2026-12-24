import { expect, mock, test } from 'bun:test';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { testDirectories } from '../../helpers/temporary-directory';

const createTestDirectory = testDirectories();

test('listing Anthropic models never sends a model turn', async () => {
  const turns: string[] = [];
  const server = createServer((req, res) => {
    if (req.url?.startsWith('/v1/messages') && !req.url.includes('count_tokens'))
      turns.push(req.url);
    res.statusCode = 404;
    res.end('{}');
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Missing loopback model address');

  const sdk = await import('@anthropic-ai/claude-agent-sdk');
  const realQuery = sdk.query;
  mock.module('@anthropic-ai/claude-agent-sdk', () => ({
    ...sdk,
    query: (args: Parameters<typeof realQuery>[0]) => {
      const query = realQuery(args);
      const read = query.supportedModels.bind(query);
      query.supportedModels = async () => {
        const models = await read();
        await new Promise((resolve) => setTimeout(resolve, 3000));
        return models;
      };
      return query;
    },
  }));

  const home = createTestDirectory(join(tmpdir(), 'model-list-'));
  try {
    const { AnthropicProvider } = await import('../../../src/lib/providers/anthropic-provider.ts');
    const provider = new AnthropicProvider({
      HOME: home,
      CLAUDE_CONFIG_DIR: join(home, 'claude'),
      PATH: process.env.PATH,
      ANTHROPIC_BASE_URL: `http://127.0.0.1:${address.port}`,
      ANTHROPIC_API_KEY: 'sk-synthetic-loopback-only',
    });

    expect((await provider.getModels()).length).toBeGreaterThan(0);
    expect(turns).toEqual([]);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}, 60000);
