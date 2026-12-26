/**
 * Interaction state machine: permission requests and AskUserQuestion batches.
 *
 * Ports v1 `core/engine.go`'s pending-interaction handling and fixes the two gaps
 * the v1.0.2 audit recorded:
 *
 *  - **Submit failure preserved the question.** v1 cleared `state.pending` even when
 *    the submit failed, so the user could not retry while the desktop was still
 *    waiting for the same request. Here a failed submit leaves the pending intact
 *    and reports why.
 *  - **Multi-question confirmation was never migrated.** v1's hook had a summary
 *    card ("Q1 → A1 … [Submit] / [Re-answer Q2]") that the Go engine never grew. For
 *    a batch of two or more questions this manager requires an explicit submit; a
 *    single question still submits immediately, because one extra tap on the most
 *    common flow is a real cost.
 *
 * A stale answer is *consumed and ignored*, never turned into free text: the caller
 * distinguishes `{accepted: false}` from a thrown error for exactly that reason.
 */

import { EventType } from '../events.js';
import { parseQuestionAnswer, questionCallback, questionButtonValue, validQuestionCallback } from './callback.js';

/** A batch of 2+ questions needs an explicit confirmation before it is submitted. */
export const CONFIRM_MIN_QUESTIONS = 2;

const DEFAULT_TIMEOUT_MS = 30 * 60 * 1000;

/** @typedef {'permission'|'question'|'plan'} InteractionKind */

export function createInteractionManager(options = {}) {
  const now = typeof options.now === 'function' ? options.now : Date.now;
  const timeoutMs = Number.isFinite(options.timeoutMs) ? options.timeoutMs : DEFAULT_TIMEOUT_MS;

  let pending = null;

  function fresh(entry) {
    return entry !== null && now() < entry.expiresAt;
  }

  /** Drop an expired request. Returns the entry that was dropped, if any. */
  function expireIfStale() {
    if (pending === null) return null;
    if (fresh(pending)) return null;
    const dropped = pending;
    pending = null;
    return dropped;
  }

  return {
    /**
     * Register a new interaction, replacing any previous one.
     *
     * Replacement is intentional and logged by the caller: two simultaneous pending
     * requests cannot both own the chat's next reply.
     *
     * @param {object} request
     * @param {string} request.requestId
     * @param {string} [request.sessionId]
     * @param {string} [request.chatId]
     * @param {InteractionKind} [request.kind]
     * @param {string} [request.toolName]
     * @param {{id: string, question: string, options: {label: string, description?: string}[],
     *          multiSelect?: boolean, detail?: string, header?: string}[]} [request.questions]
     * @param {string} [request.approveLabel] the label that approves a plan review
     * @returns {object} the pending entry
     */
    register(request) {
      if (typeof request?.requestId !== 'string' || request.requestId === '') {
        throw new Error('interaction: register needs a request id');
      }
      const questions = Array.isArray(request.questions) ? request.questions : [];
      const kind = request.kind ?? (questions.length > 0 ? 'question' : 'permission');
      const at = now();
      pending = {
        requestId: request.requestId,
        sessionId: request.sessionId ?? '',
        chatId: request.chatId ?? '',
        kind,
        toolName: request.toolName ?? '',
        approveLabel: request.approveLabel ?? '',
        questions,
        answers: questions.map(() => null),
        reAsking: questions.map(() => false),
        sentAt: at,
        expiresAt: at + timeoutMs,
      };
      return this.current();
    },

    /** The live pending entry, or null when none or expired. */
    current() {
      expireIfStale();
      if (pending === null) return null;
      return {
        ...pending,
        questions: pending.questions.map((question) => ({ ...question })),
        answers: pending.answers.map((answer) => (answer === null ? null : [...answer])),
      };
    },

    /** Explicit expiry sweep; returns the dropped entry so the caller can settle it. */
    sweep() {
      return expireIfStale();
    },

    /** Forget everything, e.g. after the request was answered on the desktop. */
    clear(requestId) {
      if (pending === null) return false;
      if (requestId !== undefined && pending.requestId !== requestId) return false;
      pending = null;
      return true;
    },

    /** Index of the question the chat is currently waiting on, or -1. */
    currentQuestionIndex() {
      expireIfStale();
      if (pending === null) return -1;
      const index = pending.answers.findIndex((answer, i) => answer === null || pending.reAsking[i]);
      return index === -1 ? -1 : index;
    },

    /** Button value for the question currently on screen (null when none). */
    buttonValue(questionIndex, optionIndex) {
      expireIfStale();
      if (pending === null) return null;
      return questionButtonValue(pending.requestId, questionIndex, optionIndex);
    },

    /** Every option button for one question, ready for the card builder. */
    questionButtons(questionIndex) {
      expireIfStale();
      if (pending === null) return [];
      const question = pending.questions[questionIndex];
      if (question === undefined) return [];
      return (question.options ?? []).map((option, optionIndex) => ({
        label: option.label,
        description: option.description,
        callback: questionCallback(pending.requestId, questionIndex, optionIndex + 1),
      }));
    },

    /**
     * Apply one answer.
     *
     * `input` is either a callback id or free text. A callback that cannot prove it
     * belongs to the pending request — or to the question on screen — is refused with
     * `{accepted: false}` so the caller can consume it silently instead of feeding it
     * to the free-text path.
     *
     * @param {string} requestId
     * @param {number} questionIndex
     * @param {string} input
     */
    answer(requestId, questionIndex, input) {
      expireIfStale();
      if (pending === null) return { accepted: false, reason: 'no-pending' };
      if (pending.requestId !== requestId) return { accepted: false, reason: 'stale-request' };
      if (questionIndex !== this.currentQuestionIndex()) {
        return { accepted: false, reason: 'not-current-question' };
      }
      if (!validQuestionCallback(input, pending.requestId, questionIndex, pending.questions.length)) {
        return { accepted: false, reason: 'callback-mismatch' };
      }
      const question = pending.questions[questionIndex];
      if (question === undefined) return { accepted: false, reason: 'no-such-question' };

      const { answer, display } = parseQuestionAnswer(question, input);
      pending.answers[questionIndex] = answer.selected.length > 0
        ? answer.selected
        : [answer.custom ?? ''];
      pending.reAsking[questionIndex] = false;
      return { accepted: true, display, questionIndex };
    },

    /**
     * Apply an answer that was already parsed.
     *
     * The Feishu bridge parses free text itself (it has the question object in
     * hand), so it must not have to smuggle the value back through the callback
     * grammar just to reach `answer`. The identity checks are the same ones.
     *
     * @param {string} requestId
     * @param {number} questionIndex
     * @param {{id: string, selected?: string[], custom?: string}} answer
     */
    answerWithValue(requestId, questionIndex, answer) {
      expireIfStale();
      if (pending === null) return { accepted: false, reason: 'no-pending' };
      if (pending.requestId !== requestId) return { accepted: false, reason: 'stale-request' };
      if (questionIndex !== this.currentQuestionIndex()) {
        return { accepted: false, reason: 'not-current-question' };
      }
      const question = pending.questions[questionIndex];
      if (question === undefined) return { accepted: false, reason: 'no-such-question' };
      if (answer?.id !== question.id) return { accepted: false, reason: 'wrong-question-id' };
      const selected = Array.isArray(answer.selected)
        ? answer.selected.filter((value) => typeof value === 'string')
        : [];
      const custom = typeof answer.custom === 'string' ? answer.custom : '';
      pending.answers[questionIndex] = selected.length > 0 ? [...selected] : [custom];
      pending.reAsking[questionIndex] = false;
      return {
        accepted: true,
        display: pending.answers[questionIndex].join(', '),
        questionIndex,
      };
    },

    /** Does this batch need the summary card before submitting? */    needsConfirmation() {
      expireIfStale();
      if (pending === null) return false;
      if (pending.kind !== 'question') return false;
      return pending.questions.length >= CONFIRM_MIN_QUESTIONS;
    },

    /**
     * The summary rows for the confirmation card.
     * @returns {{question: string, answer: string, index: number}[]}
     */
    summary() {
      expireIfStale();
      if (pending === null) return [];
      return pending.questions.map((question, index) => ({
        index,
        question: question.question ?? '',
        answer: (pending.answers[index] ?? []).join(', '),
      }));
    },

    /** Put one already-answered question back in the queue (the 「重答」 button). */
    reAnswer(requestId, questionIndex) {
      expireIfStale();
      if (pending === null || pending.requestId !== requestId) return false;
      if (pending.questions[questionIndex] === undefined) return false;
      pending.answers[questionIndex] = null;
      pending.reAsking[questionIndex] = true;
      return true;
    },

    /** True once every question has an answer. */
    allAnswered() {
      expireIfStale();
      if (pending === null) return false;
      return pending.answers.every((answer) => answer !== null);
    },

    /**
     * Submit the batch through the caller's transport.
     *
     * On failure the pending request is **kept**, so the user can simply answer
     * again — the desktop is still waiting for the same request and would otherwise
     * be stranded with no way to reply.
     *
     * @param {string} requestId
     * @param {(entry: object) => Promise<void>} submit
     * @returns {Promise<{ok: boolean, error?: string}>}
     */
    async submit(requestId, submit) {
      expireIfStale();
      if (pending === null) return { ok: false, error: 'no pending request' };
      if (pending.requestId !== requestId) return { ok: false, error: 'stale request' };
      if (pending.kind === 'question' && !this.allAnswered()) {
        return { ok: false, error: 'not every question is answered' };
      }
      const snapshot = {
        requestId: pending.requestId,
        sessionId: pending.sessionId,
        chatId: pending.chatId,
        kind: pending.kind,
        toolName: pending.toolName,
        approveLabel: pending.approveLabel,
        questions: pending.questions.map((question) => ({ ...question })),
        answers: pending.answers.map((answer) => (answer === null ? null : [...answer])),
      };
      try {
        await submit(snapshot);
      } catch (error) {
        return { ok: false, error: error instanceof Error ? error.message : String(error) };
      }
      // Only a successful submit consumes the pending request.
      if (pending !== null && pending.requestId === requestId) pending = null;
      return { ok: true };
    },

    /** A permission/plan decision, which has no question list. */
    async decide(requestId, allow, approve) {
      expireIfStale();
      if (pending === null) return { ok: false, error: 'no pending request' };
      if (pending.requestId !== requestId) return { ok: false, error: 'stale request' };
      const entry = {
        requestId: pending.requestId,
        sessionId: pending.sessionId,
        kind: pending.kind,
        toolName: pending.toolName,
        allow: allow === true,
        approveLabel: pending.approveLabel || approve || 'Approve',
      };
      if (pending !== null && pending.requestId === requestId) pending = null;
      return { ok: true, entry };
    },
  };
}

/** Event types used by the interaction cards, exported so builders agree. */
export const InteractionType = Object.freeze({
  Permission: EventType.PermissionRequest,
  Question: 'question',
  Plan: 'plan',
});
