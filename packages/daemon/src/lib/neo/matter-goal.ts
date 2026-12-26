import { z } from 'zod';

export const NeoGoal = z
  .union([z.string().trim().min(1).max(2000), z.literal(false)])
  .optional()
  .describe(
    "Required when this call opens a new matter; leave it out otherwise. A string makes the matter a goal: it is listed in the Goals view with that line as its done-when and stays open after its steps finish until that standard is met. Write it in the human's words. false makes an ordinary matter. This is the matter's goal, not a todo's doneWhen."
  );

export const NEO_GOAL_REQUIRED =
  "goal_required: this call opens a new matter. Pass goal: a string with the result it works toward, in the human's words (it becomes a goal, listed in Goals and kept open until met), or goal: false for an ordinary matter.";

export const NEO_GOAL_UNUSED =
  'goal_unused: this call opens no new matter, so leave goal out. Set or change an open matter’s goal with neo.matter.doneWhen.';

export const NEO_GOAL_TAKEN =
  'goal_taken: another call opened this matter first without this goal; nothing was written. Set or change it with neo.matter.doneWhen.';

export const NEO_GOAL_SETTLED =
  'ask_settled: this matter closed before its goal could be saved; nothing was written.';
