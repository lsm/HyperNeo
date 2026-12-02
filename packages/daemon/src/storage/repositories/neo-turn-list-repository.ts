import type { RunDbOp } from '../db-gateway/db-op.ts';
import { neoTurnLastShown, neoTurnMarkShown } from './neo-turn-list-worker.ts';

export class NeoTurnListRepository {
  constructor(private readonly run: RunDbOp) {}
  lastShownAt(): Promise<number | null> {
    return this.run(neoTurnLastShown, null);
  }
  markShown(at: number): Promise<void> {
    return this.run(neoTurnMarkShown, at);
  }
}
