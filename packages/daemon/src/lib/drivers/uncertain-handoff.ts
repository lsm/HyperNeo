import { sessionSender } from '../messaging/message-send.ts';
import type { WorkSendUncertainty } from './work-operations.ts';

export function uncertainHandoffMessage(
  report: WorkSendUncertainty,
  defaultNeoSessionId: string | undefined
):
  | {
      ok: true;
      input: {
        to: string;
        kind: 'blocked';
        text: string;
        idempotencyKey: string;
        from: string;
      };
    }
  | { ok: false; error: string } {
  const to = sessionSender(report.from) ?? defaultNeoSessionId;
  if (!to)
    return {
      ok: false,
      error: 'No originating session or default Neo for the uncertainty report.',
    };
  const completion =
    report.lastCompletion === undefined
      ? 'unavailable'
      : new Date(report.lastCompletion).toISOString();
  return {
    ok: true,
    input: {
      to,
      kind: 'blocked',
      text: `Codex Desktop handoff uncertain for ${report.ref.id}. ${report.detail} Last confirmed engine completion: ${completion}. Inspect work.status and the Desktop queue; do not automatically replay or start another writer. Engine completion does not prove this input was consumed.`,
      idempotencyKey: `desktop-send-uncertain:${report.id}`,
      from: `session:codex-desktop:${report.ref.id}`,
    },
  };
}
