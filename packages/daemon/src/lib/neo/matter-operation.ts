import { z } from 'zod';

export const matterText = z.object({
  title: z.string().trim().min(1).max(200),
  request: z.string().trim().min(1).max(4000),
});

function matterFields<T>(fields: Record<string, T>, mapProjection: (field: T) => T) {
  return Object.fromEntries(
    Object.entries(fields).map(([key, field]) => {
      if (key === 'ask') return ['matter', field];
      if (key === 'askId') return ['matterId', field];
      if (key === 'entry' || key === 'entries' || key === 'todos' || key === 'questions')
        return [key, mapProjection(field)];
      return [key, field];
    })
  );
}

export function toMatter(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(toMatter);
  return value && typeof value === 'object'
    ? matterFields(value as Record<string, unknown>, toMatter)
    : value;
}

export function matterSchema(schema: z.ZodType): z.ZodType {
  if (schema instanceof z.ZodUnion)
    return z.union((schema.options as readonly z.ZodType[]).map(matterSchema));
  if (schema instanceof z.ZodArray) return z.array(matterSchema(schema.element as z.ZodType));
  if (schema instanceof z.ZodObject) return z.object(matterFields(schema.shape, matterSchema));
  return schema;
}
