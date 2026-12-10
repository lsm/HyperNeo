import type { NeoQuestion, NeoStatusCode } from '@hyperneo/shared/types/neo-ask';

export const NEO_CODEX_SETUP = 'codex-setup';

export const CODEX_SETUP_APPROVE = 'Set up Codex';
export const CODEX_SETUP_DECLINE = 'Keep current setup';
export const CODEX_SETUP_TEXT =
  'HyperNeo can share the Codex app server. Setup restarts Codex Desktop and may restart its managed server. Restarting Desktop interrupts any work in its private server. HyperNeo waits for managed turns, but a turn started from Desktop or phone during the cutover may still be interrupted. Set up the shared server?';

export function codexSetupCodes(question: Pick<NeoQuestion, 'options'>): {
  textCodes: NeoStatusCode[];
  optionCodes?: NeoStatusCode[];
} {
  return {
    textCodes: [{ code: 'question.codexSetup', params: {} }],
    ...(question.options?.join('\n') === `${CODEX_SETUP_APPROVE}\n${CODEX_SETUP_DECLINE}`
      ? {
          optionCodes: [
            { code: 'question.codexSetupApprove', params: {} },
            { code: 'question.codexSetupKeep', params: {} },
          ],
        }
      : {}),
  };
}
