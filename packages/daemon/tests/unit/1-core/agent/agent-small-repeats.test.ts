import { describe, expect, it, spyOn } from 'bun:test';
import type { AppMcpServer } from '@hyperneo/shared';
import { QueryOptionsBuilder } from '../../../../src/lib/agent/query-options-builder';
import { SDKRuntimeConfig } from '../../../../src/lib/agent/sdk-runtime-config';
import { SlashCommandManager } from '../../../../src/lib/agent/slash-command-manager';
import {
  advanceTaskNotificationRequeryEpisode,
  TASK_NOTIFICATION_REQUERY_MAX_ATTEMPTS as MAX,
} from '../../../../src/lib/agent/task-notification-requery';
import { Logger } from '../../../../src/lib/logger';

const session = () => ({ id: 's1', config: {} as Record<string, unknown> });

function recorder(failing?: string) {
  const calls: string[] = [];
  const step = (name: string) => async () => {
    calls.push(name);
    if (name === failing) throw new Error(name);
  };
  return { calls, step };
}

describe('slash command updates', () => {
  it.each(['updateFromInit', 'updateFromCommandsChanged', 'fetchAndCache'] as const)(
    '%s saves the list before it publishes it',
    async (method) => {
      const { calls, step } = recorder();
      const current = session() as ReturnType<typeof session> & { availableCommands?: string[] };
      const manager = new SlashCommandManager({
        session: current,
        db: { updateSession: step('save') },
        internalEventBus: { publish: step('publish') },
        logger: { warn: () => {} },
        queryObject: { supportedCommands: async () => [{ name: 'synthetic' }] },
      } as never);

      await manager[method](['synthetic']);

      expect(calls).toEqual(['save', 'publish']);
      expect(current.availableCommands).toContain('synthetic');
    }
  );
});

describe('live setting updates', () => {
  const runtime = (live: boolean, failing?: string) => {
    const { calls, step } = recorder(failing);
    const current = session();
    const config = new SDKRuntimeConfig({
      session: current,
      db: { updateSession: step('save') },
      internalEventBus: { publish: step('publish') },
      logger: { error: () => {} },
      queryObject: { setMaxThinkingTokens: step('cli'), setPermissionMode: step('cli') },
      firstMessageReceived: live,
    } as never);
    return { config, calls, current };
  };

  it('applies thinking tokens to the CLI before saving them', async () => {
    const ok = runtime(true);
    await ok.config.setMaxThinkingTokens(100);
    expect(ok.calls).toEqual(['cli', 'save', 'publish']);

    const failed = runtime(true, 'cli');
    expect(await failed.config.setMaxThinkingTokens(100)).toEqual({
      success: false,
      error: 'cli',
    });
    expect(failed.calls).toEqual(['cli']);
    expect(failed.current.config).toEqual({});
  });

  it('saves the permission mode before applying it to the CLI', async () => {
    const failed = runtime(true, 'cli');
    await failed.config.setPermissionMode('acceptEdits');
    expect(failed.calls).toEqual(['save', 'cli']);
    expect(failed.current.config).toEqual({ permissionMode: 'acceptEdits' });
  });

  it('only saves before the first message', async () => {
    const cold = runtime(false);
    await cold.config.setMaxThinkingTokens(100);
    await cold.config.setPermissionMode('acceptEdits');
    expect(cold.calls).toEqual(['save', 'save']);
  });
});

describe('requery budget', () => {
  const episode = (attempts: number) => ({
    episode: 1,
    attempts,
    escalation: 'none' as const,
    closed: false,
  });

  it.each([
    ['delivery-failed', MAX, MAX, 'escalate'],
    ['attempt-failed', MAX - 1, MAX, 'escalate'],
    ['attempt-failed', 0, 1, 'requery'],
    ['attempt-issued', MAX, MAX, 'escalate'],
    ['attempt-issued', 0, 1, 'issue'],
  ] as const)('%s from %i attempts', (kind, from, attempts, action) => {
    const advanced = advanceTaskNotificationRequeryEpisode(episode(from), { kind });
    expect(advanced.decision.action).toBe(action);
    expect(advanced.episode).toEqual({
      ...episode(attempts),
      escalation: action === 'escalate' ? 'pending' : 'none',
    });
  });
});

describe('invalid MCP server warnings', () => {
  const server = {
    id: 'bad',
    name: 'bad-server',
    sourceType: 'stdio',
    enabled: true,
  } as AppMcpServer;
  const reason = 'stdio server "bad-server" is missing required field: command';
  const skill = {
    id: 'k1',
    name: 'bad-skill',
    sourceType: 'mcp_server',
    config: { type: 'mcp_server', appMcpServerId: 'bad' },
  };

  async function warnings(run: (builder: QueryOptionsBuilder) => Promise<unknown>, extra = {}) {
    const warn = spyOn(Logger.prototype, 'warn').mockImplementation(() => {});
    try {
      const builder = new QueryOptionsBuilder({
        session: { ...session(), type: 'worker', metadata: {} },
        ...extra,
      } as never);
      await run(builder);
      return warn.mock.calls.map((call) => call[0]);
    } finally {
      warn.mockRestore();
    }
  }

  it('names a selected server', async () => {
    const seen = await warnings((builder) =>
      builder['canonicalMcpServers']({ catalogServers: [{ alias: 'picked', server }] } as never)
    );
    expect(seen).toContain(`Skipping selected MCP server "picked": ${reason}`);
  });

  it('names a skill', async () => {
    const seen = await warnings((builder) => builder['getMcpServersFromSkills'](), {
      skillsManager: { getEnabledSkills: () => [skill] },
      appMcpServerRepo: { get: () => server },
    });
    expect(seen).toContain(`Skipping MCP server skill "bad-skill": ${reason}`);
  });

  it('names a configured server', async () => {
    const seen = await warnings((builder) => builder['getMcpServersFromRegistry'](), {
      appMcpServerRepo: { list: () => [server] },
      mcpEnablementRepo: { listForScopes: () => [] },
    });
    expect(seen).toContain(`Skipping configured MCP server "bad-server": ${reason}`);
  });
});
