#!/usr/bin/env bun
import { readFileSync } from 'node:fs';

const PLATFORMS = ['iphone', 'android'] as const;
const NETWORKS = ['wifi', 'cellular'] as const;
const ROUTES = ['tailscale', 'relay'] as const;

type Where = {
  platform: (typeof PLATFORMS)[number];
  network: (typeof NETWORKS)[number];
  route: (typeof ROUTES)[number];
};
type Playback = Where & {
  metric: 'playback';
  loaded: boolean;
  firstAudioMs: number;
  longestGapMs: number;
  gapsOver200ms: number;
};
export type Sample = (Where & { metric: 'health' | 'stop_to_final'; ms: number }) | Playback;

const isMs = (value: unknown) => typeof value === 'number' && value >= 0;

function isSample(value: Record<string, unknown>): boolean {
  const { platform, network, route, metric } = value;
  if (
    !PLATFORMS.includes(platform as Where['platform']) ||
    !NETWORKS.includes(network as Where['network']) ||
    !ROUTES.includes(route as Where['route'])
  )
    return false;
  if (metric === 'health' || metric === 'stop_to_final') return isMs(value.ms);
  return (
    metric === 'playback' &&
    typeof value.loaded === 'boolean' &&
    isMs(value.firstAudioMs) &&
    isMs(value.longestGapMs) &&
    Number.isInteger(value.gapsOver200ms) &&
    isMs(value.gapsOver200ms)
  );
}

const TIMINGS = [
  { name: 'health', metric: 'health', required: 300, budget: { p50: 80, p95: 200 } },
  { name: 'stop_to_final', metric: 'stop_to_final', required: 50, budget: { p95: 150 } },
  { name: 'send_to_audio', metric: 'playback', required: 20, budget: { p95: 100 } },
] as const;

export function parseSamples(text: string, file: string): Sample[] {
  return text.split('\n').flatMap((line, index) => {
    if (!line.trim()) return [];
    let value: unknown;
    try {
      value = JSON.parse(line);
    } catch {
      value = null;
    }
    if (!value || !isSample(value as Record<string, unknown>))
      throw new Error(`${file}:${index + 1} is not a latency sample`);
    return [value as Sample];
  });
}

function nearestRank(values: number[], percent: number): number {
  const sorted = values.toSorted((a, b) => a - b);
  return sorted[Math.ceil((percent / 100) * sorted.length) - 1];
}

export function judge(samples: Sample[]): { report: string[]; failures: string[] } {
  const report: string[] = [];
  const failures: string[] = [];
  for (const platform of PLATFORMS) {
    for (const network of NETWORKS) {
      const here = samples.filter((s) => s.platform === platform && s.network === network);
      const label = `${platform} ${network}`;
      for (const timing of TIMINGS) {
        const measured = ROUTES.map((route) => {
          const values = here
            .filter((s) => s.route === route && s.metric === timing.metric)
            .map((s) => (s.metric === 'playback' ? s.firstAudioMs : s.ms));
          const stats = values.length
            ? { p50: nearestRank(values, 50), p95: nearestRank(values, 95) }
            : undefined;
          report.push(
            `${label} ${route} ${timing.name}: n=${values.length}` +
              (stats ? ` p50=${stats.p50.toFixed(1)}ms p95=${stats.p95.toFixed(1)}ms` : '')
          );
          if (values.length < timing.required)
            failures.push(
              `${label} ${route} ${timing.name}: ${values.length} of ${timing.required} samples`
            );
          return stats;
        });
        const [tailscale, relay] = measured;
        if (!tailscale || !relay) continue;
        for (const [key, limit] of Object.entries(timing.budget) as ['p50' | 'p95', number][]) {
          const extra = relay[key] - tailscale[key];
          if (extra > limit)
            failures.push(
              `${label} ${timing.name} ${key}: relay +${extra.toFixed(1)}ms, limit +${limit}ms`
            );
        }
      }
      for (const route of ROUTES) {
        const played = here.filter(
          (s): s is Playback => s.route === route && s.metric === 'playback'
        );
        const gaps = played.reduce((sum, s) => sum + s.gapsOver200ms, 0);
        const longest = played.length
          ? `${Math.max(...played.map((s) => s.longestGapMs)).toFixed(1)}ms`
          : 'none';
        report.push(`${label} ${route} playback: longest gap ${longest}, gaps over 200ms ${gaps}`);
        for (const [loaded, required] of [
          [true, 20],
          [false, 1],
        ] as const) {
          const count = played.filter((s) => s.loaded === loaded).length;
          if (count < required)
            failures.push(
              `${label} ${route} ${loaded ? 'loaded' : 'clean'} playback: ${count} of ${required} samples`
            );
        }
        if (route === 'relay' && gaps > 0)
          failures.push(`${label} relay playback: ${gaps} gaps over 200ms, limit 0`);
      }
    }
  }
  return { report, failures };
}

if (import.meta.main) {
  const files = process.argv.slice(2);
  if (files.length === 0) {
    process.stderr.write('Usage: bun scripts/relay-voice-latency.ts <samples.jsonl>...\n');
    process.exit(2);
  }
  let samples: Sample[];
  try {
    samples = files.flatMap((file) => parseSamples(readFileSync(file, 'utf8'), file));
  } catch (error) {
    process.stderr.write(`${(error as Error).message}\n`);
    process.exit(2);
  }
  const { report, failures } = judge(samples);
  process.stdout.write(
    [
      ...report,
      ...failures.map((failure) => `FAIL ${failure}`),
      `${samples.length} samples, ${failures.length} failures`,
      '',
    ].join('\n')
  );
  process.exitCode = failures.length ? 1 : 0;
}
