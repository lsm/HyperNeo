import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, resolve, sep } from 'node:path';

const source = 'packages/daemon/src';

const loader = `${source}/lib/space-module-loader.ts`;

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
  space_workspaces space_worktrees spaces task_message_rows task_schedules workflow_hook_result_artifacts
  workflow_hook_state workflow_run_artifacts
`
  .trim()
  .split(/\s+/);

const named = new RegExp(
  `(?<![\\w])(?:${spaceTables.filter((name) => name !== 'spaces').join('|')})(?![\\w])|` +
    `\\b(?:FROM|JOIN|INTO|UPDATE|TABLE|REFERENCES|EXISTS)\\s+spaces\\b|(['"\`])spaces\\1`
);
const specifiers = /(?:\bfrom|\bimport|\brequire)\s*\(?\s*['"`]([^'"`]+)['"`]/g;

const declared =
  /\b(?:type|interface|class|function|enum)[\s*]+[Ss]paces?(?![a-z])|\b(?:const|let)\s+[Ss]paces?(?![a-z])\w*\s*(?::(?:=>|\{[^{}]*\}|[^=;{])+)?=\s*(?:async\b\s*)?(?:\(|<|function\b|[A-Za-z_$][\w$]*\s*=>)/;

type Lists = { imports: string[]; tables: string[]; names: string[] };
const kinds = ['imports', 'tables', 'names'] as const;
const messages = {
  imports: 'imports packages/space',
  tables: 'names a Space table',
  names: 'declares a Space type or function',
};

function scan(root: string): Lists {
  const space = resolve(root, 'packages/space') + sep;
  const found: Lists = { imports: [], tables: [], names: [] };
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
      if (imports && path !== loader) found.imports.push(path);
      if (named.test(text)) found.tables.push(path);
      if (declared.test(text) && path !== loader) found.names.push(path);
    }
  };
  walk(source);
  for (const kind of kinds) found[kind].sort();
  return found;
}

if (import.meta.main) {
  const found = scan(resolve(process.argv[2] ?? join(import.meta.dir, '..')));
  for (const kind of kinds) {
    console.log(`Space use: ${found[kind].length} files that ${messages[kind]}`);
    for (const path of found[kind]) console.error(`${path} ${messages[kind]}`);
  }
  process.exitCode = kinds.some((kind) => found[kind].length) ? 1 : 0;
}
