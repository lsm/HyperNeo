import { readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { countPipelineRoutes, readRepositorySources } from './system-map.ts';
import { effectKeys, reportPipelineEffects } from './pipeline-effect-report.ts';

const baselinePath = 'scripts/pipeline-ratchet-baseline.json';
const routeKeys = ['missing', 'misnamed', 'dynamic', 'unreadable'] as const;
const keys = [...routeKeys, ...effectKeys] as const;
type Counts = Record<(typeof keys)[number], number>;
const update = process.argv.includes('--update');
const [rootArg, baseArg] = process.argv.slice(2).filter((arg) => arg !== '--update');
const root = resolve(rootArg ?? join(import.meta.dir, '..'));
const base = baseArg ?? process.env.DB_RATCHET_BASE ?? 'origin/dev';

function parseBaseline<K extends keyof Counts>(
  text: string,
  required: readonly K[]
): Record<K, number> {
  const value: unknown = JSON.parse(text);
  if (
    !value ||
    typeof value !== 'object' ||
    Object.keys(value).length !== required.length ||
    required.some(
      (key) =>
        !Object.hasOwn(value, key) ||
        !Number.isSafeInteger(Reflect.get(value, key)) ||
        Reflect.get(value, key) < 0
    )
  ) {
    throw new Error('Invalid pipeline ratchet baseline');
  }
  return value as Record<K, number>;
}

try {
  const baseline = parseBaseline(readFileSync(join(root, baselinePath), 'utf8'), keys);
  const git = (...args: string[]) => {
    const result = Bun.spawnSync(['git', ...args], { cwd: root });
    if (result.exitCode !== 0) throw new Error(result.stderr.toString());
    return result.stdout.toString();
  };
  const previousText =
    git('ls-tree', base, '--', baselinePath).trim() && git('show', `${base}:${baselinePath}`);
  const previous: Partial<Counts> = previousText
    ? Object.hasOwn(JSON.parse(previousText), 'outside')
      ? parseBaseline(previousText, keys)
      : parseBaseline(previousText, routeKeys)
    : {};
  const sources = readRepositorySources(root, true);
  const rows = reportPipelineEffects(sources);
  const current = {
    ...countPipelineRoutes(sources),
    outside: rows.outside.length,
    shell: rows.shell.length,
    web: rows.web.length,
  };
  let failed = false;
  for (const key of keys) {
    console.log(`${key}: ${current[key]} (baseline ${baseline[key]})`);
    if (key in rows)
      for (const entry of rows[key as (typeof effectKeys)[number]]) console.log(`  ${entry}`);
    const ceiling = previous[key];
    if (ceiling !== undefined && baseline[key] > ceiling) {
      console.error(`${key}: baseline may only decrease (${ceiling} -> ${baseline[key]})`);
      failed = true;
    }
    if (current[key] > baseline[key]) {
      console.error(`${key}: ${current[key]} > baseline ${baseline[key]}`);
      failed = true;
    } else if (current[key] < baseline[key] && !update) {
      console.error(
        `${key}: lower the baseline to ${current[key]} with bun run check:pipeline-ratchet --update`
      );
      failed = true;
    }
  }
  console.log(`webCovered: ${rows.webCovered.length}`);
  for (const entry of rows.webCovered) console.log(`  ${entry}`);
  if (update && !failed) {
    writeFileSync(join(root, baselinePath), `${JSON.stringify(current, null, 2)}\n`);
  }
  process.exitCode = failed ? 1 : 0;
} catch (error) {
  console.error(String(error));
  process.exitCode = 1;
}
