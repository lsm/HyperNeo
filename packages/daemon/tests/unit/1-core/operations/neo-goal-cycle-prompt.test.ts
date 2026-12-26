import { neoSettingsPackBriefs } from '../../../../src/lib/neo/packs/index.ts';
import { describe, expect, test } from 'bun:test';
import { NEO_ROOT_PROMPT } from '@hyperneo/prompts';
import { neoPrompt } from '../../../../src/lib/neo/prompt.ts';

describe('Neo goal guidance', () => {
  test('opens a goal with its done-when and leaves later steps to a fresh copy', () => {
    for (const text of ['open the matter with goal', 'A fresh copy of you decides later steps'])
      expect(NEO_ROOT_PROMPT).toContain(text);
    for (const stale of ['goal.session.create', 'neo.home.save', 'mandate'])
      expect(NEO_ROOT_PROMPT).not.toContain(stale);
  });
  test('tells Neo how to end its turns', () => {
    expect(NEO_ROOT_PROMPT).not.toContain('goal.journal');
    expect(neoPrompt([])).not.toContain('scheduled goal wake');
    expect(neoPrompt([])).toContain('End each turn with exactly "No response requested."');
  });
  test.each([false, true])(
    'no longer tells Neo to write next steps for a goal, packs: %s',
    (packsEnabled) => {
      const prompt = packsEnabled ? neoPrompt(neoSettingsPackBriefs()) : neoPrompt([]);
      for (const stale of ['nextSteps', 'worksNote', 'goal.journal.append'])
        expect(prompt).not.toContain(stale);
    }
  );
});
