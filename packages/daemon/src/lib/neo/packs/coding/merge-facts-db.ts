import { defineRepositoryOp } from '../../../../storage/db-gateway/db-op.ts';
import { factCommands } from './fact-reader.ts';
import { CodingMergeFactsRepository } from './merge-facts.ts';

const CodingMergeCommands = factCommands(() => CodingMergeFactsRepository);

export const codingMergeReads = defineRepositoryOp(
  'coding.merge.snapshot',
  'read',
  CodingMergeCommands,
  ['read']
);
export const codingMergeWrites = defineRepositoryOp(
  'coding.merge.observe',
  'write',
  CodingMergeCommands,
  ['observe']
);
