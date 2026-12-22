import assert from 'node:assert/strict';
import { asrRelayDefaults } from '../../../packages/daemon/src/lib/voice/asr-relay.ts';

assert.equal(process.env.NODE_ENV, 'test');

const createRelay = asrRelayDefaults.create;
const faultMarker = Buffer.from(new Int16Array([12345, 23456]).buffer);
asrRelayDefaults.create = (open) => {
  const relay = createRelay(open);
  let dropFinish = false;
  return {
    ...relay,
    post(command) {
      if (command.type === 'audio' && faultMarker.equals(command.pcm)) dropFinish = true;
      if (command.type === 'finish' && dropFinish) return;
      relay.post(command);
    },
  };
};
