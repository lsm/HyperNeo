import { test } from 'bun:test';
import { verifySpentAdmission } from '../../helpers/spent-admission-proof.ts';

test.each(['ordinary', 'neo'] as const)(
  '%s delivers queued inputs after restart without another send or restart',
  (kind) => verifySpentAdmission(kind),
  90000
);

test.each(['ordinary', 'neo'] as const)(
  '%s delivers inputs the old daemon handed over but the model never answered',
  (kind) => verifySpentAdmission(kind, 'handed-over'),
  90000
);
