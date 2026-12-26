/**
 * Interaction state machine tests.
 *
 * Pins the two v1.0.2 fixes plus the multi-question flow that v1 never migrated.
 */

import { test } from 'node:test';
import { strict as assert } from 'node:assert';

import { CONFIRM_MIN_QUESTIONS, createInteractionManager } from '../../src/host/interaction/manager.js';

const OPTIONS = [{ label: 'Allow once' }, { label: 'Allow always' }, { label: 'Reject' }];

const ONE_QUESTION = [{
  id: 'q1',
  question: 'May I write the file?',
  options: OPTIONS,
}];

const TWO_QUESTIONS = [
  { id: 'q1', question: 'Which mode?', options: OPTIONS },
  { id: 'q2', question: 'Which branch?', options: [{ label: 'main' }, { label: 'dev' }] },
];

function manager(options = {}) {
  return createInteractionManager({ now: () => 1000, ...options });
}

// --- registration & expiry -------------------------------------------------

test('a registered request is current and reports its questions', () => {
  const interactions = manager();
  const entry = interactions.register({ requestId: 'req-1', questions: ONE_QUESTION });
  assert.equal(entry.requestId, 'req-1');
  assert.equal(entry.questions.length, 1);
  assert.deepEqual(entry.answers, [null]);
  assert.equal(interactions.currentQuestionIndex(), 0);
});

test('a request without an id is refused', () => {
  assert.throws(() => manager().register({ questions: ONE_QUESTION }), /needs a request id/);
});

test('a permission request defaults to kind=permission and has no questions', () => {
  const interactions = manager();
  const entry = interactions.register({ requestId: 'req-p', toolName: 'Write' });
  assert.equal(entry.kind, 'permission');
  assert.equal(entry.questions.length, 0);
  assert.equal(interactions.needsConfirmation(), false);
});

test('an expired request disappears and is reported by sweep', () => {
  let clock = 1_000;
  const interactions = createInteractionManager({ now: () => clock, timeoutMs: 500 });
  interactions.register({ requestId: 'req-1', questions: ONE_QUESTION });
  clock = 1_600;
  assert.equal(interactions.current(), null);
  assert.equal(interactions.currentQuestionIndex(), -1);
});

test('sweep returns the entry it dropped so the caller can settle it', () => {
  let clock = 1_000;
  const interactions = createInteractionManager({ now: () => clock, timeoutMs: 500 });
  interactions.register({ requestId: 'req-1', questions: ONE_QUESTION });
  assert.equal(interactions.sweep(), null, 'a fresh request is not swept');
  clock = 1_600;
  assert.equal(interactions.sweep().requestId, 'req-1');
  assert.equal(interactions.sweep(), null, 'sweeping twice is a no-op');
});

// --- answering -------------------------------------------------------------

test('a callback for the current question is applied', () => {
  const interactions = manager();
  interactions.register({ requestId: 'req-1', questions: TWO_QUESTIONS });
  const buttons = interactions.questionButtons(0);
  assert.equal(buttons.length, 3);

  const result = interactions.answer('req-1', 0, buttons[1].callback);
  assert.equal(result.accepted, true);
  assert.equal(result.display, 'Allow always');
});

test('a button from a different request is refused, not treated as text', () => {
  const interactions = manager();
  interactions.register({ requestId: 'req-new', questions: ONE_QUESTION });
  const older = createInteractionManager({ now: () => 1000 });
  older.register({ requestId: 'req-old', questions: ONE_QUESTION });
  const staleCallback = older.questionButtons(0)[0].callback;

  const result = interactions.answer('req-new', 0, staleCallback);
  assert.equal(result.accepted, false);
  assert.equal(result.reason, 'callback-mismatch');
  assert.equal(interactions.currentQuestionIndex(), 0, 'the pending question is untouched');
});

test('a button for a later question cannot answer the current one', () => {
  const interactions = manager();
  interactions.register({ requestId: 'req-1', questions: TWO_QUESTIONS });
  const q1Callback = interactions.questionButtons(1)[0].callback;

  const result = interactions.answer('req-1', 0, q1Callback);
  assert.equal(result.accepted, false);
  assert.equal(result.reason, 'callback-mismatch');
});

test('free text answers the current question', () => {
  const interactions = manager();
  interactions.register({ requestId: 'req-1', questions: ONE_QUESTION });
  const result = interactions.answer('req-1', 0, 'use read-only, please');
  assert.equal(result.accepted, true);
  assert.equal(result.display, 'use read-only, please');
});

test('answering advances to the next unanswered question', () => {
  const interactions = manager();
  interactions.register({ requestId: 'req-1', questions: TWO_QUESTIONS });
  interactions.answer('req-1', 0, interactions.questionButtons(0)[0].callback);
  assert.equal(interactions.currentQuestionIndex(), 1);
});

test('answering with no pending request is refused', () => {
  const result = manager().answer('req-1', 0, '1');
  assert.equal(result.accepted, false);
  assert.equal(result.reason, 'no-pending');
});

// --- multi-question confirmation -------------------------------------------

test('a single question submits without a confirmation step', () => {
  const interactions = manager();
  interactions.register({ requestId: 'req-1', questions: ONE_QUESTION });
  assert.equal(CONFIRM_MIN_QUESTIONS, 2);
  assert.equal(interactions.needsConfirmation(), false);
});

test('two or more questions require confirmation', () => {
  const interactions = manager();
  interactions.register({ requestId: 'req-1', questions: TWO_QUESTIONS });
  assert.equal(interactions.needsConfirmation(), true);
});

test('the summary lists every question with its answer', () => {
  const interactions = manager();
  interactions.register({ requestId: 'req-1', questions: TWO_QUESTIONS });
  interactions.answer('req-1', 0, interactions.questionButtons(0)[2].callback);
  interactions.answer('req-1', 1, interactions.questionButtons(1)[0].callback);

  assert.deepEqual(interactions.summary(), [
    { index: 0, question: 'Which mode?', answer: 'Reject' },
    { index: 1, question: 'Which branch?', answer: 'main' },
  ]);
});

test('re-answering one question reopens only that question', () => {
  const interactions = manager();
  interactions.register({ requestId: 'req-1', questions: TWO_QUESTIONS });
  interactions.answer('req-1', 0, interactions.questionButtons(0)[0].callback);
  interactions.answer('req-1', 1, interactions.questionButtons(1)[0].callback);
  assert.equal(interactions.allAnswered(), true);

  assert.equal(interactions.reAnswer('req-1', 0), true);
  assert.equal(interactions.allAnswered(), false);
  assert.equal(interactions.currentQuestionIndex(), 0, 'only question 0 is reopened');

  // The other answer survives the re-ask.
  assert.deepEqual(interactions.current().answers[1], ['main']);
});

test('re-answering an unknown request or question is refused', () => {
  const interactions = manager();
  interactions.register({ requestId: 'req-1', questions: TWO_QUESTIONS });
  assert.equal(interactions.reAnswer('req-other', 0), false);
  assert.equal(interactions.reAnswer('req-1', 9), false);
});

test('a re-asked question accepts a new answer', () => {
  const interactions = manager();
  interactions.register({ requestId: 'req-1', questions: TWO_QUESTIONS });
  interactions.answer('req-1', 0, interactions.questionButtons(0)[0].callback);
  interactions.answer('req-1', 1, interactions.questionButtons(1)[0].callback);
  interactions.reAnswer('req-1', 1);

  const result = interactions.answer('req-1', 1, interactions.questionButtons(1)[1].callback);
  assert.equal(result.accepted, true);
  assert.deepEqual(interactions.summary()[1].answer, 'dev');
});

// --- submit ----------------------------------------------------------------

test('a successful submit consumes the pending request', async () => {
  const interactions = manager();
  interactions.register({ requestId: 'req-1', questions: ONE_QUESTION });
  interactions.answer('req-1', 0, '1');

  const seen = [];
  const result = await interactions.submit('req-1', async (entry) => { seen.push(entry); });
  assert.equal(result.ok, true);
  assert.equal(seen.length, 1);
  assert.deepEqual(seen[0].answers, [['Allow once']]);
  assert.equal(interactions.current(), null);
});

test('a FAILED submit keeps the pending request so the user can retry', async () => {
  // The v1 defect: clearing pending on failure stranded the desktop, which was
  // still waiting for the same request.
  const interactions = manager();
  interactions.register({ requestId: 'req-1', questions: ONE_QUESTION });
  interactions.answer('req-1', 0, '1');

  const result = await interactions.submit('req-1', async () => { throw new Error('transport down'); });
  assert.equal(result.ok, false);
  assert.match(result.error, /transport down/);

  const still = interactions.current();
  assert.notEqual(still, null, 'the question must survive a failed submit');
  assert.equal(still.requestId, 'req-1');
  assert.deepEqual(still.answers, [['Allow once']], 'the answer survives too');

  // And a retry can succeed.
  assert.equal((await interactions.submit('req-1', async () => {})).ok, true);
  assert.equal(interactions.current(), null);
});

test('a submit with unanswered questions is refused', async () => {
  const interactions = manager();
  interactions.register({ requestId: 'req-1', questions: TWO_QUESTIONS });
  const result = await interactions.submit('req-1', async () => {});
  assert.equal(result.ok, false);
  assert.match(result.error, /not every question/);
});

test('submitting a stale request is refused', async () => {
  const interactions = manager();
  interactions.register({ requestId: 'req-1', questions: ONE_QUESTION });
  interactions.answer('req-1', 0, '1');
  const result = await interactions.submit('req-other', async () => {});
  assert.equal(result.ok, false);
  assert.match(result.error, /stale/);
});

// --- permission decisions --------------------------------------------------

test('a permission decision clears the request', async () => {
  const interactions = manager();
  interactions.register({ requestId: 'req-p', toolName: 'Write' });
  const result = await interactions.decide('req-p', true);
  assert.equal(result.ok, true);
  assert.equal(result.entry.allow, true);
  assert.equal(result.entry.toolName, 'Write');
  assert.equal(interactions.current(), null);
});

test('a plan decision carries the approve label', async () => {
  const interactions = manager();
  interactions.register({ requestId: 'req-plan', kind: 'plan', approveLabel: 'Approve plan' });
  const result = await interactions.decide('req-plan', true);
  assert.equal(result.entry.approveLabel, 'Approve plan');
});

test('a stale permission decision is refused', async () => {
  const interactions = manager();
  interactions.register({ requestId: 'req-p' });
  const result = await interactions.decide('req-old', true);
  assert.equal(result.ok, false);
});

// --- clearing --------------------------------------------------------------

test('clear only removes the named request', () => {
  const interactions = manager();
  interactions.register({ requestId: 'req-1', questions: ONE_QUESTION });
  assert.equal(interactions.clear('req-other'), false);
  assert.notEqual(interactions.current(), null);
  assert.equal(interactions.clear('req-1'), true);
  assert.equal(interactions.current(), null);
});
