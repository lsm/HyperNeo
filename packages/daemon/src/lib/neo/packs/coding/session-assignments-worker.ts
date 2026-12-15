import { neoProjectFolders } from '../../project-mirror.ts';
import { NeoTodoSessionRepository } from '../../../../storage/repositories/neo-todo-session-repository.ts';
import { githubUrlKey } from '../../../github/parse-pr-url.ts';
import { CodingTodoPrRepository } from './todo-prs.ts';
import type { WorkRef } from '../../../drivers/types.ts';
import { WORK_START_EXCLUDE_REFS_MAX } from '../../../drivers/work-operations.ts';
import { defineRepositoryOp } from '../../../../storage/db-gateway/db-op.ts';
import type { Database } from '../../../../storage/sqlite-compat.ts';

const workKey = (ref: WorkRef) => `${ref.adapter}:${ref.daemon ?? ''}:${ref.id}`;

class CodingSessionAssignments {
  constructor(private readonly db: Database) {}

  projectFolders(name: string, machine: string) {
    const rows = this.db
      .prepare(`WITH RECURSIVE projects AS (
      SELECT id, parent_id, updated_at, w.project_id AS workspace
      FROM neo_concerns LEFT JOIN (SELECT DISTINCT project_id FROM neo_project_workspaces) w ON w.project_id = id
      WHERE id NOT IN (SELECT source_id FROM neo_project_merges)
    ), tree(id, updated_at, workspace) AS (
      SELECT id, updated_at, workspace FROM projects WHERE parent_id IS NULL OR parent_id = ''
      UNION ALL
      SELECT p.id, p.updated_at, coalesce(p.workspace, t.workspace)
      FROM projects p JOIN tree t ON p.parent_id = t.id
    ), ranked AS (
      SELECT workspace, row_number() OVER (PARTITION BY workspace ORDER BY updated_at DESC, id) AS position, updated_at, id
      FROM tree WHERE workspace IS NOT NULL
    )
    SELECT w.project_id, w.alias FROM ranked r JOIN neo_project_workspaces w ON w.project_id = r.workspace
    WHERE r.position = 1 ORDER BY r.updated_at DESC, r.id, w.rowid`)
      .all() as { project_id: string; alias: string }[];
    const workspaces = new Map<string, string[]>();
    for (const { project_id, alias } of rows) {
      const aliases = workspaces.get(project_id) ?? [];
      aliases.push(alias);
      workspaces.set(project_id, aliases);
    }
    const repo = name.toLowerCase();
    const folders = new Set<string>();
    for (const aliases of workspaces.values()) {
      if (
        !aliases.some((entry) => {
          const alias = entry.toLowerCase();
          return (
            alias === `repository:github.com/${repo}` || alias.startsWith(`repo:${repo}\u0000`)
          );
        })
      )
        continue;
      for (const place of neoProjectFolders(aliases)) {
        if (place.machine === machine) folders.add(place.folder);
      }
    }
    return [...folders];
  }

  eligibility(todoId: string, url: string) {
    const todo = this.db
      .prepare(
        `SELECT t.state FROM neo_todos t JOIN neo_matters a ON a.id=t.matter_id WHERE t.id=? AND a.status='open'`
      )
      .get(todoId) as { state: string } | undefined;
    const write = new NeoTodoSessionRepository(this.db).readCard(todoId)?.ref;
    const contract = this.db
      .prepare(
        "SELECT json_extract(value_json, '$.acceptanceContract') AS reference FROM pack_facts WHERE todo_id=? AND pack='coding' AND key LIKE 'assignment:%' LIMIT 1"
      )
      .get(todoId) as { reference: string } | undefined;
    const head = this.db
      .prepare('SELECT head FROM pack_coding_stage_heads WHERE url=?')
      .get(githubUrlKey(url)) as { head: string } | undefined;
    if (
      !todo ||
      !['doing', 'blocked'].includes(todo.state) ||
      !write ||
      !new CodingTodoPrRepository(this.db).linked(todoId, url)
    )
      return null;
    return { write, contract, head };
  }

  actorRefs(input?: { adapter?: string }): WorkRef[] {
    const seen = new Set<string>();
    return (
      this.db
        .prepare(
          `SELECT json_extract(value_json, '$.ref') AS ref FROM pack_facts
           WHERE pack = 'coding' AND key LIKE 'assignment:%' ORDER BY rowid DESC`
        )
        .all() as { ref: string | null }[]
    )
      .flatMap((row) => (row.ref ? [JSON.parse(row.ref) as WorkRef] : []))
      .filter(
        (ref) =>
          (!input?.adapter || ref.adapter === input.adapter) &&
          !seen.has(workKey(ref)) &&
          (seen.add(workKey(ref)), true)
      )
      .slice(0, WORK_START_EXCLUDE_REFS_MAX);
  }

  repo(todoId: string) {
    return (
      (
        this.db.prepare('SELECT repo FROM pack_coding_todos WHERE todo_id = ?').get(todoId) as {
          repo: string | null;
        } | null
      )?.repo ?? null
    );
  }
}

export const codingSessionAssignmentReads = defineRepositoryOp(
  'coding.sessionAssignmentReads',
  'read',
  CodingSessionAssignments,
  ['actorRefs', 'repo', 'eligibility', 'projectFolders']
);
