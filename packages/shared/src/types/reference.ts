export type ReferenceType = 'file' | 'folder';

export type ReferenceMetadata = Record<
  string,
  { type: ReferenceType; id: string; displayText: string; status?: string }
>;

export const REFERENCE_PATTERN = /@ref\{([^}:]+):([^}]+)\}/g;
