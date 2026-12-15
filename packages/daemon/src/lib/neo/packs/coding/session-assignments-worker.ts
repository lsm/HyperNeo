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
  ['actorRefs', 'repo', 'eligibility']
);
