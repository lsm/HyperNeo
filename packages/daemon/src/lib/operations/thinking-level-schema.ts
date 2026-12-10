import { parseThinking, THINKING_PATTERN, type Thinking } from '@hyperneo/shared/thinking';
import { z } from 'zod';

export const ThinkingLevelSchema = z
  .string()
  .refine((value) => parseThinking(value) !== undefined, 'Unsupported thinking level')
  .overwrite((value) => parseThinking(value)!)
  .meta({ pattern: THINKING_PATTERN }) as z.ZodType<Thinking>;
