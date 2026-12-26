import { defineRepositoryOp } from '../../../../storage/db-gateway/db-op.ts';
import { factCommands } from './fact-reader.ts';
import { CodingAncestryFactsRepository } from './ancestry-facts.ts';

const CodingAncestryCommands = factCommands(() => CodingAncestryFactsRepository);

export const codingAncestryReads = defineRepositoryOp(
  'coding.ancestry.snapshot',
  'read',
  CodingAncestryCommands,
  ['read']
);
export const codingAncestryWrites = defineRepositoryOp(
  'coding.ancestry.observe',
  'write',
  CodingAncestryCommands,
  ['observe']
);
