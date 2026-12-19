import type { NeoStatusCode } from '@hyperneo/shared/types/neo-ask';
import { z } from 'zod';

export const NeoStatusCodesSchema = z
  .array(z.object({ code: z.string(), params: z.record(z.string(), z.string()) }))
  .optional();

export interface NeoStatusLine {
  status: string;
  statusCodes: NeoStatusCode[];
}

export const neoJoinStatus = (pieces: readonly string[]) =>
  pieces.reduce(
    (text, piece, index) => (index && !/^\s/.test(piece) ? `${text}; ${piece}` : text + piece),
    ''
  );

export function neoStatusLine(
  english: Readonly<Record<string, string>>,
  codes: readonly NeoStatusCode[]
): NeoStatusLine {
  return {
    status: neoJoinStatus(
      codes.map(({ code, params }) =>
        (english[code] ?? code).replace(
          /\{(\w+)\}/g,
          (match, name: string) => params[name] ?? match
        )
      )
    ),
    statusCodes: [...codes],
  };
}

export function neoTextStatus(text: string): NeoStatusLine {
  return { status: text, statusCodes: [] };
}
