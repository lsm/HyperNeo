import { defineRepositoryOp } from '../../../../storage/db-gateway/db-op.ts';
import { factCommands } from './fact-reader.ts';
import { CodingRefFactsRepository } from './ref-facts.ts';

const CodingRefCommands = factCommands(() => CodingRefFactsRepository);

export const codingRefReads = defineRepositoryOp('coding.ref.snapshot', 'read', CodingRefCommands, [
  'read',
]);
export const codingRefWrites = defineRepositoryOp(
  'coding.ref.observe',
  'write',
  CodingRefCommands,
  ['observe']
);
