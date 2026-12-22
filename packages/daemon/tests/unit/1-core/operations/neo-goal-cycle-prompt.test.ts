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
      'goals/<askId>/mandate.md',
      'fields:{title,doneTest,evidence,firstAction,resources,limits,stopConditions,reporting}',
      'document,confirm:{path,sha256}',
      'neo.home.save',
      'goal.session.create',
      'mandateRev',
      "doneTest:<the human's done-when>",
      'planner:{provider,model,effort}',
      'sink:{id:"neo.todo"',
      'verb:"start"',
      'sha256',
      'Only on success call goal.session.create',
    ])
      expect(NEO_ROOT_PROMPT).toContain(text);
    expect(NEO_ROOT_PROMPT.split('Standing outcomes:')[1].split('\n')[0]).not.toContain(
      'neo.question.get'
    );
    for (const stale of ['900000', 'nudgeEvery', 'reviewCadence', 'ownSession:true'])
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
