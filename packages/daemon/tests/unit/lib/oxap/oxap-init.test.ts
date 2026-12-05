import type { Session } from '@hyperneo/shared';
import { describe, expect, it, vi } from 'vitest';
import type { OxapHubClient } from '../../../../src/lib/oxap/oxap-hub-client';
import { recordOxapInit } from '../../../../src/lib/oxap/oxap-init';
import type { OxapReopenStore } from '../../../../src/lib/oxap/oxap-reopen';

const sources = [
  { id: 'remote-mcp', kind: 'remote', protocol: 'mcp', display_name: 'Remote MCP' },
  { id: 'process-mcp', kind: 'process', protocol: 'mcp' },
  { id: 'remote-http', kind: 'remote', protocol: 'http' },
  { id: 'kind-only', kind: 'mcp' },
];

describe('recordOxapInit', () => {
  it.each(['tools', 'state'] as const)('publishes MCP servers from %s sources', async (from) => {
    const payloads = {
      capabilities: { features: { 'action.tools.list': { level: 'native' } } },
      tools: from === 'tools' ? { sources } : {},
      state: { sources: from === 'state' ? sources : [{ id: 'state-only', protocol: 'mcp' }] },
    };
    const client = {
      request: async (operation: keyof typeof payloads) => ({ payload: payloads[operation] }),
    } as unknown as OxapHubClient;
    const session = { id: 'chat', config: { harness: 'oxap-codex' } } as Session;
    const db = { saveSDKMessage: vi.fn(async () => true) } as unknown as OxapReopenStore;
    const hub = { event: vi.fn() };

    await recordOxapInit(
      client,
      { sessionId: session.id, directory: '/test', request: { adapter: 'codex' } },
      session,
      undefined,
      db,
      hub,
      () => {}
    );

    expect(hub.event).toHaveBeenCalledWith(
      'state.sdkMessages.delta',
      expect.objectContaining({
        added: [
          expect.objectContaining({
            type: 'system',
            subtype: 'init',
            mcp_servers: [{ name: 'Remote MCP' }, { name: 'process-mcp' }],
          }),
        ],
      }),
      { channel: 'session:chat' }
    );
  });
});
