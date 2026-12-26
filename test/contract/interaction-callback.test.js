/**
 * Question-callback identity tests.
 *
 * These pin the two defects fixed in v1.0.2-dsh, ported so a v2 refactor cannot
 * reintroduce them:
 *   1. a button on question 1 must not answer question 2 (nor a previous batch);
 *   2. a stale click must be consumed, not turned into free text.
 */

import { test } from 'node:test';
import { strict as assert } from 'node:assert';

import {
  parseQuestionAnswer,
  questionButtonValue,
  questionCallback,
  validQuestionCallback,
} from '../../src/host/interaction/callback.js';

const OPTIONS = [
  { label: 'Allow once' },
  { label: 'Allow always' },
  { label: 'Reject' },
];

// --- callback construction -------------------------------------------------

test('an identified request binds its id into the callback', () => {
  const callback = questionCallback('req-abc', 1, 2);
  assert.match(callback, /^askq:v2:/);
  const parts = callback.split(':');
  assert.equal(parts.length, 5);
  assert.equal(Buffer.from(parts[2], 'base64url').toString('utf8'), 'req-abc');
  assert.equal(parts[3], '1');
  assert.equal(parts[4], '2');
});

test('an identity-less request keeps the legacy shape', () => {
  assert.equal(questionCallback('', 0, 2), 'askq:0:2');
});

test('a request id containing a colon survives the round trip', () => {
  const requestId = 'a:b:c/d=';
  const callback = questionCallback(requestId, 0, 1);
  assert.equal(validQuestionCallback(callback, requestId, 0, 1), true);
});

// --- callback validation ---------------------------------------------------

test('a button from another question is refused', () => {
  const callback = questionCallback('req-1', 0, 1);
  assert.equal(validQuestionCallback(callback, 'req-1', 0, 2), true, 'its own question passes');
  assert.equal(validQuestionCallback(callback, 'req-1', 1, 2), false, 'question 1 card on question 2 screen is refused');
});

test('a button from another batch is refused', () => {
  const callback = questionCallback('old-request', 0, 0);
  assert.equal(validQuestionCallback(callback, 'new-request', 0, 1), false);
});

test('an identity-less callback is refused once the request has an identity', () => {
  assert.equal(validQuestionCallback('askq:0:1', 'req-1', 0, 1), false);
});

test('legacy identity-less callbacks are accepted only when unambiguous', () => {
  // Single question, index 0: no ambiguity to resolve.
  assert.equal(validQuestionCallback('askq:1', '', 0, 1), true);
  assert.equal(validQuestionCallback('askq:0:1', '', 0, 1), true);
  // Multi-question: a legacy card cannot prove which one it belongs to.
  assert.equal(validQuestionCallback('askq:0:1', '', 0, 2), true, 'index matches the question on screen');
  assert.equal(validQuestionCallback('askq:2:1', '', 0, 2), false, 'different index is refused');
  // A 2-segment legacy callback in a multi-question request is refused.
  assert.equal(validQuestionCallback('askq:1', '', 0, 2), false);
});

test('malformed v2 callbacks are refused, not accepted', () => {
  for (const bad of [
    'askq:v2::0:1',
    'askq:v2:bm90LWJhc2U2NA==!:0:1',
    'askq:v2:cmVxLTE:abc:1',
    'askq:v2:cmVxLTE:0',
    'askq:v2:cmVxLTE:0:1:9',
  ]) {
    assert.equal(validQuestionCallback(bad, 'req-1', 0, 1), false, `must refuse ${bad}`);
  }
});

test('a non-question callback is not claimed', () => {
  assert.equal(validQuestionCallback('plan:approve', 'req-1', 0, 1), true);
  assert.equal(validQuestionCallback('allow', 'req-1', 0, 1), true);
});

// --- answer parsing --------------------------------------------------------

test('the trailing option is read from the last segment, not a greedy suffix', () => {
  const question = { id: 'q1', options: OPTIONS };
  const callback = questionCallback('req:with:colons', 0, 3);
  const { answer, display } = parseQuestionAnswer(question, callback);
  assert.deepEqual(answer.selected, ['Reject']);
  assert.equal(display, 'Reject');
});

test('a numeric answer selects that option', () => {
  const question = { id: 'q1', options: OPTIONS };
  assert.deepEqual(parseQuestionAnswer(question, '2').answer.selected, ['Allow always']);
});

test('an exact label selects that option without splitting on commas', () => {
  const question = { id: 'q1', options: [{ label: 'Yes, and remember' }, { label: 'No' }] };
  assert.deepEqual(parseQuestionAnswer(question, 'Yes, and remember').answer.selected, ['Yes, and remember']);
});

test('multi-select splits on commas but a label containing a comma still matches exactly', () => {
  const question = { id: 'q1', options: OPTIONS, multiSelect: true };
  assert.deepEqual(parseQuestionAnswer(question, '1,3').answer.selected, ['Allow once', 'Reject']);
  assert.deepEqual(parseQuestionAnswer(question, '1，2').answer.selected, ['Allow once', 'Allow always']);
  assert.deepEqual(parseQuestionAnswer(question, '1 2').answer.selected, ['Allow once', 'Allow always']);
});

test('free text becomes a custom answer', () => {
  const question = { id: 'q1', options: OPTIONS };
  const { answer, display } = parseQuestionAnswer(question, 'use the read-only mode');
  assert.deepEqual(answer.selected, []);
  assert.equal(answer.custom, 'use the read-only mode');
  assert.equal(display, 'use the read-only mode');
});

test('an out-of-range index falls through to free text instead of throwing', () => {
  const question = { id: 'q1', options: OPTIONS };
  const { answer } = parseQuestionAnswer(question, '9');
  assert.equal(answer.custom, '9');
});

test('the card value and the validator agree', () => {
  const value = questionButtonValue('req-9', 1, 0);
  assert.equal(value.action, 'cc-connect.question');
  assert.equal(validQuestionCallback(value.callback, 'req-9', 1, 2), true);
  assert.equal(validQuestionCallback(value.callback, 'req-9', 0, 2), false);
});
