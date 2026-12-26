import type { Session } from '@hyperneo/shared';
import superpipe, { type PipelineAPI } from 'superpipe';

export type CloneChoice = 'cascade' | 'flatten';
export type CloneParentAction = 'archive' | 'delete';

export interface CloneSummary {
  id: string;
  title: string;
}

export interface ClonesRejection {
  accepted: false;
  reason: 'has_clones';
  clones: CloneSummary[];
}

export type BeforeCloneDetach = (parentId: string, child: Session) => Promise<void>;

export interface CloneCascadeDependencies {
  readonly listChildren: (parentId: string) => Session[];
  readonly detach: (sessionId: string) => Promise<void>;
  readonly beforeDetach?: BeforeCloneDetach;
  readonly archiveChild: (sessionId: string) => Promise<void>;
  readonly deleteChild: (sessionId: string) => Promise<void>;
}

export function isCloneChoice(value: unknown): value is CloneChoice {
  return value === 'cascade' || value === 'flatten';
}

export function admitCloneChoice(
  children: Session[],
  choice: CloneChoice | undefined
): { value: CloneChoice | 'none' } | { reason: ClonesRejection } {
  if (children.length === 0) return { value: 'none' };
  if (choice) return { value: choice };
  return {
    reason: {
      accepted: false,
      reason: 'has_clones',
      clones: children.map((child) => ({ id: child.id, title: child.title })),
    },
  };
}

export async function applyCloneChoice(
  choice: CloneChoice | 'none',
  parentId: string,
  action: CloneParentAction,
  children: Session[],
  deps: CloneCascadeDependencies
): Promise<boolean> {
  if (choice === 'none') return true;
  if (choice === 'cascade') {
    for (const child of children) {
      await applyCloneChoice('cascade', child.id, action, deps.listChildren(child.id), deps);
      await (action === 'delete' ? deps.deleteChild(child.id) : deps.archiveChild(child.id));
    }
    return true;
  }
  for (const child of children) {
    await deps.beforeDetach?.(parentId, child);
    await deps.detach(child.id);
  }
  return true;
}

export type ResolveClones = (
  parentId: string,
  choice: CloneChoice | undefined,
  action: CloneParentAction
) => Promise<ClonesRejection | null>;

export function createResolveClones(deps: CloneCascadeDependencies): ResolveClones {
  const run = (superpipe({ deps })('resolve-session-clones') as PipelineAPI)
    .input(['parentId', 'choice', 'action'])
    .pipe((parentId: string) => deps.listChildren(parentId), 'parentId', 'children')
    .pipe(admitCloneChoice, ['children', 'choice'], 'result:outcome')
    .pipe(applyCloneChoice, ['outcome', 'parentId', 'action', 'children', 'deps'], 'applied')
    .endAsync(['outcome', 'applied']) as (
    parentId: string,
    choice: CloneChoice | undefined,
    action: CloneParentAction
  ) => Promise<[unknown, unknown]>;
  return async (parentId, choice, action) => {
    const [outcome] = await run(parentId, choice, action);
    return typeof outcome === 'object' && outcome !== null && 'accepted' in outcome
      ? (outcome as ClonesRejection)
      : null;
  };
}
