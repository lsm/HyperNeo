import { acceptedThinkingLevel, type ThinkingLevel } from '@hyperneo/shared';
import { THINKING_PATTERN } from '@hyperneo/shared/thinking';
import { z } from 'zod';

export const ThinkingLevelSchema = z
  .string()
  .refine((value) => acceptedThinkingLevel(value) !== undefined, 'Unsupported thinking level')
  .meta({ pattern: THINKING_PATTERN }) as z.ZodType<ThinkingLevel>;
