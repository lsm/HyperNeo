import type {
  HookCallback,
  Options,
  SessionStartHookInput,
  StopHookInput,
  UserPromptSubmitHookInput,
} from '@anthropic-ai/claude-agent-sdk';
import {
  createNeoPlanContext,
  type NeoPlanFacts,
  type NeoTurnContext,
} from '../neo/plan-context-pipeline.ts';
import { createStaleCardReminder } from '../neo/stale-card-reminder.ts';
import { withoutReferences } from '../neo/memory-review.ts';
import type { NeoMemory } from '../../storage/repositories/neo-memory-repository.ts';

const HUMAN_MESSAGE = /<human-message\b[^>]*>([\s\S]*?)<\/human-message>/g;

export function humanMessageText(prompt: string): string {
  return [...prompt.matchAll(HUMAN_MESSAGE)]
    .map((match) => withoutReferences(match[1]))
    .filter(Boolean)
    .join('\n');
}

function memoryContext(memories: readonly NeoMemory[]): string | null {
  if (memories.length === 0) return null;
  return [
    'Memories that may apply (memory.read for the full entry):',
    ...memories.map((memory) => `- ${memory.key}: ${memory.content.slice(0, 500)}`),
  ].join('\n');
}

export function neoPlanContextHooks(
  readFacts: (withUnanswered?: boolean) => Promise<NeoPlanFacts>,
  searchMemories?: (query: string) => Promise<readonly NeoMemory[]>,
  turns?: NeoTurnContext,
  stop?: {
    sessionId: string;
    humanInputs: () => readonly string[];
    location?: () => Promise<string | null>;
  }
): Pick<NonNullable<Options['hooks']>, 'SessionStart' | 'UserPromptSubmit' | 'Stop'> {
  const context = createNeoPlanContext(readFacts, 12_000, turns);
  const start: HookCallback = async (input) => {
    const source = (input as SessionStartHookInput).source;
    return {
      hookSpecificOutput: {
        hookEventName: 'SessionStart',
        additionalContext: await context(source === 'compact' ? 'compact' : 'startup'),
      },
    };
  };
  const prompt: HookCallback = async (input) => {
    const { prompt } = input as UserPromptSubmitHookInput;
    const human = searchMemories && humanMessageText(prompt);
    const additionalContext = [
      await context('prompt'),
      human ? memoryContext(await searchMemories(human)) : null,
      human && stop?.humanInputs().some((id) => prompt.includes(`<human-message id="${id}"`))
        ? await stop.location?.()
        : null,
    ]
      .filter(Boolean)
      .join('\n\n');
    return additionalContext
      ? { hookSpecificOutput: { hookEventName: 'UserPromptSubmit', additionalContext } }
      : {};
  };
  const hooks = { SessionStart: [{ hooks: [start] }], UserPromptSubmit: [{ hooks: [prompt] }] };
  if (!turns || !stop) return hooks;
  const remind = createStaleCardReminder(turns.cardsAfterMessages);
  const reminder: HookCallback = async (input) => {
    const reason = await remind(
      (input as StopHookInput).stop_hook_active,
      stop.sessionId,
      stop.humanInputs()
    );
    return reason ? { decision: 'block', reason } : {};
  };
  return { ...hooks, Stop: [{ hooks: [reminder] }] };
}
