import { neoToolDescription } from '@hyperneo/prompts';
import superpipe, { type PipelineAPI } from 'superpipe';
import { z } from 'zod';
import type { NeoCardSearchHit, NeoCardSearchPage } from '../../storage/neo-card-search.ts';
import { buildFtsQuery, buildShortSearchPattern } from '../../storage/message-search.ts';
import { defineOperation, type OperationCaller } from '../operations/registry.ts';

type Rejection = { ok: false; reason: string };
type Outcome = {
  ok: true;
  results: ReturnType<typeof matterHit>[];
  nextCursor: string | null;
};

const CardSearchInput = z.object({
  query: z
    .string()
    .trim()
    .min(1)
    .max(200)
    .refine(
      (query) => !!(buildFtsQuery(query) || buildShortSearchPattern(query)),
      'query_too_short'
    ),
  limit: z.number().int().min(1).max(50).optional(),
  cursor: z.string().min(1).max(32).optional(),
});

const HitDetails = z.object({
  field: z.enum(['title', 'meta', 'body']),
  score: z.number(),
  snippet: z.string(),
});
const MatterHit = z.union([
  z.object({
    todoId: z.string().nullable(),
    questionId: z.string().nullable(),
    ...HitDetails.shape,
    matterId: z.string(),
  }),
  HitDetails.extend({ questionId: z.string() }).strict(),
]);

function matterHit({ askId, todoId, questionId, ...match }: NeoCardSearchHit) {
  return askId === null
    ? { ...match, questionId }
    : { ...match, matterId: askId, todoId, questionId };
}

const SearchResult = z.union([
  z.object({ ok: z.literal(false), reason: z.string() }),
  z.object({ ok: z.literal(true), results: z.array(MatterHit), nextCursor: z.string().nullable() }),
]);

export function createNeoCardSearchOperation(
  search: (query: string, cursor?: string, limit?: number) => Promise<NeoCardSearchPage>,
  admit: (caller: OperationCaller) => { value: OperationCaller } | { reason: Rejection }
) {
  const run = (superpipe({})('neo.matter.search') as PipelineAPI)
    .input(['input', 'caller'])
    .pipe(admit, 'caller', 'result:outcome')
    .pipe(
      (input: z.infer<typeof CardSearchInput>) => search(input.query, input.cursor, input.limit),
      'input',
      'page'
    )
    .pipe(
      (page: NeoCardSearchPage): Outcome => ({
        ok: true,
        ...page,
        results: page.results.map(matterHit),
      }),
      'page',
      'outcome'
    )
    .endAsync('outcome') as (
    input: z.infer<typeof CardSearchInput>,
    caller: OperationCaller
  ) => Promise<Outcome | Rejection>;

  return defineOperation({
    name: 'neo.matter.search',
    description: neoToolDescription('neo.matter.search'),
    inputSchema: CardSearchInput,
    resultSchema: SearchResult,
    policy: { safetyClass: 'read', roles: ['neo'] },
    execute: run,
  });
}
