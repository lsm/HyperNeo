import assert from 'node:assert/strict';
import { createDelegationPack } from '../../../packages/daemon/src/lib/neo/packs/delegation/pack.ts';
import {
  addWorkerTodo,
  createWorkerDispatchHarness,
} from '../../../packages/daemon/tests/unit/helpers/worker-message-fixtures.ts';

const fixture = createWorkerDispatchHarness();
try {
  const desktopApps = [{ bundleId: 'com.apple.finder', name: 'Finder' }];
  const observed = new Map<string, string>();
  for (const [index, adapter] of ['claude-code', 'codex-desktop', 'hyperneo'].entries()) {
    const todo = addWorkerTodo(fixture, {
      id: `11111111-1111-4111-8111-11111111111${index}`,
      title: 'Submit the mock form',
      instruction: 'Fill the mock form, tick its terms checkbox and submit.',
      adapter,
      desktopApps,
    });
    observed.set(adapter, await fixture.start(todo));
  }
  observed.set('Neo', createDelegationPack(() => fixture.db).guidance!);

  for (const [recipient, message] of observed) {
    const start = message.indexOf('- commitments ask:');
    assert(start >= 0, recipient);
    const guidance = message.slice(start).split('Delegation preferences (data):')[0]!.replace(/\s+/g, ' ');
    assert.match(
      guidance,
      /tick terms or consent checkboxes that prepare a later submission with effect continue/i,
      recipient
    );
    assert.match(guidance, /final submission|submitting/i, recipient);
    assert.match(guidance, /accepting terms immediately/i, recipient);
    assert.match(guidance, /if a later submit is unclear, treat the tick as committing/i, recipient);
    assert.doesNotMatch(
      guidance,
      /cancelling or accepting terms\.|accepting terms still need an action card/i,
      recipient
    );
    console.log(`${recipient}: preparatory checkbox guidance and final action approval present`);
  }
  console.log(`guides_checked=${observed.size}`);
} finally {
  fixture.cleanup();
}
