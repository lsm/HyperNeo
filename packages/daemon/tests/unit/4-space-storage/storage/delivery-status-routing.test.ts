import { describe, expect, test } from 'bun:test';
import {
  type DeliveryTransitionAction,
  deliveryTransitionRule,
} from '../../../../src/storage/repositories/delivery-status-routing';
import type { SendStatus } from '../../../../src/storage/repositories/sdk-message-admission';

const ACTIONS: ReadonlyArray<{
  action: DeliveryTransitionAction;
  wrappers: readonly string[];
  acceptedFrom: readonly SendStatus[];
  target: SendStatus;
}> = [
  {
    action: 'fail',
    wrappers: ['markDeliveryFailedByUuid'],
    acceptedFrom: ['enqueued', 'deferred', 'submitted'],
    target: 'failed',
  },
  {
    action: 'fail_inclusive',
    wrappers: ['markDeliveryFailedByUuidInclusive'],
    acceptedFrom: ['enqueued', 'submitted', 'consumed'],
    target: 'failed',
  },
  {
    action: 'consume',
    wrappers: [
      'markDeliveryConsumedByUuid',
      'markDeliveryConsumedAtTurnEnd',
      'markDeliveriesConsumedAtTurnEnd',
      'markDeliveryConsumedByUuids',
    ],
    acceptedFrom: ['enqueued', 'submitted'],
    target: 'consumed',
  },
  {
    action: 'submit',
    wrappers: ['markDeliverySubmittedByUuids'],
    acceptedFrom: ['enqueued'],
    target: 'submitted',
  },
  {
    action: 'reopen',
    wrappers: ['reopenDeliveryByUuid'],
    acceptedFrom: ['failed'],
    target: 'enqueued',
  },
  {
    action: 'retry',
    wrappers: ['markDeliveryRetryableByUuid'],
    acceptedFrom: ['consumed'],
    target: 'enqueued',
  },
  {
    action: 'defer',
    wrappers: ['markDeliveryDeferredByUuid'],
    acceptedFrom: ['enqueued'],
    target: 'deferred',
  },
];

describe('deliveryTransitionRule', () => {
  test('exposes the shared window and target each wrapper parameterizes its lookup and update from', () => {
    for (const { action, acceptedFrom, target } of ACTIONS) {
      expect(deliveryTransitionRule(action)).toEqual({ acceptedFrom, target });
    }
  });
});
