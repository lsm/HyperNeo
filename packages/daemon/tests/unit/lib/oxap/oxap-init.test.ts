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
            mcp_servers: [
              { id: 'remote-mcp', name: 'Remote MCP' },
              { id: 'process-mcp', name: 'process-mcp' },
            ],
          }),
        ],
      }),
      { channel: 'session:chat' }
    );
  });

  it.each([
    ['degraded', 'native'],
    ['emulated', 'degraded'],
    ['unavailable', undefined],
  ])('handles tools at %s and skills at %s', async (toolsLevel, skillsLevel) => {
    const toolKey = 'action.tools.list';
    const skillKey = 'skills.list';
    const tools = [{ name: 'mcp.example.lookup' }];
    const skills = [{ name: 'summarize', description: 'Summarize a thread', enabled: false }];
    const features = {
      [toolKey]: { level: toolsLevel, reason: 'MCP tools only' },
      [skillKey]: skillsLevel && { level: skillsLevel, reason: 'Local skills only' },
    };
    const request = vi.fn(async (operation: string, _input: Record<string, unknown>) => ({
      payload: { capabilities: { features }, tools: { tools }, skills: { skills } }[
        operation as 'capabilities' | 'tools' | 'skills'
      ],
    }));
    const session = { id: 'chat', config: { harness: 'oxap-codex' } } as Session;
    const db = { saveSDKMessage: vi.fn(async () => true) } as unknown as OxapReopenStore;
    const hub = { event: vi.fn() };

    await recordOxapInit(
      { request } as unknown as OxapHubClient,
      { sessionId: session.id, directory: '/test', request: { adapter: 'codex' } },
      session,
      undefined,
      db,
      hub,
      () => {}
    );

    const catalogReads = request.mock.calls.filter(([op]) => op === 'tools' || op === 'skills');
    expect(catalogReads).toEqual(
      toolsLevel === 'unavailable'
        ? []
        : [
            [
              'tools',
              toolsLevel === 'degraded'
                ? { session_id: 'chat', allow_degraded_features: [toolKey] }
                : { session_id: 'chat' },
            ],
            [
              'skills',
              skillsLevel === 'degraded'
                ? { session_id: 'chat', allow_degraded_features: [skillKey] }
                : { session_id: 'chat' },
            ],
          ]
    );
    const [init] = hub.event.mock.calls[0]![1].added;
    expect({
      tools: init.tools,
      oxap: {
        skills: init.oxap.skills,
        toolsPartial: init.oxap.toolsPartial,
        skillsPartial: init.oxap.skillsPartial,
      },
    }).toEqual({
      tools: toolsLevel === 'unavailable' ? undefined : [tools[0].name],
      oxap: {
        skills: skillsLevel ? skills : undefined,
        toolsPartial: toolsLevel === 'degraded' ? { reason: 'MCP tools only' } : undefined,
        skillsPartial: skillsLevel === 'degraded' ? { reason: 'Local skills only' } : undefined,
      },
    });
  });
});
