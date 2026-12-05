import { acceptedThinkingLevel, type ThinkingLevel } from '@hyperneo/shared';
import { z } from 'zod';

export const ThinkingLevelSchema = z
  .string()
  .refine(
    (value) => acceptedThinkingLevel(value) !== undefined,
    'Unsupported thinking level'
  ) as z.ZodType<ThinkingLevel>;
