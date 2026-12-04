import { expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { describeSourceStages } from './pipeline-source-map.ts';
import {
  buildSystemMap,
  countPipelineRoutes,
  formatImpact,
  formatWhere,
  impact,
  isSource,
  where,
  type PackageEntry,
} from './system-map.ts';

const OPERATIONS = 'packages/daemon/src/lib/todo/operations.ts';
const REPOSITORY = 'packages/daemon/src/storage/todo-repository.ts';
const READER = 'packages/daemon/src/lib/desktop/reader.ts';
const LISTENER = 'packages/daemon/src/lib/feed/listener.ts';
const CONTROLS = 'packages/web/src/todo/controls.ts';
const HANDLER = 'packages/daemon/src/lib/rpc-handlers/todo.ts';
const NAMES = 'packages/shared/src/types/operation-names/todo.ts';
const MIGRATION = 'packages/daemon/src/storage/schema/m001-todos.ts';

const packages = new Map<string, PackageEntry>([
  [
    '@fixture/shared',
    { dir: 'packages/shared', exports: { './types/*': './src/types/*.ts' }, main: 'src/mod.ts' },
  ],
]);

function fixture() {
  return buildSystemMap(
    new Map([
      [NAMES, "export const TODO_NAMES = ['todo.remove'] as const;"],
      [MIGRATION, 'export const up = `CREATE TABLE todos (id TEXT); UPDATE todos SET id = id`;'],
      [
        REPOSITORY,
        'export const remove = `DELETE FROM todos WHERE id = ?`;\nexport const all = `SELECT id FROM todos`;',
      ],
      [
        OPERATIONS,
        [
          "import { remove } from '../../storage/todo-repository.js';",
          "import type { TODO_NAMES } from '@fixture/shared/types/operation-names/todo';",
          "export const operation = defineOperation({ name: 'todo.remove', execute: remove });",
          "export const tell = (bus) => bus.publish('todo.removed', {});",
        ].join('\n'),
      ],
      [READER, 'export const count = `SELECT COUNT(*) FROM todos`;'],
      [LISTENER, "export const listen = (bus) => bus.subscribe('todo.removed', () => {});"],
      [
        CONTROLS,
        "export const remove = (hub) => invokeOperation(hub, 'todo.remove', {});\nexport const list = (hub) => hub.request('todo.list');",
      ],
      [
        HANDLER,
        "export const setup = (messageHub) => messageHub.onRequest('todo.list', () => []);",
      ],
    ]),
    packages
  );
}

test('isSource keeps package sources and drops tests and declarations', () => {
  expect(isSource('packages/daemon/src/lib/a.ts')).toBe(true);
  expect(isSource('packages/web/src/a.tsx')).toBe(true);
  expect(isSource('packages/daemon/tests/unit/a.test.ts')).toBe(false);
  expect(isSource('packages/web/src/lib/__tests__/a.ts')).toBe(false);
  expect(isSource('packages/shared/src/sdk/sdk.d.ts')).toBe(false);
  expect(isSource('scripts/system-map.ts')).toBe(false);
});

test('where lists the readers and writers of a table without migrations', () => {
  expect(where(fixture(), 'todos')).toEqual([
    { kind: 'table', name: 'todos', role: 'reads', path: READER },
    { kind: 'table', name: 'todos', role: 'reads', path: REPOSITORY },
    { kind: 'table', name: 'todos', role: 'writes', path: REPOSITORY },
  ]);
});

test('where links virtual and temporary tables', () => {
  const map = buildSystemMap(
    new Map([
      [
        MIGRATION,
        'export const up = `CREATE VIRTUAL TABLE IF NOT EXISTS todo_fts USING fts5(body); CREATE TEMP TABLE todo_scratch (id TEXT)`;',
      ],
      [
        REPOSITORY,
        'export const index = `INSERT INTO todo_fts (body) VALUES (?)`;\nexport const scratch = `SELECT id FROM todo_scratch`;',
      ],
    ])
  );
  expect(where(map, 'todo_fts')).toEqual([
    { kind: 'table', name: 'todo_fts', role: 'writes', path: REPOSITORY },
  ]);
  expect(where(map, 'todo_scratch')).toEqual([
    { kind: 'table', name: 'todo_scratch', role: 'reads', path: REPOSITORY },
  ]);
});

test('where links an operation name that has no dot', () => {
  const map = buildSystemMap(
    new Map([
      [NAMES, "export const TODO_NAMES = ['send_todo'] as const;"],
      [OPERATIONS, "export const operation = defineOperation({ name: 'send_todo' });"],
      [CONTROLS, "export const send = (hub) => invokeOperation(hub, 'send_todo', {});"],
    ])
  );
  expect(where(map, 'send_todo').map((link) => [link.role, link.path])).toEqual([
    ['defines', OPERATIONS],
    ['uses', CONTROLS],
  ]);
});

test('where sees a handler registered with long type arguments', () => {
  const map = buildSystemMap(
    new Map([
      [
        HANDLER,
        [
          'export const setup = (messageHub) =>',
          '  messageHub.onRequest <TodoMetricSnapshotListRequest, Map<string, (id: string) => TodoMetricSnapshotListResponse>>(',
          "    'todo.metricSnapshot.list',",
          '    async () => []',
          '  );',
        ].join('\n'),
      ],
      [
        CONTROLS,
        "export const pick = (flag) => (flag ? () => ('todo.metricSnapshot.list') : null);",
      ],
    ])
  );
  expect(where(map, 'todo.metricSnapshot.list')).toEqual([
    { kind: 'rpc', name: 'todo.metricSnapshot.list', role: 'handles', path: HANDLER },
  ]);
});

test('where links both names of a ternary inside a call', () => {
  const map = buildSystemMap(
    new Map([
      [
        HANDLER,
        "export const setup = (hub) => {\n  hub.onRequest('todo.enable', () => 1);\n  hub.onRequest('todo.disable', () => 0);\n};",
      ],
      [
        CONTROLS,
        "export const toggle = (hub, enabled) =>\n  hub.request(enabled ? 'todo.enable' : 'todo.disable', {});",
      ],
    ])
  );
  expect(where(map, 'todo.enable').map((link) => [link.role, link.path])).toEqual([
    ['calls', CONTROLS],
    ['handles', HANDLER],
  ]);
  expect(where(map, 'todo.disable').map((link) => [link.role, link.path])).toEqual([
    ['calls', CONTROLS],
    ['handles', HANDLER],
  ]);
});

test('where links a ternary whose condition is a call', () => {
  const map = buildSystemMap(
    new Map([
      [
        HANDLER,
        "export const setup = (hub) => {\n  hub.onRequest('todo.enable', () => 1);\n  hub.onRequest('todo.disable', () => 0);\n};",
      ],
      [
        CONTROLS,
        "export const toggle = (hub, state) =>\n  hub.request(state.isEnabled(1) ? 'todo.enable' : 'todo.disable', {});",
      ],
    ])
  );
  expect(where(map, 'todo.enable').map((link) => [link.role, link.path])).toEqual([
    ['calls', CONTROLS],
    ['handles', HANDLER],
  ]);
  expect(where(map, 'todo.disable').map((link) => [link.role, link.path])).toEqual([
    ['calls', CONTROLS],
    ['handles', HANDLER],
  ]);
});

test('where separates the definition of an operation from its callers', () => {
  expect(formatWhere(where(fixture(), 'todo.remove'))).toBe(
    [`op todo.remove  defines  ${OPERATIONS}`, `op todo.remove  uses  ${CONTROLS}`].join('\n')
  );
});

test('where pairs RPC handlers with callers and event emitters with listeners', () => {
  const map = fixture();
  expect(where(map, 'todo.list').map((link) => [link.role, link.path])).toEqual([
    ['calls', CONTROLS],
    ['handles', HANDLER],
  ]);
  expect(where(map, 'todo.removed').map((link) => [link.role, link.path])).toEqual([
    ['emits', OPERATIONS],
    ['listens', LISTENER],
  ]);
});

test('buildSystemMap resolves relative, .js and package imports', () => {
  const map = fixture();
  expect([...(map.imports.get(OPERATIONS) ?? [])].sort()).toEqual([REPOSITORY, NAMES].sort());
  expect([...(map.importers.get(NAMES) ?? [])]).toEqual([OPERATIONS]);
});

test('impact names the files outside the plan that share an owned name', () => {
  const [item] = impact(fixture(), [OPERATIONS]);
  expect(item.known).toBe(true);
  expect(item.owned.map(({ link, peers }) => [link.name, peers.map((peer) => peer.path)])).toEqual([
    ['todo.removed', [LISTENER]],
    ['todo.remove', [CONTROLS]],
  ]);
  expect(item.nearbyWrites).toEqual(['todos']);
});

test('impact leaves out peers that are already in the plan', () => {
  const [item] = impact(fixture(), [REPOSITORY, READER, OPERATIONS]);
  expect(item.importers).toEqual([]);
  expect(item.owned).toEqual([
    { link: { kind: 'table', name: 'todos', role: 'writes', path: REPOSITORY }, peers: [] },
  ]);
});

test('formatImpact counts each outside file once and flags unknown paths', () => {
  const text = formatImpact(impact(fixture(), [REPOSITORY, 'packages/daemon/src/missing.ts']));
  expect(text).toContain('imported by 1 files outside the plan: daemon/lib/todo 1');
  expect(text).toContain(`    reads  ${READER}`);
  expect(text).toContain('packages/daemon/src/missing.ts  (not a mapped source file)');
  expect(text.endsWith('1 files outside the plan are linked by name')).toBe(true);
});

test('where finds every space agent RPC handler by its registered name', () => {
  const dir = 'packages/space/src/rpc';
  const handlers: Record<string, string[]> = {
    'space-agent-v2-handlers.ts': [
      'spaceAgentV2.list',
      'spaceAgentV2.get',
      'spaceAgentV2.create',
      'spaceAgentV2.update',
      'spaceAgentV2.listReminderCounts',
      'spaceAgentV2.delete',
    ],
    'space-agent-reminder-handlers.ts': [
      'spaceAgentReminder.listCounts',
      'spaceAgentReminder.create',
      'spaceAgentReminder.delete',
    ],
    'space-agent-template-handlers.ts': [
      'spaceAgentTemplate.listBuiltIn',
      'spaceAgentTemplate.list',
      'spaceAgentTemplate.create',
      'spaceAgentTemplate.update',
      'spaceAgentTemplate.delete',
      'spaceAgentTemplate.hideBuiltIn',
      'spaceAgentTemplate.unhideBuiltIn',
    ],
    'space-agent-subscription-handlers.ts': [
      'spaceAgentSubscription.list',
      'spaceAgentSubscription.create',
      'spaceAgentSubscription.update',
      'spaceAgentSubscription.delete',
    ],
  };
  const map = buildSystemMap(
    new Map(
      Object.keys(handlers).map((file) => [
        `${dir}/${file}`,
        readFileSync(join(import.meta.dir, '..', dir, file), 'utf8'),
      ])
    ),
    new Map()
  );
  for (const [file, names] of Object.entries(handlers)) {
    for (const name of names) {
      expect([name, where(map, name).map((link) => [link.role, link.path])]).toEqual([
        name,
        [['handles', `${dir}/${file}`]],
      ]);
    }
  }
});

test('routes shows pure decision calls and their test files', () => {
  mapFixture(({ write, cli }) => {
    const superpipe = Bun.resolveSync('superpipe', join(import.meta.dir, '../packages/daemon'));
    write(
      'node_modules/superpipe/index.ts',
      `export { default } from ${JSON.stringify(superpipe)};`
    );
    const runner = 'packages/demo/src/runner.ts';
    write(
      runner,
      `
      import superpipe from 'superpipe';
      import { decide } from './decision.ts';
      const readClock = () => Date.now();
      const plan = (time: number) => decide(time);
      export const run = superpipe({})('demo.route')
        .pipe((value: string) => value.trim(), 'input', 'normalized')
        .pipe(readClock, 'normalized', 'time')
        .pipe(plan, 'time', 'result')
        .end('result');
      `
    );
    write('packages/demo/src/decision.ts', 'export const decide = (time: number) => time > 0;');
    write(
      'packages/demo/src/decision.test.ts',
      "import { decide as actual } from './decision.ts'; actual(1);"
    );

    const route = cli('routes', runner, 'run');
    expect(route.exitCode).toBe(0);
    const output = route.stdout.toString();
    expect(output).toContain('demo.route');
    expect(output).toContain('[pure]  inputs: "input"  outputs: "normalized"');
    expect(output).toContain('readClock [effect]');
    expect(output).toMatch(
      /plan \[pure\][^\n]*\n {4}decide  packages\/demo\/src\/decision\.ts  tests: packages\/demo\/src\/decision\.test\.ts/
    );

    const missing = cli('routes', runner, 'missing');
    expect(missing.exitCode).toBe(1);
    expect(missing.stderr.toString()).toContain('not describable: export missing');
  });
});

test('stage labels follow aliased functions and reject names that hide effects', () => {
  const runner = 'packages/demo/src/runner.ts';
  const helper = 'packages/demo/src/helpers.ts';
  const testPath = 'packages/demo/src/runner.test.ts';
  const sources = new Map([
    [
      runner,
      `
      import superpipe from 'superpipe';
      import { decide as decideInput, planWithClock } from './helpers.ts';
      export const run = superpipe({})('demo.route')
        .pipe((input: number) => decideInput(input))
        .pipe(planWithClock)
        .end();
    `,
    ],
    [
      helper,
      `
      export function decide(input: number) { return input > 0; }
      export function planWithClock() { return Date.now(); }
    `,
    ],
    [
      testPath,
      `
      import { decide as observed } from './helpers.ts';
      function decide() { return false; }
      decide(); observed(1); observed(0);
    `,
    ],
    ['packages/demo/src/other.test.ts', 'function decide() { return false; } decide();'],
  ]);
  expect(describeSourceStages(sources, runner, 'run')).toEqual([
    { kind: 'pure', functions: [{ name: 'decide', file: helper, tests: [testPath] }] },
    { kind: 'effect', functions: [] },
  ]);
});

test('operation route delimiters ignore object prototype method names', () => {
  const source = `
    import superpipe from 'superpipe';
    import { defineOperation } from './registry';
    const read = superpipe({})('demo.read').end();
    defineOperation({
      name: 'demo.read',
      execute: (input) => read(input.toString()),
    });
  `;
  const input = new Map([['packages/demo/src/operations.ts', source]]);
  for (const strict of [false, true]) {
    expect(countPipelineRoutes(input, strict)).toEqual({
      missing: 0,
      misnamed: 0,
      dynamic: 0,
      unreadable: 0,
    });
  }
});

test('routes list reports coverage and a real exported runner', () => {
  const list = Bun.spawnSync(['bun', 'scripts/system-map.ts', 'routes', 'list']);
  expect(list.exitCode).toBe(0);
  expect(list.stdout.toString()).toContain('neoFileQuestionText  neo-file-question-text');
  expect(list.stdout.toString()).toMatch(/\d+ describable, \d+ not describable/);
});

test.each([
  ['async (input) => (execute as Run)(input) as never', 0],
  ['async (input) => ready ? (execute as Run)(input) : fallback()', 1],
  ['async (input) => (execute as Run)(fallback()) as never', 1],
  ['async (execute) => (execute as Run)(input) as never', 1],
  ['async (input) => (execute as Run)(input) as never, ...overrides', 1],
  ['async (input) => (somethingElse as Run)(input) as never', 1],
  ['async (input) => (execute as Run)(other) as never', 1],
  ['async (input = fallback()) => (execute as Run)(input) as never', 1],
])('regular checker recognizes only proven typed calls: %s', (operation, unreadable) => {
  const source = `
    import superpipe from 'superpipe';
    import { defineOperation } from './registry';
    const execute = superpipe({})('demo.read').endAsync();
    defineOperation({ name: 'demo.read', execute: ${operation} });
  `;
  expect(countPipelineRoutes(new Map([['packages/demo/src/operations.ts', source]]))).toEqual({
    missing: 0,
    misnamed: 0,
    dynamic: 0,
    unreadable,
  });
});

test.each([
  ['execute', 'demo.read', 0, 0],
  ['execute', 'demo.other', 0, 1],
  ['execute, ...overrides', 'demo.read', 1, 0],
  ['execute, [key]: fallback', 'demo.read', 1, 0],
  ['execute, execute() { return fallback(); }', 'demo.read', 1, 0],
  ["execute, 'execute': fallback", 'demo.read', 1, 0],
])(
  'regular checker resolves only an unambiguous shorthand: %s',
  (property, pipeline, unreadable, misnamed) => {
    const source = `
    import superpipe from 'superpipe';
    import { defineOperation } from './registry';
    const execute = superpipe({})('${pipeline}').endAsync();
    defineOperation({ name: 'demo.read', ${property} });
  `;
    expect(countPipelineRoutes(new Map([['packages/demo/src/operations.ts', source]]))).toEqual({
      missing: 0,
      misnamed,
      dynamic: 0,
      unreadable,
    });
  }
);

test.each([
  ['execute', 0],
  ['execute, ...overrides', 1],
  ['execute: execute, ...overrides', 1],
  ['execute: execute, [key]: fallback', 1],
  ['execute, execute() { return noPipeline(); }', 1],
  ['execute: async () => { try { return await execute(); } catch (e) { throw e; } }', 0],
  ['execute: async () => { try { return await execute(); } catch (e) { return recover(e); } }', 1],
  ['execute: async () => { try { return await execute(); } catch (e) { return fallback(); } }', 1],
  [
    'execute: async () => { try { return await execute(); } catch { return projectFailure(); } }',
    0,
  ],
  ['execute: async () => { try { return await execute(); } catch { return runFallback(); } }', 1],
  [
    "execute: async () => { try { return superpipe({})('demo.read').end()(); } catch { return projectFailure(); } }",
    0,
  ],
  [
    "execute: async () => { try { return superpipe({})('demo.read').end()(); } catch { return runFallback(); } }",
    1,
  ],
  ['execute: async () => { try { return await execute(); } finally { fallback(); } }', 1],
  [
    'execute: async () => { try { return ready && await execute(); } catch (e) { return recover(e); } }',
    1,
  ],
  ['execute: async () => { const result = await execute(); return project(result); }', 0],
  [
    'execute: async () => { const result = await execute(); return result.ok ? result : await fallback(); }',
    1,
  ],
  ['execute: async () => { const result = ready && await execute(); return project(result); }', 1],
])('strict counts the guaranteed executor for %s', (property, unreadable) => {
  const source = `
    import superpipe from 'superpipe';
    import { defineOperation } from './registry';
    const execute = superpipe({})('demo.read').endAsync();
    const fallback = superpipe({})('demo.fallback').endAsync();
    const projectFailure = () => ({ ok: false });
    const project = (result) => ({ result });
    const runFallback = () => fallback();
    defineOperation({ name: 'demo.read', ${property} });
  `;
  const counts = countPipelineRoutes(new Map([['packages/demo/src/operations.ts', source]]), true);
  expect(counts).toEqual({ missing: 0, misnamed: 0, dynamic: 0, unreadable });
});

test('strict shorthand mismatches preserve later cross-file factory resolution', () => {
  const sources = new Map([
    [
      'packages/demo/src/operations.ts',
      `
      import superpipe from 'superpipe';
      import { defineOperation } from './registry';
      import { make } from './factory.ts';
      const execute = superpipe({})('demo.different').end();
      defineOperation({ name: 'demo.shorthand', execute });
      defineOperation({ name: 'demo.imported', execute: make() });
    `,
    ],
    [
      'packages/demo/src/factory.ts',
      `
      import superpipe from 'superpipe';
      export function make() { return superpipe({})('demo.imported').end(); }
    `,
    ],
  ]);
  expect(countPipelineRoutes(sources, true)).toEqual({
    missing: 0,
    misnamed: 1,
    dynamic: 0,
    unreadable: 0,
  });
});

function mapFixture(
  run: (fixture: {
    git: (...args: string[]) => string;
    write: (file: string, text: string) => void;
    cli: (...args: string[]) => ReturnType<typeof Bun.spawnSync>;
    map: (...args: string[]) => string;
  }) => void
) {
  const cwd = mkdtempSync(join(tmpdir(), 'system-map-'));
  const env = {
    HOME: cwd,
    PATH: process.env.PATH ?? '',
    NODE_ENV: 'test',
    GIT_AUTHOR_NAME: 'Fixture',
    GIT_AUTHOR_EMAIL: 'fixture@example.com',
    GIT_COMMITTER_NAME: 'Fixture',
    GIT_COMMITTER_EMAIL: 'fixture@example.com',
  };
  const git = (...args: string[]) => {
    const result = Bun.spawnSync(['git', ...args], { cwd, env });
    if (result.exitCode !== 0) throw new Error(result.stderr.toString());
    return result.stdout.toString().trim();
  };
  const write = (file: string, text: string) => {
    const path = join(cwd, file);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, text);
  };
  const cli = (...args: string[]) =>
    Bun.spawnSync([process.execPath, join(import.meta.dir, 'system-map.ts'), ...args], {
      cwd,
      env,
    });
  const map = (...args: string[]) => {
    const result = cli('map', ...args);
    if (result.exitCode !== 0) throw new Error(result.stderr.toString());
    return result.stdout.toString();
  };
  try {
    git('init', '-q');
    git('config', 'core.ignorecase', 'false');
    git('config', 'diff.renames', 'true');
    write('.gitignore', 'ignored.ts\n');
    git('add', '.gitignore');
    git('commit', '-qm', 'Fixture base');
    git('update-ref', 'refs/remotes/origin/dev', 'HEAD');
    run({ git, write, cli, map });
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}

function mapRoute(name: string, schema = 'schema'): string {
  const literal = JSON.stringify(name);
  return `defineOperation({
    name: ${literal},
    inputSchema: ${schema},
    execute: () => superpipe({})(${literal}).end()()
  });\n`;
}

function mapAnchors(markdown: string): string[] {
  const links = [...markdown.matchAll(/^\- \[.*\]\(#([a-z0-9_]+)\) — /gm)].map((m) => m[1]);
  const anchors = [...markdown.matchAll(/^<a id="([a-z0-9_]+)"><\/a>$/gm)].map((m) => m[1]);
  expect(links).toEqual(anchors);
  expect(new Set(anchors).size).toBe(anchors.length);
  return anchors;
}

test('map groups and sorts strict routes, preserves variants, and emits followable links', () => {
  mapFixture(({ git, write, cli, map }) => {
    write('packages/space/src/zeta/z.ts', mapRoute('space.zeta'));
    write('packages/space/src/main.ts', mapRoute('space.list'));
    write('packages/space/src/alpha/other.ts', mapRoute('space.beta'));
    write('packages/space/src/alpha/route.ts', mapRoute('space.alpha'));
    write(
      'packages/daemon/src/lib/neo/ops.ts',
      [
        mapRoute('neo.read', 'first'),
        mapRoute('neo.read', 'second'),
        mapRoute('neo.tick`name'),
        "const guarded = superpipe({})('neo.unreadable').end();\n" +
          "defineOperation({ name: 'neo.unreadable', execute: () => condition && guarded() });\n",
      ].join('')
    );
    write('packages/space/src/ignored.ts', mapRoute('space.ignored'));
    write('packages/shared/src/types/operation-names.ts', "export const names = ['space.list'];");
    git('add', 'packages/space/src/main.ts', 'packages/shared/src/types/operation-names.ts');

    const markdown = map();
    expect(markdown.split('\n')[0]).toBe('# System map — 8 routes, 7 named, 1 unreadable');
    expect(mapAnchors(markdown)).toEqual([
      'daemon_2fneo',
      'space_2falpha',
      'space_2f',
      'space_2fzeta',
    ]);
    expect(markdown).toContain('## daemon — 4 routes\n');
    expect(markdown).toContain('## space — 4 routes\n');
    expect(markdown).toContain('### package root — 1 routes\n');
    expect(markdown).toContain('- `space.list` — [main\\.ts](packages/space/src/main.ts)');
    expect(markdown).toContain('- `` neo.tick`name ``');
    expect(markdown.match(/^- `neo\.read`.*schema:[a-f0-9]{64}.*$/gm)?.length).toBe(2);
    expect(markdown.indexOf('- `space.alpha`')).toBeLessThan(markdown.indexOf('- `space.beta`'));
    expect(map()).toBe(markdown);
    const where = cli('where', 'space.list');
    expect(where.exitCode).toBe(0);
    expect(where.stdout.toString()).toContain('op space.list  defines  packages/space/src/main.ts');
  });
});

test('map uses fixed byte anchors and escapes filesystem labels', () => {
  mapFixture(({ git, write, map }) => {
    const writeRoute = (area: string, file: string) => {
      const path = `packages/space/src/${area ? `${area}/` : ''}${file}`;
      write(path, mapRoute('space.read'));
      git('add', '--', path);
    };
    writeRoute('', 'main.ts');
    writeRoute('root', 'lower.ts');
    writeRoute('Root', 'upper.ts');
    writeRoute('root-2', 'route.ts');
    writeRoute('(root)', 'route.ts');
    writeRoute('a]b', 'route.ts');
    writeRoute('a[b', 'route.ts');
    writeRoute('x](#imaginary)', 'x](#imaginary).ts');
    write('.git/info/exclude', '/packages/space/src/root/upper.ts\n');
    const initial = map();
    const ids = mapAnchors(initial);
    expect(ids.toSorted()).toEqual([
      'space_2f',
      'space_2f_28root_29',
      'space_2f_52oot',
      'space_2fa_5bb',
      'space_2fa_5db',
      'space_2froot',
      'space_2froot_2d2',
      'space_2fx_5d_28_23imaginary_29',
    ]);
    expect(initial).toContain('[space/a\\]b](#space_2fa_5db)');
    expect(initial).toContain('[space/a\\[b](#space_2fa_5bb)');
    expect(initial).toContain('[space/x\\]\\(\\#imaginary\\)](#space_2fx_5d_28_23imaginary_29)');
    expect(initial).toContain(
      '[x\\]\\(\\#imaginary\\)\\.ts](packages/space/src/x%5D%28%23imaginary%29/x%5D%28%23imaginary%29.ts)'
    );

    writeRoute('root', 'another.ts');
    writeRoute('root-3', 'route.ts');
    const changed = map('--diff');
    expect(changed).toContain('[space/root](#space_2froot) — 2 routes (touched)');
    expect(
      mapAnchors(changed)
        .filter((id) => id !== 'space_2froot_2d3')
        .toSorted()
    ).toEqual(ids.toSorted());
  });
});

test('map diff preserves Git path bytes and marks exact files, helpers, and empty components', () => {
  mapFixture(({ git, write, map }) => {
    const neo = 'packages/daemon/src/lib/neo';
    const odd = 'packages/space/src/café "a\\b"/route.ts';
    const newline = 'packages/space/src/new\nline/route.ts';
    write(`${neo}/ops.ts`, mapRoute('neo.read'));
    write(`${neo}/helper.ts`, 'export const a = 1;');
    write(odd, mapRoute('space.odd'));
    write(newline, mapRoute('space.excluded'));
    write('packages/web/src/components/view.tsx', 'export const a = 1;');
    git('add', 'packages');
    git('commit', '-qm', 'Fixture routes');
    git('update-ref', 'refs/remotes/origin/dev', 'HEAD');
    write(`${neo}/helper.ts`, 'export const a = 2;');
    write(odd, mapRoute('space.odd') + '\n');
    write(newline, mapRoute('space.excluded') + '\n');
    write('packages/web/src/components/view.tsx', 'export const a = 2;');
    write('notes.md', 'Changed documentation.');
    git('add', 'notes.md');

    const markdown = map('--diff', 'HEAD');
    expect(map('--diff')).toBe(markdown);
    expect(markdown).toContain('[daemon/neo](#daemon_2fneo) — 1 routes (touched)');
    expect(markdown).toContain('- `neo.read` — ');
    expect(markdown).toContain('- `space.odd` (touched) — ');
    expect(markdown).toContain('[space/café \\"a\\\\b\\"](#space_2fcaf_c3_a9_20_22a_5cb_22)');
    expect(markdown).toContain('[web/components](#web_2fcomponents) — 0 routes (touched)');
    expect(markdown).toMatch(/### components — 0 routes \(touched\)\s*$/);
    expect(markdown).not.toContain('space.excluded');
    expect(markdown).not.toContain('notes.md');
    expect(map()).not.toContain('web/components');
  });
});

test('map diff marks both ends of a cross-component rename', () => {
  mapFixture(({ git, write, map }) => {
    const from = 'packages/daemon/src/lib/space/space-read-operations.ts';
    const to = 'packages/space/src/space-read-operations.ts';
    write(from, mapRoute('space.list'));
    git('add', from);
    git('commit', '-qm', 'Fixture routes');
    mkdirSync(dirname(join(git('rev-parse', '--show-toplevel'), to)), { recursive: true });
    git('mv', from, to);

    const markdown = map('--diff', 'HEAD');
    expect(markdown).toContain('[daemon/space](#daemon_2fspace) — 0 routes (touched)');
    expect(markdown).toContain('[space/](#space_2f) — 1 routes (touched) (package root)');
    expect(markdown).toContain('### space — 0 routes (touched)\n');
    expect(markdown).toContain('- `space.list` (touched) — ');
    expect(map()).not.toContain('daemon/space');
  });
});

test('map exits nonzero and emits no Markdown when strict analysis fails', () => {
  mapFixture(({ write, cli }) => {
    write('packages/space/src/operations.ts', 'defineOperation(config);');
    const result = cli('map');
    expect(result.exitCode).not.toBe(0);
    expect(result.stdout.toString()).toBe('');
    expect(result.stderr.toString()).toContain('Unsupported operation definition');
  });
});
