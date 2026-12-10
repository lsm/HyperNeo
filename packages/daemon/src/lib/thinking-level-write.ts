import { parseThinking, type Thinking } from '@hyperneo/shared/thinking';

export function requireThinking(value: unknown, field = 'thinkingLevel'): Thinking {
  const thinking = parseThinking(value);
  if (thinking !== undefined) return thinking;
  throw new Error(`unsupported_thinking: ${field} has unsupported value ${JSON.stringify(value)}.`);
}

type LevelField = { thinkingLevel?: string | null };
type PoolFields = LevelField & { modelPool?: LevelField[] | null };

export function canonicalThinkingLevel<T extends LevelField>(
  value: T,
  decode: (level: string) => Thinking = requireThinking
): T {
  return value.thinkingLevel == null
    ? value
    : { ...value, thinkingLevel: decode(value.thinkingLevel) };
}

export function canonicalThinkingFields<T extends PoolFields>(
  value: T,
  decode: (level: string) => Thinking = requireThinking
): T {
  const fields = canonicalThinkingLevel(value, decode);
  return fields.modelPool == null
    ? fields
    : {
        ...fields,
        modelPool: fields.modelPool.map((entry) => canonicalThinkingLevel(entry, decode)),
      };
}

export function storedThinking(level: string): Thinking {
  return parseThinking(level) ?? 'off';
}
