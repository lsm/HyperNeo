import { describe, expect, it } from 'bun:test';
import type { ReferenceMetadata, ReferenceType } from '../src/types/reference.ts';
import { REFERENCE_PATTERN } from '../src/types/reference.ts';

describe('ReferenceType', () => {
  it('accepts all valid values', () => {
    const valid: ReferenceType[] = ['file', 'folder'];
    expect(valid).toHaveLength(2);
  });
});

describe('ReferenceMetadata', () => {
  it('stores references keyed by serialized string', () => {
    const meta: ReferenceMetadata = {
      '@ref{file:src/app.ts}': {
        type: 'file',
        id: 'src/app.ts',
        displayText: 'app.ts',
        status: 'unresolved',
      },
      '@ref{folder:src/lib}': {
        type: 'folder',
        id: 'src/lib',
        displayText: 'lib',
      },
    };
    expect(meta['@ref{file:src/app.ts}'].status).toBe('unresolved');
    expect(meta['@ref{folder:src/lib}'].status).toBeUndefined();
  });

  it('round-trips through JSON serialization', () => {
    const meta: ReferenceMetadata = {
      '@ref{file:src/index.ts}': {
        type: 'file',
        id: 'src/index.ts',
        displayText: 'src/index.ts',
      },
    };
    const parsed = JSON.parse(JSON.stringify(meta)) as ReferenceMetadata;
    expect(parsed['@ref{file:src/index.ts}'].type).toBe('file');
  });
});

describe('REFERENCE_PATTERN', () => {
  it('matches @ref{task:t-42}', () => {
    const matches = [...'hello @ref{task:t-42} world'.matchAll(REFERENCE_PATTERN)];
    expect(matches).toHaveLength(1);
    expect(matches[0][1]).toBe('task');
    expect(matches[0][2]).toBe('t-42');
  });

  it('matches @ref{goal:g-abc}', () => {
    const matches = [...'@ref{goal:g-abc}'.matchAll(REFERENCE_PATTERN)];
    expect(matches).toHaveLength(1);
    expect(matches[0][1]).toBe('goal');
    expect(matches[0][2]).toBe('g-abc');
  });

  it('matches @ref{file:src/index.ts} with path separator', () => {
    const matches = [...'@ref{file:src/index.ts}'.matchAll(REFERENCE_PATTERN)];
    expect(matches).toHaveLength(1);
    expect(matches[0][1]).toBe('file');
    expect(matches[0][2]).toBe('src/index.ts');
  });

  it('matches multiple references in one string', () => {
    const text = 'Fix @ref{task:t-1} related to @ref{goal:g-2}';
    const matches = [...text.matchAll(REFERENCE_PATTERN)];
    expect(matches).toHaveLength(2);
  });

  it('does not match normal markdown links', () => {
    const matches = [...'[link](https://example.com)'.matchAll(REFERENCE_PATTERN)];
    expect(matches).toHaveLength(0);
  });

  it('does not match plain @ mentions', () => {
    const matches = [...'hello @user'.matchAll(REFERENCE_PATTERN)];
    expect(matches).toHaveLength(0);
  });

  it('does not match @ref without braces', () => {
    const matches = [...'@ref task:t-42'.matchAll(REFERENCE_PATTERN)];
    expect(matches).toHaveLength(0);
  });

  it('does not match @ref{} with missing colon separator', () => {
    const matches = [...'@ref{taskt42}'.matchAll(REFERENCE_PATTERN)];
    expect(matches).toHaveLength(0);
  });
});
