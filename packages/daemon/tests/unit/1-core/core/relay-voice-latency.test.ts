import { describe, expect, test } from 'bun:test';
import { judge, parseSamples, type Sample } from '../../../../../../scripts/relay-voice-latency';

const combos = (['iphone', 'android'] as const).flatMap((platform) =>
  (['wifi', 'cellular'] as const).flatMap((network) =>
    (['tailscale', 'relay'] as const).map((route) => ({ platform, network, route }))
  )
);

const run = (relayExtraMs: number): Sample[] =>
  combos.flatMap((at) => {
    const ms = 100 + (at.route === 'relay' ? relayExtraMs : 0);
    const playback = (loaded: boolean): Sample => ({
      ...at,
      metric: 'playback',
      loaded,
      firstAudioMs: ms,
      longestGapMs: 90,
      gapsOver200ms: 0,
    });
    return [
      ...Array.from({ length: 300 }, (): Sample => ({ ...at, metric: 'health', ms })),
      ...Array.from({ length: 50 }, (): Sample => ({ ...at, metric: 'stop_to_final', ms })),
      ...Array.from({ length: 20 }, () => playback(true)),
      playback(false),
    ];
  });

describe('judge', () => {
  test('passes a complete run exactly on the tightest budget', () => {
    const { report, failures } = judge(run(80));
    expect(failures).toEqual([]);
    expect(report).toContain('iphone wifi relay health: n=300 p50=180.0ms p95=180.0ms');
    expect(report).toContain(
      'android cellular relay playback: longest gap 90.0ms, gaps over 200ms 0'
    );
  });

  test('fails each budget the relay route exceeds', () => {
    const { failures } = judge(run(201));
    expect(failures.filter((failure) => failure.startsWith('iphone wifi'))).toEqual([
      'iphone wifi health p50: relay +201.0ms, limit +80ms',
      'iphone wifi health p95: relay +201.0ms, limit +200ms',
      'iphone wifi stop_to_final p95: relay +201.0ms, limit +150ms',
      'iphone wifi send_to_audio p95: relay +201.0ms, limit +100ms',
    ]);
  });

  test('fails a relay playback gap and leaves a Tailscale gap to the report', () => {
    const samples = run(0);
    for (const sample of samples)
      if (sample.metric === 'playback' && sample.platform === 'iphone' && !sample.loaded)
        sample.gapsOver200ms = 1;
    expect(judge(samples).failures).toEqual([
      'iphone wifi relay playback: 1 gaps over 200ms, limit 0',
      'iphone cellular relay playback: 1 gaps over 200ms, limit 0',
    ]);
  });

  test('fails when samples are missing', () => {
    const { failures } = judge([]);
    expect(failures).toHaveLength(40);
    expect(failures).toContain('android wifi relay health: 0 of 300 samples');
  });
});

describe('parseSamples', () => {
  test('reads lines and skips blank ones', () => {
    const line = '{"platform":"iphone","network":"wifi","route":"relay","metric":"health","ms":4}';
    expect(parseSamples(`${line}\n\n`, 'a.jsonl')).toEqual([JSON.parse(line)]);
  });

  test('names the file and line it rejects', () => {
    expect(() => parseSamples('\n{"ms":1}', 'a.jsonl')).toThrow(
      'a.jsonl:2 is not a latency sample'
    );
  });
});
