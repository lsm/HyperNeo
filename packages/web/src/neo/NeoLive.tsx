import superpipe, { type PipelineAPI } from 'superpipe';
import { ChatErrorMessage } from '../components/ChatErrorMessage.tsx';
import { Fragment } from 'preact';
import { Logger } from '@hyperneo/shared/logger';
import { NeoSendFlight, type NeoSendFlightRequest } from './NeoSendFlight.tsx';
import { type NeoPublicEntry, resolveNeoCardReply } from './public-conversation.ts';
import {
  neoWorkReferenceEntry,
  resolveNeoWorkReference,
  type NeoWorkFocus,
  type NeoWorkSelector,
} from './neo-work-reference.ts';
import type { NeoAskEntry, NeoQuestionEntry } from '@hyperneo/shared/types/neo-ask';
import {
  type NeoAskHistoryPage,
  type NeoResult,
  neoHumanQueueCounts,
} from '@hyperneo/shared/types/neo-snapshot';
import { workerIdentity } from '@hyperneo/shared/types/worker-identity';
import { NeoWakeRow } from './NeoWakeRow.tsx';
import { GoalPreviewEditor, goalFromMessage, type GoalSuggestion } from './GoalPreviewEditor.tsx';
import { NeoGoals } from './NeoGoals.tsx';
import { NeoWorkEmpty } from './NeoWorkEmpty.tsx';
import { NeoWorkTabs, type NeoWorkTab } from './NeoWorkTabs.tsx';
import { SessionSchedules } from '../components/SessionSchedules.tsx';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'preact/hooks';
import { useSignal } from '@preact/signals';
import { getBannerLevel } from '../components/ConnectionOverlay.tsx';
import { ScrollToBottomButton } from '../components/ScrollToBottomButton.tsx';
import { Button } from '../components/ui/Button.tsx';
import { useInputDraft } from '../hooks/useInputDraft.ts';
import ToastContainer from '../islands/ToastContainer.tsx';
import { blurComposerOnTap } from '../lib/blur-composer-on-tap.ts';
import { hasNativeFolderPicker } from '../lib/runtime-capabilities.ts';
import { connectionManager } from '../lib/connection-manager.ts';
import { connectionState, reconnectAttemptCount } from '../lib/state.ts';
import { toast } from '../lib/toast.ts';
import { readNeoAskImages } from './conversation-ask-client.ts';
import { NeoTopicChips } from './NeoTopicChips.tsx';
import { NeoAskTodos, QuestionBox } from './NeoAskTodos.tsx';
import { NeoHumanQueue, type NeoInboxTab, neoHumanQueueHolds } from './NeoHumanQueue.tsx';
import { NeoWorkSearch, NeoWorkSearchButton, WORK_SEARCH_TRIGGER } from './NeoWorkSearch.tsx';
import { type MatterSearchHit, useNeoWorkSearch } from './useNeoWorkSearch.ts';
import { NeoClosedQuestion, NeoStandaloneSearchHits } from './NeoStandaloneSearchHits.tsx';
import {
  fromMatterEntry,
  fromMatterOwner,
  type MatterDoneTodosPage,
  type MatterEntry,
  type MatterHistoryPage,
} from './matter-client.ts';
import { NeoComposer } from './NeoComposer.tsx';
import { NeoModelHoldLine } from './NeoModelHoldLine.tsx';
import { shownModelHold } from '@hyperneo/shared/types/model-hold';
import { NeoConversation } from './NeoConversation.tsx';
import { NeoDrawer } from './NeoDrawer.tsx';
import {
  handoffNativeSessionLink,
  isNativeSessionLink,
  isRemoteSessionLink,
} from './work-driver.ts';
import { NeoIcon } from './NeoIcon.tsx';
import { publicAskText } from './NeoPublicConversation.tsx';
import { NeoSessionPane } from './NeoSessionPane.tsx';
import {
  type NeoAskGroup,
  neoAskEntriesInOrder,
  neoAskEntryGroup,
  neoOpenCards,
} from './neo-asks.ts';
import { invokeOperation } from '../lib/operations.ts';
import {
  neoSentWords,
  neoSplitSentMessage,
  restoreNeoImages,
  useNeoAttachments,
} from './neo-attachments.ts';
import { createNeoDraftReloadBuffer } from './neo-draft-reload-buffer.ts';
import { useNeoPreviewCandidate } from './useNeoPreviewCandidate.ts';
import { neoFileQuestionText } from './neo-file-question.ts';
import { useNeo } from './useNeo.ts';
import type { WorkerActivity } from './worker-activity.ts';
import { useNeoDraftReloadRecovery } from './useNeoDraftReloadRecovery.ts';
import { publicationConversationId } from './useNeoTimeline.ts';
import { useNeoSheetSwipe } from './useNeoSheetSwipe.ts';
import { useNeoVoiceRecovery } from './useNeoVoiceRecovery.ts';
import '../../../../docs/branding/hyperneo-visual-identity/brand-tokens.css';
import './neo.css';
import type { NeoQuote } from './neo-intake.ts';
import type { NeoPreviewReference } from '@hyperneo/shared/types/neo-preview-context';
import { t } from '../lib/i18n/index.ts';
import { ArtifactPreviewPanel } from '../components/artifacts/ArtifactPreviewPanel.tsx';
import {
  artifactPreviewStack,
  artifactPreviewWorkspace,
  closeArtifactPreview,
  openArtifactPreview,
  takeArtifactPreviewOpener,
  type ArtifactPreviewTarget,
} from '../lib/artifact-preview-store.ts';
import { artifactTabIds, artifactWorkTabId } from '../components/artifacts/ArtifactPreviewTabs.tsx';
import { previewFileKey, sessionTabKey } from '../lib/artifact-preview-workspace.ts';
import { NeoPreviewResize } from './NeoPreviewResize.tsx';
import { neoQuestionText } from './todo-status.ts';
import { useNeoCardReplyLines } from './useNeoCardReplyLines.ts';
import { useNeoApprovalBanner } from './useNeoApprovalBanner.ts';

import { readSearchQuestion, type SearchQuestion } from './standalone-search-question.ts';
const inboxLogger = new Logger('hyperneo:web:inbox');
function goalProgress({ ask, todos }: NeoAskEntry) {
  return JSON.stringify(
    [ask.title, ask.outcome, todos],
    ['id', 'title', 'state', 'report', 'evidence', 'finishedAt']
  );
}

const NO_ASKS: NeoAskEntry[] = [];
const NO_QUESTIONS: NeoQuestionEntry[] = [];
const NO_ASKS_ENTRIES: NeoPublicEntry[] = [];

async function loadNeoAskDetails(input: string | NeoWorkSelector): Promise<NeoAskEntry> {
  const hub = await connectionManager.getHub();
  const { askId: matterId, ...selector } = typeof input === 'string' ? { askId: input } : input;
  const result = await invokeOperation<NeoResult<{ ok: true; entry: MatterEntry }>>(
    hub,
    'neo.matter.read',
    { ...selector, ...(matterId === undefined ? {} : { matterId }) }
  );
  if (!result.ok) throw new Error(result.reason);
  return fromMatterEntry(result.entry);
}

const readGoalMatter = (superpipe({})('web.goal.matter.preview') as PipelineAPI)
  .input(['id', 'owner'])
  .pipe(loadNeoAskDetails, 'id', 'entry')
  .pipe(
    (entry: NeoAskEntry, id: string, owner: string | null) => {
      const { ask } = entry;
      return ask.id === id && ask.sessionId === owner && ask.status === 'open' ? entry : null;
    },
    ['entry', 'id', 'owner'],
    'matter'
  )
  .endAsync('matter') as (id: string, owner: string | null) => Promise<NeoAskEntry | null>;

const loadStandaloneQuestion = async (id: string) =>
  readSearchQuestion(id, await connectionManager.getHub());

async function findNeoWork(
  query: string,
  cursor?: string
): Promise<{ results: MatterSearchHit[]; nextCursor: string | null }> {
  type Page =
    | { ok: true; results: MatterSearchHit[]; nextCursor: string | null }
    | { ok: false; reason: string };
  const hub = await connectionManager.getHub();
  try {
    const result = await invokeOperation<Page>(hub, 'neo.matter.search', {
      query,
      limit: 50,
      ...(cursor ? { cursor } : {}),
    });
    if (!result.ok) throw new Error(result.reason);
    return result;
  } catch (cause) {
    if (
      cause instanceof Error &&
      'code' in cause &&
      cause.code === 'INVALID_PARAMS' &&
      cause.message.includes('query_too_short')
    )
      return { results: [], nextCursor: null };
    throw cause;
  }
}

const sessionTitle = (sessionId: string) =>
  workerIdentity({ adapter: 'hyperneo', id: sessionId }, null).label;

export function NeoLive({ workerActivity }: { workerActivity?: WorkerActivity }) {
  const neo = useNeo();
  const [sendFlight, setSendFlight] = useState<NeoSendFlightRequest | null>(null);
  useEffect(() => setSendFlight(null), [neo.sessionId]);
  const attachments = useNeoAttachments(neo.sessionId);
  const [attachNotice, setAttachNotice] = useState('');
  const priorReading = useRef(0);
  useEffect(() => {
    if (attachments.reading > priorReading.current) setAttachNotice('');
    priorReading.current = attachments.reading;
  }, [attachments.reading]);
  useEffect(() => setAttachNotice(''), [neo.sessionId]);
  const [dragging, setDragging] = useState(false);
  const [narrow, setNarrow] = useState(() => !window.matchMedia('(min-width: 1120px)').matches);
  const [scenesOpen, setScenesOpenState] = useState(false);
  const [workColumnHidden, setWorkColumnHidden] = useState(false);
  const [workWidth, setWorkWidth] = useState(42);
  const workButton = useRef<HTMLButtonElement>(null);
  const closeWorkButton = useRef<HTMLButtonElement>(null);
  const [workReference, setWorkReference] = useState<ArtifactPreviewTarget | null>(null);
  const [previewExpanded, setPreviewExpanded] = useState(false);
  const [previewSize, setPreviewSize] = useState<number | null>(null);
  const [previewDesktop, setPreviewDesktop] = useState(
    () => window.matchMedia('(min-width: 720px)').matches
  );
  const [roomy, setRoomy] = useState(() => window.matchMedia('(min-width: 2400px)').matches);
  const [workFocus, setCardTarget] = useState<
    NeoWorkFocus | { questionId: string; askId?: never } | null
  >(null);
  const cardTarget = workFocus?.askId ? workFocus : null;
  const [reveal, setReveal] = useState(0);
  const [cardDetails, setCardDetails] = useState<Record<string, NeoAskEntry>>({});
  const [cardUnavailable, setCardUnavailable] = useState(false);
  const [cardOpening, setCardOpening] = useState(false);
  const [closedQuestion, setClosedQuestion] = useState<SearchQuestion | null>(null);
  const referenceRequest = useRef<object | null>(null);
  const [referenced, setReferenced] = useState<{ scope: string | null; entry: NeoAskEntry } | null>(
    null
  );
  const returnToChat = useRef<{
    element: HTMLElement;
    top: number;
    focus: HTMLElement | null;
  } | null>(null);
  useEffect(() => {
    if (scenesOpen || !returnToChat.current) return;
    const saved = returnToChat.current;
    returnToChat.current = null;
    saved.element.scrollTop = saved.top;
    saved.focus?.focus({ preventScroll: true });
    referenceRequest.current = null;
    setCardOpening(false);
    setCardTarget(null);
    setClosedQuestion(null);
    setCardUnavailable(false);
  }, [scenesOpen]);
  const [chat, setChat] = useState<{ sessionId: string; label?: string } | null>(null);
  const closeChat = useCallback(() => setChat(null), []);
  const openSession = (link: string, label?: string) => {
    if (!link.startsWith('/session/')) {
      if (handoffNativeSessionLink(link)) return;
      if (isNativeSessionLink(link) || isRemoteSessionLink(link)) {
        window.open(link, '_blank', 'noopener');
      } else {
        toast.error(t('session.openExternalFailed'));
      }
      return;
    }
    const sessionId = link.slice('/session/'.length);
    if (columns && previewDesktop)
      openArtifactPreview({ kind: 'session', sessionId }, label ?? sessionTitle(sessionId));
    else setChat({ sessionId, label });
  };
  const [awayFromBottom, setAwayFromBottom] = useState(false);
  const dragDepth = useRef(0);
  const [draft, setDraft] = useState<string | undefined>(undefined);
  const [quoted, setQuoted] = useState<{
    scope: string;
    quote: NeoQuote;
  } | null>(null);
  const quote = quoted?.scope === neo.sessionId ? quoted.quote : undefined;
  const [restoredPreview, setRestoredPreview] = useState<{
    scope: string;
    reference?: NeoPreviewReference;
    pinned?: boolean;
  } | null>(null);
  const previewContext =
    restoredPreview?.scope === neo.sessionId ? restoredPreview.reference : undefined;
  useEffect(() => {
    setQuoted(null);
    setRestoredPreview(null);
  }, [neo.sessionId]);
  const inputDraft = useInputDraft(neo.sessionId ?? '', 250, true);
  const reloadBuffer = useRef(createNeoDraftReloadBuffer()).current;
  const editRevision = useSignal(0);
  const acceptedCleanups = useRef(new Map<string, () => Promise<void>>()).current;
  const scroll = useRef<HTMLElement>(null);
  const mainScroll = useRef<HTMLElement>(null);
  const footer = useRef<HTMLElement>(null);
  const shell = useRef<HTMLDivElement>(null);
  const rail = useRef<HTMLDivElement>(null);
  const sceneSheet = useRef<HTMLDivElement>(null);
  const workBody = useRef<HTMLDivElement>(null);
  const workScrollTop = useRef(0);
  const nearBottom = useRef(true);
  const lastScrollTop = useRef(0);
  const scrollProgress = useRef(1);
  const view = neo.snapshot;
  const inboxQueue = view?.humanQueue;
  const modelHold = shownModelHold(view?.working ?? []);
  const publicConversation =
    neo.viewPublicConversation?.conversationId || publicationConversationId(neo.sessionId)
      ? neo.viewPublicConversation
      : undefined;
  const sceneScope = neo.sessionId;
  const [history, setHistory] = useState<(NeoAskHistoryPage & { scope: string | null }) | null>(
    null
  );
  const [loadingHistory, setLoadingHistory] = useState(false);
  const older = history?.scope === sceneScope ? history : null;
  const historyCursor = older ? older.nextCursor : view?.historyCursor;
  const loadedEntries = useMemo(() => {
    const current = view?.todoAsks ?? [];
    return [
      ...current,
      ...(older?.entries ?? []).filter(
        (entry) => !current.some((item) => item.ask.id === entry.ask.id)
      ),
    ];
  }, [view?.todoAsks, older?.entries]);
  const workEntries = [...loadedEntries];
  if (
    referenced?.scope === sceneScope &&
    !workEntries.some((entry) => entry.ask.id === referenced.entry.ask.id)
  )
    workEntries.push(referenced.entry);
  const [draftingGoal, setDraftingGoal] = useState<{
    matterId?: string;
    suggestion?: GoalSuggestion;
  } | null>(null);
  const [progressChanged, setProgressChanged] = useState(false);
  const [goalReadFailed, setGoalReadFailed] = useState(false);
  const [goalMatter, setGoalMatter] = useState<NeoAskEntry | null | undefined>();
  const matterId = draftingGoal?.matterId;
  const [workQuery, setWorkQuery] = useState('');
  const [workTab, setWorkTab] = useState<NeoWorkTab>('inbox');
  const [goalTarget, setGoalTarget] = useState<{ id: string; visit: number } | null>(null);
  const [searchOpen, setSearchOpen] = useState(false);
  const closeSearch = () => {
    setWorkQuery('');
    setSearchOpen(false);
    requestAnimationFrame(() => document.getElementById(WORK_SEARCH_TRIGGER)?.focus());
  };
  const search = useNeoWorkSearch(workEntries, workQuery, loadNeoAskDetails, findNeoWork);
  const openStandaloneQuestion = (questionId: string) => {
    setCardTarget({ questionId });
    setReveal((value) => value + 1);
    setWorkQuery('');
    setSearchOpen(false);
    if (!view?.standaloneQuestions?.some((question) => question.id === questionId))
      void neo.refresh().catch(() => neo.setError(t('queue.refreshFailed')));
  };
  useEffect(() => {
    setHistory(null);
    setReferenced(null);
    referenceRequest.current = null;
    setCardOpening(false);
    setDraftingGoal(null);
    setWorkQuery('');
    setSearchOpen(false);
    setGoalTarget(null);
    setWorkTab('inbox');
    setLoadingHistory(false);
    setChat(null);
    setCardTarget(null);
    setClosedQuestion(null);
    setCardUnavailable(false);
    returnToChat.current = null;
  }, [sceneScope]);
  const currentScope = useRef(sceneScope);
  currentScope.current = sceneScope;
  async function loadOlder() {
    if (!historyCursor || loadingHistory) return;
    setLoadingHistory(true);
    try {
      const result = await invokeOperation<NeoResult<MatterHistoryPage>>(
        await connectionManager.getHub(),
        'neo.matter.history',
        { before: historyCursor }
      );
      if (currentScope.current !== sceneScope) return;
      if (!result.ok) throw new Error(result.reason);
      setHistory({
        ...result,
        scope: sceneScope,
        entries: [...(older?.entries ?? []), ...result.entries.map(fromMatterEntry)],
      });
    } catch (cause) {
      if (currentScope.current === sceneScope)
        neo.setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      if (currentScope.current === sceneScope) setLoadingHistory(false);
    }
  }
  const cardReplyLines = useNeoCardReplyLines(
    publicConversation?.entries ?? NO_ASKS_ENTRIES,
    view?.todoAsks ?? NO_ASKS,
    loadNeoAskDetails,
    view?.standaloneQuestions ?? NO_QUESTIONS,
    loadStandaloneQuestion
  );
  const replyLabels = new Map(
    workEntries.flatMap((entry) => [
      [`ask:${entry.ask.id}`, { label: entry.ask.title, askId: entry.ask.id }] as const,
      ...(entry.summary?.questionRefs ?? []).map(
        (question) =>
          [
            `question:${question.id}`,
            { label: entry.ask.title.slice(0, 120), askId: entry.ask.id },
          ] as const
      ),
      ...entry.questions.map(
        (question) =>
          [
            `question:${question.id}`,
            { label: neoQuestionText(question), askId: entry.ask.id },
          ] as const
      ),
      ...entry.todos.map(
        (todo) => [`todo:${todo.id}`, { label: todo.title, askId: entry.ask.id }] as const
      ),
    ])
  );
  useEffect(() => {
    if (!cardTarget?.questionId) return;
    const target = resolveNeoCardReply(
      { askId: cardTarget.askId, questionId: cardTarget.questionId },
      workEntries
    );
    if (target === 'unavailable') {
      setCardTarget(null);
      setCardUnavailable(true);
    } else if (target.questionId !== cardTarget.questionId) setCardTarget(target);
  }, [view?.todoAsks, history, referenced, cardTarget]);
  const sceneGroups = [
    { key: 'attention', label: t('live.group.attention') },
    { key: 'running', label: t('live.group.running') },
    { key: 'outcomes', label: t('live.group.outcomes') },
  ].map((group) => {
    const key = group.key as NeoAskGroup;
    return {
      ...group,
      key,
      entries: neoAskEntriesInOrder(workEntries.filter((entry) => neoAskEntryGroup(entry) === key)),
    };
  });
  const askCard = (
    entry: NeoAskEntry,
    listed = false,
    refreshing = false,
    hideOpenCards = false
  ) => (
    <NeoAskTodos
      key={entry.ask.id}
      entry={entry}
      workerActivity={workerActivity}
      focusedItem={cardTarget?.askId === entry.ask.id ? cardTarget : undefined}
      disabled={!connected || !!neo.busyWork || refreshing}
      onAnswer={(questionId, answer) => {
        if (!listed) inboxLogger.info('Answer click reached handler', questionId);
        return neo.answerQuestion(questionId, answer);
      }}
      onHold={(questionId, held) => {
        if (!listed) inboxLogger.info('Hold toggle click reached handler', questionId);
        void neo.holdQuestion(questionId, held);
      }}
      onDiscard={(questionId) => void neo.discardQuestion(questionId)}
      onControl={(todo, control) => neo.controlTodo(todo, control)}
      onReply={replyToQuestion}
      hideOpenCards={hideOpenCards}
      onDetails={(read) => setCardDetails((known) => ({ ...known, [read.ask.id]: read }))}
      onFollowGoal={
        ready && publicConversation && !draftingGoal
          ? () => {
              setGoalTarget(null);
              setGoalMatter(undefined);
              setProgressChanged(false);
              setGoalReadFailed(false);
              setDraftingGoal({ matterId: entry.ask.id });
              setSearchOpen(false);
              setWorkTab('goals');
              if (workBody.current) workBody.current.scrollTop = 0;
            }
          : undefined
      }
      onOpenGoal={(id) => {
        if (workBody.current) workBody.current.scrollTop = 0;
        setCardTarget(null);
        setWorkQuery('');
        setSearchOpen(false);
        setGoalTarget((prev) => ({ id, visit: (prev?.visit ?? 0) + 1 }));
        setWorkTab('goals');
      }}
      onReplyAsk={
        ready
          ? () =>
              replyInComposer({
                author: 'Neo',
                text: entry.ask.title,
                anchor: `neo-ref-ask-${entry.ask.id}`,
                replyTo: { kind: 'ask', id: entry.ask.id },
              })
          : undefined
      }
      onSettle={(status) => neo.settleAsk(entry.ask.id, status)}
      onDesktopControl={(todoId, on) => void neo.setDesktopControl(todoId, on)}
      onTopic={
        inboxQueue ||
        (workQuery.trim() &&
          !sceneEntries.some((loaded) => loaded.ask.topicKey === entry.ask.topicKey))
          ? undefined
          : (next) => {
              if (!workQuery.trim()) return chooseTopic(next === topic ? null : next);
              setWorkQuery('');
              chooseTopic(next);
            }
      }
      onLoadDone={async (matterId, offset) => {
        const page = await invokeOperation<MatterDoneTodosPage>(
          await connectionManager.getHub(),
          'neo.matter.doneTodos',
          { matterId, offset }
        );
        return page.ok ? { ...page, todos: page.todos.map(fromMatterOwner) } : page;
      }}
      onLoadDetails={
        listed && queueState !== 'all'
          ? (input) => loadNeoAskDetails(input).then(withoutQueued)
          : loadNeoAskDetails
      }
      onOpen={openSession}
    />
  );
  const workCount = sceneGroups.reduce((total, group) => total + group.entries.length, 0);
  const hasWork = workCount > 0 || !!inboxQueue?.items.length;
  const sceneEntries = sceneGroups.flatMap((group) => group.entries);
  const [savedTopic, setSavedTopic] = useState(() => {
    try {
      return localStorage.getItem('neo:topic-filter');
    } catch {
      return null;
    }
  });
  const topic =
    !inboxQueue && sceneEntries.some((entry) => entry.ask.topicKey === savedTopic)
      ? savedTopic
      : null;
  const openCards = neoOpenCards(
    sceneGroups[0].entries
      .filter((entry) => !topic || entry.ask.topicKey === topic)
      .map((entry) => {
        const read = cardDetails[entry.ask.id];
        return read && read.ask.updatedAt >= entry.ask.updatedAt
          ? { ...entry, questions: read.questions }
          : entry;
      })
  );
  const chooseTopic = (next: string | null) => {
    setSavedTopic(next);
    try {
      if (next) localStorage.setItem('neo:topic-filter', next);
      else localStorage.removeItem('neo:topic-filter');
    } catch {}
  };
  const columns = !!publicConversation;
  const previewOpen =
    artifactPreviewStack.value.length > 0 || artifactPreviewWorkspace.state.value.open;
  const referenceWork =
    scenesOpen &&
    !roomy &&
    previewDesktop &&
    workReference?.kind === 'reference' &&
    workReference === artifactPreviewStack.value.at(-1);
  const focusPreview = columns && !chat && previewDesktop && previewOpen && !referenceWork;
  const previewTarget = artifactPreviewStack.value.at(-1);
  const previewCandidate = useNeoPreviewCandidate(
    neo.sessionId,
    !chat && !referenceWork && previewTarget?.kind === 'artifact'
      ? previewTarget.artifactId
      : undefined
  );
  const framedDraft =
    !!(draft ?? inputDraft.content).trim() ||
    !!quote ||
    attachments.files.length > 0 ||
    attachments.reading > 0;
  const pinPreview = (reference = previewContext) =>
    setRestoredPreview({ scope: neo.sessionId!, reference, pinned: true });
  const fileIds = attachments.files.map((file) => file.id);
  const frame = JSON.stringify([quote, fileIds, attachments.reading]);
  const readVersion = useCallback(() => editRevision.value, [editRevision.value]);
  const recovery = useNeoDraftReloadRecovery(
    neo.sessionId,
    reloadBuffer,
    () => draft ?? '',
    (text, reference) => {
      setRestoredPreview({
        scope: neo.sessionId!,
        reference: reference ?? undefined,
        pinned: true,
      });
      writeDraft(text);
    },
    readVersion
  );
  const recoveryReady = recovery.ready;
  const priorFrame = useRef({ scope: neo.sessionId, frame });
  useLayoutEffect(() => {
    const prior = priorFrame.current;
    priorFrame.current = { scope: neo.sessionId, frame };
    if (!recoveryReady && prior.scope === neo.sessionId && prior.frame !== frame)
      captureDraft(draft ?? '', previewContext);
  }, [neo.sessionId, frame, recoveryReady]);
  const draftLoadState = inputDraft.loadState;
  useLayoutEffect(() => {
    if (!neo.sessionId || !recoveryReady || restoredPreview?.pinned) return;
    if (framedDraft) pinPreview();
    else if (previewCandidate && draftLoadState === 'ready' && previewCandidate !== previewContext)
      setRestoredPreview({ scope: neo.sessionId, reference: previewCandidate });
  }, [
    neo.sessionId,
    framedDraft,
    previewCandidate,
    restoredPreview,
    draftLoadState,
    recoveryReady,
  ]);
  const expandable = focusPreview && previewTarget?.kind !== 'reference';
  const expanded = expandable && previewExpanded;
  const previewMin = roomy ? 32 : 40;
  const previewMax = roomy ? 46 : 68;
  const previewWidth = Math.min(previewMax, Math.max(previewMin, previewSize ?? (roomy ? 44 : 56)));
  useLayoutEffect(() => {
    if (!previewOpen || !previewDesktop) {
      setPreviewExpanded(false);
      setPreviewSize(null);
    }
  }, [previewOpen, previewDesktop]);
  const previewWork =
    focusPreview && artifactPreviewStack.value.length === 0 && (!roomy || expanded);
  const firstTab = artifactPreviewWorkspace.state.value.files[0];
  useLayoutEffect(() => {
    if (focusPreview && roomy && !expanded && !artifactPreviewStack.value.length && firstTab)
      artifactPreviewWorkspace.select(previewFileKey(firstTab));
  }, [focusPreview, roomy, expanded, firstTab]);
  const wideWorkHidden = !narrow && workColumnHidden && !focusPreview && !referenceWork;
  const workHidden = wideWorkHidden || (focusPreview && (!roomy || expanded) && !previewWork);
  useLayoutEffect(() => {
    const scroller = workBody.current ?? sceneSheet.current;
    if (!workHidden && scroller) scroller.scrollTop = workScrollTop.current;
  }, [workHidden]);
  const setScenesOpen = useCallback(
    (open: boolean) => {
      if (open) setWorkColumnHidden(false);
      setWorkReference(open ? (artifactPreviewStack.value.at(-1) ?? null) : null);
      if (open && focusPreview && !roomy && artifactPreviewStack.value.at(-1)?.kind === 'artifact')
        artifactPreviewWorkspace.select(null);
      setScenesOpenState(open);
    },
    [focusPreview, roomy]
  );
  const sheet = !!publicConversation && ((narrow && !focusPreview) || referenceWork);
  const openWorkPanel = () => {
    if (!wideWorkHidden) {
      setScenesOpen(true);
      return;
    }
    setWorkColumnHidden(false);
    requestAnimationFrame(() => closeWorkButton.current?.focus({ preventScroll: true }));
  };
  const closeWork = () => {
    if (!sheet) setWorkColumnHidden(true);
    setScenesOpen(false);
    requestAnimationFrame(() => workButton.current?.focus({ preventScroll: true }));
  };
  useNeoSheetSwipe({
    enabled: sheet && !chat,
    open: scenesOpen,
    setOpen: setScenesOpen,
    surface: shell,
    sheet: sceneSheet,
  });
  const attentionCount = view?.needsYou ?? 0;
  const fullQueue = workQuery.trim() ? undefined : inboxQueue;
  const [queueState, setQueueState] = useState<NeoInboxTab>('you');
  const outsideQueue =
    fullQueue && cardTarget && !neoHumanQueueHolds(fullQueue, cardTarget) ? cardTarget.askId : null;
  const withoutQueued = (entry: NeoAskEntry): NeoAskEntry =>
    fullQueue
      ? {
          ...entry,
          questions: entry.questions.filter(
            (question) =>
              !neoHumanQueueHolds(fullQueue, { askId: entry.ask.id, questionId: question.id })
          ),
          todos: entry.todos.filter(
            (todo) => !neoHumanQueueHolds(fullQueue, { askId: entry.ask.id, todoId: todo.id })
          ),
        }
      : entry;
  const showTab = (tab: NeoWorkTab) => !publicConversation || workTab === tab;
  const WorkContent = publicConversation ? 'div' : Fragment;
  const scheduleRuns = showTab('scheduled')
    ? publicConversation?.entries.filter((entry) => entry.kind === 'wake').reverse()
    : undefined;
  const ready = !!neo.sessionId && neo.store.activeSessionId.value === neo.sessionId;
  const replyInComposer = (quote: NeoQuote) => {
    setQuoted({ scope: neo.sessionId!, quote });
    setScenesOpen(false);
    scrollToBottom();
    const input = footer.current?.querySelector('textarea');
    input?.scrollIntoView({ block: 'nearest' });
    input?.focus({ preventScroll: true });
  };
  const replyToQuestion = ready
    ? (question: NeoQuestionEntry) =>
        replyInComposer({
          author: 'Neo',
          text: neoQuestionText(question),
          anchor: `neo-ref-question-${question.id}`,
          replyTo: { kind: 'question', id: question.id },
        })
    : undefined;
  const liveDraft = useRef(draft);
  liveDraft.current = draft;
  const livePreview = useRef(previewContext);
  livePreview.current = previewContext;
  const liveSession = useRef(neo.sessionId);
  liveSession.current = neo.sessionId;
  function writeDraft(text: string) {
    setDraft(text);
    if (currentScope.current === sceneScope) inputDraft.setContent(text);
  }
  function captureDraft(text: string, reference: NeoPreviewReference | undefined) {
    editRevision.value += 1;
    const sessionId = neo.sessionId ?? '';
    const base = inputDraft.readSavedDraft(sessionId);
    if (!reloadBuffer.remember(sessionId, text, base, reference ?? null))
      neo.setError(
        'This edit could not be backed up for reload. Keep this page open until it is saved.'
      );
    writeDraft(text);
  }
  function bindPreview(reference?: NeoPreviewReference) {
    setRestoredPreview({ scope: neo.sessionId!, reference, pinned: true });
    captureDraft(draft ?? '', reference);
  }
  useEffect(() => {
    if (sceneScope === null || draft === undefined) return;
    if (inputDraft.isSavedDraft(neo.sessionId ?? '', draft)) setDraft('');
    else inputDraft.setContent(draft);
  }, [sceneScope]);
  useNeoVoiceRecovery(
    neo.sessionId,
    draft ?? '',
    () => draft ?? '',
    writeDraft,
    false,
    recoveryReady
  );
  const messageCount = publicConversation?.entries.length ?? 0;
  const lastPublicEntry = publicConversation?.entries.at(-1)?.key;
  const connected = connectionState.value === 'connected';
  const showGoalDraft =
    !!publicConversation && workTab === 'goals' && !!draftingGoal && !goalTarget;
  const showGoals = showTab('goals') && !showGoalDraft;
  const chatReady = connected && ready && recoveryReady && draftLoadState === 'ready';
  const composerFree =
    chatReady &&
    !quote &&
    !attachments.files.length &&
    !attachments.reading &&
    !previewContext &&
    !previewCandidate;
  const source = draftingGoal?.suggestion?.source ?? '';
  const canDraftGoal = composerFree && (draft ?? '') === source && inputDraft.content === source;
  const draftSource =
    publicConversation &&
    composerFree &&
    !draftingGoal &&
    draft?.trim() &&
    draft === inputDraft.content
      ? draft
      : null;
  const chatGoal = draftSource && goalFromMessage(draftSource);
  function previewChatGoal(suggestion: GoalSuggestion) {
    setDraftingGoal({ suggestion });
    setGoalTarget(null);
    setWorkTab('goals');
    setScenesOpen(true);
    if (workBody.current) workBody.current.scrollTop = 0;
  }
  function prepareGoalMessage(text: string, matter?: NeoAskEntry) {
    if (
      !canDraftGoal ||
      (liveDraft.current ?? '') !== source ||
      inputDraft.content !== source ||
      currentScope.current !== sceneScope ||
      liveSession.current !== neo.sessionId
    )
      return;
    if (matterId) {
      if (matter?.ask.id !== matterId) return;
      replyInComposer({
        author: 'Neo',
        text: matter.ask.title,
        anchor: `neo-ref-ask-${matterId}`,
        replyTo: { kind: 'ask', id: matterId },
      });
    }
    captureDraft(text, undefined);
    setDraftingGoal(null);
    setScenesOpen(false);
    footer.current?.querySelector('textarea')?.focus();
  }
  const prepareCurrent = useRef(prepareGoalMessage);
  prepareCurrent.current = prepareGoalMessage;
  const currentRead = useRef<object | null>(null);
  function cancelGoalRead() {
    currentRead.current = null;
  }
  async function refreshGoalMatter(text?: string) {
    if (!matterId) return;
    const request = {};
    currentRead.current = request;
    const entry = await readGoalMatter(matterId, sceneScope).catch(() => undefined);
    if (currentRead.current !== request) return;
    setGoalReadFailed(entry === undefined);
    if (entry === undefined) return;
    setGoalMatter(entry);
    if (!entry) return;
    if (entry.ask.goalId) {
      setGoalTarget({ id: entry.ask.goalId, visit: 1 });
      setDraftingGoal(null);
      return;
    }
    if (goalMatter && goalProgress(goalMatter) !== goalProgress(entry)) setProgressChanged(true);
    else if (text) prepareCurrent.current(text, entry);
  }
  useLayoutEffect(() => {
    if (matterId && showGoalDraft) void refreshGoalMatter();
    return cancelGoalRead;
  }, [matterId, showGoalDraft, sceneScope]);
  const firstConnect =
    !connected && getBannerLevel(connectionState.value, reconnectAttemptCount.value) === 'hidden';

  useLayoutEffect(() => {
    const selectScroll = () => {
      const desktop = window.matchMedia('(min-width: 1120px)').matches;
      const previewWidth = window.matchMedia('(min-width: 720px)').matches;
      if (
        !previewWidth &&
        artifactPreviewWorkspace.state.value.open &&
        !artifactPreviewStack.value.length
      ) {
        takeArtifactPreviewOpener();
        setScenesOpenState(true);
        closeArtifactPreview();
      }
      const top = artifactPreviewStack.value.at(-1);
      if (top?.kind === 'session' && !(columns && previewWidth)) {
        setChat({
          sessionId: top.sessionId,
          label: artifactPreviewWorkspace.state.value.files.find(
            (file) => file.sessionId === top.sessionId
          )?.title,
        });
        for (const { sessionId } of artifactPreviewWorkspace.state.value.files)
          if (sessionId !== undefined) artifactPreviewWorkspace.close(sessionTabKey(sessionId));
      } else if (chat && columns && previewWidth) {
        openArtifactPreview(
          { kind: 'session', sessionId: chat.sessionId },
          chat.label ?? sessionTitle(chat.sessionId)
        );
        setChat(null);
      }
      setNarrow(!desktop);
      setPreviewDesktop(previewWidth);
      setRoomy(window.matchMedia('(min-width: 2400px)').matches);
      const previous = scroll.current;
      scroll.current =
        columns &&
        ((desktop && !workColumnHidden) || (previewWidth && previewOpen && !chat && !referenceWork))
          ? rail.current
          : mainScroll.current;
      if (nearBottom.current && scroll.current)
        scroll.current.scrollTop = scroll.current.scrollHeight;
      else if (scroll.current && scroll.current !== previous)
        scroll.current.scrollTop =
          scrollProgress.current *
          Math.max(0, scroll.current.scrollHeight - scroll.current.clientHeight);
      lastScrollTop.current = scroll.current?.scrollTop ?? 0;
    };
    selectScroll();
    window.addEventListener('resize', selectScroll);
    return () => window.removeEventListener('resize', selectScroll);
  }, [columns, previewOpen, chat, referenceWork, workColumnHidden]);

  const earlierAnchor = useRef<{ key: string; top: number } | null>(null);
  const publicEntryAt = (element: HTMLElement, test: (entry: Element) => boolean) =>
    [...element.querySelectorAll('[data-public-entry]')].find(test);
  useLayoutEffect(() => {
    const element = scroll.current;
    const anchor = earlierAnchor.current;
    if (!anchor || !element) return;
    const entry = publicEntryAt(
      element,
      (item) => item.getAttribute('data-public-entry') === anchor.key
    );
    const visibleEntry = entry?.closest('details[data-public-entry]:not([open])') ?? entry;
    if (visibleEntry) element.scrollTop += visibleEntry.getBoundingClientRect().top - anchor.top;
    lastScrollTop.current = element.scrollTop;
    if (publicConversation?.status === 'loading') return;
    earlierAnchor.current = null;
    element.style.overflowAnchor = '';
  }, [publicConversation?.entries.length, publicConversation?.status]);

  const isAtBottom = (element: HTMLElement) =>
    element.scrollHeight - element.scrollTop - element.clientHeight < 160;

  function recordScroll(element: HTMLElement) {
    if (element !== scroll.current) return;
    const atBottom = isAtBottom(element);
    if (element.scrollTop < lastScrollTop.current - 1 || atBottom) nearBottom.current = atBottom;
    setAwayFromBottom(!atBottom);
    lastScrollTop.current = element.scrollTop;
    scrollProgress.current =
      element.scrollTop / Math.max(1, element.scrollHeight - element.clientHeight);
  }

  const sessionShown = !!chat || previewTarget?.kind === 'session';
  useLayoutEffect(() => {
    if (sessionShown) {
      dragDepth.current = 0;
      setDragging(false);
      const block = (event: DragEvent) => {
        if (event.dataTransfer?.types.includes('Files')) event.preventDefault();
      };
      window.addEventListener('dragover', block);
      window.addEventListener('drop', block);
      return () => {
        window.removeEventListener('dragover', block);
        window.removeEventListener('drop', block);
      };
    }
    const enter = (event: DragEvent) => {
      if (!event.dataTransfer?.types.includes('Files')) return;
      event.preventDefault();
      dragDepth.current += 1;
      setDragging(true);
    };
    const over = (event: DragEvent) => {
      if (!event.dataTransfer?.types.includes('Files')) return;
      event.preventDefault();
      event.dataTransfer.dropEffect = 'copy';
    };
    const leave = (event: DragEvent) => {
      if (!event.dataTransfer?.types.includes('Files')) return;
      dragDepth.current = Math.max(0, dragDepth.current - 1);
      if (!dragDepth.current) setDragging(false);
    };
    const drop = (event: DragEvent) => {
      const files = Array.from(event.dataTransfer?.files ?? []);
      if (!files.length) return;
      event.preventDefault();
      dragDepth.current = 0;
      setDragging(false);
      if (!ready) {
        neo.setError(t('live.attachWait'));
        return;
      }
      void attachments.add(files, setAttachNotice, true);
    };
    window.addEventListener('dragenter', enter);
    window.addEventListener('dragover', over);
    window.addEventListener('dragleave', leave);
    window.addEventListener('drop', drop);
    return () => {
      window.removeEventListener('dragenter', enter);
      window.removeEventListener('dragover', over);
      window.removeEventListener('dragleave', leave);
      window.removeEventListener('drop', drop);
    };
  }, [neo.sessionId, ready, sessionShown]);

  useLayoutEffect(() => {
    const element = footer.current;
    if (!element) return;
    const keepBottom = () => {
      shell.current?.style.setProperty('--neo-composer-height', `${element.offsetHeight}px`);
      if (nearBottom.current && scroll.current) {
        scroll.current.scrollTop = scroll.current.scrollHeight;
        lastScrollTop.current = scroll.current.scrollTop;
      }
      if (scroll.current) setAwayFromBottom(!isAtBottom(scroll.current));
    };
    const resize = new ResizeObserver(keepBottom);
    resize.observe(element);
    const railElement = rail.current;
    const observeRail = () => {
      if (!railElement) return;
      resize.observe(railElement);
      for (const child of railElement.children) resize.observe(child);
    };
    observeRail();
    const added = new MutationObserver(() => {
      observeRail();
      keepBottom();
    });
    if (railElement) added.observe(railElement, { childList: true, subtree: true });
    return () => {
      resize.disconnect();
      added.disconnect();
    };
  }, [columns]);

  useEffect(() => {
    if (nearBottom.current && scroll.current)
      scroll.current.scrollTop = scroll.current.scrollHeight;
    if (scroll.current)
      scrollProgress.current =
        scroll.current.scrollTop /
        Math.max(1, scroll.current.scrollHeight - scroll.current.clientHeight);
  }, [messageCount, lastPublicEntry, neo.sessionId, workCount]);

  function scrollToBottom() {
    const element = scroll.current;
    if (!element) return;
    nearBottom.current = true;
    element.scrollTo({ top: element.scrollHeight, behavior: 'smooth' });
  }

  const [drawerOpen, setDrawerOpen] = useState(false);
  const settingsDialog = useRef<HTMLDivElement>(null);
  const desktopSettings = hasNativeFolderPicker();
  const desktopSettingsOpen = desktopSettings && drawerOpen;
  const workStatusCounts = Object.values(inboxQueue ? neoHumanQueueCounts(inboxQueue) : {}).reduce(
    (totals, counts) => ({
      you: totals.you + counts.you,
      working: totals.working + counts.working,
      waiting: totals.waiting + counts.waiting,
      held: totals.held + counts.held,
    }),
    { you: inboxQueue ? 0 : attentionCount, working: 0, waiting: 0, held: 0 }
  );
  const workStatuses = (['you', 'working', 'waiting', 'held'] as const).map((state) => ({
    state,
    count: workStatusCounts[state],
    label: `${t(`queue.state.${state}`)} ${workStatusCounts[state]}`,
  }));
  const closeDrawer = useCallback(() => setDrawerOpen(false), []);

  function open() {
    nearBottom.current = true;
    lastScrollTop.current = 0;
    void neo.open();
  }

  function retryPublicConversation() {
    neo.timeline.retry();
  }

  const openWork = (anchor: string) => {
    const element = scroll.current ?? mainScroll.current;
    if (element && !returnToChat.current)
      returnToChat.current = {
        element,
        top: element.scrollTop,
        focus: document.activeElement instanceof HTMLElement ? document.activeElement : null,
      };
    nearBottom.current = false;
    const ticket = {};
    referenceRequest.current = ticket;
    setWorkQuery('');
    setSearchOpen(false);
    setGoalTarget(null);
    setWorkTab('inbox');
    setCardTarget(null);
    setClosedQuestion(null);
    setCardUnavailable(false);
    setCardOpening(true);
    setChat(null);
    setScenesOpen(true);
    const standaloneId = /^neo-ref-question-(.+)$/.exec(anchor)?.[1];
    const standalone = neo.answeredCards.find(
      ({ askId, questionId }) => askId === undefined && questionId === standaloneId
    );
    const readStandalone = (id: string) =>
      loadStandaloneQuestion(id).then((question) =>
        question?.state === 'answered' ? { question } : ('unavailable' as const)
      );
    const reference = standalone
      ? readStandalone(standalone.questionId)
      : resolveNeoWorkReference(anchor, workEntries, loadNeoAskDetails).then(async (result) =>
          result === 'unavailable' && standaloneId ? await readStandalone(standaloneId) : result
        );
    void reference.then(
      (result) => {
        if (referenceRequest.current !== ticket) return;
        setCardOpening(false);
        if (result === 'unavailable') return setCardUnavailable(true);
        if ('question' in result) return setClosedQuestion(result.question);
        if (topic && result.entry.ask.topicKey !== topic) chooseTopic(null);
        if (!loadedEntries.some((entry) => entry.ask.id === result.entry.ask.id))
          setReferenced({
            scope: sceneScope,
            entry: neoWorkReferenceEntry(result.entry),
          });
        requestAnimationFrame(() => {
          if (referenceRequest.current !== ticket) return;
          setCardTarget(result.target);
          setReveal((value) => value + 1);
        });
        if (!result.target.questionId && !result.target.todoId)
          requestAnimationFrame(() =>
            document
              .getElementById(`neo-ref-ask-${result.target.askId}`)
              ?.scrollIntoView({ block: 'center' })
          );
      },
      () => {
        if (referenceRequest.current !== ticket) return;
        setCardOpening(false);
        setCardUnavailable(true);
      }
    );
  };
  useNeoApprovalBanner(view?.todoAsks, view?.standaloneQuestions, ({ askId, questionId }) =>
    askId ? openWork(`neo-ref-question-${questionId}`) : openStandaloneQuestion(questionId)
  );
  return (
    <div
      ref={shell}
      style={{
        '--neo-chat-ratio': (100 - workWidth) / 100,
        ...(expandable ? { '--neo-preview-width': `${previewWidth}%` } : {}),
      }}
      class={`neo-shell relative flex flex-col overflow-clip text-fg${publicConversation ? ' neo-public-layout' : ''}${columns && !wideWorkHidden ? ' neo-has-scenes' : ''}${sheet && scenesOpen ? ' neo-sheet-open' : ''}${focusPreview ? ' neo-preview-focus' : ''}${previewWork ? ' neo-preview-work' : ''}${expanded ? ' neo-preview-expanded' : ''}`}
    >
      {dragging && (
        <div
          role="status"
          class="pointer-events-none absolute inset-3 z-50 flex items-center justify-center rounded-3xl border-2 border-dashed border-accent bg-surface/95 p-6 text-center"
        >
          <div>
            <NeoIcon name="plus" class="mx-auto mb-3 text-accent" />
            <p class="text-lg font-medium">{t('live.drop.title')}</p>
            <p class="mt-2 text-sm text-fg-muted">{t('live.drop.hint')}</p>
          </div>
        </div>
      )}
      <div
        ref={settingsDialog}
        class="neo-settings"
        role={desktopSettingsOpen ? 'dialog' : undefined}
        aria-label={desktopSettingsOpen ? t('drawer.title') : undefined}
      >
        <header class="neo-float-dock" inert={expanded} aria-hidden={expanded || undefined}>
          <button
            type="button"
            onClick={() => setDrawerOpen((open) => !open)}
            aria-label={t('drawer.title')}
            aria-expanded={drawerOpen}
            aria-controls={desktopSettingsOpen ? 'neo-settings-panel' : undefined}
            aria-haspopup="dialog"
            class="neo-glass-button neo-drawer-toggle"
          >
            <NeoIcon name="settings" class="neo-drawer-web-icon" />
            <NeoIcon name="sidebar" class="neo-drawer-desktop-icon" />
          </button>
          {columns && (sheet || wideWorkHidden) && (
            <button
              ref={workButton}
              type="button"
              aria-label={
                desktopSettings
                  ? [t('live.work'), ...workStatuses.map(({ label }) => label)].join(', ')
                  : attentionCount
                    ? t('live.workAttention', { count: attentionCount })
                    : workStatusCounts.held
                      ? t('live.workHeld', { count: workStatusCounts.held })
                      : t('live.work')
              }
              aria-expanded={sheet && scenesOpen}
              aria-controls="neo-preview-work-panel"
              inert={drawerOpen}
              onClick={openWorkPanel}
              class={`neo-glass-button relative${desktopSettings ? ' neo-desktop-work-summary' : ''}`}
            >
              {desktopSettings && (
                <span class="neo-work-counters" aria-hidden="true">
                  {workStatuses.map(({ state, count, label }) => (
                    <span key={state} data-state={state} title={label}>
                      <NeoIcon
                        name={
                          state === 'you'
                            ? 'dot'
                            : state === 'waiting'
                              ? 'clock'
                              : state === 'held'
                                ? 'pause'
                                : 'progress'
                        }
                        class={state === 'working' && count > 0 ? 'motion-safe:animate-spin' : ''}
                      />
                      {count}
                    </span>
                  ))}
                </span>
              )}
              <NeoIcon name={desktopSettings ? 'sidebarRightClosed' : 'context'} />
              {!desktopSettings && attentionCount > 0 && (
                <span class="neo-work-badge absolute -right-1.5 -top-1.5 min-w-5 rounded-full bg-accent px-1.5 text-center text-[11px] font-medium leading-5 text-accent-fg">
                  {attentionCount}
                </span>
              )}
              {!desktopSettings && attentionCount === 0 && workStatusCounts.held > 0 && (
                <span class="neo-work-badge absolute -right-1.5 -top-1.5 min-w-5 rounded-full border border-line bg-surface px-1.5 text-center text-[11px] leading-5 text-fg-muted">
                  {workStatusCounts.held}
                </span>
              )}
            </button>
          )}
        </header>
        <NeoDrawer
          desktopDialog={desktopSettings ? settingsDialog : undefined}
          open={drawerOpen}
          onClose={closeDrawer}
          connection={connectionState.value}
          onReconnect={() => void connectionManager.reconnect()}
          onRefresh={open}
          onOpenSession={(sessionId, label) => openSession(`/session/${sessionId}`, label)}
        />
      </div>
      <main
        ref={mainScroll}
        onClickCapture={(event) => {
          if (
            (event.target as Element).closest('summary, [aria-controls="neo-conversation-details"]')
          )
            nearBottom.current = false;
        }}
        onClick={blurComposerOnTap}
        onScroll={(event) => recordScroll(event.currentTarget)}
        class="neo-scroll min-h-0 w-full flex-1 overflow-y-auto"
      >
        <div
          ref={rail}
          inert={expanded}
          aria-hidden={expanded || undefined}
          class="neo-chat-rail px-5 pt-5 sm:px-8"
          onScroll={(event) => recordScroll(event.currentTarget)}
        >
          <div class={ready ? 'sr-only' : 'mb-7'}>
            <h1 class="text-3xl font-medium leading-tight tracking-tight">{t('live.heading')}</h1>
            <p class="mt-3 max-w-lg text-sm leading-relaxed text-fg-muted">{t('live.intro')}</p>
          </div>
          {firstConnect && (
            <p role="status" class="mb-4 rounded-xl bg-warning/10 p-3 text-sm text-warning">
              {t('live.connecting')}
            </p>
          )}
          {ready && neo.sessionId ? (
            <NeoConversation
              onQuote={ready ? (quote) => setQuoted({ scope: neo.sessionId!, quote }) : undefined}
              store={neo.store}
              sessionId={neo.sessionId}
              replyLabels={replyLabels}
              onOpenSession={openSession}
              publicConversation={publicConversation}
              onOpenWork={openWork}
              cardReplyLines={cardReplyLines}
              questions={{
                disabled: !connected || !!neo.busyWork,
                onAnswer: neo.answerQuestion,
                onHold: (questionId, held) => void neo.holdQuestion(questionId, held),
                onDiscard: (questionId) => void neo.discardQuestion(questionId),
                onReply: replyToQuestion,
                onOpen: openSession,
              }}
              onRetryPublic={retryPublicConversation}
              pendingAsks={neo.pendingAsks}
              onRetryAsk={(requestId) =>
                void neo
                  .retrySend(requestId)
                  ?.then(async (receipt) => {
                    if (!receipt.ok) return;
                    const cleanup = acceptedCleanups.get(requestId);
                    acceptedCleanups.delete(requestId);
                    await cleanup?.();
                  })
                  .catch(() => undefined)
              }
              onEditAsk={(requestId) => {
                const failed = neo.pendingAsks.find((ask) => ask.requestId === requestId);
                if (!failed || !restoreNeoImages(failed.sessionId, failed.images, failed.videos)) {
                  if (failed)
                    neo.setError(
                      'Remove some attachments first: a message can carry up to 6 files, 8 MB in all.'
                    );
                  return;
                }
                const restored = neo.discardSend(requestId);
                if (!restored) return;
                setRestoredPreview(
                  restored.previewContext
                    ? {
                        scope: restored.sessionId,
                        reference: restored.previewContext,
                        pinned: true,
                      }
                    : null
                );
                acceptedCleanups.delete(requestId);
                captureDraft(restored.text, restored.previewContext);
                setQuoted(
                  restored.quote ? { scope: restored.sessionId, quote: restored.quote } : null
                );
              }}
              mute={{
                muted: new Set(view?.mutedSessions ?? []),
                onMute: (key, muted) => void neo.muteSession(key, muted),
              }}
              onRetryUndelivered={async (ask) => {
                try {
                  const hub = await connectionManager.getHub();
                  const result = await invokeOperation<
                    { accepted: true; requestId: string } | { accepted: false; reason: string }
                  >(hub, 'neo.message.retry', {
                    conversationId: ask.conversationId,
                    requestId: ask.requestId,
                  });
                  if (!result.accepted) {
                    const reason = result.reason;
                    neo.setError(
                      reason === 'already_retried'
                        ? t('live.retryAlreadySent')
                        : reason === 'not_failed'
                          ? t('live.retryUnavailable')
                          : reason === 'session_unavailable'
                            ? t('live.retrySessionUnavailable')
                            : reason === 'conversation_not_found'
                              ? t('live.retryConversationUnavailable')
                              : reason === 'human_only'
                                ? t('live.retryHumanOnly')
                                : t('live.retryFailed')
                    );
                    return false;
                  }
                  return true;
                } catch (error) {
                  neo.setError(error instanceof Error ? error.message : String(error));
                  return false;
                }
              }}
              onEditUndelivered={async (ask) => {
                const sessionId = neo.sessionId;
                if (!sessionId) return false;
                const images = await readNeoAskImages(ask, () => connectionManager.getHub());
                if (liveSession.current !== sessionId) return false;
                if (!images) {
                  neo.setError(t('live.photosFailed'));
                  return false;
                }
                if (!restoreNeoImages(sessionId, images)) {
                  neo.setError(
                    'Remove some attachments first: a message can carry up to 6 files, 8 MB in all.'
                  );
                  return false;
                }
                const text = publicAskText(ask.content);
                setRestoredPreview(
                  ask.previewContext
                    ? { scope: sessionId, reference: ask.previewContext, pinned: true }
                    : null
                );
                captureDraft(
                  [liveDraft.current?.trim(), text].filter(Boolean).join('\n\n'),
                  ask.previewContext
                );
              }}
              onLoadEarlierPublic={() => {
                const element = scroll.current;
                const top = element?.getBoundingClientRect().top ?? 0;
                const entry =
                  element &&
                  publicEntryAt(
                    element,
                    (item) =>
                      !item.parentElement?.closest('details:not([open])') &&
                      item.getBoundingClientRect().bottom > top
                  );
                if (element && entry) {
                  earlierAnchor.current = {
                    key: entry.getAttribute('data-public-entry') ?? '',
                    top: entry.getBoundingClientRect().top,
                  };
                  element.style.overflowAnchor = 'none';
                }
                neo.timeline.loadEarlier();
              }}
            />
          ) : (
            !neo.error && (
              <p role="status" class="py-8 text-sm text-fg-muted">
                {t('live.opening')}
              </p>
            )
          )}
          {ready &&
            (!publicConversation || publicConversation.status === 'ready') &&
            messageCount === 0 &&
            !neo.store.isWorking.value && (
              <div class="rounded-2xl border border-dashed border-accent/25 bg-accent/5 p-5 text-sm leading-relaxed text-fg-muted">
                <span class="mb-3 inline-flex text-accent">
                  <NeoIcon name="spark" />
                </span>
                <p>{t('live.empty')}</p>
                <p class="mt-2 text-xs">{t('live.emptyHint')}</p>
              </div>
            )}
          {attachNotice && (
            <div
              role="alert"
              class="mt-4 rounded-xl border border-danger/30 bg-danger/5 p-4 text-sm text-danger"
            >
              {attachNotice}
            </div>
          )}
          {neo.error && (
            <div
              role="alert"
              class="mt-4 rounded-xl border border-danger/30 bg-danger/5 p-4 text-sm"
            >
              <div class="text-danger">
                <ChatErrorMessage message={neo.error} />
              </div>
              <Button variant="ghost" size="sm" class="mt-2" onClick={neo.retry}>
                {t('live.reconnect')}
              </Button>
              <a href="/settings" class="ml-3 text-accent" target="_blank" rel="noreferrer">
                {t('live.settingsLink')}
              </a>
            </div>
          )}
          {neo.store.loadErrorKind.value && (
            <div role="alert" class="mt-4 text-sm text-danger">
              <ChatErrorMessage
                message={
                  publicConversation ? t('live.controlsFailed') : t('live.conversationFailed')
                }
              />
              <Button variant="ghost" size="sm" onClick={() => void neo.open()}>
                {t('live.tryAgain')}
              </Button>
            </div>
          )}
        </div>
        <div
          ref={sceneSheet}
          id="neo-preview-work-panel"
          class={`neo-scene-list${publicConversation ? ' neo-with-work-tabs' : ''}${sheet ? ` neo-scene-sheet${scenesOpen ? ' is-open' : ''}` : ''}`}
          role={previewWork ? 'tabpanel' : 'region'}
          hidden={workHidden}
          onScroll={(event) => {
            if (!publicConversation && !event.currentTarget.hidden)
              workScrollTop.current = event.currentTarget.scrollTop;
          }}
          aria-labelledby={previewWork ? artifactWorkTabId : undefined}
          tabIndex={previewWork ? 0 : undefined}
          onKeyDown={(event) => {
            if (
              previewWork &&
              event.key === 'Tab' &&
              event.shiftKey &&
              event.target === event.currentTarget
            ) {
              event.preventDefault();
              document.getElementById(artifactWorkTabId)?.focus();
            }
          }}
          aria-label={t('live.scenes')}
          aria-hidden={(sheet && !scenesOpen) || chat ? true : undefined}
          inert={(sheet && !scenesOpen) || !!chat}
        >
          {sheet && !publicConversation && (
            <div class="sticky top-0 z-10 -mx-5 mb-2 flex items-center justify-between bg-[var(--neo-background)] px-5 py-3">
              <h2 class="text-sm font-medium">{t('live.work')}</h2>
              <button
                type="button"
                aria-label={t('live.closeWork')}
                onClick={() => setScenesOpen(false)}
                class="neo-float-link"
              >
                <NeoIcon name="close" />
              </button>
            </div>
          )}
          {publicConversation && (
            <NeoWorkTabs
              selected={workTab}
              sheet={sheet}
              onSelect={(tab) => {
                if (workBody.current) workBody.current.scrollTop = 0;
                setGoalTarget(null);
                setWorkTab(tab);
                setWorkQuery('');
                setSearchOpen(false);
              }}
              search={
                workTab === 'inbox' && searchOpen ? (
                  <NeoWorkSearch query={workQuery} onQuery={setWorkQuery} onClose={closeSearch} />
                ) : undefined
              }
              trailing={
                <>
                  {workTab === 'inbox' && !searchOpen && (
                    <NeoWorkSearchButton onOpen={() => setSearchOpen(true)} />
                  )}
                  {(sheet || !focusPreview) && (
                    <button
                      type="button"
                      aria-label={t('live.closeWork')}
                      title={t('live.closeWork')}
                      ref={closeWorkButton}
                      onClick={closeWork}
                      class="flex h-9 w-9 items-center justify-center rounded-full text-fg-muted hover:text-fg active:bg-fill-strong"
                    >
                      <NeoIcon name={desktopSettings ? 'sidebarRightOpen' : 'close'} />
                    </button>
                  )}
                </>
              }
            />
          )}
          <WorkContent
            {...(publicConversation && {
              ref: workBody,
              class: 'neo-work-body',
              onScroll: (event: Event) => {
                if (!sceneSheet.current?.hidden)
                  workScrollTop.current = (event.currentTarget as HTMLDivElement).scrollTop;
              },
            })}
          >
            {sheet && returnToChat.current && (
              <button type="button" class="neo-float-link" onClick={() => setScenesOpen(false)}>
                {t('chat.backToChat')}
              </button>
            )}
            {cardOpening && (
              <p role="status" class="mt-3 text-sm text-fg-muted">
                {t('chat.cardOpening')}
              </p>
            )}
            {cardUnavailable && (
              <p role="status" class="mt-3 text-sm text-fg-muted">
                {t('chat.cardUnavailable')}
              </p>
            )}
            {closedQuestion && (
              <NeoClosedQuestion
                question={closedQuestion}
                onClose={() => {
                  setClosedQuestion(null);
                  if (sheet) setScenesOpen(false);
                  else returnToChat.current?.focus?.focus({ preventScroll: true });
                }}
              />
            )}
            {showTab('scheduled') && (
              <SessionSchedules
                sessionId={neo.sessionId}
                inline
                renderRuns={(id) => {
                  const runs = id
                    ? scheduleRuns?.filter((entry) => entry.wake.scheduleId === id)
                    : scheduleRuns;
                  if (!runs?.length || !publicConversation?.conversationId) return null;
                  return (
                    <section aria-labelledby="neo-schedule-runs" class="mt-5 space-y-2">
                      <h2 id="neo-schedule-runs" class="px-1 text-xs font-medium text-fg-muted">
                        {t('schedules.recentRuns')}
                      </h2>
                      {runs.map((entry) => (
                        <NeoWakeRow
                          key={entry.key}
                          entryKey={entry.key}
                          wake={entry.wake}
                          conversationId={publicConversation.conversationId!}
                          onOpenWork={openWork}
                        />
                      ))}
                    </section>
                  );
                }}
              />
            )}
            {showGoalDraft && matterId && (!goalMatter || goalReadFailed) && (
              <div role="status">
                {goalReadFailed && (
                  <button type="button" onClick={() => void refreshGoalMatter()}>
                    {t('chat.retry')}
                  </button>
                )}
                {t(
                  goalMatter === null || goalReadFailed
                    ? 'goals.preview.missing'
                    : 'goals.preview.loading'
                )}
                <button type="button" onClick={() => setDraftingGoal(null)}>
                  {t('question.cancel')}
                </button>
              </div>
            )}
            {draftingGoal && neo.sessionId && (!matterId || goalMatter?.ask.id === matterId) && (
              <GoalPreviewEditor
                matter={
                  matterId && goalMatter
                    ? {
                        matter: goalMatter.ask,
                        todos: goalMatter.todos.map(({ askId, ...todo }) => ({
                          ...todo,
                          matterId: askId,
                        })),
                      }
                    : undefined
                }
                suggestion={draftingGoal.suggestion}
                progressChanged={progressChanged && !!matterId}
                active={showGoalDraft && !(matterId && goalReadFailed)}
                sessionId={neo.sessionId}
                disabled={!chatReady ? 'unavailable' : !canDraftGoal && 'busy'}
                onCancel={() => {
                  setDraftingGoal(null);
                  if (source) {
                    setScenesOpen(false);
                    requestAnimationFrame(() => footer.current?.querySelector('textarea')?.focus());
                  }
                }}
                onEdit={cancelGoalRead}
                onDraft={matterId ? (text) => void refreshGoalMatter(text) : prepareGoalMessage}
              />
            )}
            {publicConversation && showGoals && (
              <button
                type="button"
                class="mt-2 rounded-lg px-3 py-2 font-medium text-accent hover:bg-fill-soft"
                onClick={() => {
                  setGoalTarget(null);
                  if (!draftingGoal) setDraftingGoal({});
                }}
              >
                {t(draftingGoal ? 'goals.preview.resume' : 'goals.preview.new')}
              </button>
            )}
            {showGoals && draftSource && (
              <button
                type="button"
                class="mt-2 rounded-lg px-3 py-2 font-medium text-accent hover:bg-fill-soft"
                onClick={() =>
                  previewChatGoal(chatGoal || { source: draftSource, title: draftSource.trim() })
                }
              >
                {t('goals.preview.fromDraft')}
              </button>
            )}
            {showGoals && (
              <NeoGoals
                key={goalTarget?.visit ?? 0}
                initialGoalId={goalTarget?.id}
                sessionId={neo.sessionId}
                disabled={!connected || !!neo.busyWork}
                onAnswer={neo.answerQuestion}
                onReply={replyToQuestion}
                onOpenTodo={(todoId) => openWork(`neo-ref-todo-${todoId}`)}
              />
            )}
            {showTab('inbox') && (
              <>
                {!!workQuery.trim() &&
                  (search.pending ||
                    search.failed ||
                    (!search.results.length && !search.questions.length)) && (
                    <p role="status" class="mt-4 text-sm text-fg-muted">
                      {t(
                        search.pending
                          ? 'live.searching'
                          : search.failed
                            ? 'live.searchFailed'
                            : 'live.noMatchingWork'
                      )}
                    </p>
                  )}
                {publicConversation && !workQuery.trim() && !hasWork && (
                  <div role="status">
                    <NeoWorkEmpty
                      icon="work"
                      title={t('live.noWork')}
                      hint={t('live.noWorkHint')}
                    />
                  </div>
                )}
                {!fullQueue && !workQuery.trim() && (
                  <NeoTopicChips entries={sceneEntries} selected={topic} onSelect={chooseTopic} />
                )}
                {fullQueue && (
                  <NeoHumanQueue
                    queue={fullQueue}
                    standaloneQuestions={view?.standaloneQuestions}
                    onState={setQueueState}
                    entries={workEntries}
                    disabled={!connected || !!neo.busyWork}
                    onAnswer={neo.answerQuestion}
                    onHold={(questionId, held) => void neo.holdQuestion(questionId, held)}
                    onDiscard={(questionId) => void neo.discardQuestion(questionId)}
                    onLoadDetails={loadNeoAskDetails}
                    onOpen={openSession}
                    focus={workFocus}
                    reveal={reveal}
                    renderAsk={(entry, refreshing) => askCard(entry, false, refreshing)}
                    onStale={() =>
                      neo.refresh().catch((cause: unknown) => {
                        neo.setError(
                          cause instanceof Error ? cause.message : t('queue.refreshFailed')
                        );
                        throw cause;
                      })
                    }
                    onDesktopControl={(todoId, on) => void neo.setDesktopControl(todoId, on)}
                    onReply={replyToQuestion}
                  />
                )}
                {!!search.questions.length && (
                  <NeoStandaloneSearchHits
                    key={JSON.stringify([sceneScope, workQuery])}
                    hits={search.questions}
                    onOpen={openStandaloneQuestion}
                  />
                )}
                {!fullQueue && !workQuery.trim() && openCards.length > 0 && (
                  <section aria-label={t('live.group.cards')} class="mt-6 space-y-3" data-neo-cards>
                    <h2 class="text-xs font-medium text-fg-muted">
                      {t('live.group.cards')} · {openCards.length}
                    </h2>
                    {openCards.map(({ entry, question }) => (
                      <div key={question.id} class="rounded-2xl border border-line p-4">
                        <p class="break-words text-xs text-fg-muted">{entry.ask.title}</p>
                        <QuestionBox
                          question={question}
                          onOpen={openSession}
                          disabled={!connected || !!neo.busyWork}
                          onAnswer={(answer) => neo.answerQuestion(question.id, answer)}
                          onReply={replyToQuestion && (() => replyToQuestion(question))}
                        />
                      </div>
                    ))}
                  </section>
                )}
                {(workQuery.trim()
                  ? [{ key: 'search', label: t('live.searchWork'), entries: search.results }]
                  : sceneGroups.map((group) => ({
                      ...group,
                      entries: (topic
                        ? group.entries.filter((entry) => entry.ask.topicKey === topic)
                        : group.entries
                      )
                        .filter(
                          (entry) =>
                            !fullQueue?.items.length ||
                            queueState === 'all' ||
                            entry.ask.id === outsideQueue
                        )
                        .map((entry) => (queueState === 'all' ? entry : withoutQueued(entry))),
                    }))
                ).map((group) =>
                  group.entries.length === 0 ? null : (
                    <section
                      key={group.key}
                      aria-label={group.label}
                      class="mt-6 space-y-3"
                      data-scene-group={group.key}
                    >
                      <h2 class="text-xs font-medium text-fg-muted">
                        {group.label} ·{' '}
                        {group.key === 'attention' && !topic && !fullQueue
                          ? attentionCount
                          : group.entries.length}
                      </h2>
                      {group.entries.map((entry) =>
                        askCard(entry, true, false, !fullQueue && group.key === 'attention')
                      )}
                    </section>
                  )
                )}
                {!!workQuery.trim() && search.nextCursor && (
                  <Button
                    variant="ghost"
                    disabled={!connected || search.pending}
                    onClick={search.loadMore}
                  >
                    {t('live.moreSearchResults')}
                  </Button>
                )}
                {historyCursor && (!fullQueue?.items.length || queueState === 'all') && (
                  <Button
                    variant="ghost"
                    disabled={!connected || loadingHistory}
                    onClick={() => void loadOlder()}
                  >
                    {t(loadingHistory ? 'live.loadingOlder' : 'live.showOlder')}
                  </Button>
                )}
              </>
            )}
          </WorkContent>
        </div>
        {chat && (
          <NeoSessionPane
            key={chat.sessionId}
            sessionId={chat.sessionId}
            title={sessionTitle(chat.sessionId)}
            label={chat.label}
            onClose={closeChat}
          />
        )}
        {columns && !sheet && !workHidden && !focusPreview && !chat && (
          <NeoPreviewResize
            work
            value={workWidth}
            min={30}
            max={54}
            controls="neo-preview-work-panel"
            onChange={setWorkWidth}
          />
        )}
      </main>
      <footer
        ref={footer}
        inert={expanded}
        aria-hidden={expanded || undefined}
        class="neo-composer-dock pointer-events-none absolute inset-x-0 bottom-0 z-10 pb-3 pt-6"
      >
        <div class="neo-composer-rail relative px-3 sm:px-8">
          {awayFromBottom && (
            <ScrollToBottomButton
              onClick={scrollToBottom}
              bottomClass="bottom-full mb-2 pointer-events-auto"
            />
          )}
          {chatGoal && (
            <button
              type="button"
              class="pointer-events-auto mb-2 rounded-full bg-surface px-3 py-2 text-sm font-medium text-accent shadow-sm hover:bg-fill-soft"
              onClick={() => previewChatGoal(chatGoal)}
            >
              {t('goals.preview.chat')}
            </button>
          )}
          {ready && modelHold && (
            <NeoModelHoldLine hold={modelHold} class="pointer-events-auto mb-2 text-center" />
          )}
          {ready && neo.sessionId && (
            <NeoComposer
              quote={quote}
              previewContext={previewContext}
              previewCandidate={previewCandidate}
              onRebindPreview={() => bindPreview(previewCandidate)}
              onPreviewCapture={() => bindPreview(previewContext)}
              onCancelPreview={() => bindPreview()}
              onVoiceSend={scrollToBottom}
              onCancelQuote={() => setQuoted(null)}
              key={neo.sessionId}
              store={neo.store}
              sessionId={neo.sessionId}
              preference={neo.snapshot?.preferences}
              onPreferenceSaved={() => void neo.refresh()}
              draft={draft ?? ''}
              onDraft={(text) => {
                const framed = text || quote || attachments.files.length || attachments.reading;
                if (framed) pinPreview();
                else setRestoredPreview(null);
                captureDraft(text, framed ? previewContext : undefined);
              }}
              onTranscript={(text) => {
                const content = [liveDraft.current, text].filter(Boolean).join('\n');
                captureDraft(content, livePreview.current);
              }}
              onError={neo.setError}
              onAttachError={setAttachNotice}
              onSend={(input, from) => {
                setAttachNotice('');
                nearBottom.current = true;
                if (scroll.current) scroll.current.scrollTop = scroll.current.scrollHeight;
                setAwayFromBottom(false);
                editRevision.value += 1;
                priorFrame.current.frame = JSON.stringify([quote, [], 0]);
                const handoff = recovery.handoff().catch((error: unknown) => {
                  if (currentScope.current === sceneScope)
                    neo.setError(error instanceof Error ? error.message : String(error));
                });
                const submitted = draft ?? '';
                const sessionId = neo.sessionId ?? '';
                const captured = reloadBuffer.read(sessionId);
                const submittedQuote = quoted;
                setDraft('');
                setRestoredPreview(null);
                const cleanup = async () => {
                  if (input.quote)
                    setQuoted((current) => (current === submittedQuote ? null : current));
                  await inputDraft.clearSubmitted(sessionId, submitted);
                  if (captured?.text === submitted) reloadBuffer.forget(sessionId, captured.id);
                };
                return inputDraft.holdDraftAdoption(async () => {
                  const flight = neo.send(input);
                  const requestId = neo.sendRequestId(input);
                  const words = neoSentWords(
                    neoSplitSentMessage(input.text).words,
                    !!input.images?.length
                  );
                  if (requestId && from && (words || input.quote || from.media?.length))
                    setSendFlight({ id: requestId, from, words, quote: input.quote });
                  if (requestId) acceptedCleanups.set(requestId, cleanup);
                  const receipt = await (recoveryReady ? flight : flight.finally(() => handoff));
                  if (receipt.ok) {
                    if (requestId) acceptedCleanups.delete(requestId);
                    await cleanup();
                  }
                  return receipt;
                });
              }}
            />
          )}
        </div>
      </footer>
      {sendFlight && (
        <NeoSendFlight
          key={sendFlight.id}
          flight={sendFlight}
          onDone={() => setSendFlight((current) => (current === sendFlight ? null : current))}
        />
      )}
      <ToastContainer />
      {expandable && !expanded && (
        <NeoPreviewResize
          value={previewWidth}
          min={previewMin}
          max={previewMax}
          controls={
            previewTarget?.kind === 'artifact'
              ? artifactTabIds(previewTarget.artifactId).panel
              : previewTarget?.kind === 'session'
                ? artifactTabIds(sessionTabKey(previewTarget.sessionId)).panel
                : 'neo-preview-work-panel'
          }
          onChange={setPreviewSize}
        />
      )}
      <ArtifactPreviewPanel
        fileTabs
        onAskFile={
          !chat && ready && recoveryReady && draftLoadState === 'ready'
            ? (path) => {
                const reference = framedDraft ? previewContext : undefined;
                setRestoredPreview({ scope: neo.sessionId!, reference, pinned: true });
                captureDraft(neoFileQuestionText(draft ?? inputDraft.content, path), reference);
                setScenesOpen(false);
                setPreviewExpanded(false);
                if (!previewDesktop) closeArtifactPreview();
                requestAnimationFrame(() => footer.current?.querySelector('textarea')?.focus());
              }
            : undefined
        }
        expansion={
          expandable ? { expanded, toggle: () => setPreviewExpanded(!expanded) } : undefined
        }
        suspended={!!chat || referenceWork}
        work={
          columns &&
          !(focusPreview && !workHidden && !previewWork && artifactPreviewStack.value.length)
            ? { id: 'neo-preview-work-panel', count: workCount }
            : undefined
        }
        renderSession={(sessionId) => {
          const named = artifactPreviewWorkspace.state.value.files.find(
            (file) => file.sessionId === sessionId
          )?.title;
          return (
            <NeoSessionPane
              key={sessionId}
              sessionId={sessionId}
              title={sessionTitle(sessionId)}
              label={named === sessionTitle(sessionId) ? undefined : named}
            />
          );
        }}
        markdownClass="neo-message-assistant neo-markdown neo-markdown-assistant text-base leading-relaxed"
      />
    </div>
  );
}
