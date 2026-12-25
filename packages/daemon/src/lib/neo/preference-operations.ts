import { neoToolDescription } from '@hyperneo/prompts';
import superpipe, { type PipelineAPI } from 'superpipe';
import { z } from 'zod';
import { THINKING, thinkingRank } from '@hyperneo/shared/thinking';
import type { NeoPackSetting } from '@hyperneo/shared/types/neo-snapshot';
import type { RateLimitHoldReason } from '@hyperneo/shared';
import type { Database } from '../../storage/sqlite-compat.ts';
import { defineOperation, type OperationCaller } from '../operations/registry.ts';
import { getNeoPackPreference, saveNeoPackPreference } from './preferences.ts';
import type { NeoPack, NeoPackPreferenceDeclaration } from './pack-contract.ts';

const Scope = z
  .object({ kind: z.enum(['global', 'repo', 'project']), key: z.string() })
  .refine((s) => (s.kind === 'global' ? s.key === '' : s.key.length > 0));
const Address = z.object({ pack: z.string().min(1), scope: Scope, key: z.string().min(1) });
export const PackPreferenceInput = Address.extend({ value: z.unknown() });
export const PackSettingSchema = Address.extend({
  value: z.unknown(),
  setBy: z.string(),
  setAt: z.number(),
});
const Result = z.union([
  z.object({ ok: z.literal(false), reason: z.string() }),
  z.object({ ok: z.literal(true) }),
]);
type Input = z.infer<typeof PackPreferenceInput>;

const Repositories = z.array(z.string().regex(/^[a-z\d](?:[a-z\d-]*[a-z\d])?\/[a-z\d_.-]+$/i));
const Names = z.array(z.string().min(1));
const Line = z
  .object({
    provider: z.string().min(1),
    model: z.string().min(1),
    harness: z.string().min(1).optional(),
    effort: z.string().min(1).optional(),
  })
  .strict();
const PlacedLine = Line.extend({ daemon: z.string().min(1).optional() });
const LineFilter = z
  .object({ kinds: Names.optional(), repos: Repositories.optional(), projects: Names.optional() })
  .strict();
const Routes = z.array(
  z
    .object({
      kind: z.string().min(1),
      repos: Repositories.optional(),
      lines: z
        .array(PlacedLine.extend({ stopAtPercent: z.number().min(0).max(100).optional() }))
        .min(1),
    })
    .strict()
);
const LineRules = z.array(
  z
    .object({
      line: PlacedLine,
      only: LineFilter.optional(),
      never: LineFilter.optional(),
      allow: z.boolean().optional(),
      minEffort: z.enum(THINKING).optional(),
      maxEffort: z.enum(THINKING).optional(),
    })
    .strict()
    .refine(
      ({ line, only, never, allow, minEffort, maxEffort }) =>
        (allow === undefined && !minEffort && !maxEffort) ||
        (!only &&
          !never &&
          !line.effort &&
          !line.harness &&
          !line.daemon &&
          (!minEffort || !maxEffort || thinkingRank(minEffort) <= thinkingRank(maxEffort)))
    )
);
const HoldRules = z.array(
  z
    .object({
      reason: z.enum(['network', 'login', 'limit', 'overloaded'] satisfies RateLimitHoldReason[]),
      line: Line.optional(),
      action: z.enum(['wait', 'move']),
      afterMinutes: z.number().finite().min(0),
    })
    .strict()
);

const EffortPolicy = z
  .object({
    default: z.enum(THINKING),
    raise: z.boolean(),
    never: z.array(z.enum(THINKING)),
  })
  .strict()
  .refine((policy) => !policy.never.includes(policy.default));

export type PreferenceRoute = z.infer<typeof Routes>[number];
export type PreferenceLineRule = z.infer<typeof LineRules>[number];
export type PreferenceHoldRule = z.infer<typeof HoldRules>[number];
export type PreferenceEffortPolicy = z.infer<typeof EffortPolicy>;

function valueSchema(type: NeoPackPreferenceDeclaration['type']): z.ZodType {
  switch (type.kind) {
    case 'enum':
      return z.string().refine((value) => type.values.includes(value));
    case 'boolean':
      return z.boolean();
    case 'number':
      return z
        .number()
        .finite()
        .refine(
          (n) =>
            (type.min === undefined || n >= type.min) && (type.max === undefined || n <= type.max)
        );
    case 'repositories':
      return Repositories;
    case 'globs':
      return Names;
    case 'text':
      return z.string().max(200);
    case 'login':
      return z.string().regex(/^[a-z\d](?:[a-z\d]|-(?=[a-z\d])){0,38}$/i);
    case 'routes':
      return Routes;
    case 'modelTiers':
      return z.array(
        Line.pick({ provider: true, model: true }).extend({
          tier: z.enum(['cheap', 'standard', 'strong']),
        })
      );
    case 'lineRules':
      return LineRules;
    case 'holdRules':
      return HoldRules;
    case 'effortPolicy':
      return EffortPolicy;
  }
}

export function listPackPreferences(db: Database, pack?: string): NeoPackSetting[] {
  const rows = db
    .prepare(`SELECT pack, scope_kind, scope_key, key, value_json, set_by, set_at
    FROM neo_pack_preferences ${pack === undefined ? '' : 'WHERE pack = ?'}
    ORDER BY pack, scope_kind, scope_key, key`)
    .all(...(pack === undefined ? [] : [pack])) as {
    pack: string;
    scope_kind: NeoPackSetting['scope']['kind'];
    scope_key: string;
    key: string;
    value_json: string;
    set_by: string;
    set_at: number;
  }[];
  return rows.map((row) => ({
    pack: row.pack,
    scope: { kind: row.scope_kind, key: row.scope_key },
    key: row.key,
    value: JSON.parse(row.value_json),
    setBy: row.set_by,
    setAt: row.set_at,
  }));
}

function isDeclaredPreference(packs: readonly NeoPack[], pack: string, key: string): boolean {
  const preferences = packs.find((item) => item.id === pack)?.preferences;
  return preferences !== undefined && Object.hasOwn(preferences, key);
}

export function listDeclaredPackPreferences(
  db: Database,
  packs: readonly NeoPack[],
  pack?: string
): NeoPackSetting[] {
  return listPackPreferences(db, pack).filter((setting) =>
    isDeclaredPreference(packs, setting.pack, setting.key)
  );
}

export function validatePackPreference(input: Input, packs: readonly NeoPack[]) {
  const declarations = packs.find((pack) => pack.id === input.pack)?.preferences;
  const declaration =
    declarations && Object.hasOwn(declarations, input.key) ? declarations[input.key] : undefined;
  const valid =
    declaration &&
    (input.scope.kind === 'global' || declaration.scope === input.scope.kind) &&
    valueSchema(declaration.type).safeParse(input.value).success;
  return valid
    ? { value: input }
    : {
        reason: {
          ok: false as const,
          reason: 'Unknown setting, invalid scope or invalid value.',
        },
      };
}

export type PackPreferenceChange = Input & { before: unknown; at: number };

export function createPackPreferenceOperations(
  db: Database,
  packs: () => readonly NeoPack[],
  effects?: {
    holdNotice(db: Database, change: PackPreferenceChange): void;
    refresh(): Promise<void>;
  }
) {
  const save = db.transaction((input: Input): boolean => {
    const { pack, scope, key, value } = input;
    const saved = getNeoPackPreference(db, pack, scope, key);
    const before =
      saved?.scope.kind === scope.kind && saved.scope.key === scope.key ? saved.value : undefined;
    const json = JSON.stringify(value);
    if (JSON.stringify(before) === json) return false;

    const at = Date.now();
    saveNeoPackPreference(db, pack, scope, key, value, at);
    effects?.holdNotice(db, { ...input, before, at });
    return true;
  }, 'immediate');
  const set = (superpipe({})('pack.preferences.set') as PipelineAPI)
    .input(['input'])
    .pipe((input: Input) => validatePackPreference(input, packs()), 'input', 'result:setting')
    .pipe(
      async (input: Input) => {
        if (save(input)) await effects?.refresh();
        return { ok: true as const };
      },
      'setting',
      'setting'
    )
    .endAsync('setting') as (
    input: Input,
    caller: OperationCaller
  ) => Promise<z.infer<typeof Result>>;
  const get = (superpipe({})('pack.preferences.get') as PipelineAPI)
    .input(['input'])
    .pipe(
      (input: z.infer<typeof Address>) => {
        const saved = isDeclaredPreference(packs(), input.pack, input.key)
          ? getNeoPackPreference(db, input.pack, input.scope, input.key)
          : null;
        return { preference: saved ? { ...saved, pack: input.pack, key: input.key } : null };
      },
      'input',
      'output'
    )
    .endAsync('output');
  const list = (superpipe({})('pack.preferences.list') as PipelineAPI)
    .input(['input'])
    .pipe(
      (input: { pack?: string }) => {
        const currentPacks = packs();
        return {
          preferences: listDeclaredPackPreferences(db, currentPacks, input.pack),
          declarations: currentPacks.find((pack) => pack.id === input.pack)?.preferences ?? {},
        };
      },
      'input',
      'output'
    )
    .endAsync('output');
  return [
    defineOperation({
      name: 'pack.preferences.set',
      description: neoToolDescription('pack.preferences.set'),
      inputSchema: PackPreferenceInput,
      resultSchema: Result,
      policy: { safetyClass: 'human_only', caller: 'local_user' },
      execute: set,
    }),
    defineOperation({
      name: 'pack.preferences.get',
      description: neoToolDescription('pack.preferences.get'),
      inputSchema: Address,
      resultSchema: z.object({ preference: PackSettingSchema.nullable() }),
      policy: { safetyClass: 'read' },
      execute: get,
    }),
    defineOperation({
      name: 'pack.preferences.list',
      description: neoToolDescription('pack.preferences.list'),
      inputSchema: z.object({ pack: z.string().optional() }),
      resultSchema: z.object({
        preferences: z.array(PackSettingSchema),
        declarations: z.record(
          z.string(),
          z.object({
            label: z.object({ en: z.string(), 'zh-Hans': z.string() }),
            valueLabels: z.record(z.string(), z.object({ en: z.string(), 'zh-Hans': z.string() })),
            type: z.object({
              kind: z.string(),
              min: z.number().optional(),
              max: z.number().optional(),
            }),
            default: z.unknown(),
          })
        ),
      }),
      policy: { safetyClass: 'read' },
      execute: list,
    }),
  ];
}
