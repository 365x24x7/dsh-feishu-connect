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

  /**
   * requestId → pending request. Several sessions can wait at once; a click or
   * answer is always resolved against the request named by its callback, never
   * against whichever request happened to register last.
   */
  const pending = new Map();
  let currentId = '';

  function fresh(entry) {
    return entry !== null && now() < entry.expiresAt;
  }

  function lastId() {
    const ids = [...pending.keys()];
    return ids.length === 0 ? '' : ids[ids.length - 1];
  }

  /** Drop expired requests. Returns the last entry that was dropped, if any. */
  function expireIfStale() {
    let dropped = null;
    for (const [id, entry] of [...pending.entries()]) {
      if (fresh(entry)) continue;
      pending.delete(id);
      if (currentId === id) currentId = lastId();
      dropped = entry;
    }
    return dropped;
  }

  function entryFor(requestId) {
    expireIfStale();
    const id = requestId === undefined ? currentId : String(requestId);
    return pending.get(id) ?? null;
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
      const entry = {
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
      // Re-registering the same id must make it newest again.
      pending.delete(request.requestId);
      pending.set(request.requestId, entry);
      currentId = request.requestId;
      return this.current();
    },

    /** The live pending entry, or null when none or expired. */
    current(requestId) {
      const pendingEntry = entryFor(requestId);
      if (pendingEntry === null) return null;
      return {
        ...pendingEntry,
        questions: pendingEntry.questions.map((question) => ({ ...question })),
        answers: pendingEntry.answers.map((answer) => (answer === null ? null : [...answer])),
      };
    },

    /** Explicit expiry sweep; returns the dropped entry so the caller can settle it. */
    sweep() {
      return expireIfStale();
    },

    /** Forget everything, e.g. after the request was answered on the desktop. */
    clear(requestId) {
      if (requestId === undefined) {
        const had = pending.size > 0;
        pending.clear();
        currentId = '';
        return had;
      }
      if (!pending.has(requestId)) return false;
      pending.delete(requestId);
      if (currentId === requestId) currentId = lastId();
      return true;
    },

    /** Index of the question the chat is currently waiting on, or -1. */
    currentQuestionIndex(requestId) {
      const pendingEntry = entryFor(requestId);
      if (pendingEntry === null) return -1;
      const index = pendingEntry.answers.findIndex((answer, i) => answer === null || pendingEntry.reAsking[i]);
      return index === -1 ? -1 : index;
    },

    /** Button value for the question currently on screen (null when none). */
    buttonValue(questionIndex, optionIndex, requestId) {
      const pendingEntry = entryFor(requestId);
      if (pendingEntry === null) return null;
      return questionButtonValue(pendingEntry.requestId, questionIndex, optionIndex);
    },

    /** Every option button for one question, ready for the card builder. */
    questionButtons(questionIndex, requestId) {
      const pendingEntry = entryFor(requestId);
      if (pendingEntry === null) return [];
      const question = pendingEntry.questions[questionIndex];
      if (question === undefined) return [];
      return (question.options ?? []).map((option, optionIndex) => ({
        label: option.label,
        description: option.description,
        callback: questionCallback(pendingEntry.requestId, questionIndex, optionIndex + 1),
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
      const pendingEntry = entryFor(requestId);
      if (pendingEntry === null) {
        return { accepted: false, reason: pending.size > 0 ? 'stale-request' : 'no-pending' };
      }
      if (questionIndex !== this.currentQuestionIndex(requestId)) {
        return { accepted: false, reason: 'not-current-question' };
      }
      if (!validQuestionCallback(input, pendingEntry.requestId, questionIndex, pendingEntry.questions.length)) {
        return { accepted: false, reason: 'callback-mismatch' };
      }
      const question = pendingEntry.questions[questionIndex];
      if (question === undefined) return { accepted: false, reason: 'no-such-question' };

      const { answer, display } = parseQuestionAnswer(question, input);
      pendingEntry.answers[questionIndex] = answer.selected.length > 0
        ? answer.selected
        : [answer.custom ?? ''];
      pendingEntry.reAsking[questionIndex] = false;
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
      const pendingEntry = entryFor(requestId);
      if (pendingEntry === null) {
        return { accepted: false, reason: pending.size > 0 ? 'stale-request' : 'no-pending' };
      }
      if (questionIndex !== this.currentQuestionIndex(requestId)) {
        return { accepted: false, reason: 'not-current-question' };
      }
      const question = pendingEntry.questions[questionIndex];
      if (question === undefined) return { accepted: false, reason: 'no-such-question' };
      if (answer?.id !== question.id) return { accepted: false, reason: 'wrong-question-id' };
      const selected = Array.isArray(answer.selected)
        ? answer.selected.filter((value) => typeof value === 'string')
        : [];
      const custom = typeof answer.custom === 'string' ? answer.custom : '';
      pendingEntry.answers[questionIndex] = selected.length > 0 ? [...selected] : [custom];
      pendingEntry.reAsking[questionIndex] = false;
      return {
        accepted: true,
        display: pendingEntry.answers[questionIndex].join(', '),
        questionIndex,
      };
    },

    /** Does this batch need the summary card before submitting? */
    needsConfirmation(requestId) {
      const pendingEntry = entryFor(requestId);
      if (pendingEntry === null) return false;
      if (pendingEntry.kind !== 'question') return false;
      return pendingEntry.questions.length >= CONFIRM_MIN_QUESTIONS;
    },

    /**
     * The summary rows for the confirmation card.
     * @returns {{question: string, answer: string, index: number}[]}
     */
    summary(requestId) {
      const pendingEntry = entryFor(requestId);
      if (pendingEntry === null) return [];
      return pendingEntry.questions.map((question, index) => ({
        index,
        question: question.question ?? '',
        answer: (pendingEntry.answers[index] ?? []).join(', '),
      }));
    },

    /** Put one already-answered question back in the queue (the 「重答」 button). */
    reAnswer(requestId, questionIndex) {
      const pendingEntry = entryFor(requestId);
      if (pendingEntry === null) return false;
      if (pendingEntry.questions[questionIndex] === undefined) return false;
      pendingEntry.answers[questionIndex] = null;
      pendingEntry.reAsking[questionIndex] = true;
      return true;
    },

    /** True once every question has an answer. */
    allAnswered(requestId) {
      const pendingEntry = entryFor(requestId);
      if (pendingEntry === null) return false;
      return pendingEntry.answers.every((answer) => answer !== null);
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
      const pendingEntry = entryFor(requestId);
      if (pendingEntry === null) return { ok: false, error: pending.size > 0 ? 'stale request' : 'no pending request' };
      if (pendingEntry.kind === 'question' && !this.allAnswered(requestId)) {
        return { ok: false, error: 'not every question is answered' };
      }
      const snapshot = {
        requestId: pendingEntry.requestId,
        sessionId: pendingEntry.sessionId,
        chatId: pendingEntry.chatId,
        kind: pendingEntry.kind,
        toolName: pendingEntry.toolName,
        approveLabel: pendingEntry.approveLabel,
        questions: pendingEntry.questions.map((question) => ({ ...question })),
        answers: pendingEntry.answers.map((answer) => (answer === null ? null : [...answer])),
      };
      try {
        await submit(snapshot);
      } catch (error) {
        return { ok: false, error: error instanceof Error ? error.message : String(error) };
      }
      // Only a successful submit consumes the pending request.
      if (pending.get(requestId) === pendingEntry) this.clear(requestId);
      return { ok: true };
    },

    /** A permission/plan decision, which has no question list. */
    async decide(requestId, allow, approve) {
      const pendingEntry = entryFor(requestId);
      if (pendingEntry === null) return { ok: false, error: pending.size > 0 ? 'stale request' : 'no pending request' };
      const entry = {
        requestId: pendingEntry.requestId,
        sessionId: pendingEntry.sessionId,
        kind: pendingEntry.kind,
        toolName: pendingEntry.toolName,
        allow: allow === true,
        approveLabel: pendingEntry.approveLabel || approve || 'Approve',
      };
      this.clear(requestId);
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
