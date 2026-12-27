import { expect, test } from 'bun:test';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  CLAUDE_DESKTOP_UNIFIED_HELPER_BRIEF,
  NEO_PACK_COMPUTER_USE_INSTRUCTIONS,
  NEO_PACK_COMPUTER_USE_WORKER_GUIDANCE,
} from '@hyperneo/prompts';
import type { NeoTodo } from '@hyperneo/shared/types/neo-ask';
import {
  createComputerUsePack,
  windowOrdering,
} from '../../../../src/lib/neo/packs/computer-use/pack.ts';

const plainTodo = {} as NeoTodo;
const desktopTodo = {
  desktopApps: [{ bundleId: 'com.apple.finder', name: 'Finder' }],
} as NeoTodo;

test('serves the guidance with no desktop control preference', () => {
  const pack = createComputerUsePack();
  expect(pack.alwaysEnabled).toBe(true);
  expect(pack.instructions()).toBe(
    `${NEO_PACK_COMPUTER_USE_INSTRUCTIONS}\n\nDesktop Control Models (data):\n[]`
  );
  expect(pack.instructions()).not.toContain('preference');
});

test('gives workers the desktop permission wait rule only when the todo uses desktop apps', () => {
  const pack = createComputerUsePack();
  expect(pack.workerContext?.(desktopTodo)).toBe(NEO_PACK_COMPUTER_USE_WORKER_GUIDANCE);
  expect(NEO_PACK_COMPUTER_USE_WORKER_GUIDANCE).toContain('desktop_permissions_required');
  expect(pack.workerContext?.(plainTodo)).toBeNull();
  expect(
    pack.workerContext?.({ ...desktopTodo, named: { desktopControl: false } } as NeoTodo)
  ).toBeNull();
});

test('tells Neo to order work by window and keep independent windows parallel', () => {
  const instructions = createComputerUsePack().instructions();
  expect(instructions).toContain('same window or its dialogs one at a time');
  expect(instructions).toContain("previous todo's ID in the next todo's after list");
  expect(instructions).toContain('Across matters, wait for the current todo to finish');
  expect(instructions).toContain('Independent windows can run in parallel');
});

test('tells workers to keep going on a locked Mac and to wait their turn', () => {
  const guidance = createComputerUsePack().workerContext?.(desktopTodo) ?? '';
  expect(guidance).toContain('A locked Mac is not a blocker.');
  expect(guidance).toContain('desktop_queued');
  expect(createComputerUsePack().instructions()).toContain(
    'By default, four workers can share this Mac.'
  );
});

test('tells workers and Neo to wait out desktop_busy without unlocking', () => {
  const busy = (text: string) =>
    text.split('\n\n').filter((paragraph) => paragraph.includes('desktop_busy'));
  const guidance = busy(createComputerUsePack().workerContext?.(desktopTodo) ?? '');
  const instructions = busy(createComputerUsePack().instructions() ?? '');
  expect(guidance).toHaveLength(1);
  expect(instructions).toHaveLength(1);
  for (const paragraph of [...guidance, ...instructions]) {
    expect(paragraph).toContain('another task is using the desktop');
    expect(paragraph).not.toMatch(/unlock|reinstall|install/i);
  }
});

test('tells workers to switch to the next listed browser when one is broken', () => {
  const guidance = createComputerUsePack().workerContext?.(desktopTodo) ?? '';
  const paragraph = guidance.split('\n\n').filter((p) => p.includes('browser_broken'));
  expect(paragraph).toHaveLength(1);
  for (const text of [
    'blank',
    'open_tab_failed',
    'open_tab_timeout',
    'automation_not_allowed',
    'next browser',
  ]) {
    expect(paragraph[0]).toContain(text);
  }
  expect(paragraph[0]).toContain('not a blocker');
  expect(createComputerUsePack().instructions()).toContain('com.apple.Safari');
});

test('routes Remote Control and archiving through daemon operations', () => {
  const instructions = createComputerUsePack().instructions();
  expect(instructions).toContain(
    'The daemon alone manages Remote Control, session archiving and session closing.'
  );
  for (const name of [
    'work.remoteControl',
    'work.status',
    'neo.session.follow',
    'neo.session.archive',
  ])
    expect(instructions).toContain(name);
  expect(instructions).not.toMatch(/neo-helper|desktop-wake/);
});

test('the internal helper brief uses the requested Remote Control state', () => {
  expect(CLAUDE_DESKTOP_UNIFIED_HELPER_BRIEF).toContain(
    'To turn Remote Control on or off, use set_remote_control with the requested enabled value.'
  );
});

test('loads the ordering marker for session recovery before extensions start', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'window-order-'));
  const marker = join(dir, 'window-order.off');
  const ordering = windowOrdering(marker);
  try {
    await writeFile(marker, '');
    const pack = createComputerUsePack(undefined, ordering.enabled);
    await ordering.load();
    expect(pack.instructions()).not.toContain('same window or its dialogs');
    expect(pack.guidance).toContain('four workers');
    await rm(marker);
    await ordering.start();
    expect(pack.guidance).toBe(NEO_PACK_COMPUTER_USE_INSTRUCTIONS);
  } finally {
    ordering.stop();
    await rm(dir, { recursive: true, force: true });
  }
});
