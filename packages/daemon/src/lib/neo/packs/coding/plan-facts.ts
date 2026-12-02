import { z } from 'zod';
import superpipe, { type PipelineAPI } from 'superpipe';
import type { NeoTodo } from '@hyperneo/shared/types/neo-ask';
import { runCodingGh, type LedgerQuotaRun } from './ledger-quota.ts';

type Epic = { repo: string; number: number };
type Children = { issues: z.infer<typeof SubIssues> } | { error: string } | null;

const SubIssues = z.array(
  z.object({ number: z.number().int(), title: z.string(), state: z.string() })
);
const EPIC =
  /(?:github\.com\/([\w.-]+\/[\w.-]+)\/issues\/([1-9]\d*))|(?<![\w./-])([\w.-]+\/[\w.-]+)#([1-9]\d*)\b/;

function codingPlanEpic(todo: NeoTodo): Epic | null {
  for (const artifact of todo.artifacts ?? []) {
    const match = artifact.title.match(EPIC);
    if (match) return { repo: match[1] ?? match[3], number: Number(match[2] ?? match[4]) };
  }
  return null;
}

function codingPlanFactsText(
  epic: Epic | null,
  children: Children,
  steps: readonly NeoTodo[]
): string {
  const lines: string[] = [];
  if (epic) {
    const ref = `${epic.repo}#${epic.number}`;
    if (children && 'issues' in children)
      lines.push(
        `The plan's epic ${ref} has these child issues:`,
        ...children.issues.map(
          (issue) => `- ${epic.repo}#${issue.number} (${issue.state}) ${issue.title}`
        )
      );
    else lines.push(`The plan's epic ${ref} could not be read: ${children?.error ?? 'unknown'}`);
  }
  lines.push(
    'Each step’s check:',
    ...steps.map((step) => {
      const check = step.check;
      const params =
        check && Object.keys(check.params).length ? ` ${JSON.stringify(check.params)}` : '';
      const kind = check ? `${check.pack}.${check.kind}${params}` : 'no check';
      return `- ${step.title} (${step.id}): ${kind}; done when ${step.doneWhen}`;
    })
  );
  return lines.join('\n');
}

export function createCodingPlanFacts(run: LedgerQuotaRun = runCodingGh) {
  const readChildren = async (epic: Epic | null): Promise<Children> => {
    if (!epic) return null;
    const result = await run(
      ['gh', 'api', `repos/${epic.repo}/issues/${epic.number}/sub_issues?per_page=100`],
      'core'
    );
    if (!result.ok) return { error: result.error };
    const issues = SubIssues.safeParse(result.data);
    return issues.success ? { issues: issues.data } : { error: 'unexpected response' };
  };
  return (superpipe({})('coding.plan.facts') as PipelineAPI)
    .input(['todo', 'steps'])
    .pipe(codingPlanEpic, 'todo', 'epic')
    .pipe(readChildren, 'epic', 'children')
    .pipe(codingPlanFactsText, ['epic', 'children', 'steps'], 'text')
    .endAsync('text') as (todo: NeoTodo, steps: readonly NeoTodo[]) => Promise<string>;
}
