import { expect, test } from 'bun:test';
import {
  CLAUDE_DESKTOP_UNIFIED_HELPER_BRIEF,
  NEO_PACK_COMPUTER_USE_INSTRUCTIONS,
  NEO_PACK_COMPUTER_USE_WORKER_GUIDANCE,
} from '@hyperneo/prompts';
import { createComputerUsePack } from '../../../../src/lib/neo/packs/computer-use/pack.ts';

test('serves the guidance with no desktop control preference', () => {
  const pack = createComputerUsePack();
  expect(pack.alwaysEnabled).toBe(true);
  expect(pack.instructions()).toBe(
    `${NEO_PACK_COMPUTER_USE_INSTRUCTIONS}\n\nDesktop Control Models (data):\n[]`
  );
  expect(pack.instructions()).not.toContain('preference');
});

test('gives workers the desktop permission wait rule', () => {
  expect(createComputerUsePack().workerContext?.()).toBe(NEO_PACK_COMPUTER_USE_WORKER_GUIDANCE);
  expect(NEO_PACK_COMPUTER_USE_WORKER_GUIDANCE).toContain('desktop_permissions_required');
});

test('tells workers to keep going on a locked Mac and to wait their turn', () => {
  const guidance = createComputerUsePack().workerContext?.() ?? '';
  expect(guidance).toContain('A locked Mac is not a blocker.');
  expect(guidance).toContain('desktop_queued');
  expect(createComputerUsePack().instructions()).toContain(
    'One desktop worker uses this Mac at a time.'
  );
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

test('the internal helper brief covers turning Remote Control on and off', () => {
  expect(CLAUDE_DESKTOP_UNIFIED_HELPER_BRIEF).toContain(
    'To turn Remote Control on or off, use set_remote_control.'
  );
});
