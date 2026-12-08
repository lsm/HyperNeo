import superpipe from 'superpipe';
import type { NeoMemory } from '../../storage/repositories/neo-memory-repository.ts';
import { isMemorySearchStopword } from '../../storage/repositories/neo-memory-worker.ts';

const BRIEF_LIMIT = 3;
const CANDIDATE_LIMIT = 12;
const MIN_MATCHED_TERMS = 2;
const briefWords = new Intl.Segmenter(undefined, { granularity: 'word' });
const cjkWord = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;
const briefStopwords = new Set([
  'brief',
  'copy',
  'exactly',
  'line',
  'memories',
  'memory',
  'one',
  'probe',
  'task',
  'todo',
  'worker',
]);

function briefTerms(text: string): Set<string> {
  const terms = new Set<string>();
  for (const { segment, isWordLike } of briefWords.segment(text.toLowerCase())) {
    if (
      isWordLike &&
      (segment.length >= 3 || cjkWord.test(segment)) &&
      !isMemorySearchStopword(segment) &&
      !briefStopwords.has(segment)
    ) {
      terms.add(segment);
    }
  }
  return terms;
}

function selectBriefMemories(query: string, candidates: readonly NeoMemory[]): NeoMemory[] {
  const terms = briefTerms(query);
  return candidates
    .filter(({ key, content }) => {
      const matched = briefTerms(`${key}\n${content}`).intersection(terms);
      return matched.size >= MIN_MATCHED_TERMS;
    })
    .slice(0, BRIEF_LIMIT);
}

type MemoryLookup = (query: string, limit: number) => Promise<readonly NeoMemory[]>;

export const recallWorkerBriefMemories = superpipe({})('neo.workerBrief.memories')
  .input(['query', 'lookup'])
  .pipe(
    (query: string, lookup: MemoryLookup) => lookup(query, CANDIDATE_LIMIT),
    ['query', 'lookup'],
    'candidates'
  )
  .pipe(selectBriefMemories, ['query', 'candidates'], 'memories')
  .endAsync('memories') as (query: string, lookup: MemoryLookup) => Promise<NeoMemory[]>;
