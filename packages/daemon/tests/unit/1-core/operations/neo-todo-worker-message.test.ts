import { describe, expect, test } from 'bun:test';
import { NEO_NON_CODING_FILES, NEO_PACK_CODING_WORKTREE_BRIEF } from '@hyperneo/prompts';
import type { NeoTodo } from '@hyperneo/shared/types/neo-ask';
import { neoWorkerReply } from '../../../../src/lib/neo/driver-work.ts';
import { todoEvidenceFile } from '../../../../src/lib/work-locations.ts';
import type { NeoPack } from '../../../../src/lib/neo/pack-contract.ts';
import { withCodingWorkerProvenance } from '../../../../src/lib/neo/packs/coding/worker-provenance.ts';
import { withCodingWorkerStartBrief } from '../../../../src/lib/neo/packs/coding/worker-worktree-brief.ts';
import {
  createNeoTodoWorkerMessage,
  joinNeoWorkerMessage,
  localNeoWorkerTemplate,
  type NeoWorkerMessageDeps,
} from '../../../../src/lib/neo/todo-worker-message.ts';

const todo = (overrides: Partial<NeoTodo> = {}): NeoTodo =>
  ({
    id: 'todo-1',
    title: 'Fix the loader',
    instruction: 'Repair the stale cache entry.',
    startedAt: 1_700_000_000_000,
    doneWhen: 'PR merged',
    check: null,
    report: null,
    ...overrides,
  }) as NeoTodo;

const work = {
  title: 'Fix the loader',
  instruction: 'Repair the stale cache entry.',
  originSessionId: 'neo:root',
};

const deps = (packs: NeoPack[], overrides: Partial<NeoWorkerMessageDeps> = {}) =>
  ({
    packs: () => packs,
    sessions: { readCard: () => null },
    invoke: async () => ({ kind: 'completed', value: null }),
    ...overrides,
  }) as NeoWorkerMessageDeps;

const startTarget = { verb: 'start' as const, adapter: 'claude-code' };

describe('joinNeoWorkerMessage', () => {
  test('joins marker and body in fixed order and counts UTF-8 bytes separately from UTF-16 units', () => {
    const built = joinNeoWorkerMessage({
      marker: 'Todo dispatch: todo-1/100',
      body: '修复缓存 🛠️',
      workerTemplate: undefined,
      templateBrief: undefined,
    });
    const expected = 'Todo dispatch: todo-1/100\n修复缓存 🛠️';
    expect(built.message).toBe(expected);
    expect(built.utf8).toBe(Buffer.byteLength(expected));
    expect(built.utf16).toBe(expected.length);
    expect(built.utf8).toBeGreaterThan(built.utf16);
  });

  test('keeps an oversized joined message whole and counts both sizes for refusal', () => {
    const built = joinNeoWorkerMessage({
      marker: 'Todo dispatch: todo-1/100',
      body: 'x'.repeat(20_050),
      workerTemplate: undefined,
      templateBrief: undefined,
    });
    expect(built.message.length).toBe(20_076);
    expect(built.message.startsWith('Todo dispatch: todo-1/100\n')).toBe(true);
    expect(built.utf16).toBe(20_076);
    expect(built.utf8).toBe(20_076);
  });
});

describe('neo.todo.worker-message', () => {
  test('reads memories before pack context and workGoal, with the dispatch marker first', async () => {
    const order: string[] = [];
    const pack: NeoPack = {
      id: 'coding',
      describe: 'coding',
      instructions: () => null,
      workerContext: (contextTodo) => {
        expect(contextTodo.id).toBe('todo-1');
        order.push('context');
        return 'Pack context';
      },
      workGoal: (instruction, _goal, _todo, reply) => {
        order.push('goal');
        return `${instruction}\n\nDone when: PR merged\n\n${reply}`;
      },
    };
    const build = createNeoTodoWorkerMessage(
      deps([pack], {
        memories: async () => {
          order.push('memories');
          return [
            {
              key: 'ci-runs-tests',
              content: 'Let CI run tests.',
              createdBySession: null,
              createdAt: 1,
              updatedAt: 1,
            },
          ];
        },
      })
    );
    const built = await build(
      todo({ check: { pack: 'coding', kind: 'pr_merged', params: {} } }),
      work,
      startTarget
    );
    expect(order).toEqual(['memories', 'context', 'goal']);
    expect(built.templateBrief).toBeUndefined();
    expect(built.message.startsWith('Todo dispatch: todo-1/1700000000000\n')).toBe(true);
    const positions = [
      'Pack context',
      "Neo's saved memories that may apply to this task:",
      'Repair the stale cache entry.',
      'Done when: PR merged',
      neoWorkerReply('todo-1', 'claude-code'),
    ].map((part) => built.message.indexOf(part));
    expect(positions.every((at) => at >= 0)).toBe(true);
    expect([...positions].sort((a, b) => a - b)).toEqual(positions);
    expect(built.message.endsWith(`\n\n${NEO_NON_CODING_FILES}`)).toBe(true);
    expect(built.message.split(NEO_NON_CODING_FILES)).toHaveLength(2);
    expect(built.utf8).toBe(Buffer.byteLength(built.message));
    expect(built.utf16).toBe(built.message.length);
  });

  test('start brief delivers the live owning-daemon file guidance instead of registration', async () => {
    const build = createNeoTodoWorkerMessage(deps([]));
    const built = await build(todo(), work, startTarget);
    expect(built.message).toContain('absolute path on the owning daemon');
    expect(built.message).toContain('Removing its worktree makes the reference unavailable');
    expect(built.message).not.toContain('artifact.file.register');
    expect(built.message).toContain('owner_unavailable');
  });

  test('routes only coding todos to the coding workGoal and passes the start target', async () => {
    const seen: (string | undefined)[] = [];
    const pack: NeoPack = {
      id: 'coding',
      describe: 'coding',
      instructions: () => null,
      workerBrief: (instruction) => `${instruction}\nCoding brief`,
      workGoal: (instruction, _goal, contextTodo) => {
        seen.push(
          (contextTodo as { target?: { place?: { remotes?: string[] } } })?.target?.place
            ?.remotes?.[0]
        );
        return `${instruction}\nCoding goal`;
      },
    };
    const build = createNeoTodoWorkerMessage(deps([pack]));
    const target = {
      verb: 'start' as const,
      adapter: 'hyperneo',
      place: { machine: 'laptop', name: 'repo', remotes: ['git@github.com:example/repo.git'] },
    };
    const coding = await build(
      todo({ check: { pack: 'coding', kind: 'pr_merged', params: {} } }),
      work,
      target
    );
    expect(coding.message).toContain('Coding goal');
    expect(seen).toEqual(['git@github.com:example/repo.git']);

    const core = await build(
      todo({ check: { pack: 'core', kind: 'human_confirmed', params: {} } }),
      work,
      target
    );
    expect(core.message).not.toContain('Coding goal');
    expect(core.message).toContain(neoWorkerReply('todo-1', 'hyperneo'));
    expect(seen).toHaveLength(1);
  });

  test('local template brief skips memory recall and the full desktop context', async () => {
    let recalled = false;
    let fullContext = false;
    const pack: NeoPack = {
      id: 'computer-use',
      describe: 'desktop',
      instructions: () => null,
      workerTemplate: () => 'worker.desktop',
      workerTemplateBrief: () => 'Template task brief',
      workerTemplateContext: () => 'Short preferences',
      workerContext: () => {
        fullContext = true;
        return 'Full desktop guide';
      },
    };
    const build = createNeoTodoWorkerMessage(
      deps([pack], {
        memories: async () => {
          recalled = true;
          return [];
        },
      })
    );
    const built = await build(
      todo({ desktopApps: [{ bundleId: 'com.apple.finder', name: 'Finder' }] }),
      work,
      { verb: 'start', adapter: 'hyperneo', place: { machine: 'laptop', name: 'home' } }
    );
    expect(recalled).toBe(false);
    expect(fullContext).toBe(false);
    expect(built.workerTemplate).toBe('worker.desktop');
    expect(built.templateBrief).toBe('Template task brief');
    expect(built.message).toBe(
      'Todo dispatch: todo-1/1700000000000\nShort preferences\n\nTemplate task brief'
    );
    expect(built.message).not.toContain(NEO_NON_CODING_FILES);
  });

  test('localNeoWorkerTemplate selects only a single local HyperNeo template', () => {
    const desktop: NeoPack = {
      id: 'computer-use',
      describe: 'desktop',
      instructions: () => null,
      workerTemplate: () => 'worker.desktop',
    };
    const other: NeoPack = {
      id: 'other',
      describe: 'other',
      instructions: () => null,
      workerTemplate: () => 'worker.other',
    };
    expect(localNeoWorkerTemplate([desktop], todo(), 'hyperneo')).toBe('worker.desktop');
    expect(localNeoWorkerTemplate([desktop], todo(), 'hyperneo', 'remote')).toBeUndefined();
    expect(localNeoWorkerTemplate([desktop], todo(), 'claude-code')).toBeUndefined();
    expect(localNeoWorkerTemplate([desktop, other], todo(), 'hyperneo')).toBeUndefined();
  });

  test('follow-up send wraps provenance after the marker only when the owning pack publishes it', async () => {
    let recalled = false;
    const readCard = () =>
      ({ model: 'claude-opus-5-5', effort: 'high' }) as ReturnType<
        NeoWorkerMessageDeps['sessions']['readCard']
      >;
    const memories = async () => {
      recalled = true;
      return [];
    };
    const publishing: NeoPack = {
      id: 'coding',
      describe: 'coding',
      instructions: () => null,
      workerBrief: withCodingWorkerProvenance,
    };
    const target = { verb: 'send' as const, ref: { adapter: 'claude-code', id: 'worker-1' } };
    const withPublisher = await createNeoTodoWorkerMessage(
      deps([publishing], { sessions: { readCard }, memories })
    )(todo({ check: { pack: 'coding', kind: 'pr_merged', params: {} } }), work, target);
    expect(recalled).toBe(false);
    expect(withPublisher.message).toMatch(
      /^Todo dispatch: todo-1\/1700000000000\nWorker delivery: [0-9a-f-]{36}\nWorker provenance/
    );
    expect(withPublisher.message).toContain('Agent: claude-opus-5-5 (effort: high) via Claude');
    expect(withPublisher.message).toContain(neoWorkerReply('todo-1', 'claude-code'));
    expect(withPublisher.message.endsWith(`\n\n${NEO_NON_CODING_FILES}`)).toBe(true);
    expect(withPublisher.message.split(NEO_NON_CODING_FILES)).toHaveLength(2);

    const withoutPublisher = await createNeoTodoWorkerMessage(
      deps([], { sessions: { readCard }, memories })
    )(todo(), work, target);
    expect(withoutPublisher.message).toMatch(
      /^Todo dispatch: todo-1\/1700000000000\nRepair the stale cache entry\./
    );
    expect(withoutPublisher.message).not.toContain('Worker provenance');
    expect(withoutPublisher.message).not.toContain('Agent:');
    expect(withoutPublisher.message.endsWith(`\n\n${NEO_NON_CODING_FILES}`)).toBe(true);
    expect(withoutPublisher.message.split(NEO_NON_CODING_FILES)).toHaveLength(2);
  });

  test('follow-up send keeps the owning pack checkout and verify-skill brief', async () => {
    const publishing: NeoPack = {
      id: 'coding',
      describe: 'coding',
      instructions: () => null,
      workerStartBrief: withCodingWorkerStartBrief,
    };
    const target = { verb: 'send' as const, ref: { adapter: 'claude-code', id: 'worker-1' } };
    const built = await createNeoTodoWorkerMessage(deps([publishing]))(
      todo({ check: { pack: 'coding', kind: 'pr_merged', params: {} } }),
      work,
      target
    );
    expect(built.message).toContain(NEO_PACK_CODING_WORKTREE_BRIEF);
    expect(built.message).toContain('Before app edits, find');
  });

  test('fills done-when, pack check guidance, the legacy evidence line and the adapter reply route', async () => {
    const pack: NeoPack = {
      id: 'coding',
      describe: 'coding',
      instructions: () => null,
      workGoal: (instruction, goal, _todo, reply) =>
        `${instruction}\n\nDone when:\n${goal?.doneWhen}\nPack check: gh pr checks 7\n${reply}`,
    };
    const build = createNeoTodoWorkerMessage(deps([pack]));
    for (const adapter of ['claude-code', 'codex-desktop', 'hyperneo']) {
      const target = { verb: 'start' as const, adapter };
      const legacy = await build(
        todo({
          check: { pack: 'core', kind: 'evidence', params: { path: todoEvidenceFile('todo-1') } },
        }),
        work,
        target
      );
      expect(legacy.message).toContain(`This legacy check requires ${todoEvidenceFile('todo-1')}.`);
      expect(legacy.message).toContain(neoWorkerReply('todo-1', adapter));
      expect(legacy.message).not.toContain('{{');

      const coding = await build(
        todo({ check: { pack: 'coding', kind: 'pr_merged', params: {} } }),
        work,
        target
      );
      expect(coding.message).toContain('Done when:\nPR merged');
      expect(coding.message).toContain('Pack check: gh pr checks 7');
      expect(coding.message).toContain(neoWorkerReply('todo-1', adapter));
      if (adapter === 'hyperneo') {
        expect(coding.message).toContain('Report milestones with report {kind, text}');
        expect(coding.message).toContain(
          'via message.send to the sending Neo with todoId: "todo-1" inside question.'
        );
        expect(coding.message).not.toContain('--question');
      } else {
        expect(coding.message).toContain(
          'hyperneo send <Neo> --kind <done|blocked|question|failed>'
        );
        expect(coding.message).toContain(`--kind question --question '{"todoId":"todo-1"`);
        expect(coding.message).not.toContain('Report milestones with report');
      }
      for (const form of [
        'Blocked (environment): <what failed>',
        'Blocked (needs_human): <what only the human can do>',
        'Blocked (waiting): <PR URL> [<PR URL> ...]',
        'Blocked (waiting): <minutes> min: <what to check then>',
      ]) {
        expect(coding.message).toContain(form);
      }
    }
  });
});
