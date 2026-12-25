import { Channels } from '@hyperneo/shared';
import type { BridgeMapping } from '../../daemon/src/lib/client-event-bridge.ts';
import type { DaemonInternalEventMap } from '../../daemon/src/lib/internal-event-bus.ts';
import type { Database } from '../../daemon/src/storage/sqlite-compat.ts';
import { stampActiveAttempt } from './tasks/direct-attempt-flag.ts';

const SPACE_BRIDGE_MAPPINGS: BridgeMapping[] = [
  {
    event: 'space.created',
    clientEvent: 'space.created',
    channel: () => Channels.global(),
  },
  {
    event: 'space.updated',
    clientEvent: 'space.updated',
    channel: () => Channels.global(),
  },
  {
    event: 'space.archived',
    clientEvent: 'space.archived',
    channel: () => Channels.global(),
  },
  {
    event: 'space.deleted',
    clientEvent: 'space.deleted',
    channel: () => Channels.global(),
  },
  {
    event: 'space.task.created',
    clientEvent: 'space.task.created',
    channel: () => Channels.global(),
  },
  {
    event: 'space.task.updated',
    clientEvent: 'space.task.updated',
    channel: () => Channels.global(),
  },
  {
    event: 'space.schedule.updated',
    clientEvent: 'space.schedule.updated',
    channel: () => Channels.global(),
  },
  {
    event: 'space.workflowRun.created',
    clientEvent: 'space.workflowRun.created',
    channel: () => Channels.global(),
  },
  {
    event: 'space.workflowRun.updated',
    clientEvent: 'space.workflowRun.updated',
    channel: () => Channels.global(),
  },
  {
    event: 'space.hookState.updated',
    clientEvent: 'space.hookState.updated',
    channel: () => Channels.global(),
  },
  {
    event: 'space.artifactCache.updated',
    clientEvent: 'space.artifactCache.updated',
    channel: () => Channels.global(),
  },
  {
    event: 'spaceAgent.created',
    clientEvent: 'spaceAgent.created',
    channel: (p) => Channels.space((p as DaemonInternalEventMap['spaceAgent.created']).spaceId),
  },
  {
    event: 'spaceAgent.updated',
    clientEvent: 'spaceAgent.updated',
    channel: (p) => Channels.space((p as DaemonInternalEventMap['spaceAgent.updated']).spaceId),
  },
  {
    event: 'spaceAgent.deleted',
    clientEvent: 'spaceAgent.deleted',
    channel: (p) => Channels.space((p as DaemonInternalEventMap['spaceAgent.deleted']).spaceId),
  },
  {
    event: 'spaceAgentV2.created',
    clientEvent: 'spaceAgentV2.created',
    channel: (p) => Channels.space((p as DaemonInternalEventMap['spaceAgentV2.created']).spaceId),
  },
  {
    event: 'spaceAgentV2.updated',
    clientEvent: 'spaceAgentV2.updated',
    channel: (p) => Channels.space((p as DaemonInternalEventMap['spaceAgentV2.updated']).spaceId),
  },
  {
    event: 'spaceAgentV2.deleted',
    clientEvent: 'spaceAgentV2.deleted',
    channel: (p) => Channels.space((p as DaemonInternalEventMap['spaceAgentV2.deleted']).spaceId),
  },
  {
    event: 'spaceGoal.ownerChanged',
    clientEvent: 'spaceGoal.ownerChanged',
    channel: (p) => Channels.space((p as DaemonInternalEventMap['spaceGoal.ownerChanged']).spaceId),
  },
  {
    event: 'spaceWorkflow.created',
    clientEvent: 'spaceWorkflow.created',
    channel: () => Channels.global(),
  },
  {
    event: 'spaceWorkflow.updated',
    clientEvent: 'spaceWorkflow.updated',
    channel: () => Channels.global(),
  },
  {
    event: 'spaceWorkflow.deleted',
    clientEvent: 'spaceWorkflow.deleted',
    channel: () => Channels.global(),
  },
];

export function createSpaceClientEvents(db: Database): BridgeMapping[] {
  return SPACE_BRIDGE_MAPPINGS.map((mapping) =>
    mapping.event === 'space.task.created' || mapping.event === 'space.task.updated'
      ? {
          ...mapping,
          transform: (payload) => {
            const p = payload as DaemonInternalEventMap['space.task.updated'];
            return { ...p, task: stampActiveAttempt(db, p.task) };
          },
        }
      : mapping
  );
}
