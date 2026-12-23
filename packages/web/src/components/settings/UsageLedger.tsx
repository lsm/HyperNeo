import { useEffect, useState } from 'preact/hooks';
import { connectionManager } from '../../lib/connection-manager.ts';
import { invokeOperation } from '../../lib/operations.ts';
import { formatTokens } from '../../lib/utils.ts';
import { SettingsGroupCaption, SettingsSection } from './SettingsSection.tsx';

interface UsageRow {
  bucket: string;
  group: string;
  calls: number;
  uncachedInput: number;
  cacheWrite: number | null;
  cacheRead: number | null;
  output: number;
  cacheHitRate: number | null;
  cacheInput: number | null;
  contextMedian: number | null;
  contextP90: number | null;
  compactions: number;
  weightedInput: number;
}

const RANGES = { '24h': 1, '7d': 7, '30d': 30, '90d': 90 } as const;
const RANGE_LABELS: Record<keyof typeof RANGES, string> = {
  '24h': 'Last 24 hours',
  '7d': 'Last 7 days',
  '30d': 'Last 30 days',
  '90d': 'Last 90 days',
};
const BUCKETS = ['hour', 'day', 'week', 'month'] as const;
const SPLITS = ['source', 'model', 'attribution'] as const;
const DRIVERS: Record<string, string> = {
  hyperneo: 'HyperNeo',
  'codex-desktop': 'Codex Desktop',
  'claude-desktop': 'Claude Desktop',
  'claude-code': 'Claude Code',
  'copilot-cli': 'Copilot',
  antigravity: 'Antigravity',
  space: 'Spaces',
};

function uncountedNote(ids: string[]) {
  const names = new Intl.ListFormat('en', { type: 'conjunction' }).format(
    ids.map((id) => DRIVERS[id] ?? id)
  );
  return `${names} ${ids.length === 1 ? "doesn't" : "don't"} report model usage, so ${ids.length === 1 ? 'its' : 'their'} calls are not counted here.`;
}

const reported = (values: (number | null)[]) =>
  values.some((value) => value !== null)
    ? values.reduce<number>((total, value) => total + (value ?? 0), 0)
    : null;

function totalsByGroup(rows: UsageRow[]): UsageRow[] {
  const groups = Map.groupBy(rows, (row) => row.group);
  return [...groups].map(([group, list]) => {
    const cacheRead = reported(list.map((row) => row.cacheRead));
    const cacheWrite = reported(list.map((row) => row.cacheWrite));
    const cacheInput = reported(list.map((row) => row.cacheInput));
    const sum = (pick: (row: UsageRow) => number) => list.reduce((t, row) => t + pick(row), 0);
    return {
      bucket: '',
      group,
      calls: sum((row) => row.calls),
      uncachedInput: sum((row) => row.uncachedInput),
      cacheWrite,
      cacheRead,
      output: sum((row) => row.output),
      cacheHitRate: cacheInput ? (cacheRead ?? 0) / cacheInput : null,
      cacheInput,
      contextMedian: null,
      contextP90: null,
      compactions: sum((row) => row.compactions),
      weightedInput: sum((row) => row.weightedInput),
    };
  });
}

const hitRate = (rate: number | null) =>
  rate === null ? 'not reported' : `${Math.round(rate * 100)}%`;

function bucketLabel(bucket: string, size: (typeof BUCKETS)[number]) {
  const at = new Date(bucket);
  if (size === 'hour')
    return at.toLocaleString(undefined, { month: 'short', day: 'numeric', hour: 'numeric' });
  if (size === 'month')
    return at.toLocaleDateString(undefined, { month: 'short', year: 'numeric', timeZone: 'UTC' });
  return at.toLocaleDateString(undefined, { month: 'short', day: 'numeric', timeZone: 'UTC' });
}

function UsageTable({ label, rows, bucket }: { label: string; rows: UsageRow[]; bucket?: string }) {
  const columns = [
    'Group',
    'Calls',
    'Input',
    'Cache hit',
    'Output',
    'Weighted input',
    'Compactions',
  ];
  return (
    <div>
      <SettingsGroupCaption>{label}</SettingsGroupCaption>
      <div class="st-group overflow-x-auto">
        <table
          aria-label={label}
          class="w-full whitespace-nowrap text-xs tabular-nums [&_td]:py-2 [&_td]:pr-4 [&_td:first-child]:pl-4 [&_th]:py-2 [&_th]:pr-4 [&_th:first-child]:pl-4"
        >
          <thead class="text-fg-muted text-left">
            <tr>
              {[...(bucket ? [bucket] : []), ...columns, ...(bucket ? ['Context p90'] : [])].map(
                (name) => (
                  <th key={name} class="font-normal">
                    {name}
                  </th>
                )
              )}
            </tr>
          </thead>
          <tbody>
            {rows.map((row) => (
              <tr key={`${row.bucket}|${row.group}`} class="border-t border-line text-fg-soft">
                {bucket && <td>{row.bucket}</td>}
                <td class="font-mono text-fg">{row.group}</td>
                <td>{row.calls}</td>
                <td>{formatTokens(row.uncachedInput)}</td>
                <td>{hitRate(row.cacheHitRate)}</td>
                <td>{formatTokens(row.output)}</td>
                <td>{formatTokens(Math.round(row.weightedInput))}</td>
                <td>{row.compactions}</td>
                {bucket && <td>{row.contextP90 === null ? '—' : formatTokens(row.contextP90)}</td>}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}

export function UsageLedger() {
  const [range, setRange] = useState<keyof typeof RANGES>('7d');
  const [bucket, setBucket] = useState<(typeof BUCKETS)[number]>('day');
  const [split, setSplit] = useState<(typeof SPLITS)[number]>('source');
  const [data, setData] = useState<{ rows: UsageRow[]; unavailable: string[] } | null>(null);
  const [error, setError] = useState('');

  useEffect(() => {
    const hub = connectionManager.getHubIfConnected();
    setData(null);
    setError(hub ? '' : 'Reconnect to read usage.');
    if (!hub) return;
    let live = true;
    const to = Date.now();
    invokeOperation<{ rows: UsageRow[]; unavailable: string[] }>(hub, 'usage.query', {
      from: new Date(to - RANGES[range] * 86_400_000).toISOString(),
      to: new Date(to).toISOString(),
      bucket,
      groupBy: split,
    })
      .then((result) => live && setData(result))
      .catch((cause) => live && setError(cause instanceof Error ? cause.message : String(cause)));
    return () => {
      live = false;
    };
  }, [range, bucket, split]);

  const picker = <T extends string>(
    label: string,
    value: T,
    set: (value: T) => void,
    options: readonly T[],
    name: (value: T) => string = (option) => option[0].toUpperCase() + option.slice(1)
  ) => (
    <select
      aria-label={label}
      class="st-select"
      value={value}
      onChange={(event) => set(event.currentTarget.value as T)}
    >
      {options.map((option) => (
        <option key={option} value={option}>
          {name(option)}
        </option>
      ))}
    </select>
  );

  const rows = data?.rows ?? [];
  return (
    <SettingsSection
      description="Model calls counted once each, from every runtime's own store."
      actions={
        <div class="flex gap-2">
          {picker(
            'Range',
            range,
            setRange,
            Object.keys(RANGES) as (keyof typeof RANGES)[],
            (r) => RANGE_LABELS[r]
          )}
          {picker('Bucket', bucket, setBucket, BUCKETS)}
          {picker('Split by', split, setSplit, SPLITS)}
        </div>
      }
    >
      {error && (
        <p role="alert" class="text-xs text-danger">
          {error}
        </p>
      )}
      {data && !rows.length && <p class="text-xs text-fg-faint">No model calls in this range.</p>}
      {rows.length > 0 && (
        <div>
          <UsageTable label="Totals" rows={totalsByGroup(rows)} />
          <UsageTable
            label="By bucket"
            bucket={bucket[0].toUpperCase() + bucket.slice(1)}
            rows={rows.map((row) => ({ ...row, bucket: bucketLabel(row.bucket, bucket) }))}
          />
        </div>
      )}
      {data?.unavailable.length ? (
        <p class="text-xs text-fg-faint">{uncountedNote(data.unavailable)}</p>
      ) : null}
    </SettingsSection>
  );
}
