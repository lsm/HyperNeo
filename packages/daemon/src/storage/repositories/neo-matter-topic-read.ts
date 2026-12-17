import type { NeoAsk, NeoTopicLabel } from '@hyperneo/shared/types/neo-ask';
import { hostname } from 'node:os';
import superpipe, { type PipelineAPI } from 'superpipe';
import {
  neoMatterTopic,
  neoMatterTopicAliases,
  neoTopicPickKey,
  type NeoMatterTopicTodo,
} from '../../lib/neo/matter-topic.ts';
import type { Database } from '../sqlite-compat.ts';
import { NeoProjectMergeRepository } from './neo-project-merge-repository.ts';
import { NeoRepository } from './neo-repository.ts';

const json = (ids: Iterable<string>) => JSON.stringify([...new Set(ids)]);

export function readNeoMatterTopics(
  db: Database,
  matters: readonly NeoAsk[],
  parents: readonly NeoAsk[]
): (NeoAsk & NeoTopicLabel)[] {
  if (!matters.length) return [];
  const known = new Map([...matters, ...parents].map((matter) => [matter.id, matter]));
  const todos = new Map<string, NeoMatterTopicTodo[]>();
  for (const row of db
    .prepare(
      `SELECT t.matter_id AS matterId, json_extract(t.named, '$.requestFrom') AS requestFrom,
        COALESCE(s.ref, json_extract(s.target, '$.ref')) AS ref, json_extract(s.target, '$.place') AS place
      FROM neo_todos t LEFT JOIN neo_todo_sessions s ON s.todo_id = t.id
      WHERE t.matter_id IN (SELECT value FROM json_each(?)) ORDER BY t.created_at, t.position`
    )
    .all(json(known.keys())) as {
    matterId: string;
    requestFrom: unknown;
    ref: string | null;
    place: string | null;
  }[])
    todos.set(row.matterId, [
      ...(todos.get(row.matterId) ?? []),
      {
        ref: row.ref ? JSON.parse(row.ref) : null,
        place: row.place ? JSON.parse(row.place) : null,
        requestFrom: typeof row.requestFrom === 'string' ? row.requestFrom : null,
      },
    ]);
  const machine = hostname();
  const aliases = new Map(
    (
      db
        .prepare(
          'SELECT alias, project_id AS projectId FROM neo_project_workspaces WHERE alias IN (SELECT value FROM json_each(?))'
        )
        .all(
          json([...todos.values()].flat().flatMap((todo) => neoMatterTopicAliases(todo, machine)))
        ) as { alias: string; projectId: string }[]
    ).map((row) => [row.alias, row.projectId])
  );
  const merges = new NeoProjectMergeRepository(db);
  const title = db.prepare('SELECT title FROM neo_concerns WHERE id = ?');
  const repositoryNames = new Set(
    [...new NeoRepository(db).repositories().values()].flatMap((path) => [
      path.toLowerCase(),
      path.split('/').at(-1)?.toLowerCase(),
    ])
  );
  const projects = new Map(
    [
      ...new Set([
        ...aliases.values(),
        ...[...known.values()].flatMap((matter) => matter.projectId ?? []),
      ]),
    ].flatMap((id) => {
      const resolved = merges.resolve(id);
      const row = resolved ? (title.get(resolved) as { title: string } | null) : null;
      return resolved && row
        ? [
            [
              id,
              {
                id: resolved,
                title: row.title,
                repositoryName: repositoryNames.has(row.title.toLowerCase()),
              },
            ] as const,
          ]
        : [];
    })
  );
  return matters.map((matter) => {
    const parent = matter.parentId ? known.get(matter.parentId) : undefined;
    return {
      ...matter,
      ...neoMatterTopic({
        matter,
        todos: todos.get(matter.id) ?? [],
        parent: parent ? { matter: parent, todos: todos.get(parent.id) ?? [] } : null,
        machine,
        aliases,
        projects,
      }),
    };
  });
}

export function readNeoTopicCounts(
  db: Database,
  since: number
): { topic: string; count: number }[] {
  return db
    .prepare(
      `SELECT topic, COUNT(*) AS count FROM neo_matters
      WHERE topic IS NOT NULL AND trim(topic) != '' AND created_at >= ? GROUP BY topic`
    )
    .all(since) as { topic: string; count: number }[];
}

export const rewriteNeoTopicPick = (superpipe({})('neo.db.merge-topic') as PipelineAPI)
  .input(['db', 'from', 'to'])
  .pipe(
    (db: Database) =>
      db.prepare('SELECT DISTINCT topic FROM neo_matters WHERE topic IS NOT NULL').all() as {
        topic: string;
      }[],
    'db',
    'topics'
  )
  .pipe(
    (topics: { topic: string }[], from: string) => {
      const key = neoTopicPickKey(from);
      return topics.map((row) => row.topic).filter((topic) => neoTopicPickKey(topic) === key);
    },
    ['topics', 'from'],
    'names'
  )
  .pipe(
    (db: Database, names: string[], to: string) =>
      names.length
        ? db
            .prepare(
              'UPDATE neo_matters SET topic = ? WHERE topic IN (SELECT value FROM json_each(?))'
            )
            .run(to, json(names)).changes
        : 0,
    ['db', 'names', 'to'],
    'merged'
  )
  .end('merged') as (db: Database, from: string, to: string) => number;
