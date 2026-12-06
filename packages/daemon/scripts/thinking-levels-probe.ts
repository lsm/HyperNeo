import {
  normalizeThinkingLevel,
  effortForThinkingLevel,
  THINKING_LEVEL_EFFORT,
} from '@hyperneo/shared';
import { oxapCodexReasoning } from '@hyperneo/shared/types/oxap-harnesses';
import { resolveHyperneoThinking } from '../src/lib/drivers/start-configuration.ts';
import { sessionThinkingForLevel } from '../src/lib/providers/shared/session-thinking.ts';
import { reasoningEffortForLevel } from '../src/lib/providers/anthropic-copilot/reasoning-effort.ts';

for (const v of [
  'medium',
  'high',
  'xhigh',
  'max',
  'think16k',
  'extra high',
  'ultra',
  'auto',
  'off',
])
  console.log(
    JSON.stringify({
      in: v,
      normalize: normalizeThinkingLevel(v),
      resolve: resolveHyperneoThinking(v)?.value ?? null,
      reported: resolveHyperneoThinking(v)?.label.toLowerCase() ?? null,
      bridge: sessionThinkingForLevel(v),
      copilot: reasoningEffortForLevel(v, ['low', 'medium', 'high', 'xhigh']) ?? null,
    })
  );
console.log(
  JSON.stringify({
    think64kEffort: THINKING_LEVEL_EFFORT.think64k,
    think64kCodex: oxapCodexReasoning('think64k') ?? null,
    think24kOnLowMedium: effortForThinkingLevel('think24k', ['low', 'medium']),
  })
);
