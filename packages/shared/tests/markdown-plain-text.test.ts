import { describe, expect, it } from 'vitest';
import { markdownPlainText } from '../src/types/markdown-plain-text';

describe('markdownPlainText', () => {
  it('keeps the words and drops the Markdown around them', () => {
    expect(
      markdownPlainText(
        '# Done\n\n**PR** is [open](https://example.com/1), run `make dev`.\n\n- one\n- two\n\n| a | b |\n|---|---|\n| c | d |\n\n<br>\n\n```sh\nbun test\n```'
      )
    ).toBe('Done PR is open, run make dev. one two a b c d bun test');
  });

  it('keeps file names with underscores', () => {
    expect(markdownPlainText('see neo_publication_repository.ts 好了')).toBe(
      'see neo_publication_repository.ts 好了'
    );
  });
});
