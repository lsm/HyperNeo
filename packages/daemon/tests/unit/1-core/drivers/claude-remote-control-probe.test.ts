import { describe, expect, test } from 'vitest';
import turns from '../../../fixtures/claude-remote-control-native/turns.json';
import {
  claudeRemoteControlRead,
  claudeRemoteControlSwitch,
} from '../../../../src/lib/drivers/claude-remote-control-probe.ts';
import {
  nextClaudeRemoteControlStep,
  planClaudeRemoteControl,
} from '../../../../src/lib/drivers/claude-remote-control.ts';

const helper = 'probe-helper';
const target = { sessionId: 'local_probe', title: 'Probe target' };
const lines = (rows: readonly unknown[]) => rows.map((row) => JSON.stringify(row));

describe('claudeRemoteControlRead', () => {
  test.each([
    ['off', target.sessionId, 'off'],
    ['on', target.sessionId, 'on'],
    ['reconnected', target.sessionId, 'on'],
    ['unavailable', 'local_missing', 'unavailable'],
  ] as const)('reads the captured %s turn', (name, id, state) => {
    const { receipt, rows } = turns[name];
    expect(claudeRemoteControlRead(lines(rows), receipt, helper, id)).toBe(state);
  });

  test('accepts a native confirmation for the inbox receipt when Desktop assigns its own UUID', () => {
    const {
      receipt,
      rows: [input, ...response],
    } = turns.on;
    const peerInput = {
      ...input,
      uuid: 'desktop-input',
      isMeta: true,
      turnOrigin: 'peer',
      origin: { kind: 'peer', msg_id: receipt.inputId, body: '[probe input]' },
    };
    const transcript = lines([peerInput, ...response]);
    expect(
      claudeRemoteControlRead(
        transcript,
        { ...receipt, inputId: 'another-request' },
        helper,
        target.sessionId
      )
    ).toBe('unavailable');
    expect(claudeRemoteControlRead(transcript, receipt, helper, target.sessionId)).toBe('on');
  });

  test('reads a request Desktop queued into the helper turn already running', () => {
    const {
      receipt,
      rows: [, ...response],
    } = turns.off;
    const queued = {
      type: 'attachment',
      uuid: 'desktop-attachment',
      isSidechain: false,
      attachment: {
        type: 'queued_command',
        isMeta: true,
        origin: { kind: 'peer', msg_id: receipt.inputId, body: '[probe input]' },
      },
    };
    const transcript = lines([queued, ...response]);
    expect(
      claudeRemoteControlRead(
        transcript,
        { ...receipt, inputId: 'another-request' },
        helper,
        target.sessionId
      )
    ).toBe('unavailable');
    expect(claudeRemoteControlRead(transcript, receipt, helper, target.sessionId)).toBe('off');
  });

  test('rejects a read when the delivery receipt or target does not match', () => {
    const { receipt, rows } = turns.on;
    expect(claudeRemoteControlRead(lines(rows), undefined, helper, target.sessionId)).toBe(
      'unavailable'
    );
    expect(claudeRemoteControlRead(lines(rows), receipt, 'another-helper', target.sessionId)).toBe(
      'unavailable'
    );
    expect(claudeRemoteControlRead(lines(rows), receipt, helper, 'local_other')).toBe(
      'unavailable'
    );
  });

  test('rejects a late result from the preceding request', () => {
    const { rows: earlier } = turns.on;
    const [input, call, result, end] = turns.off.rows;
    const rows = [...earlier.slice(0, 2), input, call, earlier[2], end];
    expect(claudeRemoteControlRead(lines(rows), turns.off.receipt, helper, target.sessionId)).toBe(
      'unavailable'
    );
    rows.splice(-1, 0, result);
    expect(claudeRemoteControlRead(lines(rows), turns.off.receipt, helper, target.sessionId)).toBe(
      'off'
    );
  });

  test('rejects malformed tool JSON and never uses assistant prose', () => {
    const [input, call, result, end] = turns.on.rows;
    const corrupt = JSON.stringify(result).replace('remoteControlActive', 'otherField');
    const prose = {
      ...end,
      message: { ...end.message, content: [{ type: 'text', text: 'Remote Control is on.' }] },
    };
    expect(
      claudeRemoteControlRead(
        [...lines([input, call]), corrupt, ...lines([prose])],
        turns.on.receipt,
        helper,
        target.sessionId
      )
    ).toBe('unavailable');
  });
});

describe('claudeRemoteControlSwitch', () => {
  test.each([
    ['connecting', 'accepted'],
    ['refused', 'refused'],
  ] as const)('classifies the native %s switch turn', (name, expected) => {
    const { inputId, rows } = turns[name];
    expect(
      claudeRemoteControlSwitch(
        lines(rows),
        { executionId: helper, inputId },
        helper,
        target.sessionId
      )
    ).toBe(expected);
  });

  test('treats a permission transport error as unavailable', () => {
    const { inputId, rows } = turns.refused;
    const input = lines(rows).map((line) =>
      line.replace(
        /Remote Control for session .* It is off now\./,
        'Tool permission request failed: AbortError: Tool permission stream closed'
      )
    );
    expect(
      claudeRemoteControlSwitch(input, { executionId: helper, inputId }, helper, target.sessionId)
    ).toBe('unavailable');
  });
});

describe('planClaudeRemoteControl', () => {
  const record = { ...target, cliSessionId: 'probe', isArchived: false, lastActivityAt: 0 };
  const desktop = { sessionId: 'probe', owner: 'desktop', pid: 1, status: 'idle' } as const;
  const outside = { ...desktop, owner: 'cli' } as const;

  test('turns Remote Control back on for a session where it was switched off', () => {
    const optOut = { ...record, remoteControlUserEnabled: false };
    expect(planClaudeRemoteControl(target, [optOut], [], [], new Map(), 0)).toEqual({
      background: optOut,
    });
  });

  test('refuses a session in a terminal, waits for blocked slots and reads an owned target without a wake', () => {
    expect(planClaudeRemoteControl(target, [record], [outside], [], new Map(), 0)).toMatchObject({
      reason: {
        reason: 'not_delivered',
        detail: expect.stringContaining('running in a terminal or another program'),
      },
    });
    expect(planClaudeRemoteControl(target, [record], [desktop], [], new Map(), 0, 1)).toMatchObject(
      {
        reason: { detail: expect.stringContaining('has no free slot') },
      }
    );
    expect(planClaudeRemoteControl(target, [record], [desktop], [], new Map(), 0)).toEqual({
      freeSlots: [],
    });
  });

  test('starts a target Desktop does not run in the background, needing no Desktop slot', () => {
    expect(planClaudeRemoteControl(target, [record], [], [], new Map(), 0, 1)).toEqual({
      background: record,
    });
  });
});

describe('nextClaudeRemoteControlStep', () => {
  test('requests a switch once after an off read and budgets two post-switch reads', () => {
    expect(nextClaudeRemoteControlStep('off', undefined, 0)).toEqual({ action: 'enable' });
    expect(nextClaudeRemoteControlStep('off', 'accepted', 0)).toEqual({ readAfterMs: 5_000 });
    expect(nextClaudeRemoteControlStep('off', 'accepted', 1)).toEqual({ readAfterMs: 20_000 });
    expect(nextClaudeRemoteControlStep('off', 'accepted', 2)).toEqual({ state: 'connecting' });
  });

  test('returns on only from the native read and refused only from a native refusal', () => {
    expect(nextClaudeRemoteControlStep('on', 'accepted', 1)).toEqual({ state: 'on' });
    expect(nextClaudeRemoteControlStep('unavailable', 'refused', 0)).toEqual({ state: 'refused' });
    expect(nextClaudeRemoteControlStep('unavailable', undefined, 0)).toEqual({
      state: 'connecting',
    });
    expect(nextClaudeRemoteControlStep('unavailable', 'unavailable', 2)).toEqual({
      state: 'connecting',
    });
  });
});
