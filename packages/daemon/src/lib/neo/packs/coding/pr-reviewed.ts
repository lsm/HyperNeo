import type { NeoTodoCheck } from '@hyperneo/shared/types/neo-ask';
import { parsePrUrl } from '../../../github/parse-pr-url.ts';
import type { NeoTodoCheckResult } from '../../pack-contract.ts';
import type { CodingStageFact } from './stage-facts.ts';

export function codingReviewedParams(check: NeoTodoCheck) {
  const { url, head, by } = check.params;
  return typeof url === 'string' &&
    !!parsePrUrl(url) &&
    typeof head === 'string' &&
    /^[0-9a-f]{40}$/.test(head) &&
    (by === undefined || (typeof by === 'string' && by.trim().length > 0))
    ? { url, head, by: typeof by === 'string' ? by.trim().toLowerCase() : null }
    : null;
}

export function codingReviewedDoneWhen(check: NeoTodoCheck): string | null {
  const params = codingReviewedParams(check);
  return params
    ? `${params.url} has a recorded review${params.by ? ` by ${params.by}` : ''} on head ${params.head}`
    : null;
}

export function codingReviewedResult(
  check: NeoTodoCheck,
  facts: readonly CodingStageFact[]
): NeoTodoCheckResult {
  const params = codingReviewedParams(check);
  const found =
    params &&
    facts.find(
      (fact) =>
        fact.stage === 'review' &&
        fact.head === params.head &&
        fact.verdict !== 'inconclusive' &&
        (!params.by ||
          [
            fact.actor.id,
            ...(fact.actor.kind === 'agent' ? [fact.actor.model, fact.actor.harness] : []),
          ].some((name) => name.toLowerCase().includes(params.by!)))
    );
  return found
    ? { done: true, evidence: `${params.url} reviewed on ${params.head} (${found.verdict}).` }
    : { done: false, evidence: null };
}
