import { readNeoWorking } from '../../lib/neo/working.ts';
import { defineDbOp } from '../db-gateway/db-op.ts';
import type { Database } from '../sqlite-compat.ts';
import { neoProjectFolders } from '../../lib/neo/project-mirror.ts';
import { NeoConversationWakeRepository } from './neo-conversation-wake-repository.ts';
import { NeoMatterRepository } from './neo-matter-repository.ts';
import { NeoRepository } from './neo-repository.ts';

type Store = Pick<
  NeoMatterRepository,
  'getQuestion' | 'listCheckable' | 'todoCards' | 'unappliedArchiveCards' | 'questionAnswers'
>;

export const readAnswerDelivery = (store: Store, questionId?: string) => ({
  cards: questionId
    ? [store.getQuestion(questionId)]
    : [
        ...store.listCheckable().flatMap((todo) => store.todoCards(todo)),
        ...store.unappliedArchiveCards(),
      ],
  pending: store.questionAnswers
    .pending(questionId)
    .map((route) => ({ route, card: store.getQuestion(route.questionId) })),
});

export type AnswerDeliveryReads = ReturnType<typeof readAnswerDelivery>;

export const neoAnswerDeliveryReads = defineDbOp({
  name: 'neo.answerDeliveryReads',
  mode: 'read',
  run: (db: Database, { questionId }: { questionId?: string }) =>
    readAnswerDelivery(new NeoMatterRepository(db), questionId),
});

export const neoProjectAliasReads = defineDbOp({
  name: 'neo.projectAliasReads',
  mode: 'read',
  run: (
    db: Database,
    { requested, detailed, pageOnly }: { requested?: string; detailed: boolean; pageOnly: boolean }
  ) => {
    const repo = new NeoRepository(db);
    const scope = requested ? (repo.projectMerges.resolve(requested) ?? requested) : undefined;
    if (pageOnly) return { scope, projects: [], projectRedirects: [], scopedRepos: null };
    const all = repo.listProjects();
    const repositories = repo.repositories();
    const projects = all
      .filter((item) => !scope || item.id === scope)
      .map((item) => {
        const aliases = repo.workspaceAliases(item.id, all);
        const folders = neoProjectFolders(aliases);
        const repository = repositories.get(item.id);
        return {
          ...item,
          ...(item.epicUrl ? { workspaceAliases: aliases } : {}),
          ...(repository ? { repository } : {}),
          ...(folders.length ? { folders } : {}),
          context: detailed ? item.context : '',
        };
      });
    return {
      scope,
      projects,
      projectRedirects: detailed ? repo.projectMerges.redirects() : [],
      scopedRepos: scope ? repo.allRepositories(scope) : null,
    };
  },
});

export const neoProjectIdentityFolders = defineDbOp({
  name: 'neo.projectIdentityFolders',
  mode: 'read',
  background: () => true,
  run: (db: Database, machine: string) => new NeoRepository(db).projectMerges.localFolders(machine),
});

export const neoProjectBindingRead = defineDbOp({
  name: 'neo.projectBindingRead',
  mode: 'read',
  run: (db: Database, sessionId: string | null) => {
    const repo = new NeoRepository(db);
    return sessionId === null ? repo.defaultBinding() : repo.getBindingBySession(sessionId);
  },
});

export const neoProjectCleanupReads = defineDbOp({
  name: 'neo.projectCleanupReads',
  mode: 'read',
  run: (db: Database, _input: null) => new NeoRepository(db).projectCleanupFacts(),
});

export const neoWorkingReads = defineDbOp({
  name: 'neo.workingReads',
  mode: 'read',
  run: (db: Database, { includeFrontActivity }: { includeFrontActivity?: boolean }) =>
    readNeoWorking(db, new NeoRepository(db).readConversationId(), includeFrontActivity),
});

export const neoWakeReads = defineDbOp({
  name: 'neo.wakeReads',
  mode: 'read',
  background: () => true,
  run: (db: Database, { conversationId, limit }: { conversationId: string; limit: number }) =>
    new NeoConversationWakeRepository(db).latest(conversationId, limit),
});
