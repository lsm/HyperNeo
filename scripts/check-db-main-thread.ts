import { readFileSync, writeFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import ts from 'typescript';

const baselinePath = 'scripts/main-thread-sync-baseline.json';
const lifecycle = [
  'storage/schema/',
  'lib/space/storage/schema/',
  'storage/database-core.ts',
  'storage/database-lock.ts',
  'storage/sqlite-node.ts',
  'storage/sqlite-compat.ts',
  'lib/config-file.ts',
];
const workers = new Set([
  'lib/drivers/copilot-sdk-worker.ts',
  'lib/space/db-query/db-query-worker.ts',
  'lib/message-search-worker.ts',
  'lib/message-search-merge-worker.ts',
  'lib/event-loop-watchdog-worker.ts',
  'lib/neo/packs/model-routing/cooldowns.ts',
  'lib/neo/packs/coding/project-mirror-worker.ts',
  'lib/neo/packs/coding/pr-reminder-worker.ts',
  'lib/neo/packs/coding/pr-rows-worker.ts',
  'lib/neo/packs/coding/unclaimed-issues-db.ts',
  'lib/neo/packs/coding/review-comment-marks-worker.ts',
  'lib/neo/packs/coding/review-after-worker.ts',
  'lib/neo/packs/coding/review-merge-hold-worker.ts',
  'lib/neo/packs/coding/review-stall-worker.ts',
  'lib/neo/packs/coding/session-assignments-worker.ts',
  'lib/neo/packs/coding/unowned-claims-worker.ts',
  'lib/neo/packs/coding/work-account-worker.ts',
  'storage/db-gateway/db-gateway-worker.ts',
  'storage/turn-vector-maintenance-worker.ts',
  'storage/work-feed-worker.ts',
  'lib/space/storage/agent-memory-page-worker.ts',
  'storage/repositories/desktop-clipboard-worker.ts',
  'lib/neo/packs/coding/github-watch-db.ts',
  'storage/repositories/desktop-context-handoff-worker.ts',
  'storage/repositories/github-watched-repo-read.ts',
  'storage/repositories/google-connections-worker.ts',
  'storage/repositories/remote-daemon-secret-worker.ts',
  'storage/repositories/mailbox-delivery-read-worker.ts',
  'storage/repositories/sdk-yield-delivery-worker.ts',
  'storage/repositories/neo-matter-input-worker.ts',
  'storage/repositories/neo-conversation-page-worker.ts',
  'storage/repositories/neo-timeline-page.ts',
  'storage/repositories/neo-matter-proposal-worker.ts',
  'storage/repositories/neo-card-action-worker.ts',
  'storage/repositories/neo-answered-card-read.ts',
  'storage/repositories/neo-front-input-worker.ts',
  'storage/repositories/neo-front-refusal-worker.ts',
  'storage/repositories/neo-matter-topic-read.ts',
  'storage/repositories/neo-held-cards-read.ts',
  'storage/repositories/neo-front-read-worker.ts',
  'storage/repositories/session-native-ids-worker.ts',
  'storage/repositories/neo-human-input-worker.ts',
  'storage/repositories/neo-named-folder-worker.ts',
  'storage/repositories/neo-root-folder-worker.ts',
  'storage/repositories/oxap-session-models-read.ts',
  'storage/repositories/work-activity-read.ts',
  'storage/repositories/hyperneo-work-detail-read.ts',
  'storage/repositories/activity-marks-worker.ts',
  'storage/repositories/job-enqueue-writes.ts',
  'storage/repositories/idle-work-reads-worker.ts',
  'storage/repositories/session-schedule-run-write.ts',
  'storage/repositories/worker-input-worker.ts',
  'storage/repositories/worker-ownership-read-worker.ts',
  'storage/repositories/worker-ownership-write-worker.ts',
  'storage/repositories/work-cleanup-worker.ts',
  'storage/repositories/usage-ledger-worker.ts',
  'storage/repositories/work-started-sessions-worker.ts',
  'storage/repositories/work-turn-todo-worker.ts',
  'storage/repositories/neo-todo-account-worker.ts',
  'storage/repositories/neo-peer-repository.ts',
  'storage/repositories/neo-todo-move-worker.ts',
  'storage/repositories/neo-worker-status-write.ts',
  'storage/repositories/neo-plan-check-worker.ts',
  'storage/repositories/neo-memory-worker.ts',
  'storage/repositories/neo-nightly-review-worker.ts',
  'storage/repositories/neo-project-cleanup-writes.ts',
  'storage/repositories/pairing-request-repository.ts',
  'storage/repositories/pairing-redeem-write.ts',
  'storage/repositories/pairing-revoke-write.ts',
  'storage/repositories/relay-qr-repository.ts',
  'storage/repositories/browser-join-write.ts',
  'storage/repositories/neo-tracker-mirror.ts',
  'storage/repositories/neo-turn-list-worker.ts',
  'storage/repositories/neo-attention-round-write.ts',
  'storage/repositories/agent-memory-embed-worker.ts',
  'storage/sdk-message-body-admission-worker.ts',
  'storage/sdk-message-body-backup-worker.ts',
  'storage/sdk-status-worker.ts',
  'storage/session-transcript-read.ts',
  'storage/antigravity-cli-steps-read.ts',
  'storage/antigravity-desktop-read.ts',
  'storage/cursor-cli-store-read.ts',
  'storage/copilot-desktop-read.ts',
]);
type Kind = 'db' | 'io';
type Counts = Record<string, Partial<Record<Kind, number>>>;
const kinds: Kind[] = ['db', 'io'];

function kindOf(decl: ts.Declaration | undefined): Kind | null {
  if (!decl) return null;
  const file = decl.getSourceFile().fileName;
  const name = ts.getNameOfDeclaration(decl)?.getText() ?? '';
  if (
    /\/storage\/sqlite-(node|compat)\.ts$|\/(@types\/node|bun-types)\/sqlite\.d\.ts$/.test(file)
  ) {
    return 'db';
  }
  if (/\/@types\/node\/(fs|child_process)\.d\.ts$/.test(file)) {
    for (let node: ts.Node = decl; node; node = node.parent) {
      if (
        (node === decl || ts.isModuleDeclaration(node)) &&
        /Sync$/.test(ts.getNameOfDeclaration(node as ts.Declaration)?.getText() ?? '')
      ) {
        return 'io';
      }
    }
  }
  if (/\/bun-types\//.test(file) && name === 'spawnSync') return 'io';
  if (/lib\.es\d+\.sharedmemory\.d\.ts$/.test(file) && name === 'wait') return 'io';
  return null;
}

function scopeOf(root: string, fileName: string): string | null {
  for (const [dir, prefix] of [
    ['packages/daemon/src/', ''],
    ['packages/space/src/', 'lib/space/'],
  ]) {
    const path = relative(join(root, dir), fileName);
    if (path.startsWith('..') || !/\.tsx?$/.test(path)) continue;
    const key = prefix + path;
    if (workers.has(key) || lifecycle.some((entry) => key.startsWith(entry))) return null;
    return `${dir}${path}`;
  }
  return null;
}

function scan(root: string) {
  const configPath = join(root, 'packages/daemon/tsconfig.json');
  const config = ts.getParsedCommandLineOfConfigFile(
    configPath,
    {},
    {
      ...ts.sys,
      onUnRecoverableConfigFileDiagnostic: (d) => {
        throw new Error(ts.flattenDiagnosticMessageText(d.messageText, '\n'));
      },
    }
  );
  if (!config) throw new Error(`Cannot read ${configPath}`);
  const program = ts.createProgram(config.fileNames, config.options);
  const checker = program.getTypeChecker();
  const counts: Counts = {};
  const sites: Record<string, string[]> = {};
  for (const source of program.getSourceFiles()) {
    const file = scopeOf(root, source.fileName);
    if (!file) continue;
    const visit = (node: ts.Node) => {
      if (ts.isCallExpression(node) || ts.isNewExpression(node)) {
        const signature = checker.getResolvedSignature(node);
        let symbol = checker.getSymbolAtLocation(node.expression);
        if (symbol && symbol.flags & ts.SymbolFlags.Alias)
          symbol = checker.getAliasedSymbol(symbol);
        const kind = kindOf(signature?.declaration ?? symbol?.declarations?.[0]);
        if (kind) {
          const entry = (counts[file] ??= {});
          entry[kind] = (entry[kind] ?? 0) + 1;
          const line = source.getLineAndCharacterOfPosition(node.getStart()).line + 1;
          const callee = node.expression;
          const name = ts.isPropertyAccessExpression(callee)
            ? callee.name.text
            : ts.isIdentifier(callee)
              ? callee.text
              : 'call';
          (sites[`${file}:${kind}`] ??= []).push(`  ${file}:${line} ${name}`);
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(source);
  }
  return { counts, sites };
}

function parseBaseline(text: string): Counts {
  const value = JSON.parse(text);
  const valid =
    value &&
    typeof value === 'object' &&
    Object.values(value).every(
      (entry) =>
        entry &&
        typeof entry === 'object' &&
        Object.entries(entry).every(
          ([kind, n]) =>
            kinds.includes(kind as Kind) && Number.isSafeInteger(n) && (n as number) > 0
        )
    );
  if (!valid) throw new Error('Invalid main-thread sync baseline');
  return value;
}

const update = process.argv.includes('--update');
const [rootArg, baseArg] = process.argv.slice(2).filter((arg) => arg !== '--update');
const root = resolve(rootArg ?? join(import.meta.dir, '..'));
const base = baseArg ?? process.env.DB_RATCHET_BASE ?? 'origin/dev';
try {
  const git = (...args: string[]) => {
    const result = Bun.spawnSync(['git', ...args], { cwd: root });
    if (result.exitCode !== 0) throw new Error(result.stderr.toString());
    return result.stdout.toString();
  };
  const baseline = parseBaseline(readFileSync(join(root, baselinePath), 'utf8'));
  const previous = git('ls-tree', base, '--', baselinePath).trim()
    ? parseBaseline(git('show', `${base}:${baselinePath}`))
    : null;
  const { counts, sites } = scan(root);
  const errors: string[] = [];
  const files = [...new Set([...Object.keys(baseline), ...Object.keys(counts)])].sort();
  for (const kind of kinds) {
    let total = 0;
    let limit = 0;
    const before = Object.values(previous ?? {}).reduce(
      (sum, entry) => sum + (entry[kind] ?? 0),
      0
    );
    for (const file of files) {
      const now = counts[file]?.[kind] ?? 0;
      const allowed = baseline[file]?.[kind] ?? 0;
      total += now;
      limit += allowed;
      if (update) continue;
      if (now > allowed) {
        errors.push(`${file} ${kind}: ${now} > baseline ${allowed}`, ...sites[`${file}:${kind}`]);
      } else if (now < allowed) {
        errors.push(`${file} ${kind}: ${now} < baseline ${allowed}; run with --update`);
      }
    }
    console.log(`${kind}: ${total} direct main-thread calls (baseline ${limit})`);
    if (previous && limit > before) {
      errors.push(`baseline ${kind} total may only decrease (${before} -> ${limit})`);
    }
    if (update && total > limit) errors.push(`${kind}: ${total} > baseline ${limit}`);
  }
  if (update && errors.length === 0) {
    writeFileSync(
      join(root, baselinePath),
      `${JSON.stringify(counts, Object.keys(counts).sort().concat(kinds), 2)}\n`
    );
  }
  for (const error of errors) console.error(error);
  process.exitCode = errors.length ? 1 : 0;
} catch (error) {
  console.error(String(error));
  process.exitCode = 1;
}
