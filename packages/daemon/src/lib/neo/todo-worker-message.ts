import { NEO_NON_CODING_FILES } from '@hyperneo/prompts';
import type { NeoTodo } from '@hyperneo/shared/types/neo-ask';
import type { NeoWork } from '@hyperneo/shared/types/neo-context';
import type { NeoWorkGoal } from '@hyperneo/shared/types/neo-snapshot';
import superpipe, { type PipelineAPI } from 'superpipe';
import type { NeoMemory } from '../../storage/repositories/neo-memory-repository.ts';
import type { NeoTodoSessionRepository } from '../../storage/repositories/neo-todo-session-repository.ts';
import type { WorkRef } from '../drivers/types.ts';
import { todoDispatchMarker } from '../drivers/worker-provenance.ts';
import { Logger } from '../logger.ts';
import type { OperationOutcome } from '../operations/invoke.ts';
import type { OperationCaller } from '../operations/registry.ts';
import { todoEvidenceFile } from '../work-locations.ts';
import {
  driverWorkCaller,
  type NeoDriverTarget,
  readDriverFolder,
  withWorkGoal,
} from './driver-work.ts';
import type { NeoPack } from './pack-contract.ts';

const log = new Logger('neo-todo-worker-message');

export interface NeoWorkerMessageDeps {
  packs(): readonly NeoPack[];
  enabledPacks?(): readonly NeoPack[];
  memories?: (query: string) => Promise<readonly NeoMemory[]>;
  workerTemplate?: (ref: WorkRef) => string | undefined;
  sessions: Pick<NeoTodoSessionRepository, 'readCard'>;
  invoke(
    caller: OperationCaller,
    name: string,
    input: Record<string, unknown>
  ): Promise<OperationOutcome>;
}

export interface NeoWorkerMessageInput {
  todo: NeoTodo;
  work: Pick<NeoWork, 'title' | 'instruction' | 'originSessionId'>;
  target: Extract<NeoDriverTarget, { verb: 'start' | 'send' }>;
  replaced?: WorkRef;
}

export interface NeoWorkerMessageSections {
  marker: string;
  body: string;
  workerTemplate: string | undefined;
  templateBrief: string | undefined;
}

export interface NeoWorkerMessage {
  message: string;
  utf8: number;
  utf16: number;
  workerTemplate: string | undefined;
  templateBrief: string | undefined;
}

const workerMemoryBlock = (memories: readonly NeoMemory[]) =>
  memories.length
    ? [
        "Neo's saved memories that may apply to this task:",
        ...memories.map(({ key, content }) => `- ${key}: ${content.slice(0, 500)}`),
      ].join('\n')
    : undefined;

function formatWorkerGoal(
  deps: NeoWorkerMessageDeps,
  instruction: string,
  goal: NeoWorkGoal | null,
  todo: NeoTodo & { target: NeoWorkerMessageInput['target'] }
): string {
  const pack = todo.check?.pack
    ? deps.packs().find((candidate) => candidate.id === todo.check?.pack && candidate.workGoal)
    : undefined;
  return pack?.workGoal ? pack.workGoal(instruction, goal, todo) : withWorkGoal(instruction, goal);
}

function workerBrief(
  deps: NeoWorkerMessageDeps,
  enabledPacks: () => readonly NeoPack[],
  todo: NeoTodo & { target: NeoWorkerMessageInput['target'] },
  instruction: string,
  harness: string,
  existing: boolean,
  memoryBlock: string | undefined,
  template?: string
): string {
  if (
    todo.check?.pack === 'core' &&
    todo.check.kind === 'evidence' &&
    todo.check.params.path === todoEvidenceFile(todo.id)
  ) {
    instruction += `\n\nThis legacy check requires ${todoEvidenceFile(todo.id)}. Satisfy it privately; if it is outside your sandbox, report blocked until authorized access is available.`;
  }
  instruction += `\n\nWhen available on hyperneo-operations, use report {kind, text} for milestones (done, blocked, question or failed). It uses your assigned todo and sending Neo automatically. Use operations_list to find operations, operations_describe {name} for their schemas, and invoke {name, input} to run them.\n\nEven when told to stay quiet, report questions or blockers requiring a human decision with kind question or blocked and question: {title: short question, options: 2–6 short options, language: en or zh-Hans} in the human's configured language. For coordination questions, omit the question field. If report is unavailable or cannot find your assignment, use message.send with to: the sending Neo and include todoId: "${todo.id}" inside the question field when present. Do not keep working while waiting for a human decision.`;
  instruction = [
    ...enabledPacks().map((pack) =>
      template && pack.workerTemplate?.(todo) === template ? null : pack.workerContext?.(todo)
    ),
    memoryBlock,
    instruction,
  ]
    .filter(Boolean)
    .join('\n\n');
  const pack = deps.packs().find((candidate) => candidate.id === todo.check?.pack);
  const recorded = existing ? deps.sessions.readCard(todo.id) : null;
  if (!existing) return instruction;
  return (
    pack?.workerBrief?.(
      instruction,
      {
        model: recorded?.model ?? null,
        effort: recorded?.effort ?? null,
        harness,
      },
      todo
    ) ?? instruction
  );
}

export function localNeoWorkerTemplate(
  packs: readonly NeoPack[],
  todo: NeoTodo,
  adapter: string,
  daemon?: string
): string | undefined {
  if (adapter !== 'hyperneo' || daemon) return undefined;
  const templates = new Set(
    packs.flatMap((pack) => {
      const key = pack.workerTemplate?.(todo);
      return key ? [key] : [];
    })
  );
  return templates.size === 1 ? templates.values().next().value : undefined;
}

async function readNeoWorkerMessage(
  deps: NeoWorkerMessageDeps,
  { todo, work, target, replaced }: NeoWorkerMessageInput
): Promise<NeoWorkerMessageSections> {
  const enabledPacks = () => deps.enabledPacks?.() ?? deps.packs();
  const workerTemplate =
    target.verb === 'start'
      ? localNeoWorkerTemplate(enabledPacks(), todo, target.adapter, target.place?.daemon)
      : deps.workerTemplate?.(target.ref);
  const templateBrief = workerTemplate
    ? enabledPacks()
        .find((pack) => pack.workerTemplate?.(todo) === workerTemplate)
        ?.workerTemplateBrief?.(todo)
    : undefined;
  let memoryBlock: string | undefined;
  if (target.verb === 'start' && templateBrief === undefined && deps.memories) {
    try {
      memoryBlock = workerMemoryBlock(
        await deps.memories(`${todo.title}\n${todo.instruction ?? ''}`)
      );
    } catch (error) {
      log.warn('Worker brief memory lookup failed', { todoId: todo.id }, error);
    }
  }
  let instruction =
    templateBrief === undefined
      ? workerBrief(
          deps,
          enabledPacks,
          { ...todo, target },
          [work.instruction, todo.report && `Latest worker report:\n${todo.report}`]
            .filter(Boolean)
            .join('\n\n'),
          target.verb === 'start' ? target.adapter : target.ref.adapter,
          target.verb === 'send',
          memoryBlock,
          workerTemplate
        )
      : [
          ...(workerTemplate
            ? enabledPacks().map((pack) => pack.workerTemplateContext?.(workerTemplate))
            : []),
          templateBrief,
        ]
          .filter(Boolean)
          .join('\n\n');
  const prepare = deps.packs().find((pack) => pack.id === todo.check?.pack);
  if (target.verb === 'start' && templateBrief === undefined && prepare?.workerStartBrief) {
    const oldStatus =
      replaced && !replaced.daemon
        ? await deps
            .invoke(driverWorkCaller({ originSessionId: work.originSessionId }), 'work.status', {
              ref: replaced,
            })
            .catch(() => null)
        : null;
    const folder = oldStatus ? readDriverFolder(oldStatus) : undefined;
    instruction = await prepare.workerStartBrief(
      instruction,
      replaced
        ? {
            ...target.preparationParameters,
            replacedWorker: { ...replaced, ...(folder ? { folder } : {}) },
          }
        : target.preparationParameters
    );
  }
  const fileNote = workerTemplate === undefined ? NEO_NON_CODING_FILES : '';
  return {
    marker: todoDispatchMarker(todo.id, todo.startedAt!),
    body:
      templateBrief === undefined
        ? [
            formatWorkerGoal(
              deps,
              instruction,
              {
                workId: todo.id,
                goal: null,
                doneWhen: todo.doneWhen,
                checkKind: todo.check?.kind ?? null,
              },
              { ...todo, target }
            ),
            fileNote,
          ]
            .filter(Boolean)
            .join('\n\n')
        : instruction,
    workerTemplate,
    templateBrief,
  };
}

export function joinNeoWorkerMessage(sections: NeoWorkerMessageSections): NeoWorkerMessage {
  const message = [sections.marker, sections.body].filter(Boolean).join('\n');
  return {
    message,
    utf8: Buffer.byteLength(message),
    utf16: message.length,
    workerTemplate: sections.workerTemplate,
    templateBrief: sections.templateBrief,
  };
}

export function createNeoTodoWorkerMessage(deps: NeoWorkerMessageDeps) {
  return (superpipe({})('neo.todo.worker-message') as PipelineAPI)
    .input(['todo', 'work', 'target', 'replaced'])
    .pipe(
      (
        todo: NeoWorkerMessageInput['todo'],
        work: NeoWorkerMessageInput['work'],
        target: NeoWorkerMessageInput['target'],
        replaced?: WorkRef
      ) => readNeoWorkerMessage(deps, { todo, work, target, replaced }),
      ['todo', 'work', 'target', 'replaced'],
      'sections'
    )
    .pipe(joinNeoWorkerMessage, 'sections', 'built')
    .endAsync('built') as (
    todo: NeoWorkerMessageInput['todo'],
    work: NeoWorkerMessageInput['work'],
    target: NeoWorkerMessageInput['target'],
    replaced?: WorkRef
  ) => Promise<NeoWorkerMessage>;
}
