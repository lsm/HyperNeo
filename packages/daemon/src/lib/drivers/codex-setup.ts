import type { GlobalSettings } from '@hyperneo/shared/types/settings';
import { Logger } from '../logger.ts';
import {
  CODEX_BRIDGE_PORT,
  loadCodexBridgeToken,
  readCodexBridgeToken,
  removeCodexBridgeToken,
} from './codex-app-server-bridge.ts';
import type { createCodexSetupHost } from './codex-setup-host.ts';
import type { codexSetupQuestion } from './codex-setup-question.ts';

type Settings = NonNullable<GlobalSettings['codexAppServerBridge']>;
type Request = { undo?: boolean; noRemoteControl?: boolean };
const log = new Logger('codex-setup');
const RECOVERY_RETRY_MS = 60_000;

function originalEnvironment(value: string | null, port: number) {
  const legacy = /^ws:\/\/(?:127\.0\.0\.1|localhost):47912(?:\/rpc|\/)?$/;
  const bridge = new RegExp(`^ws://127\\.0\\.0\\.1:${port}/rpc\\?token=[A-Za-z0-9_-]{43}$`);
  return value && (legacy.test(value) || bridge.test(value)) ? null : value;
}

export function createCodexSetup(
  host: ReturnType<typeof createCodexSetupHost>,
  read: () => Settings | undefined,
  write: (settings: Settings) => void
) {
  const shutdown = new AbortController();
  let tail = Promise.resolve();
  let question: ReturnType<typeof codexSetupQuestion> | undefined;
  let pendingCheck = false;
  let checkAgain = false;
  let used = false;
  let recovery: Promise<boolean> | undefined;
  const pendingSetupApproved = (state: Settings) =>
    state.decision !== 'approved' ||
    !state.questionId ||
    question?.answer(state.questionId) === true;
  const url = (port: number, token: Buffer) => `ws://127.0.0.1:${port}/rpc?token=${token}`;
  const enqueue = <T>(run: () => Promise<T>) => {
    const job = tail.then(run);
    tail = job.then(
      () => {},
      () => {}
    );
    return job;
  };

  function recover(): Promise<boolean> {
    const state = read();
    if (
      shutdown.signal.aborted ||
      !state?.enabled ||
      state.unconfirmed ||
      !pendingSetupApproved(state)
    )
      return Promise.resolve(false);
    recovery ??= host.startManaged().then(
      () => {
        recovery = undefined;
        return true;
      },
      (error) => {
        log.warn('Could not bring the Codex app-server back.', error);
        setTimeout(() => {
          recovery = undefined;
        }, RECOVERY_RETRY_MS).unref?.();
        return false;
      }
    );
    return recovery;
  }

  async function apply({ undo, noRemoteControl }: Request, approved = false) {
    const state = read() ?? { enabled: false };
    const signal = shutdown.signal;
    signal.throwIfAborted();
    if (undo) {
      if (state.enabled || state.originalUrl !== undefined) {
        const originalUrl = state.originalUrl ?? null;
        await host.atIdle(async () => {
          write({ ...state, enabled: false, originalUrl, decision: 'declined' });
          await host.setEnvironment(originalUrl);
          await host.close();
          await removeCodexBridgeToken();
        }, signal);
        await host.restartApp(signal);
      }
      write({ enabled: false, decision: 'declined' });
      return {
        ok: true as const,
        message:
          'To disable remote control, run codex app-server daemon disable-remote-control. Undo does not reinstall the old agents. See the macOS launchd documentation to install them manually.',
      };
    }

    const port = state.port ?? CODEX_BRIDGE_PORT;
    const originalUrl =
      state.originalUrl === undefined
        ? originalEnvironment(await host.environment(), port)
        : state.originalUrl;
    const removed = await host.migrate(signal);
    await host.startManaged();
    const token = await loadCodexBridgeToken(!approved);
    await host.startBridge(port, token, () => void recover());
    const configured: Settings = {
      enabled: true,
      port,
      originalUrl,
      remoteControl: noRemoteControl ? 'skipped' : 'enabled',
    };
    write(
      approved
        ? {
            ...configured,
            decision: 'approved',
            questionId: state.questionId,
            unconfirmed: state.unconfirmed,
          }
        : configured
    );
    await host.setEnvironment(url(port, token));
    if (!noRemoteControl && !(await host.remoteEnabled())) await host.enableRemote(signal);
    await host.restartApp(signal);
    if (approved) write(configured);
    return {
      ok: true as const,
      message: 'Codex setup is complete. HyperNeo must run at login to restore the bridge.',
      removed,
    };
  }

  async function configured(state: Settings) {
    const token = state.enabled && (await readCodexBridgeToken());
    return (
      !!token &&
      (await host.environment()) === url(state.port ?? CODEX_BRIDGE_PORT, token) &&
      (state.remoteControl === 'skipped' ? await host.managedRunning() : await host.remoteEnabled())
    );
  }

  function check() {
    const card = question;
    if (!card || shutdown.signal.aborted) return;
    if (pendingCheck) {
      checkAgain = true;
      return;
    }
    pendingCheck = true;
    void enqueue(async () => {
      if (shutdown.signal.aborted) return;
      let state = read() ?? { enabled: false };
      const askAgain = async (next: Settings) => {
        const questionId = crypto.randomUUID();
        write({ ...next, questionId, decision: 'asked' });
        await card.open(questionId);
      };
      if (state.decision === 'declined') {
        if (state.questionId) card.retire(state.questionId, false);
        return;
      }
      if (!state.decision) {
        const ready = () => configured(state).catch(() => false);
        const sharedReady = (await ready()) || ((await recover()) && (await ready()));
        if (sharedReady && !(await host.privateServerRunning())) return;
        if (shutdown.signal.aborted) return;
        return askAgain(state);
      }
      if (!pendingSetupApproved(state)) return askAgain({ ...state, unconfirmed: true });
      if (state.decision === 'asked') {
        const id = state.questionId;
        if (!id) return askAgain(state);
        const accepted = card.answer(id);
        if (accepted === null) return askAgain(state);
        if (accepted === undefined) return;
        if (!accepted) {
          write({ ...state, decision: 'declined', enabled: state.enabled && !state.unconfirmed });
          card.retire(id, false);
          return;
        }
        state = { ...state, decision: 'approved' };
        write(state);
      }
      if (state.decision === 'approved') {
        if (state.questionId) card.retire(state.questionId, true);
        await apply({ noRemoteControl: state.remoteControl === 'skipped' }, true);
      }
    })
      .catch((error) => {
        if (!shutdown.signal.aborted) log.warn('Automatic Codex setup could not complete.', error);
      })
      .finally(() => {
        pendingCheck = false;
        if (checkAgain) {
          checkAgain = false;
          check();
        }
      });
  }

  return {
    bindQuestion(card: ReturnType<typeof codexSetupQuestion>) {
      question = card;
    },
    check,
    firstUse() {
      if (!used || read()?.decision === 'approved') check();
      used = true;
    },
    manual(request: Request) {
      return enqueue(async () => {
        shutdown.signal.throwIfAborted();
        const state = read();
        if (state?.questionId) question?.retire(state.questionId, !request.undo);
        if (state?.decision && !request.undo)
          write({ ...state, decision: undefined, questionId: undefined });
        return apply(request);
      });
    },
    async login() {
      const state = read();
      if (!state?.enabled || state.unconfirmed || !pendingSetupApproved(state)) return;
      const port = state.port ?? CODEX_BRIDGE_PORT;
      const token = await readCodexBridgeToken(true);
      if (!token) return;
      if (state.originalUrl === undefined)
        write({ ...state, originalUrl: originalEnvironment(await host.environment(), port) });
      await host.setEnvironment(url(port, token));
      await host.startBridge(port, token, () => void recover());
      void recover();
    },
    recover,
    async close() {
      shutdown.abort();
      await tail;
      await host.close();
    },
  };
}
