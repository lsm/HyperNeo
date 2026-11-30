import { neoSettingsPackBriefs } from '../../../../src/lib/neo/packs/index.ts';
import { describe, expect, test } from 'bun:test';
import { NEO_ROOT_PROMPT } from '@hyperneo/prompts';
import { neoPrompt } from '../../../../src/lib/neo/prompt.ts';

describe('Neo goal guidance', () => {
  test('names the goal definition sections at creation', () => {
    for (const section of ['Resources', 'Do alone', 'Needs the human', 'Daily limit'])
      expect(NEO_ROOT_PROMPT).toContain(section);
    expect(NEO_ROOT_PROMPT).toContain("the human's words");
  });
  test('teaches standing-outcome setup with a planner and a todo sink, not a cadence', () => {
    for (const text of [
      'neo.home.init',
      'neo.home.save',
      'goal.session.create',
      'mandateRev',
      'planner:{provider,model,effort}',
      'sink:{id:"neo.todo"',
      'verb:"start"',
      'sha256',
      'answeredByHuman',
    ])
      expect(NEO_ROOT_PROMPT).toContain(text);
    for (const stale of ['900000', 'nudgeEvery']) expect(NEO_ROOT_PROMPT).not.toContain(stale);
  });
  test('keeps the short root and gives only scheduled goal wakes a one-line closing label', () => {
    expect(NEO_ROOT_PROMPT.trim().split(/\s+/).length).toBeLessThan(350);
    expect(NEO_ROOT_PROMPT).not.toContain('goal.journal');
    expect(neoPrompt([])).toContain('one plain-text summary line');
    expect(neoPrompt([])).toContain('On other turns');
    expect(neoPrompt([])).toContain('End every other turn with exactly "No response requested."');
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
