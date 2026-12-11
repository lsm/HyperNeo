import type { NeoAskEntry, NeoTodoEntry } from '@hyperneo/shared/types/neo-ask';
import { cleanup, fireEvent, render, waitFor } from '@testing-library/preact';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { NeoAskTodos } from '../NeoAskTodos.tsx';
import { neoTodoControlCall, neoTodoHoldable } from '../todo-controls.ts';
import { locale } from '../../lib/i18n/index.ts';
import { toastsSignal } from '../../lib/toast.ts';

const request = vi.fn();
vi.mock('../../lib/connection-manager.ts', () => ({
  connectionManager: { getHub: async () => ({ request }) },
}));

afterEach(() => {
  cleanup();
  sessionStorage.clear();
});

const todo = (id: string, patch: Partial<NeoTodoEntry> = {}): NeoTodoEntry => ({
  id,
  askId: 'ask',
  position: 0,
  priority: 'normal',
  dependsOn: null,
  title: `Todo ${id}`,
  doneWhen: 'PR 合进 main',
  check: null,
  instruction: 'Do it',
  named: null,
  state: 'todo',
  reason: null,
  blockedReason: null,
  nextAction: null,
  blockedBy: null,
  replacedBy: null,
  addedAfterStart: false,
  approvedAt: null,
  approvalQuestionId: null,
  report: null,
  evidence: null,
  createdAt: 1,
  updatedAt: 1,
  startedAt: null,
  finishedAt: null,
  status: '没开始',
  link: null,
  remoteLink: null,
  ...patch,
});

const entry = (patch: Partial<NeoAskEntry>): NeoAskEntry => ({
  ask: {
    id: 'ask',
    projectId: null,
    parentId: null,
    sessionId: 'neo',
    originMessageId: null,
    topic: null,
    title: 'iOS 卡片照网页第二版改',
    request: 'x',
    status: 'open',
    outcome: null,
    createdAt: 1,
    updatedAt: 1,
    settledAt: null,
  },
  state: 'todo',
  todos: [],
  doneCount: patch.todos?.filter((todo) => todo.state === 'done').length ?? 0,
  questions: [],
  ...patch,
});

const step = (app: ReturnType<typeof render>, title: string) =>
  fireEvent.click(app.getByRole('button', { name: `Step actions: ${title}` }));

describe('NeoAskTodos step controls', () => {
  it.each([
    ['Hold', null, { since: 1, reviewAt: 2 }],
    [
      'Pause',
      1,
      { since: 1, until: { pack: 'core', kind: 'todo_done', params: { todoId: 'other' } } },
    ],
  ] as const)('omits %s for an independent wait', (action, startedAt, wait) => {
    const waiting = todo('wait', { state: 'blocked', blockedBy: 'waiting', startedAt, wait });
    const app = render(
      <NeoAskTodos entry={entry({ todos: [waiting] })} onAnswer={vi.fn()} onControl={vi.fn()} />
    );
    step(app, 'Todo wait');
    expect(app.getByRole('menu')).toBeTruthy();
    expect(app.queryByRole('menuitem', { name: action })).toBeNull();
  });

  it('Done, Pause, priority and Cancel on a running step each call its control', async () => {
    const running = todo('run', { state: 'doing', startedAt: 2, status: 'Working' });
    const onControl = vi.fn(async () => {});
    const app = render(
      <NeoAskTodos entry={entry({ todos: [running] })} onAnswer={vi.fn()} onControl={onControl} />
    );
    for (const [item, control] of [
      ['Mark done', { kind: 'done' }],
      ['Pause', { kind: 'hold' }],
      ['Priority: High', { kind: 'priority', priority: 'high' }],
      ['Cancel this step', { kind: 'cancel' }],
    ] as const) {
      step(app, 'Todo run');
      fireEvent.click(app.getByRole('menuitem', { name: item }));
      await waitFor(() => expect(onControl).toHaveBeenLastCalledWith(running, control));
      await waitFor(() => expect(app.queryByRole('menu')).toBeNull());
    }
    expect(onControl).toHaveBeenCalledTimes(4);
  });

  it('an unstarted step offers Hold, a settled one has no menu, and priority shows when not normal', () => {
    const app = render(
      <NeoAskTodos
        entry={entry({
          todos: [
            todo('wait', { priority: 'urgent' }),
            todo('plain'),
            todo('done', { state: 'done', priority: 'high', status: 'Done' }),
          ],
        })}
        onAnswer={vi.fn()}
        onControl={vi.fn(async () => {})}
      />
    );
    expect(app.container.querySelector('[data-todo-priority="urgent"]')?.textContent).toBe(
      'Urgent'
    );
    expect(app.container.querySelectorAll('[data-todo-priority]')).toHaveLength(1);
    expect(app.queryByRole('button', { name: 'Step actions: Todo done' })).toBeNull();
    step(app, 'Todo wait');
    expect(app.getByRole('menuitem', { name: 'Hold' })).toBeTruthy();
    expect(app.queryByRole('menuitem', { name: 'Pause' })).toBeNull();
  });

  it('archives the linked chat of a finished step after confirming and shows a refusal', async () => {
    const worker = { adapter: 'claude-desktop', id: 'local_w', name: 'Worker', label: 'Worker' };
    const finished = todo('fin', { state: 'done', status: 'Done', worker, link: '/session/w' });
    const app = render(
      <NeoAskTodos
        entry={entry({ todos: [finished, todo('plain', { state: 'done', status: 'Done' })] })}
        onAnswer={vi.fn()}
        onControl={vi.fn(async () => {})}
      />
    );
    fireEvent.click(app.getByRole('button', { name: /All · 2/ }));
    expect(app.queryByRole('button', { name: 'Step actions: Todo plain' })).toBeNull();
    request.mockResolvedValueOnce({
      ok: false,
      reason: 'busy',
      detail: 'The Claude session still has a live turn.',
    });
    step(app, 'Todo fin');
    fireEvent.click(app.getByRole('menuitem', { name: 'Archive chat' }));
    expect(request).not.toHaveBeenCalled();
    fireEvent.click(app.getByRole('button', { name: 'Archive chat' }));
    await waitFor(() =>
      expect(toastsSignal.value.map((toast) => toast.message)).toContain(
        'The Claude session still has a live turn.'
      )
    );
    expect(request).toHaveBeenCalledWith(
      'operation.invoke',
      { name: 'neo.session.archive', input: { ref: { adapter: 'claude-desktop', id: 'local_w' } } },
      { timeout: 300_000 }
    );
  });

  it('dims a finished row but not its open menu', () => {
    const worker = { adapter: 'claude-desktop', id: 'local_w', name: 'Worker', label: 'Worker' };
    const app = render(
      <NeoAskTodos
        entry={entry({
          todos: [
            todo('fin', { state: 'done', status: 'Done', worker, link: '/session/w' }),
            todo('next', { state: 'done', status: 'Done', worker, link: '/session/n' }),
          ],
        })}
        onAnswer={vi.fn()}
        onControl={vi.fn(async () => {})}
      />
    );
    fireEvent.click(app.getByRole('button', { name: /All · 2/ }));
    step(app, 'Todo fin');
    const menu = app.getByRole('menu');
    expect(menu.closest('[data-ask-todo]')?.getAttribute('data-ask-todo')).toBe('fin');
    expect(menu.closest('[class*="opacity-"]')).toBeNull();
    const row = menu.closest('[data-ask-todo]')!;
    expect(row.querySelector('[data-todo-mark]')?.closest('[class*="opacity-60"]')).toBeTruthy();
    expect(row.querySelector('[data-todo-status]')?.closest('[class*="opacity-60"]')).toBeTruthy();
  });

  it('shows a live todo refusal in the UI language', async () => {
    locale.value = 'zh-Hans';
    try {
      const worker = { adapter: 'claude-desktop', id: 'local_l', name: 'Worker', label: 'Worker' };
      const app = render(
        <NeoAskTodos
          entry={entry({
            todos: [
              todo('live', { state: 'done', status: 'Done', worker, link: '/session/l' }),
              todo('plain', { state: 'done', status: 'Done' }),
            ],
          })}
          onAnswer={vi.fn()}
          onControl={vi.fn(async () => {})}
        />
      );
      fireEvent.click(app.getByRole('button', { name: /全部 · 2/ }));
      request.mockResolvedValueOnce({
        ok: false,
        reason: 'live_todo',
        detail: 'Todo "Other" is still working in this session; finish or drop it first.',
      });
      fireEvent.click(app.getByRole('button', { name: '步骤操作：Todo live' }));
      fireEvent.click(app.getByRole('menuitem', { name: '归档对话' }));
      fireEvent.click(app.getByRole('button', { name: '归档对话' }));
      await waitFor(() =>
        expect(toastsSignal.value.map((toast) => toast.message)).toContain(
          '这个对话里还有步骤在进行。请先完成或放弃那个步骤，再归档。'
        )
      );
    } finally {
      locale.value = 'en';
    }
  });

  it('tells the human to turn Remote Control off when a paired daemon keeps the chat', async () => {
    const worker = {
      adapter: 'claude-desktop',
      id: 'local_m',
      daemon: 'mini',
      name: 'Worker',
      label: 'Worker',
    };
    const finished = todo('far', { state: 'done', status: 'Done', worker, link: '/session/m' });
    const app = render(
      <NeoAskTodos
        entry={entry({ todos: [finished, todo('plain', { state: 'done', status: 'Done' })] })}
        onAnswer={vi.fn()}
        onControl={vi.fn(async () => {})}
      />
    );
    fireEvent.click(app.getByRole('button', { name: /All · 2/ }));
    request.mockResolvedValueOnce({
      ok: false,
      reason: 'remote_control_on',
      detail: 'Remote Control is on for Worker, and only a person can turn it off.',
    });
    step(app, 'Todo far');
    fireEvent.click(app.getByRole('menuitem', { name: 'Archive chat' }));
    fireEvent.click(app.getByRole('button', { name: 'Archive chat' }));
    await waitFor(() =>
      expect(toastsSignal.value.map((toast) => toast.message)).toContain(
        'Remote Control is still on for this chat on mini. Turn it off there in Claude Desktop, then archive it again.'
      )
    );
    expect(request).toHaveBeenLastCalledWith(
      'operation.invoke',
      {
        name: 'neo.session.archive',
        input: { ref: { adapter: 'claude-desktop', id: 'local_m', daemon: 'mini' } },
      },
      { timeout: 300_000 }
    );
  });

  it('a paused step shows Paused with a pause mark and a Resume button', async () => {
    const paused = todo('run', {
      state: 'blocked',
      blockedBy: 'held',
      startedAt: 2,
      status: 'Paused',
      statusCodes: [{ code: 'todo.held', params: {} }],
    });
    const onControl = vi.fn(async () => {});
    const app = render(
      <NeoAskTodos entry={entry({ todos: [paused] })} onAnswer={vi.fn()} onControl={onControl} />
    );
    const row = app.container.querySelector('[data-ask-todo="run"]')!;
    expect(row.querySelector('[data-todo-status]')?.textContent).toBe('Paused');
    expect(row.querySelector('[aria-hidden="true"]')?.textContent).toBe('‖');
    fireEvent.click(row.querySelector('[data-todo-resume]')!);
    await waitFor(() =>
      expect(onControl).toHaveBeenCalledWith(expect.objectContaining({ id: 'run' }), {
        kind: 'resume',
      })
    );
  });

  it('a step paused by a card has no Resume button', () => {
    const carded = todo('run', {
      state: 'blocked',
      blockedBy: 'waiting',
      startedAt: 2,
      statusCodes: [{ code: 'todo.held', params: {} }],
    });
    const app = render(
      <NeoAskTodos entry={entry({ todos: [carded] })} onAnswer={vi.fn()} onControl={vi.fn()} />
    );
    expect(app.container.querySelector('[data-todo-resume]')).toBeNull();
  });

  it.each([
    ['neo', false],
    ['daemon', false],
    ['earlier_step', true],
    ['pack', true],
    ['condition', true],
  ])('a queued step labeled %s shows the waiting clock: %s', (mover, waiting) => {
    const step = todo('run', {
      state: 'doing',
      startedAt: 2,
      statusCodes: [{ code: `queue.waitingOn.${mover}`, params: {} }],
    });
    const app = render(
      <NeoAskTodos entry={entry({ todos: [step] })} onAnswer={vi.fn()} onControl={vi.fn()} />
    );
    const row = app.container.querySelector('[data-ask-todo="run"]')!;
    expect(row.querySelector('[data-todo-mark]')?.textContent).toBe(waiting ? '◷' : '');
  });

  it('a failed step offers no Pause, since the daemon would refuse it', () => {
    const app = render(
      <NeoAskTodos
        entry={entry({
          todos: [
            todo('failed', {
              state: 'blocked',
              blockedBy: 'failure',
              startedAt: 2,
              status: 'Not done',
            }),
          ],
        })}
        onAnswer={vi.fn()}
        onControl={vi.fn(async () => {})}
      />
    );
    step(app, 'Todo failed');
    const items = app.getAllByRole('menuitem').map((item) => item.textContent?.trim());
    expect(items).toContain('Mark done');
    expect(items).not.toContain('Pause');
    expect(items).not.toContain('Hold');
  });

  it('a refused control shows the daemon reason on its step', async () => {
    const onControl = vi.fn(async () => {
      throw new Error('already_waiting: this todo already waits on an open card; answer that one.');
    });
    const app = render(
      <NeoAskTodos
        entry={entry({ todos: [todo('wait')] })}
        onAnswer={vi.fn()}
        onControl={onControl}
      />
    );
    step(app, 'Todo wait');
    fireEvent.click(app.getByRole('menuitem', { name: 'Hold' }));
    expect((await app.findByRole('alert')).textContent).toContain('already_waiting');
  });
});

describe('neoTodoControlCall', () => {
  it('pauses with a plain hold in the language the human uses, and resumes by releasing it', () => {
    locale.value = 'zh-Hans';
    try {
      expect(neoTodoControlCall({ id: 't' }, { kind: 'hold' })).toEqual({
        name: 'neo.todo.hold',
        input: { todoId: 't', reason: '你暂停了这一步。' },
      });
    } finally {
      locale.value = 'en';
    }
    expect(neoTodoControlCall({ id: 't' }, { kind: 'resume' })).toEqual({
      name: 'neo.todo.hold',
      input: { todoId: 't', reason: null },
    });
  });

  it('maps each control to the operation the daemon runs', () => {
    const waiting = { id: 't', startedAt: null };
    expect(neoTodoControlCall(waiting, { kind: 'done' })).toEqual({
      name: 'neo.todo.done',
      input: { todoId: 't', reason: 'The human marked it done.' },
    });
    expect(neoTodoControlCall(waiting, { kind: 'cancel' }).name).toBe('neo.todo.remove');
    expect(neoTodoControlCall(waiting, { kind: 'hold' }).input.reason).toBe(
      'You paused this step.'
    );
    expect(neoTodoControlCall(waiting, { kind: 'priority', priority: 'low' })).toEqual({
      name: 'neo.todo.edit',
      input: { todoId: 't', priority: 'low' },
    });
  });
});

describe('neoTodoHoldable', () => {
  it('matches the states the daemon holds or pauses', () => {
    const at = (patch: Partial<NeoTodoEntry>) => neoTodoHoldable(todo('t', patch));
    expect(at({})).toBe(true);
    expect(at({ state: 'blocked', blockedBy: 'waiting', wait: { since: 1 } })).toBe(true);
    expect(at({ state: 'doing', startedAt: 2 })).toBe(true);
    expect(at({ state: 'blocked', blockedBy: 'waiting', startedAt: 2, wait: { since: 3 } })).toBe(
      true
    );
    expect(at({ state: 'blocked', blockedBy: 'failure', startedAt: 2 })).toBe(false);
    expect(at({ state: 'blocked', blockedBy: 'worker', startedAt: 2 })).toBe(false);
    expect(at({ state: 'blocked', blockedBy: 'check' })).toBe(false);
    expect(at({ statusCodes: [{ code: 'todo.held', params: {} }] })).toBe(false);
  });
});
