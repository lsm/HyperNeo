import { neoToolDescription } from '@hyperneo/prompts';
import superpipe, { type PipelineAPI } from 'superpipe';
import { z } from 'zod';
import type { NeoCardSearchHit, NeoCardSearchPage } from '../../storage/neo-card-search.ts';
import { buildFtsQuery, buildShortSearchPattern } from '../../storage/message-search.ts';
import { defineOperation, defineRpcAlias, type OperationCaller } from '../operations/registry.ts';

type Rejection = { ok: false; reason: string };
type Outcome = {
  ok: true;
  results: (NeoCardSearchHit | ReturnType<typeof matterHit>)[];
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
const AttachedHit = z.object({
  askId: z.string(),
  todoId: z.string().nullable(),
  questionId: z.string().nullable(),
  ...HitDetails.shape,
});
const MatterHit = z.union([
  AttachedHit.omit({ askId: true }).extend({ matterId: z.string() }),
  HitDetails.extend({ questionId: z.string() }).strict(),
]);

function matterHit({ askId, todoId, questionId, ...match }: NeoCardSearchHit) {
  return askId === null
    ? { ...match, questionId }
    : { ...match, matterId: askId, todoId, questionId };
}

function searchResult(hit: z.ZodType) {
  return z.union([
    z.object({ ok: z.literal(false), reason: z.string() }),
    z.object({ ok: z.literal(true), results: z.array(hit), nextCursor: z.string().nullable() }),
  ]);
}

export function createNeoCardSearchOperations(
  search: (
    query: string,
    cursor?: string,
    limit?: number,
    includeStandalone?: boolean
  ) => Promise<NeoCardSearchPage>,
  admit: (caller: OperationCaller) => { value: OperationCaller } | { reason: Rejection }
) {
  const run = (superpipe({})('neo.matter.search') as PipelineAPI)
    .input(['input', 'caller', 'includeStandalone'])
    .pipe(admit, 'caller', 'result:outcome')
    .pipe(
      (input: z.infer<typeof CardSearchInput>, includeStandalone: boolean) =>
        search(input.query, input.cursor, input.limit, includeStandalone),
      ['input', 'includeStandalone'],
      'page'
    )
    .pipe(
      (page: NeoCardSearchPage, includeStandalone: boolean): Outcome => ({
        ok: true,
        ...page,
        results: includeStandalone ? page.results.map(matterHit) : page.results,
      }),
      ['page', 'includeStandalone'],
      'outcome'
    )
    .endAsync('outcome') as (
    input: z.infer<typeof CardSearchInput>,
    caller: OperationCaller,
    includeStandalone: boolean
  ) => Promise<Outcome | Rejection>;

  const legacy = defineRpcAlias({
    name: 'neo.ask.search',
    description: neoToolDescription('neo.ask.search'),
    inputSchema: CardSearchInput,
    resultSchema: searchResult(AttachedHit),
    policy: { safetyClass: 'read', roles: ['neo'] },
    execute: (input, caller) => run(input, caller, false),
  });
  return [
    legacy,
    defineOperation({
      name: 'neo.matter.search',
      description: neoToolDescription('neo.matter.search'),
      inputSchema: CardSearchInput,
      resultSchema: searchResult(MatterHit),
      policy: { safetyClass: 'read', roles: ['neo'] },
      execute: (input, caller) => run(input, caller, true),
    }),
  ] as const;
}
