import { describe, expect, test } from 'bun:test';
import type { NeoPublication } from '@hyperneo/shared/types/neo-publication';
import { presentNeoPublications } from '../../../src/lib/neo/publication-presentation.ts';

describe('presentNeoPublications', () => {
  test('adds media and display for a path in the publication text', async () => {
    const publication = {
      publicationId: 'p',
      shortText: 'See /tmp/shot.png',
      fullText: 'See /tmp/shot.png',
      links: [],
    } as unknown as NeoPublication;
    const [presented] = await presentNeoPublications([publication], async () => null);
    expect(presented.media?.map((item) => item.source)).toEqual(['/tmp/shot.png']);
    expect(presented.display?.shortText).not.toContain('/tmp/shot.png');
  });
});
