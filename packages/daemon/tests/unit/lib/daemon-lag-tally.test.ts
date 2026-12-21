import { describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  attributeStalls,
  countSlowReplies,
  summarizeTopProcesses,
  renderSlowReplies,
  readLagEvents,
  renderLagReport,
  summarizeLag,
} from '../../../../../scripts/daemon-lag-tally.ts';

const fixture = readFileSync(join(import.meta.dirname, 'fixtures/daemon-lag-tally.txt'), 'utf8');

describe('daemon lag tally', () => {
  test('reports UTC days and ranks attributed blocked time without counting watchdog time twice', () => {
    const report = summarizeLag(readLagEvents(fixture));
    expect(report.days).toEqual([
      { day: '2026-10-19', blocks: 1, unresponsive: 0, worstBlockMs: 1200 },
      { day: '2026-10-20', blocks: 3, unresponsive: 1, worstBlockMs: 5000 },
    ]);
    expect(report.groups).toEqual([
      {
        day: '2026-10-19',
        sql: 'select * from jobs where id = ? limit ?',
        blocks: 1,
        totalMs: 1200,
        worstMs: 1200,
      },
      { day: '2026-10-20', sql: 'no SQL', blocks: 1, totalMs: 5000, worstMs: 5000 },
      {
        day: '2026-10-20',
        sql: 'select * from jobs where id = ? limit ?',
        blocks: 2,
        totalMs: 4000,
        worstMs: 2500,
      },
    ]);
    const output = renderLagReport(report);
    expect(output).toContain('| 2026-10-20 | 3 | 1 | 5000 |');
    expect(output).toContain('| 2026-10-20 | 1 | 5000 | 5000 | no SQL |');
    expect(output).not.toContain('private');
    expect(output).not.toContain('60080');
  });

  test('attributes stalls to storage waits or CPU from the archived CPU time and load', () => {
    const record = (message: string, metadata: Record<string, unknown>, load: number) =>
      JSON.stringify({
        timestamp: Date.parse('2026-10-20T00:00:00Z'),
        message,
        metadata,
        machineLoad: { runnable: load, cpus: 8 },
      });
    const text = [
      record('sqlite.query.slow', { durationMs: 2098, cpuMs: 14 }, 5),
      record('sqlite.query.slow', { durationMs: 900, cpuMs: 850 }, 2),
      record(
        'event_loop.lag_activity',
        { lagMs: 1957, resources: { threadCpuMs: 20, offCpuMs: 1937 } },
        9
      ),
      record('ordinary', { durationMs: 5000, cpuMs: 1 }, 1),
    ].join('\n');
    expect(attributeStalls(text)).toEqual([
      { source: 'block', stalls: 1, offCpu: 1, cpuBound: 0, worstMs: 1957, overloaded: 1 },
      { source: 'slow query', stalls: 2, offCpu: 1, cpuBound: 1, worstMs: 2098, overloaded: 0 },
    ]);
    expect(renderLagReport(summarizeLag([]), attributeStalls(text))).toContain(
      '| block | 1 | 1 | 0 | 1957 | 1 |'
    );
  });

  test('counts slow replies once per request and lets a late reply replace the unanswered record', () => {
    const line = (
      timestamp: number,
      requestId: string,
      method: string,
      elapsedMs: number,
      answered: boolean
    ) =>
      JSON.stringify({
        timestamp,
        message: 'request.slow_reply',
        metadata: { requestId, method, elapsedMs, answered, thresholdMs: 10000 },
      });
    const start = Date.parse('2026-12-19T12:00:00Z');
    const text = [
      line(start, 'a', 'space.list', 10000, false),
      line(start + 9000, 'a', 'space.list', 19000, true),
      line(start + 2, 'b', 'message.search', 31000, false),
      line(start + 3, 'c', 'space.list', 12500, true),
      line(start - 5, 'old', 'old.method', 99000, true),
    ].join('\n');
    const replies = countSlowReplies(text, { since: start });
    expect(replies).toMatchObject({ total: 3, unanswered: 1, worstMs: 31000 });
    expect(replies.methods.get('space.list')).toBe(2);
    expect(renderSlowReplies(replies)).toContain('3, never answered 1, worst 31000 ms');
  });

  test('ranks the processes that were busiest while the machine was overloaded', () => {
    const line = (timestamp: number, top: { name: string; cpuPercent: number }[]) =>
      JSON.stringify({ timestamp, message: 'sqlite.query.slow', metadata: {}, topProcesses: top });
    const start = Date.parse('2026-12-19T12:00:00Z');
    const text = [
      line(start, [
        { name: 'builder', cpuPercent: 300 },
        { name: 'indexer', cpuPercent: 90 },
      ]),
      line(start + 1, [
        { name: 'builder', cpuPercent: 200 },
        { name: 'builder', cpuPercent: 500 },
        { name: 'builder', cpuPercent: 100 },
      ]),
      line(start + 2, [{ name: 'indexer', cpuPercent: 120 }]),
      line(start - 5, [{ name: 'old', cpuPercent: 999 }]),
      JSON.stringify({ timestamp: start + 3, message: 'sqlite.query.slow', metadata: {} }),
    ].join('\n');
    expect(summarizeTopProcesses(text, { since: start })).toEqual([
      { name: 'builder', samples: 2, peakPercent: 500 },
      { name: 'indexer', samples: 2, peakPercent: 120 },
    ]);
  });

  test('bounds a last-24-hours report by timestamp and includes a zero-SQL group', () => {
    const report = summarizeLag(readLagEvents(fixture), {
      since: Date.parse('2026-10-20T00:00:00Z'),
      until: Date.parse('2026-10-21T00:00:00Z'),
    });
    expect(report.days).toEqual([
      { day: '2026-10-20', blocks: 3, unresponsive: 1, worstBlockMs: 5000 },
    ]);
    expect(report.groups[0].sql).toBe('no SQL');
  });

  test('groups raw SQL with the logger already collapsing IN lists', () => {
    const lines = [
      '2026-10-20T00:00:00Z [Daemon] Event loop blocked for 1000ms; slowest SQL 800ms: select * from jobs where id in (1, 2)',
      '2026-10-20T00:00:01Z [Daemon] Event loop blocked for 2000ms; slowest SQL 900ms: select * from jobs where id in ( ?.. )',
    ].join('\n');
    const report = summarizeLag(readLagEvents(lines));
    expect(report.groups).toHaveLength(1);
    expect(report.groups[0].totalMs).toBe(3000);
  });

  test('uses timestamped JSONL for an exact console suffix and exposes older undated events', () => {
    const events = readLagEvents(fixture);
    const message = '[Daemon] Event loop blocked for 1500ms';
    const plain = `${message}\n${message}\n`;
    const mirror = JSON.stringify({ timestamp: Date.parse('2026-10-20T00:00:00Z'), message });
    const aligned = readLagEvents(plain, mirror);
    const report = summarizeLag(aligned, {
      since: Date.parse('2026-10-19T00:00:00Z'),
      until: Date.parse('2026-10-21T00:00:00Z'),
    });
    expect(report.days).toEqual([
      { day: '2026-10-20', blocks: 1, unresponsive: 0, worstBlockMs: 1500 },
    ]);
    expect(report.undated).toEqual({ blocks: 1, unresponsive: 0 });
    expect(renderLagReport(report)).toContain('Undated events excluded: 1 blocks, 0 unresponsive');
    expect(events).toHaveLength(5);
  });

  test('accepts JSONL directly, retains missing dates, and refuses to guess from a mismatched mirror', () => {
    const message =
      '[Daemon] Event loop unresponsive for 61000ms; the daemon is not serving requests.';
    const json = JSON.stringify({ timestamp: '2026-10-20T00:00:00+02:00', message });
    expect(summarizeLag(readLagEvents(json)).days).toEqual([
      { day: '2026-10-19', blocks: 0, unresponsive: 1, worstBlockMs: 0 },
    ]);
    expect(summarizeLag(readLagEvents(message)).days[0].day).toBe('undated');
    expect(() => readLagEvents(fixture, json)).toThrow('does not match');
  });

  test('renders an empty observation without inventing a successful day', () => {
    expect(renderLagReport(summarizeLag(readLagEvents('not JSON\n{invalid\n')))).toContain(
      'No dated events in the selected window.'
    );
  });

  test('the read-only CLI prints the selected daily report and refuses invalid time windows', () => {
    const script = join(import.meta.dirname, '../../../../../scripts/daemon-lag-tally.ts');
    const path = join(import.meta.dirname, 'fixtures/daemon-lag-tally.txt');
    const result = spawnSync(
      'bun',
      [script, path, '--since', '2026-10-20T00:00:01Z', '--until', '2026-10-20T00:00:03Z'],
      { encoding: 'utf8' }
    );
    expect(result.status).toBe(0);
    expect(result.stdout).toContain('| 2026-10-20 | 2 | 0 | 5000 |');
    expect(readFileSync(path, 'utf8')).toBe(fixture);
    for (const args of [
      ['--since', 'yesterday'],
      ['--since', '2026-10-21T00:00:00Z', '--until', '2026-10-20T00:00:00Z'],
    ]) {
      const invalid = spawnSync('bun', [script, path, ...args], { encoding: 'utf8' });
      expect(invalid.status).toBe(1);
      expect(invalid.stderr).toContain('--since');
      expect(invalid.stdout).toBe('');
    }
  });
});
