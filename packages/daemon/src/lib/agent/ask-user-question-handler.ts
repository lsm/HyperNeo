import { AGENT_QUESTION_CANCELLED } from '@hyperneo/prompts';
import type {
  PendingUserQuestion,
  QuestionCancelReason,
  QuestionDraftResponse,
  Session,
} from '@hyperneo/shared';
import type { Database } from '../../storage/database.ts';
import type {
  CanUseTool,
  HookCallback,
  PermissionResult,
  PreToolUseHookInput,
} from '@anthropic-ai/claude-agent-sdk';
import type { ProcessingStateManager } from './processing-state-manager.ts';
import type { MessageQueue } from './message-queue.ts';
import { Logger } from '../logger.ts';
import type { QuestionInputOriginSource } from './question-input-origin.ts';

export interface AskUserQuestionHandlerContext {
  readonly session: Session;
  readonly db: Database;
  readonly stateManager: ProcessingStateManager;
  readonly messageQueue: MessageQueue;
  ensureQueryStarted?(): Promise<void>;
}

interface AskUserQuestionInput {
  questions: Array<{
    question: string;
    header: string;
    options: Array<{
      label: string;
      description: string;
    }>;
    multiSelect: boolean;
  }>;
  answers?: Record<string, string>;
}

interface PendingQuestionResolver {
  toolUseId: string;
  input: Record<string, unknown>;
  pendingQuestion: PendingUserQuestion;
  promise: Promise<PermissionResult>;
  resolve: (result: PermissionResult) => void;
  reject: (error: Error) => void;
  attemptToken: { isLive(): boolean };
}

interface QuestionOutcome {
  verb: 'respond to' | 'cancel';
  noun: 'submit' | 'cancel';
  done: 'answered' | 'cancelled';
  state: 'submitted' | 'cancelled';
  responses: QuestionDraftResponse[];
  cancelReason?: QuestionCancelReason;
  supersededMessage: string;
  result(pendingQuestion: PendingUserQuestion, input?: Record<string, unknown>): PermissionResult;
}

export const QUESTION_CANCEL_MESSAGE = AGENT_QUESTION_CANCELLED;

const ATTEMPT_TOKEN_ALWAYS_LIVE: { isLive(): boolean } = { isLive: () => true };

const MAX_QUESTION_STRING_LENGTH = 2000;

const MAX_QUESTIONS = 4;
const MAX_OPTIONS = 4;
const MAX_OPTIONS_UNVALIDATED_CHANNEL = 64;

function truncateQuestionString(value: string | undefined): string {
  if (typeof value !== 'string') return '';
  return value.length > MAX_QUESTION_STRING_LENGTH
    ? value.slice(0, MAX_QUESTION_STRING_LENGTH)
    : value;
}

export class AskUserQuestionHandler {
  private logger: Logger;
  private pendingResolver: PendingQuestionResolver | null = null;
  private queuedAnswers: Map<string, PermissionResult> = new Map();

  constructor(private ctx: AskUserQuestionHandlerContext) {
    this.logger = new Logger(`AskUserQuestionHandler ${ctx.session.id}`);
  }

  private async interceptAskUserQuestion(
    toolUseID: string,
    input: Record<string, unknown>,
    viaChannel: 'can_use_tool' | 'pre_tool_use_hook',
    attemptToken: { isLive(): boolean },
    inputOrigin?: QuestionInputOriginSource
  ): Promise<PermissionResult> {
    const { stateManager } = this.ctx;

    const askInput = input as unknown as AskUserQuestionInput;
    const isHook = viaChannel === 'pre_tool_use_hook';
    const questionsWellFormed =
      Array.isArray(askInput.questions) &&
      askInput.questions.length >= 1 &&
      askInput.questions.length <= MAX_QUESTIONS &&
      askInput.questions.every(
        (q) =>
          q !== null &&
          typeof q === 'object' &&
          typeof q.question === 'string' &&
          typeof q.multiSelect === 'boolean' &&
          Array.isArray(q.options) &&
          q.options.length >= (isHook ? 2 : 1) &&
          q.options.length <= (isHook ? MAX_OPTIONS : MAX_OPTIONS_UNVALIDATED_CHANNEL) &&
          q.options.every((o) => o !== null && typeof o === 'object' && typeof o.label === 'string')
      );
    if (!questionsWellFormed) {
      this.logger.warn(
        `AskUserQuestion ${toolUseID}: malformed tool_input (questions missing, empty, or ill-formed); denying`
      );
      return {
        behavior: 'deny',
        message: 'AskUserQuestion input is malformed: no valid questions were provided.',
      };
    }

    const queued = this.queuedAnswers.get(toolUseID);
    if (queued) {
      this.queuedAnswers.delete(toolUseID);
      const merged: PermissionResult =
        queued.behavior === 'allow'
          ? {
              behavior: 'allow',
              updatedInput: { ...input, ...queued.updatedInput },
            }
          : queued;
      this.logger.info(
        `AskUserQuestion ${toolUseID}: consuming queued answer (behavior=${queued.behavior})`
      );
      return merged;
    }

    const pendingQuestion: PendingUserQuestion = {
      toolUseId: toolUseID,
      questions: askInput.questions.map((q) => ({
        question: truncateQuestionString(q.question),
        header: truncateQuestionString(q.header),
        options: q.options.map((o) => ({
          label: truncateQuestionString(o.label),
          description: truncateQuestionString(o.description),
        })),
        multiSelect: q.multiSelect,
      })),
      askedAt: Date.now(),
      ...(inputOrigin ? { inputOrigin: inputOrigin() } : {}),
    };

    if (
      this.pendingResolver?.toolUseId === toolUseID &&
      this.pendingResolver.attemptToken === attemptToken
    ) {
      return this.pendingResolver.promise;
    }

    if (this.pendingResolver?.toolUseId === toolUseID) {
      this.logger.warn(
        `AskUserQuestion ${toolUseID}: same-ID re-entry from a new query attempt; ` +
          `superseding the stale resolver from the predecessor attempt`
      );
    }

    let resolvePending!: (result: PermissionResult) => void;
    let rejectPending!: (error: Error) => void;
    const pending = new Promise<PermissionResult>((resolve, reject) => {
      resolvePending = resolve;
      rejectPending = reject;
    });

    if (this.pendingResolver) {
      this.logger.warn(
        `AskUserQuestion ${this.pendingResolver.toolUseId}: superseded by a newer ` +
          `AskUserQuestion call (${toolUseID}); denying the older question`
      );
      this.pendingResolver.resolve({
        behavior: 'deny',
        message:
          'Superseded by a newer AskUserQuestion call; that question is now awaiting the user.',
      });
    }
    this.pendingResolver = {
      toolUseId: toolUseID,
      input,
      pendingQuestion,
      promise: pending,
      resolve: resolvePending,
      reject: rejectPending,
      attemptToken,
    };
    const installedResolver = this.pendingResolver;

    try {
      await stateManager.setWaitingForInput(pendingQuestion);
    } catch (err) {
      resolvePending({
        behavior: 'deny',
        message: 'AskUserQuestion failed to surface; the question was not answered.',
      });
      if (this.pendingResolver === installedResolver) {
        this.pendingResolver = null;
      }
      throw err;
    }

    const stateAfterSetWaiting = stateManager.getState();
    const inFlightResponse =
      stateAfterSetWaiting.status === 'processing' && stateAfterSetWaiting.messageId === toolUseID;

    if (inFlightResponse) {
      this.logger.warn(
        `AskUserQuestion ${toolUseID}: response arrived while waiting state was still publishing; ` +
          `letting the response handler resolve the question`
      );
      return pending;
    }

    const stillCurrent =
      attemptToken.isLive() &&
      this.pendingResolver === installedResolver &&
      stateAfterSetWaiting.status === 'waiting_for_input' &&
      stateAfterSetWaiting.pendingQuestion.toolUseId === toolUseID;

    if (!stillCurrent) {
      const sameIdSuccessorTookOver =
        this.pendingResolver !== null && this.pendingResolver !== installedResolver;
      this.logger.warn(
        `AskUserQuestion ${toolUseID}: superseded before the question could be published; ` +
          `dropping the stale question.asked event`
      );
      if (!sameIdSuccessorTookOver) {
        this.trackResolvedQuestion(toolUseID, pendingQuestion, 'cancelled', []);
      }
      resolvePending({
        behavior: 'deny',
        message:
          'Superseded by a newer AskUserQuestion call; that question is now awaiting the user.',
      });
      if (this.pendingResolver === installedResolver) {
        this.pendingResolver = null;
      }
      if (!sameIdSuccessorTookOver) {
        await this.rollbackStaleWaitingState(toolUseID);
      }
      return pending;
    }

    return pending;
  }

  createPreToolUseHook(
    attemptToken?: { isLive(): boolean },
    inputOrigin?: QuestionInputOriginSource
  ): HookCallback {
    const token = attemptToken ?? ATTEMPT_TOKEN_ALWAYS_LIVE;
    return async (input) => {
      const preInput = input as PreToolUseHookInput;
      if (preInput.hook_event_name !== 'PreToolUse' || preInput.tool_name !== 'AskUserQuestion') {
        return {};
      }

      const result = await this.interceptAskUserQuestion(
        preInput.tool_use_id,
        (preInput.tool_input ?? {}) as Record<string, unknown>,
        'pre_tool_use_hook',
        token,
        inputOrigin
      );

      if (result.behavior === 'allow') {
        return {
          hookSpecificOutput: {
            hookEventName: 'PreToolUse' as const,
            permissionDecision: 'allow' as const,
            updatedInput: result.updatedInput,
          },
        };
      }
      return {
        hookSpecificOutput: {
          hookEventName: 'PreToolUse' as const,
          permissionDecision: 'deny' as const,
          permissionDecisionReason: result.message,
        },
      };
    };
  }

  createCanUseToolCallback(
    attemptToken?: { isLive(): boolean },
    inputOrigin?: QuestionInputOriginSource
  ): CanUseTool {
    const token = attemptToken ?? ATTEMPT_TOKEN_ALWAYS_LIVE;
    return async (
      toolName,
      input,
      options: {
        signal: AbortSignal;
        toolUseID: string;
        suggestions?: unknown[];
        blockedPath?: string;
        decisionReason?: string;
        agentID?: string;
        matchedAskRule?: {
          source: string;
          toolName: string;
          ruleContent?: string;
        };
      }
    ): Promise<PermissionResult> => {
      if (toolName !== 'AskUserQuestion') {
        if (options.matchedAskRule) {
          return {
            behavior: 'deny',
            message: `Permission required by ask rule: ${options.matchedAskRule.ruleContent ?? options.matchedAskRule.toolName}`,
          };
        }
        return { behavior: 'allow', updatedInput: input };
      }

      return this.interceptAskUserQuestion(
        options.toolUseID,
        input,
        'can_use_tool',
        token,
        inputOrigin
      );
    };
  }

  async handleQuestionResponse(
    toolUseId: string,
    responses: QuestionDraftResponse[]
  ): Promise<void> {
    await this.settleQuestion(toolUseId, {
      verb: 'respond to',
      noun: 'submit',
      done: 'answered',
      state: 'submitted',
      responses,
      supersededMessage:
        'The query attempt that asked this question was superseded; the answer could not ' +
        'be delivered.',
      result: (pendingQuestion, input) => ({
        behavior: 'allow',
        updatedInput: {
          ...input,
          answers: this.buildAnswers(pendingQuestion, responses, input),
        },
      }),
    });
  }

  async handleQuestionCancel(toolUseId: string): Promise<void> {
    await this.settleQuestion(toolUseId, {
      verb: 'cancel',
      noun: 'cancel',
      done: 'cancelled',
      state: 'cancelled',
      responses: [],
      cancelReason: 'user_cancelled',
      supersededMessage: QUESTION_CANCEL_MESSAGE,
      result: () => ({ behavior: 'deny', message: QUESTION_CANCEL_MESSAGE }),
    });
  }

  private async settleQuestion(toolUseId: string, outcome: QuestionOutcome): Promise<void> {
    const { stateManager } = this.ctx;
    const { verb, noun, done, state, responses } = outcome;
    const currentState = stateManager.getState();

    if (currentState.status !== 'waiting_for_input') {
      throw new Error(
        `Cannot ${verb} question: agent is not waiting for input (status: ${currentState.status})`
      );
    }

    if (currentState.pendingQuestion.toolUseId !== toolUseId) {
      throw new Error(
        `Tool use ID mismatch: expected ${currentState.pendingQuestion.toolUseId}, got ${toolUseId}`
      );
    }

    const pendingQuestion = currentState.pendingQuestion;
    const resolver = this.pendingResolver;
    const matched = resolver?.toolUseId === toolUseId ? resolver : null;
    const recordCancelled = () =>
      this.trackResolvedQuestion(toolUseId, pendingQuestion, 'cancelled', responses);
    const recordDropped = () => {
      if (state === 'submitted') recordCancelled();
    };
    const denySuperseded = async (stale: PendingQuestionResolver) => {
      this.pendingResolver = null;
      stale.resolve({ behavior: 'deny', message: outcome.supersededMessage });
      await this.rollbackStaleWaitingState(toolUseId);
    };

    if (matched && !matched.attemptToken.isLive()) {
      this.logger.warn(
        `AskUserQuestion ${toolUseId}: ${noun} for a superseded attempt; settling the stale ` +
          `callback with deny so the closed query can finish without mutating the ` +
          `successor's state`
      );
      recordCancelled();
      await denySuperseded(matched);
      return;
    }

    const result = outcome.result(pendingQuestion, matched?.input);
    this.trackResolvedQuestion(toolUseId, pendingQuestion, state, responses, outcome.cancelReason);

    if (!matched) {
      if (resolver) {
        this.logger.warn(
          `AskUserQuestion ${toolUseId}: ${noun} for a superseded question; dropping it`
        );
        recordDropped();
        return;
      }
      await this.deliverQueuedAnswer(toolUseId, pendingQuestion, result);
      return;
    }

    try {
      await stateManager.setProcessing(toolUseId, 'streaming');
    } catch (err) {
      matched.resolve({
        behavior: 'deny',
        message: `AskUserQuestion failed to transition; the question was not ${done}.`,
      });
      recordDropped();
      if (this.pendingResolver === matched) {
        this.pendingResolver = null;
      }
      throw err;
    }

    if (this.pendingResolver !== matched) {
      this.logger.warn(
        `AskUserQuestion ${toolUseId}: ${noun} arrived after the question was superseded; dropping it`
      );
      recordDropped();
      const current = this.pendingResolver;
      if (current) {
        try {
          await stateManager.setWaitingForInput(current.pendingQuestion);
        } catch (restoreError) {
          current.resolve({
            behavior: 'deny',
            message: `AskUserQuestion failed to restore the card; the question was not ${done}.`,
          });
          if (this.pendingResolver === current) {
            this.pendingResolver = null;
          }
          throw restoreError;
        }
      }
      return;
    }

    if (!matched.attemptToken.isLive()) {
      this.logger.warn(
        `AskUserQuestion ${toolUseId}: attempt superseded during the processing transition; ` +
          `settling the stale ${noun} with deny`
      );
      recordDropped();
      await denySuperseded(matched);
      return;
    }

    this.pendingResolver = null;
    matched.resolve(result);
  }

  async markQuestionOrphaned(
    telemetryReason: 'agent_session_terminated' | 'rehydrate_failed' = 'agent_session_terminated'
  ): Promise<boolean> {
    const { stateManager } = this.ctx;
    const currentState = stateManager.getState();
    if (currentState.status !== 'waiting_for_input') {
      return false;
    }

    const pendingQuestion = currentState.pendingQuestion;

    this.trackResolvedQuestion(
      pendingQuestion.toolUseId,
      pendingQuestion,
      'cancelled',
      [],
      'agent_session_terminated'
    );

    if (this.pendingResolver) {
      try {
        this.pendingResolver.reject(new Error('Question orphaned: agent session ended'));
      } catch {}
      this.pendingResolver = null;
    }
    this.queuedAnswers.delete(pendingQuestion.toolUseId);

    await stateManager.setIdle();

    this.logger.info(
      `AskUserQuestion ${pendingQuestion.toolUseId} orphaned (telemetryReason=${telemetryReason}); UI card cleaned up`
    );
    return true;
  }

  private buildAnswers(
    pendingQuestion: PendingUserQuestion,
    responses: QuestionDraftResponse[],
    rawInput?: Record<string, unknown>
  ): Record<string, string> {
    const rawQuestions =
      (rawInput?.questions as AskUserQuestionInput['questions'] | undefined) ?? [];
    const answers: Record<string, string> = {};
    for (const response of responses) {
      const question = pendingQuestion.questions[response.questionIndex];
      if (!question) continue;
      const questionText = rawQuestions[response.questionIndex]?.question ?? question.question;

      if (response.customText) {
        answers[questionText] = response.customText;
      } else if (response.selectedLabels.length > 0) {
        answers[questionText] = response.selectedLabels.join(', ');
      }
    }
    return answers;
  }

  private async rollbackStaleWaitingState(toolUseId: string): Promise<void> {
    const { stateManager } = this.ctx;
    const currentState = stateManager.getState();
    const stateOwnedByQuestion =
      (currentState.status === 'waiting_for_input' &&
        currentState.pendingQuestion.toolUseId === toolUseId) ||
      (currentState.status === 'processing' && currentState.messageId === toolUseId);
    if (stateOwnedByQuestion) {
      try {
        await stateManager.setIdle({
          suppressIdleCallback: true,
          suppressDeliveryWaiters: true,
        });
      } catch (idleError) {
        this.logger.warn(
          `AskUserQuestion ${toolUseId}: failed to roll back stale waiting state`,
          idleError
        );
      }
    }
  }

  private async deliverQueuedAnswer(
    toolUseId: string,
    pendingQuestion: PendingUserQuestion,
    result: PermissionResult
  ): Promise<void> {
    const { stateManager, messageQueue, ensureQueryStarted } = this.ctx;

    this.queuedAnswers.set(toolUseId, result);

    try {
      await stateManager.setIdle({ suppressDeliveryWaiters: true });
    } catch (idleError) {
      stateManager.releaseIdleWaiters();
      throw idleError;
    }

    const toolResultText =
      result.behavior === 'allow'
        ? JSON.stringify({
            answers:
              (result.updatedInput as { answers?: Record<string, string> } | undefined)?.answers ??
              {},
          })
        : result.message;

    if (!ensureQueryStarted) {
      this.logger.warn(
        `AskUserQuestion ${toolUseId}: no ensureQueryStarted on context; answer queued only`
      );
      return;
    }

    try {
      await ensureQueryStarted();
      await messageQueue.enqueueWithId(`question-${toolUseId}-${Date.now()}`, [
        {
          type: 'tool_result',
          tool_use_id: toolUseId,
          content: toolResultText,
        },
      ]);
    } catch (error) {
      this.logger.error(
        `AskUserQuestion ${toolUseId}: failed to inject tool_result after restart`,
        error
      );
      try {
        await stateManager.setIdle();
      } catch {}
    }

    this.logger.info(
      `AskUserQuestion ${toolUseId}: queued ${result.behavior} answer + injected tool_result for ${pendingQuestion.questions.length} question(s)`
    );
  }

  private trackResolvedQuestion(
    toolUseId: string,
    pendingQuestion: PendingUserQuestion,
    state: 'submitted' | 'cancelled',
    responses: QuestionDraftResponse[],
    cancelReason?: QuestionCancelReason
  ): void {
    const { session, db } = this.ctx;

    const resolvedQuestions = { ...session.metadata?.resolvedQuestions };
    resolvedQuestions[toolUseId] = {
      question: pendingQuestion,
      state,
      responses,
      resolvedAt: Date.now(),
      ...(state === 'cancelled' && cancelReason ? { cancelReason } : {}),
    };

    const updatedMetadata = { ...session.metadata, resolvedQuestions };
    session.metadata = updatedMetadata;

    db.updateSession(session.id, { metadata: updatedMetadata }).catch((error) =>
      this.logger.error(`Failed to persist resolved question ${toolUseId}:`, error)
    );
  }

  async updateQuestionDraft(draftResponses: QuestionDraftResponse[]): Promise<void> {
    const { stateManager } = this.ctx;
    await stateManager.updateQuestionDraft(draftResponses);
  }

  cleanup(): void {
    if (this.pendingResolver) {
      this.pendingResolver.reject(new Error('Session cleanup'));
      this.pendingResolver = null;
    }
    this.queuedAnswers.clear();
  }

  getQueuedAnswersForTesting(): Map<string, PermissionResult> {
    return new Map(this.queuedAnswers);
  }
}
