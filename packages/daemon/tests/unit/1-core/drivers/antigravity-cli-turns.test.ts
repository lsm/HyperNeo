import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createAntigravityAdapter } from '../../../../src/lib/drivers/antigravity-adapter.ts';
import { readAntigravitySteps } from '../../../../src/storage/antigravity-cli-steps-read.ts';
import { Database } from '../../../../src/storage/sqlite-compat.ts';

const id = '0b6f1d2e-3c4a-4b5d-8e6f-7a8b9c0d1e2f';
const base = Date.parse('2026-11-28T10:00:00Z') / 1000;

const varint = (value: number) => {
  const bytes: number[] = [];
  for (; value >= 0x80; value = Math.floor(value / 128)) bytes.push((value % 128) | 0x80);
  return [...bytes, value];
};
const field = (number: number, value: number | string | Uint8Array) => {
  if (typeof value === 'number') return [...varint(number * 8), ...varint(value)];
  const bytes = typeof value === 'string' ? new TextEncoder().encode(value) : value;
  return [...varint(number * 8 + 2), ...varint(bytes.length), ...bytes];
};
const message = (...fields: number[][]) => new Uint8Array(fields.flat());
const at = (second: number) => message(field(1, base + second), field(2, 500_000_000));
const metadata = (created: number, completed?: number) =>
  message(field(1, at(created)), ...(completed === undefined ? [] : [field(8, at(completed))]));
const user = (text: string, clientMessageId?: string) =>
  message(
    field(19, message(field(2, text), ...(clientMessageId ? [field(19, clientMessageId)] : [])))
  );
const reply = (text: string) => message(field(20, message(field(1, text))));

let home: string;
const adapter = () => {
  const agy = createAntigravityAdapter('agy', 'fixture', undefined, undefined, async (read) =>
    readAntigravitySteps(read)
  );
  const { turns } = agy;
  if (!turns) throw new Error('turns is not offered');
  return { capabilities: agy.capabilities, turns };
};

function openStore() {
  const folder = join(home, '.gemini/antigravity-cli/conversations');
  mkdirSync(folder, { recursive: true });
  return new Database(join(folder, `${id}.db`));
}

function writeSteps(steps: [number, number, Uint8Array, Uint8Array][]) {
  const db = openStore();
  db.exec(`CREATE TABLE steps (idx integer PRIMARY KEY, step_type integer, status integer,
    metadata blob, step_payload blob)`);
  const insert = db.prepare('INSERT INTO steps VALUES (?, ?, ?, ?, ?)');
  for (const [index, step] of steps.entries()) insert.run(index * 3 + 5, ...step);
  db.close();
}

describe('createAntigravityAdapter.turns', () => {
  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'agy-turns-'));
    vi.stubEnv('HOME', home);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(home, { recursive: true, force: true });
  });

  it('lists finished turns from the saved steps and pages with the cursor across idx gaps', async () => {
    writeSteps([
      [101, 3, metadata(0), message()],
      [14, 3, metadata(1), user('Name a lighthouse.', 'input-1')],
      [15, 3, metadata(2, 3), reply('Fastnet, https://example.test/fastnet')],
      [14, 3, metadata(4), user('Another one.')],
      [15, 6, metadata(5, 6), reply('Hook')],
      [14, 3, metadata(7), user('A third.')],
      [15, 2, metadata(8), reply('Still writing')],
    ]);
    const agy = adapter();
    expect(agy.capabilities).toContain('turns');
    const ref = { adapter: 'antigravity-cli', id };

    const first = await agy.turns(ref);

    expect(first.ok && first.value.turns.map(({ cursor: _, ...fact }) => fact)).toEqual([
      {
        id: 'step-1',
        startedAt: (base + 1) * 1000 + 500,
        endedAt: (base + 3) * 1000 + 500,
        ended: 'done',
        inputs: ['input-1'],
        urls: ['https://example.test/fastnet'],
        finalUrls: ['https://example.test/fastnet'],
        complete: true,
      },
      {
        id: 'step-3',
        startedAt: (base + 4) * 1000 + 500,
        endedAt: (base + 6) * 1000 + 500,
        ended: 'stopped',
        inputs: ['step-3'],
        urls: [],
        finalUrls: [],
        complete: true,
      },
    ]);
    const cursor = first.ok ? first.value.turns[0].cursor : undefined;
    const later = await agy.turns(ref, cursor);
    expect(later.ok && later.value.turns.map((turn) => turn.id)).toEqual(['step-3']);
  });

  it('rejects a conversation without saved steps and an id that is not a conversation id', async () => {
    const agy = adapter();

    const missing = await agy.turns({ adapter: 'antigravity-cli', id });
    const traversal = await agy.turns({ adapter: 'antigravity-cli', id: '../x' });

    expect(missing).toMatchObject({ ok: false, reason: 'not_found' });
    expect(traversal).toMatchObject({ ok: false, reason: 'not_found' });
  });

  it('rejects a store without a steps table and a step that does not decode', async () => {
    const ref = { adapter: 'antigravity-cli', id };
    openStore().close();
    const empty = await adapter().turns(ref);
    rmSync(join(home, '.gemini'), { recursive: true });
    writeSteps([[14, 3, new Uint8Array([0x0b]), message()]]);
    const malformed = await adapter().turns(ref);

    expect(empty).toMatchObject({ ok: false, reason: 'not_found' });
    expect(malformed).toMatchObject({ ok: false, reason: 'not_found' });
  });

  it('offers turns only when it can read saved steps', () => {
    expect(createAntigravityAdapter('agy', 'fixture').capabilities).not.toContain('turns');
  });
});
