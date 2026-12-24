import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve, sep } from 'node:path';

const baselinePath = 'scripts/space-use-baseline.json';
const source = 'packages/daemon/src';
const migrations = `${source}/storage/schema`;

const permanent = {
  imports: [`${source}/lib/space-module-loader.ts`],
  tables: [
    'm232-drop-legacy-space-agents',
    'm234-drop-space-agent-inbox-messages',
    'm237-task-reconcile-watermark',
    'm238-space-agent-template-labels',
    'm410-goal-journal',
    'm420-neo-ask-goal',
    'm444-neo-goals',
    'm505-github-session-scope',
  ].map((name) => `${migrations}/${name}.ts`),
};

export const spaceTables = `
  channel_cycle_events channel_cycles direct_task_execution_attempts direct_task_execution_selection
  direct_task_kickoff_dispatches direct_task_kickoff_intents direct_task_process_coverage
  direct_task_process_launches direct_task_session_provenance direct_task_start_requests
  direct_task_stop_requests evolution_episodes evolution_evidence evolution_lessons
  evolution_metric_snapshots evolution_scopes evolution_task_proposals goal_automation_cursors
  memory_vectors node_executions space_agent_core_memory space_agent_forge_scope_assignments
  space_agent_goal_assignments space_agent_inactivity_claims space_agent_inactivity_config
  space_agent_inbox_messages space_agent_memory space_agent_memory_fts space_agent_reminders
  space_agent_template_hides space_agent_template_version_seq space_agent_templates space_agents
  space_external_event_deliveries space_external_event_source_configs space_external_events
  space_github_events space_github_source_settings space_github_watched_repos space_goal_events
  space_goal_outcome_notifications space_goals space_long_horizon_agent_event_subscriptions
  space_long_horizon_agent_evolution_scopes space_long_horizon_agent_forge_scopes
  space_long_horizon_agent_goals space_long_horizon_agent_reminders space_long_horizon_agents
  space_session_event_subscriptions space_tasks space_workflow_definition_versions
  space_workflow_event_subscriptions space_workflow_nodes space_workflow_runs space_workflows
  space_workspaces space_worktrees spaces task_schedules workflow_hook_result_artifacts
  workflow_hook_state workflow_run_artifacts
`
  .trim()
  .split(/\s+/);

const named = new RegExp(
  `(?<![\\w])(?:${spaceTables.filter((name) => name !== 'spaces').join('|')})(?![\\w])|` +
    `\\b(?:FROM|JOIN|INTO|UPDATE|TABLE|REFERENCES|EXISTS)\\s+spaces\\b|(['"\`])spaces\\1`
);
const specifiers = /(?:\bfrom|\bimport|\brequire)\s*\(?\s*['"`]([^'"`]+)['"`]/g;

type Lists = { imports: string[]; tables: string[] };
const kinds = ['imports', 'tables'] as const;
const messages = { imports: 'imports packages/space', tables: 'names a Space table' };

function scan(root: string): Lists {
  const space = resolve(root, 'packages/space') + sep;
  const found: Lists = { imports: [], tables: [] };
  const walk = (dir: string) => {
    for (const entry of readdirSync(join(root, dir), { withFileTypes: true })) {
      const path = `${dir}/${entry.name}`;
      if (entry.isDirectory()) {
        walk(path);
        continue;
      }
      const text = readFileSync(join(root, path), 'utf8');
      const imports = [...text.matchAll(specifiers)].some(([, specifier]) =>
        specifier.startsWith('.')
          ? resolve(root, dirname(path), specifier).startsWith(space)
          : specifier === '@hyperneo/space' || specifier.startsWith('@hyperneo/space/')
      );
      if (imports && !permanent.imports.includes(path)) found.imports.push(path);
      if (named.test(text) && !permanent.tables.includes(path)) found.tables.push(path);
    }
  };
  walk(source);
  for (const kind of kinds) found[kind].sort();
  return found;
}

function parseBaseline(text: string): Lists {
  const value = JSON.parse(text);
  if (!kinds.every((kind) => Array.isArray(value?.[kind]))) {
    throw new Error('Invalid Space use baseline');
  }
  return value;
}

if (import.meta.main) {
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
    const current = scan(root);
    const file = join(root, baselinePath);
    const baseline = parseBaseline(readFileSync(file, 'utf8'));
    const previous = git('ls-tree', base, '--', baselinePath).trim()
      ? parseBaseline(git('show', `${base}:${baselinePath}`))
      : null;
    const errors: string[] = [];
    const stale: Lists = { imports: [], tables: [] };
    for (const kind of kinds) {
      console.log(`Space use: ${current[kind].length} files left that ${messages[kind]}`);
      for (const path of current[kind]) {
        if (!baseline[kind].includes(path)) errors.push(`${path} ${messages[kind]}`);
      }
      for (const path of baseline[kind]) {
        if (previous && !previous[kind].includes(path)) {
          errors.push(`${baselinePath} may only shrink: ${path} was added to "${kind}"`);
        }
        if (!current[kind].includes(path)) stale[kind].push(path);
      }
    }
    if (update && !errors.length) {
      writeFileSync(file, `${JSON.stringify(current, null, 2)}\n`);
    } else if (kinds.some((kind) => stale[kind].length)) {
      for (const kind of kinds) {
        for (const path of stale[kind]) errors.push(`${path} no longer ${messages[kind]}`);
      }
      errors.push('shrink the list: run bun run check:space-use --update and commit it');
    }
    for (const error of errors) console.error(error);
    process.exitCode = errors.length ? 1 : 0;
  } catch (error) {
    console.error(String(error));
    process.exitCode = 1;
  }
}
