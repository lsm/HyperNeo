import { readFileSync, readdirSync } from 'node:fs';
import { expect, test } from 'bun:test';

const schema = new URL('../../../../../src/storage/schema/', import.meta.url);

test('numbered migration files and registrations are unique', () => {
  const files = readdirSync(schema).flatMap((file) => /^m(\d+)-.*\.ts$/.exec(file)?.[1] ?? []);
  expect(files.filter((number, index) => files.indexOf(number) !== index)).toEqual([]);

  const source = readFileSync(new URL('migrations.ts', schema), 'utf8');
  const registrations = Array.from(
    source.matchAll(/\brun\(migrationMarkerKey\((\d+)\)/g),
    (match) => match[1]
  );
  expect(registrations.filter((number, index) => registrations.indexOf(number) !== index)).toEqual(
    []
  );
});
