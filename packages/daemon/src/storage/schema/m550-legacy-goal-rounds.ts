import { appendGoalEvent, insertGoalQuestion } from '../repositories/goal-round-worker.ts';
import type { Database } from '../sqlite-compat.ts';

const NO_OPEN_ASK = 'This goal has no open ask for its steps: approve a new one or stop the goal.';

type LegacyGoal = {
  id: string;
  summary: string;
  worksNote: string | null;
  config: string | null;
  openAsk: number;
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
  const legacy = db
    .prepare(
      `SELECT g.id, g.summary, g.works_note AS worksNote, s.config,
         EXISTS (SELECT 1 FROM neo_asks a WHERE a.goal_id = g.id AND a.status = 'open') AS openAsk
       FROM neo_goals g LEFT JOIN sessions s ON s.id = g.owner_session_id
       WHERE g.planner IS NULL AND g.status IN ('active', 'paused')`
    )
    .all() as LegacyGoal[];
  const journal = db.prepare(
    `SELECT done, effect, evidence, worked, failed, created_at AS createdAt
     FROM goal_journal WHERE goal_id = ? ORDER BY created_at, rowid`
  );
  for (const goal of legacy) {
    const config = goal.config
      ? (JSON.parse(goal.config) as { provider?: string; model?: string; thinkingLevel?: string })
      : null;
    if (!config?.model) continue;
    const provider = config.provider ?? 'anthropic';
    const effort = config.thinkingLevel ?? 'default';
    const planner = { provider, model: config.model, effort };
    const sink = {
      id: 'neo.todo',
      settings: {
        target: {
          verb: 'start',
          adapter: 'hyperneo',
          provider,
          model: config.model,
          ...(config.thinkingLevel ? { effort } : {}),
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
      appendGoalEvent(db, {
        goalId: goal.id,
        at: now,
        kind: 'edit',
        by: 'migration',
        detail: { planner, sink },
      });
      if (!goal.openAsk)
        insertGoalQuestion(db, {
          id: crypto.randomUUID(),
          goalId: goal.id,
          text: NO_OPEN_ASK,
          askedAt: now,
        });
    })();
  }
}
