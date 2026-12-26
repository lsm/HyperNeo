import { defineRepositoryOp } from '../../../../storage/db-gateway/db-op.ts';
import { factCommands } from './fact-reader.ts';
import { CodingWorkFactsRepository } from './work-facts.ts';

const CodingWorkCommands = factCommands(() => CodingWorkFactsRepository);

export const codingWorkReads = defineRepositoryOp(
  'coding.work.snapshot',
  'read',
  CodingWorkCommands,
  ['read']
);
export const codingWorkWrites = defineRepositoryOp(
  'coding.work.observe',
  'write',
  CodingWorkCommands,
  ['observe']
);
