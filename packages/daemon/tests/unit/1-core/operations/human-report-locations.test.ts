import { describe, expect, test } from 'bun:test';
import type { NeoAsk, NeoTodo } from '@hyperneo/shared/types/neo-ask';
import { NEO_ROOT_TURN_END } from '@hyperneo/prompts';
import { projectNeoMatterEntries } from '../../../../src/lib/neo/matter-entries.ts';
import { workerWorkLocationsBrief, todoEvidenceFile } from '../../../../src/lib/work-locations.ts';

describe('human report locations', () => {
  test('the delivered worker brief directs reports to a visible folder', () => {
    const brief = workerWorkLocationsBrief('/repo');
    expect(brief).toContain('~/HyperNeo/<matter>/');
    expect(brief).not.toContain('HYPERNEO_EVIDENCE');
    expect(brief).toContain('full absolute path');
    expect(NEO_ROOT_TURN_END).toContain('~/HyperNeo/<matter>/');
    expect(NEO_ROOT_TURN_END).toContain('configured workspace');
    expect(NEO_ROOT_TURN_END).toContain('Never write in the home root or link hidden state');
  });

  test.each(['assigned', 'human-evidence', 'another-todo'])(
    'keeps the human report visible with %s completion evidence',
    (kind) => {
      const path = todoEvidenceFile(kind === 'another-todo' ? 'other' : 't');
      const evidence =
        kind === 'human-evidence' ? 'The human read the report.' : `File ${path} exists.`;
      const original = {
        id: 't',
        askId: 'ask',
        title: 'Review the report',
        state: 'done',
        doneWhen: `File ${todoEvidenceFile('t')} exists.`,
        check: { pack: 'core', kind: 'evidence', params: { path: todoEvidenceFile('t') } },
        evidence,
        report: 'Read the report at /results/Travel/report.md',
      } as NeoTodo;
      const [entry] = projectNeoMatterEntries(
        [{ id: 'ask', status: 'open' } as NeoAsk],
        { todos: [original], questions: [], links: new Map() },
        []
      );
      expect(entry.todos[0].evidence).toBe(kind === 'assigned' ? null : evidence);
      expect(entry.todos[0].status).toBe(kind === 'assigned' ? 'Done' : evidence);
      expect(entry.todos[0].report).toBe(original.report);
      expect(original.evidence).toBe(evidence);
    }
  );
});
