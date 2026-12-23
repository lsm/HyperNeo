import { describe, expect, test } from 'vitest';
import { planNeoProposalYes } from '../../../../src/lib/neo/proposal.ts';

const draft = {
  questionId: 'proposal-1',
  sessionId: 'neo-1',
  projectId: 'project-1',
  title: 'Review the release',
  topic: 'Release',
  request: 'Review the release changes',
  sourcePlan: null,
};

const facts = {
  projectExists: true,
  matterKey: 'release',
  openMatters: [],
  pendingProposals: [],
};

const match = { id: 'other', title: draft.title, key: facts.matterKey };

describe('planNeoProposalYes', () => {
  test.each([
    ['missing project', { projectExists: false }, 'unknown_project'],
    ['open matter with the title', { openMatters: [{ ...match, key: null }] }, 'ask_open'],
    [
      'pending proposal with the title',
      { pendingProposals: [{ ...match, key: null }] },
      'ask_open',
    ],
    ['open matter with the key', { openMatters: [{ ...match, title: 'Other title' }] }, 'ask_open'],
    [
      'pending proposal with the key',
      { pendingProposals: [{ ...match, title: 'Other title' }] },
      'ask_open',
    ],
  ] as const)('refuses a yes with %s', (_, stale, reason) => {
    expect(planNeoProposalYes({ ...facts, ...stale }, draft)).toEqual({
      reason: expect.stringMatching(new RegExp(`^proposal_stale: ${reason}:`)),
    });
  });

  test('a clean yes opens work from its saved draft, excluding only itself', () => {
    expect(
      planNeoProposalYes(
        {
          ...facts,
          pendingProposals: [{ ...match, id: draft.questionId }],
        },
        draft
      )
    ).toEqual({
      value: {
        sessionId: draft.sessionId,
        projectId: draft.projectId,
        title: draft.title,
        topic: draft.topic,
        request: draft.request,
        sourcePlan: null,
        originMessageId: null,
      },
    });
  });

  test('absent project and key do not conflict with another unscoped title', () => {
    expect(
      planNeoProposalYes(
        {
          ...facts,
          projectExists: false,
          matterKey: null,
          openMatters: [{ ...match, title: 'Other title', key: null }],
        },
        { ...draft, projectId: null }
      )
    ).toHaveProperty('value');
  });
});
