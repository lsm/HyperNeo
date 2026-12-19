import { neoToolDescription } from '@hyperneo/prompts';
import superpipe, { type PipelineAPI } from 'superpipe';
import { z } from 'zod';
import { isLocalUser } from '../../../../operations/caller.ts';
import { defineOperation, type OperationCaller } from '../../../../operations/registry.ts';
import { neoFolderPath } from '../../../folder.ts';
import { neoRootFolderRead } from '../../../../../storage/repositories/neo-root-folder-worker.ts';
import type { NeoService } from '../../../service.ts';
import { NeoHomeRepository } from './repository.ts';
import { gatewayFor } from '../../../../../storage/db-gateway/db-gateway.ts';
import { homeGithubProposalRead, readHomeGithubProposal } from './github-proposal.ts';
import { openDaemonCard } from '../../../daemon-card-write.ts';
import { humanPickedApply } from '../../../human-card.ts';
import { homeRepositoryCard, homeRepositoryText } from './github-card.ts';
import { codingSystemCards } from '../system-cards.ts';

const Input = z.union([
  z.object({ askId: z.string().min(1) }).strict(),
  z.object({ questionId: z.string().min(1) }).strict(),
]);
const Result = z.union([
  z.object({ ok: z.literal(false), reason: z.string() }),
  z.object({
    ok: z.literal(true),
    status: z.enum(['local', 'proposed', 'created']),
    questionId: z.string().nullable(),
    repository: z.string().nullable(),
  }),
]);
const fail = (reason: string) => ({ reason: { ok: false as const, reason } });

export function createNeoHomeGithubOperation(
  service: Pick<NeoService, 'db' | 'repo' | 'todos' | 'defaultSessionId'>,
  injectedHome?: NeoHomeRepository | (() => Promise<NeoHomeRepository>)
) {
  const db = service.db.getDatabase();
  const resolveHome = async () =>
    typeof injectedHome === 'function'
      ? injectedHome()
      : (injectedHome ??
        new NeoHomeRepository(
          (await gatewayFor(db).run(neoRootFolderRead, null)) ?? neoFolderPath(),
          service.repo,
          service.todos
        ));
  const prior = () => gatewayFor(db).run(homeGithubProposalRead, null);
  const receipt = (row: NonNullable<ReturnType<typeof readHomeGithubProposal>>) =>
    row.state === 'creating'
      ? {
          ok: false as const,
          reason:
            'creation_unconfirmed: reconcile the prior attempt with the human; never replay creation.',
        }
      : {
          ok: true as const,
          status: row.state,
          questionId: row.question_id,
          repository: row.repository,
        };
  const boundQuestion = async (row: ReturnType<typeof readHomeGithubProposal>) => {
    if (!row?.question_id || !row.repository) return null;
    const bound = await service.todos.read('questionWithMatterOwner', row.question_id);
    return bound?.sessionId &&
      bound.sessionId === service.defaultSessionId() &&
      bound.question.text === row.question_text &&
      bound.question.text === homeRepositoryText(row.repository)
      ? bound.question
      : null;
  };
  const reopenProposal = (
    row: ReturnType<typeof readHomeGithubProposal>,
    card: Awaited<ReturnType<typeof boundQuestion>>
  ) => {
    if (row?.state === 'proposed' && card?.answeredBy === 'chat' && humanPickedApply(card))
      service.todos.reopenChatApproval(card, card.options!, Date.now());
  };
  const run = (superpipe({})('neo.home.github') as PipelineAPI)
    .input(['input', 'caller'])
    .pipe(
      (caller: OperationCaller) =>
        isLocalUser(caller) ||
        (caller.source === 'mcp' &&
          !!caller.sessionId &&
          caller.sessionId === service.defaultSessionId())
          ? { value: caller }
          : fail(
              'root_neo_required: only root Neo or the local human can configure the home remote.'
            ),
      'caller',
      'result:outcome'
    )
    .pipe(
      async (input: z.infer<typeof Input>) => {
        if ('questionId' in input) {
          const row = await prior();
          const q = row?.question_id === input.questionId ? await boundQuestion(row) : null;
          if (q) reopenProposal(row, q);
          return row?.question_id === input.questionId &&
            q &&
            q.state === 'answered' &&
            q.answeredBy === 'button' &&
            humanPickedApply(q) &&
            q.answeredAt !== null
            ? { value: input }
            : fail(
                'confirmation_required: use the bound root-Neo question where the human picked Create private repo.'
              );
        }
        const ask = await service.todos.read('getMatter', input.askId);
        return ask?.status === 'open' &&
          !!service.defaultSessionId() &&
          ask.sessionId === service.defaultSessionId()
          ? { value: input }
          : fail(
              'open_root_ask_required: propose the remote on an open ask belonging to root Neo.'
            );
      },
      'input',
      'result:outcome'
    )
    .pipe(
      async (input: z.infer<typeof Input>) => {
        const home = await resolveHome();
        const row = await prior();
        if ('askId' in input) {
          if (row) {
            if (row.state === 'proposed') reopenProposal(row, await boundQuestion(row));
            return receipt(row);
          }
          const initialized = await home.init();
          if (!initialized.ok) return initialized;
          const available = await home.github(['auth', 'status']).catch(() => null);
          const owner =
            available?.code === 0
              ? await home.github(['api', 'user', '--jq', '.login']).catch(() => null)
              : null;
          return db.transaction(() => {
            const existing = readHomeGithubProposal(db);
            if (existing) return receipt(existing);
            if (!owner || owner.code || !/^[a-z\d](?:[a-z\d-]{0,37}[a-z\d])?$/i.test(owner.text)) {
              db.prepare("INSERT INTO neo_home_github (id,state) VALUES (1,'local')").run();
            } else {
              const repository = `${owner.text}/neo-home`;
              const questionId = crypto.randomUUID();
              const card = homeRepositoryCard(repository);
              openDaemonCard(service.todos, questionId, input.askId, card, Date.now(), [
                { systemCards: codingSystemCards },
              ]);
              db.prepare(
                "INSERT INTO neo_home_github (id,question_id,repository,question_text,state) VALUES (?,?,?,?,'proposed')"
              ).run(1, questionId, repository, card.text);
            }
            return receipt(readHomeGithubProposal(db)!);
          }, 'immediate')();
        }
        if (row!.state === 'created') return receipt(row!);
        const created = await home.createGithub(
          row!.repository!,
          () =>
            db
              .prepare(
                "UPDATE neo_home_github SET state='creating' WHERE id=1 AND state='proposed'"
              )
              .run().changes === 1
        );
        if (!created.ok) return created;
        db.prepare("UPDATE neo_home_github SET state='created' WHERE id=1").run();
        return receipt({ ...row!, state: 'created' });
      },
      'outcome',
      'outcome'
    )
    .endAsync('outcome');
  return defineOperation({
    name: 'neo.home.github',
    description: neoToolDescription('neo.home.github'),
    inputSchema: Input,
    resultSchema: Result,
    policy: { safetyClass: 'mutate', roles: ['neo'] },
    execute: run,
  });
}
