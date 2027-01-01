import { useEffect, useMemo, useRef, useState } from 'preact/hooks';
import { useSignal } from '@preact/signals';
import { generateUUID, type MessageHub } from '@hyperneo/shared';
import type { NeoResult, NeoSnapshot, NeoWorkingEvent } from '@hyperneo/shared/types/neo-snapshot';
import type { CardAnswer } from './NeoAskTodos.tsx';
import type { NeoQuestionAnswer, NeoTodo } from '@hyperneo/shared/types/neo-ask';
import type { MatterEntry } from './matter-client.ts';
import { connectionManager } from '../lib/connection-manager.ts';
import { t } from '../lib/i18n/index.ts';
import { toast } from '../lib/toast.ts';
import { invokeOperation } from '../lib/operations.ts';
import type { OperationName } from '@hyperneo/shared/types/operation-names';
import { type NeoTodoControl, neoTodoControlCall } from './todo-controls.ts';
import { SessionStore } from '../lib/session-store.ts';
import { createNeoIntakeClient, type NeoPendingAsk } from './neo-intake.ts';
import { keepNeoVoiceSends, neoVoiceSends } from './neo-voice-sends.ts';
import { readNeoConversationAsks } from './conversation-ask-client.ts';
import { readNeoPublications } from './publication-client.ts';
import { useNeoTimeline } from './useNeoTimeline.ts';
import { projectNeoPublicConversation } from './public-conversation.ts';
import { projectNeoPublicHolderConversation } from './public-holder-conversation.ts';

export function useNeo() {
  const store = useMemo(() => new SessionStore({ transcript: false }), []);
  const [pendingAsks, setPendingAsks] = useState<readonly NeoPendingAsk[]>([]);
  const intake = useMemo(
    () => createNeoIntakeClient(() => connectionManager.getHub(), setPendingAsks),
    []
  );
  const [received, setSnapshot] = useState<NeoSnapshot | null>(null);
  const [live, setLive] = useState<NeoWorkingEvent | null>(null);
  const snapshot = useMemo(
    () =>
      received && live
        ? { ...received, working: live.working, providerNotice: live.providerNotice }
        : received,
    [received, live]
  );
  const timeline = useNeoTimeline(snapshot?.sessionId ?? null);
  const { asks, publications, answeredCards } = timeline;
  useEffect(() => {
    const delivered = new Set(asks.items.map((ask) => ask.requestId));
    intake.settle(delivered);
    keepNeoVoiceSends((ask) => ask.state !== 'accepted' || !delivered.has(ask.requestId));
  }, [asks.items, intake]);
  useEffect(() => keepNeoVoiceSends((ask) => ask.state !== 'accepted'), []);
  const selectedSession = useSignal<string | null>(null);
  const sessionId = selectedSession.value;
  const [error, setError] = useState('');
  const busyWork = useSignal<string | null>(null);
  const acceptedAnswers = useSignal(new Map<string, NeoQuestionAnswer>());
  const [attempt, setAttempt] = useState(0);
  const generation = useRef(0);
  const refreshGeneration = useRef(0);
  const alive = useRef(true);

  async function refresh() {
    const ticket = ++refreshGeneration.current;
    const current = () => alive.current && ticket === refreshGeneration.current;
    let hub: MessageHub | undefined;
    try {
      hub = await connectionManager.getHub();
      if (!current() || !hub.isConnected()) return;
      const result = await invokeOperation<NeoResult<NeoSnapshot>>(hub, 'neo.snapshot', {
        answers: false,
      });
      if (!current()) return;
      if (!result.ok) throw new Error(result.reason);
      setSnapshot(result);
    } catch (cause) {
      if (current() && hub?.isConnected() !== false) throw cause;
    }
  }

  async function open() {
    const ticket = ++generation.current;
    const current = () => alive.current && ticket === generation.current;
    let hub: MessageHub | undefined;
    try {
      hub = await connectionManager.getHub();
      if (!current() || !hub.isConnected()) return;
      const opened = ++refreshGeneration.current;
      selectedSession.value = null;
      setError('');
      const result = await invokeOperation<NeoResult<NeoSnapshot>>(hub, 'neo.open', {
        answers: false,
      });
      if (!result.ok) throw new Error(result.reason);
      if (!current()) return;
      if (opened === refreshGeneration.current) setSnapshot(result);
      await store.select(result.sessionId);
      if (current()) selectedSession.value = result.sessionId;
    } catch (cause) {
      if (current() && hub?.isConnected() !== false)
        setError(cause instanceof Error ? cause.message : 'Could not open Neo.');
    }
  }

  useEffect(() => {
    alive.current = true;
    let disposed = false;
    let unsubscribe = () => {};
    let reconnect = () => {};
    void connectionManager
      .getHub()
      .then((hub) => {
        if (disposed) return;
        let reads = 0;
        let reading = 0;
        let stale = false;
        const read = () => {
          const id = ++reads;
          reading = id;
          stale = false;
          void refresh()
            .catch((cause) => {
              if (!disposed)
                setError(cause instanceof Error ? cause.message : 'Could not refresh Neo.');
            })
            .finally(() => {
              if (reading !== id) return;
              reading = 0;
              if (stale && !disposed) read();
            });
        };
        const update = () => {
          if (reading) stale = true;
          else read();
        };
        const offChanged = hub.onEvent('neo.changed', update);
        const offNotices = hub.onEvent('neo.session.notices', update);
        const offWorking = hub.onEvent<NeoWorkingEvent>('neo.working', (event) => {
          if (event?.working) setLive(event);
        });
        unsubscribe = () => {
          offChanged();
          offNotices();
          offWorking();
        };
        reconnect = hub.onConnection((state) => {
          if (state !== 'connected') return;
          setLive(null);
          if (selectedSession.peek()) read();
          else void open();
        });
        void open();
      })
      .catch((cause) => {
        if (!disposed)
          setError(cause instanceof Error ? cause.message : 'Cannot connect to HyperNeo.');
      });
    return () => {
      disposed = true;
      unsubscribe();
      reconnect();
    };
  }, [attempt]);

  useEffect(
    () => () => {
      alive.current = false;
      generation.current++;
      void store.destroy();
    },
    [store]
  );

  async function settleAsk(askId: string, status: 'done' | 'dropped') {
    if (busyWork.peek()) return;
    busyWork.value = askId;
    setError('');
    try {
      const hub = await connectionManager.getHub();
      const result = await invokeOperation<NeoResult<{ ok: true }>>(hub, 'neo.matter.settle', {
        matterId: askId,
        status,
        outcome: status === 'done' ? 'Closed by the user.' : 'Dropped by the user.',
      });
      if (!result.ok) {
        if (!result.reason.startsWith('todos_unfinished:')) throw new Error(result.reason);
        const read = await invokeOperation<NeoResult<{ ok: true; entry: MatterEntry }>>(
          hub,
          'neo.matter.read',
          { matterId: askId }
        ).catch(() => null);
        const titles = read?.ok
          ? read.entry.todos
              .filter(({ state, reason }) => state !== 'done' && !(state === 'removed' && reason))
              .map(({ title }) => title)
              .join(t('list.separator'))
          : '';
        throw new Error(
          titles ? t('ask.unfinishedSteps', { titles }) : t('ask.unfinishedSteps.noTitles')
        );
      }
      await refresh();
    } finally {
      if (alive.current) busyWork.value = null;
    }
  }

  async function controlTodo(todo: Pick<NeoTodo, 'id' | 'startedAt'>, control: NeoTodoControl) {
    setError('');
    const hub = await connectionManager.getHub();
    const call = neoTodoControlCall(todo, control);
    const result = await invokeOperation<NeoResult<{ ok: true }>>(hub, call.name, call.input);
    if (!result.ok) throw new Error(result.reason);
    await refresh();
  }

  async function setDesktopControl(todoId: string, on: boolean) {
    setError('');
    try {
      const hub = await connectionManager.getHub();
      const result = await invokeOperation<{ accepted: boolean; reason?: string }>(
        hub,
        'desktop.control.set',
        { todoId, on }
      );
      if (!result.accepted) throw new Error(result.reason);
      await refresh();
      return true;
    } catch (cause) {
      if (alive.current) setError(cause instanceof Error ? cause.message : String(cause));
      return false;
    }
  }

  async function muteSession(key: string, muted: boolean) {
    setError('');
    try {
      const hub = await connectionManager.getHub();
      const result = await invokeOperation<NeoResult<{ ok: true }>>(hub, 'neo.session.mute', {
        key,
        muted,
      });
      if (!result.ok) throw new Error(result.reason);
      await refresh();
    } catch (cause) {
      if (alive.current)
        setError(cause instanceof Error ? cause.message : 'That session could not be muted.');
    }
  }

  async function answerQuestion(questionId: string, answer: CardAnswer) {
    await questionCall(
      questionId,
      'neo.question.answer',
      typeof answer === 'object' && !Array.isArray(answer)
        ? { questionId, ...answer }
        : { questionId, answer },
      'That answer could not be sent.'
    );
  }

  async function holdQuestion(questionId: string, held: boolean) {
    await questionCall(
      questionId,
      'neo.question.hold',
      { questionId, held, requestId: generateUUID() },
      'That card could not be held.'
    );
  }

  async function discardQuestion(questionId: string) {
    await questionCall(
      questionId,
      'neo.question.discard',
      { questionId, reason: 'Discard requested from the card' },
      t('todo.controlFailed')
    );
  }

  async function questionCall(
    questionId: string,
    operation: OperationName,
    input: object,
    failure: string
  ) {
    if (busyWork.peek() || acceptedAnswers.peek().has(questionId)) return;
    busyWork.value = questionId;
    setError('');
    try {
      const hub = await connectionManager.getHub();
      const result = await invokeOperation<
        NeoResult<{ ok: true; question: { answer: NeoQuestionAnswer | null } }>
      >(hub, operation, input);
      if (!result.ok) {
        if (alive.current) toast.info(t('todo.controlFailed'));
        return;
      }
      if (operation === 'neo.question.answer') {
        const answer = result.question.answer;
        if (answer !== null)
          acceptedAnswers.value = new Map(acceptedAnswers.peek()).set(questionId, answer);
        void refresh().catch((cause) => {
          if (alive.current)
            setError(cause instanceof Error ? cause.message : 'Could not refresh Neo.');
        });
      } else await refresh();
    } catch (cause) {
      if (alive.current) setError(cause instanceof Error ? cause.message : failure);
    } finally {
      if (alive.current) busyWork.value = null;
    }
  }

  const publicConversation = projectNeoPublicConversation(
    snapshot?.sessionId ?? null,
    asks,
    publications,
    timeline.rows,
    snapshot?.sessionNoticeGroups,
    snapshot?.wakes,
    snapshot?.todoAsks,
    snapshot?.standaloneQuestions
  );
  return {
    publicConversation,
    viewPublicConversation: projectNeoPublicHolderConversation(
      publicConversation,
      snapshot,
      sessionId
    ),
    timeline,
    answeredCards,
    publications,
    asks,
    readPublications: readNeoPublications,
    readAsks: readNeoConversationAsks,
    store,
    snapshot,
    sessionId,
    error,
    setError,
    busyWork: busyWork.value,
    acceptedAnswers: acceptedAnswers.value,
    open,
    refresh,
    settleAsk,
    controlTodo,
    setDesktopControl,
    muteSession,
    answerQuestion,
    holdQuestion,
    discardQuestion,
    send: intake.send,
    pendingAsks: [...pendingAsks, ...neoVoiceSends.value]
      .filter((ask) => ask.sessionId === sessionId)
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt)),
    retrySend: intake.retry,
    discardSend: intake.discard,
    sendRequestId: intake.requestIdFor,
    retry: () => setAttempt((value) => value + 1),
  };
}
