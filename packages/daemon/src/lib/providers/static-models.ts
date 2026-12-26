import type { ModelInfo } from '@hyperneo/shared';

type ModelRow = Pick<ModelInfo, 'id' | 'name' | 'alias' | 'description'> & Partial<ModelInfo>;

export function staticModels(
  shared: Partial<ModelInfo>,
  rows: ModelRow[],
  tail?: Partial<ModelInfo>
): ModelInfo[] {
  return rows.map(
    ({ id, name, alias, ...rest }) =>
      ({
        id,
        name,
        alias,
        ...shared,
        ...rest,
        releaseDate: rest.releaseDate ?? '',
        available: true,
        ...tail,
      }) as ModelInfo
  );
}
