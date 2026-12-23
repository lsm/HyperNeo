import { uniqueStrings } from '../../../daemon/src/lib/utils/unique-strings.ts';
import type { ActorRef, ActorStatus } from '../../../messaging/src/types.ts';
import type { NodeExecution, Session, SpaceLongHorizonAgent } from '@hyperneo/shared';
import type { NodeExecutionRepository } from '../../../daemon/src/storage/repositories/node-execution-repository.ts';
import type { SessionRepository } from '../../../daemon/src/storage/repositories/session-repository.ts';
import type { SpaceLongHorizonAgentRepository } from '../../../daemon/src/storage/repositories/space-long-horizon-agent-repository.ts';
import { MIGRATED_WORKER_TEMPLATE_KEY } from '../../../daemon/src/lib/agents/worker-long-horizon-mapper.ts';
import type { SpaceRepository } from '../../../daemon/src/storage/repositories/space-repository.ts';
import type { SpaceWorkflowRepository } from '../../../daemon/src/storage/repositories/space-workflow-repository.ts';
import type { SpaceWorkflowRunRepository } from '../../../daemon/src/storage/repositories/space-workflow-run-repository.ts';
import {
  encodeActorIdComponent,
  resolveAgentSessionId,
} from '../../../daemon/src/lib/session-resolution/long-term-agent-session.ts';

export const SPACE_SYSTEM_ACTORS = [
  { actorId: 'system:runtime', handle: '@system-runtime', roles: ['runtime'] },
  { actorId: 'system:workflow', handle: '@system-workflow', roles: ['workflow-runtime'] },
  { actorId: 'system:messaging', handle: '@system-messaging', roles: ['messaging'] },
] as const;

export interface SpaceActorRegistryRepositories {
  spaceRepo: SpaceRepository;
  sessionRepo: SessionRepository;
  longHorizonAgentRepo?: SpaceLongHorizonAgentRepository;
  workflowRepo: SpaceWorkflowRepository;
  workflowRunRepo: SpaceWorkflowRunRepository;
  nodeExecutionRepo: NodeExecutionRepository;
}

export class SpaceActorRegistryAdapter {
  constructor(private readonly repos: SpaceActorRegistryRepositories) {}

  listActors(spaceId: string): ActorRef[] {
    const space = this.repos.spaceRepo.getSpace(spaceId);
    if (!space) return [];

    const actors = new Map<string, ActorRef>();

    for (const actor of this.agentActors(spaceId)) {
      this.add(actors, actor);
    }

    for (const run of this.repos.workflowRunRepo.listBySpace(spaceId)) {
      for (const execution of this.repos.nodeExecutionRepo.listByWorkflowRun(run.id)) {
        this.add(actors, workerActorFromExecution(spaceId, execution));
      }
    }

    for (const systemActor of SPACE_SYSTEM_ACTORS) {
      this.add(actors, {
        actorId: systemActor.actorId,
        kind: 'system',
        spaceId,
        handle: systemActor.handle,
        roles: [...systemActor.roles],
        status: 'active',
      });
    }

    return [...actors.values()].sort(compareActors);
  }

  getActor(spaceId: string, actorId: string): ActorRef | undefined {
    return this.listActors(spaceId).find((actor) => actor.actorId === actorId);
  }

  private agentActors(spaceId: string): ActorRef[] {
    return (this.repos.longHorizonAgentRepo?.listBySpaceId(spaceId) ?? []).map((agent) =>
      agent.templateKey === MIGRATED_WORKER_TEMPLATE_KEY
        ? agentActor(agent, this.findLongTermAgentSession(spaceId, agent.id))
        : longHorizonAgentActor(agent)
    );
  }

  private findLongTermAgentSession(spaceId: string, agentId: string): Session | null {
    const canonicalId = resolveAgentSessionId(this.repos.longHorizonAgentRepo, spaceId, agentId);
    const canonical = canonicalId ? this.repos.sessionRepo.getSession(canonicalId) : null;
    if (canonical && isSessionInSpace(canonical, spaceId)) return canonical;

    return (
      this.repos.sessionRepo
        .listSessionsBySpaceAgent(spaceId, agentId)
        .find((session) => !session.parentSessionId && isSessionInSpace(session, spaceId)) ?? null
    );
  }

  private add(actors: Map<string, ActorRef>, actor: ActorRef): void {
    const existing = actors.get(actor.actorId);
    if (!existing) {
      actors.set(actor.actorId, actor);
      return;
    }

    actors.set(actor.actorId, mergeActorRefs(existing, actor));
  }
}

export function canonicalAgentHandle(
  _agents: Array<{ handle: string }>,
  agent: { handle: string },
  _reserved: string[] = reservedHandles()
): string {
  return `@${agent.handle}`;
}

function agentActor(agent: SpaceLongHorizonAgent, session: Session | null): ActorRef {
  const handle = canonicalAgentHandle([], agent);
  return {
    actorId: `agent:${encodeActorIdComponent(agent.id)}`,
    kind: 'agent',
    spaceId: agent.spaceId,
    handle,
    roles: uniqueStrings([routingRole(agent.handle)]).sort(),
    status: session ? statusFromSession(session) : 'inactive',
  };
}

function longHorizonAgentActor(agent: SpaceLongHorizonAgent): ActorRef {
  return {
    actorId: `agent:${encodeActorIdComponent(agent.id)}`,
    kind: 'agent',
    spaceId: agent.spaceId,
    handle: `@${agent.handle}`,
    roles: uniqueStrings([routingRole(agent.handle)]).sort(),
    status: agent.status === 'active' ? 'active' : 'archived',
  };
}

function workerActorFromExecution(spaceId: string, execution: NodeExecution): ActorRef {
  return {
    actorId: workerActorId(execution.workflowRunId, execution.workflowNodeId, execution.agentName),
    kind: 'worker',
    spaceId,
    handle: workerHandle(execution.workflowRunId, execution.workflowNodeId, execution.agentName),
    roles: uniqueStrings([
      routingRole(execution.agentName),
      routingRole(execution.workflowNodeId),
    ]).sort(),
    status: statusFromNodeExecution(execution),
  };
}

function workerActorId(workflowRunId: string, nodeId: string, agentName: string): string {
  return `worker:${[workflowRunId, nodeId, agentName].map(encodeActorIdComponent).join(':')}`;
}

function workerHandle(workflowRunId: string, nodeId: string, agentName: string): string {
  return `@worker:${encodeWorkerHandleSegment(workflowRunId)}/${encodeWorkerHandleSegment(nodeId)}/${encodeWorkerHandleSegment(agentName)}`;
}

function reservedHandles(): string[] {
  return SPACE_SYSTEM_ACTORS.map((actor) => actor.handle.slice(1));
}

const ROUTING_ROLE_PREFIX = 'actor-role:';

function routingRole(role: string): string {
  return `${ROUTING_ROLE_PREFIX}${encodeURIComponent(role)}`;
}

function encodeWorkerHandleSegment(value: string): string {
  return encodeURIComponent(value);
}

function isSessionInSpace(session: Session, spaceId: string): boolean {
  return session.context?.spaceId === spaceId;
}

function statusFromSession(session: Session): ActorStatus {
  if (session.status === 'archived') return 'archived';
  if (session.status === 'active') return 'active';
  return 'inactive';
}

function statusFromNodeExecution(execution: NodeExecution): ActorStatus {
  if (execution.status === 'cancelled') return 'archived';
  if (execution.status === 'in_progress' || execution.status === 'waiting_rebind') return 'active';
  return 'inactive';
}

function mergeActorRefs(left: ActorRef, right: ActorRef): ActorRef {
  return {
    ...left,
    handle: left.handle ?? right.handle,
    roles: uniqueStrings([...(left.roles ?? []), ...(right.roles ?? [])]).sort(),
    status: strongerStatus(left.status, right.status),
  };
}

function strongerStatus(left: ActorStatus, right: ActorStatus): ActorStatus {
  const rank: Record<ActorStatus, number> = {
    active: 3,
    inactive: 2,
    archived: 2,
    deleted: 0,
  };
  return rank[right] > rank[left] ? right : left;
}

function compareActors(left: ActorRef, right: ActorRef): number {
  return left.kind.localeCompare(right.kind) || left.actorId.localeCompare(right.actorId);
}
