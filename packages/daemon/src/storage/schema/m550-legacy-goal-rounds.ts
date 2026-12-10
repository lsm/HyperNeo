import {
  enqueueGoalPlace,
  insertGoalEvent,
  insertGoalQuestion,
} from '../repositories/goal-round-worker.ts';
import type { Database } from '../sqlite-compat.ts';

const NO_OPEN_ASK = 'This goal has no open ask for its steps: approve a new one or stop the goal.';

type LegacyGoal = {
  id: string;
  summary: string;
  worksNote: string | null;
  ownerSessionId: string;
};
type JournalEntry = {
  done: string;
  effect: string;
  evidence: string;
  worked: string;
  failed: string | null;
  createdAt: number;
};

const journalLine = (entry: JournalEntry) =>
  [
    `- ${new Date(entry.createdAt).toISOString().slice(0, 10)}: ${entry.done}`,
    `Effect: ${entry.effect}`,
    `Worked: ${entry.worked}`,
    ...(entry.failed ? [`Failed: ${entry.failed}`] : []),
    ...(JSON.parse(entry.evidence) as { kind: string; ref: string; note?: string }[]).map(
      (item) => `Evidence: ${item.kind} ${item.ref}${item.note ? ` (${item.note})` : ''}`
    ),
  ].join('. ');

function foldedSummary(goal: LegacyGoal, journal: readonly JournalEntry[]): string {
  return [
    goal.summary,
    goal.worksNote ? `What works, from the goal's works note:\n${goal.worksNote}` : '',
    journal.length
      ? `The goal's journal before rounds, oldest first:\n${journal.map(journalLine).join('\n')}`
      : '',
  ]
    .filter(Boolean)
    .join('\n\n');
}

export function runMigration550(db: Database): void {
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'neo_goals'").get())
    return;
  const legacy = db
    .prepare(
      `SELECT id, summary, works_note AS worksNote, owner_session_id AS ownerSessionId FROM neo_goals
       WHERE planner IS NULL AND status IN ('active', 'paused')`
    )
    .all() as LegacyGoal[];
  if (!legacy.length) return;
  const owner = db.prepare('SELECT config FROM sessions WHERE id = ?');
  const openAsk = db.prepare("SELECT 1 FROM neo_asks WHERE goal_id = ? AND status = 'open'");
  const journal = db.prepare(
    `SELECT done, effect, evidence, worked, failed, created_at AS createdAt
     FROM goal_journal WHERE goal_id = ? ORDER BY created_at, rowid`
  );
  for (const goal of legacy) {
    const row = owner.get(goal.ownerSessionId) as { config: string } | null;
    const config = row
      ? (JSON.parse(row.config) as { provider?: string; model?: string; thinkingLevel?: string })
      : null;
    if (!config?.model) continue;
    const provider = config.provider ?? 'anthropic';
    const effort = config.thinkingLevel ?? 'off';
    const planner = { provider, model: config.model, effort };
    const sink = {
      id: 'neo.todo',
      settings: {
        target: {
          verb: 'start',
          adapter: 'hyperneo',
          provider,
          model: config.model,
          effort,
        },
      },
    };
    const now = Date.now();
    db.transaction(() => {
      db.prepare(
        `UPDATE neo_goals SET planner = ?, sink = ?, summary = ?, revision = revision + 1,
           updated_at = ? WHERE id = ? AND planner IS NULL`
      ).run(
        JSON.stringify(planner),
        JSON.stringify(sink),
        foldedSummary(goal, journal.all(goal.id) as JournalEntry[]),
        now,
        goal.id
      );
      insertGoalEvent(db, {
        goalId: goal.id,
        at: now,
        kind: 'edit',
        by: 'migration',
        detail: { planner, sink },
      });
      enqueueGoalPlace(db, goal.id);
      if (!openAsk.get(goal.id))
        insertGoalQuestion(db, {
          id: crypto.randomUUID(),
          goalId: goal.id,
          text: NO_OPEN_ASK,
          askedAt: now,
        });
    })();
  }
}
