/**
 * Follow-protocol mapper regression tests.
 *
 * These are the v1 Go tests from agent/dsh/map_stream_regression_test.go ported
 * assertion-for-assertion. They pin the behaviour that the progress card's
 * 「思考」 section depends on, so a future refactor cannot silently reintroduce
 * the "reading the delta from the outer frame" bug.
 */

import { test } from 'node:test';
import { strict as assert } from 'node:assert';

import { EventType } from '../../src/host/events.js';
import {
  createFollowState,
  mapFollow,
} from '../../src/host/session/mapper.js';

// Frames follow the installed Host's SessionFollowFrame schema: the LLM delta is
// nested in frame.chunk, while start/end are lifecycle markers. Reading the delta
// from the frame itself silently dropped every streamed reasoning and text
// fragment — the progress card kept its tools and updates but lost the
// 「思考」 section entirely.
test('a chunked Host frame restores streamed thinking and text', () => {
  const state = createFollowState();
  let streamedThinking = 0;
  let streamedText = 0;
  const frames = [
    { raw: '{"type":"assistant-stream","frame":{"type":"start","attemptId":"a","revision":1,"startedAfterSeq":0,"turn":1,"step":1}}', type: '', text: '' },
    { raw: '{"type":"assistant-stream","frame":{"type":"chunk","attemptId":"a","revision":2,"index":0,"time":1,"chunk":{"type":"reasoning-delta","index":0,"text":"先检查协议"}}}', type: EventType.Thinking, text: '先检查协议' },
    { raw: '{"type":"assistant-stream","frame":{"type":"chunk","attemptId":"a","revision":3,"index":1,"time":2,"chunk":{"type":"text-delta","index":1,"text":"正在检查"}}}', type: EventType.Text, text: '正在检查' },
    // Settlement of the attempt that was already streamed stays silent: the
    // live fragments carried this content.
    { raw: '{"type":"event","event":{"type":"assistant/message","data":{"message":{"content":[{"type":"reasoning","text":"先检查协议"},{"type":"text","text":"正在检查"}]}}}}', type: '', text: '' },
    { raw: '{"type":"assistant-stream","frame":{"type":"end","attemptId":"a","revision":4,"index":2,"outcome":{"kind":"committed","eventType":"assistant/message","seq":1}}}', type: '', text: '' },
    { raw: '{"type":"assistant-stream","frame":{"type":"start","attemptId":"b","revision":5,"startedAfterSeq":1,"turn":1,"step":2}}', type: '', text: '' },
    // A later step in the same turn must still fall back to durable content.
    { raw: '{"type":"event","event":{"type":"assistant/message","data":{"message":{"content":[{"type":"reasoning","text":"第二步思考"},{"type":"text","text":"最终答复"}]}}}}', type: EventType.Thinking, text: '第二步思考' },
  ];

  for (const [i, frame] of frames.entries()) {
    const { events, snapshot } = mapFollow(frame.raw, state);
    assert.equal(snapshot, false, `frame ${i} unexpectedly snapshot`);
    if (frame.type === '') {
      assert.deepEqual(events, [], `frame ${i}: unexpected events ${JSON.stringify(events)}`);
      continue;
    }
    assert.ok(events.length > 0, `frame ${i}: no events, want ${frame.type} ${frame.text}`);
    assert.equal(events[0].type, frame.type, `frame ${i}: wrong type`);
    assert.equal(events[0].content, frame.text, `frame ${i}: wrong content`);
    if (frame.type === EventType.Thinking) streamedThinking += 1;
    if (frame.type === EventType.Text) streamedText += 1;
    if (i === 6) {
      assert.equal(events.length, 2, 'second message lost its text event');
      assert.equal(events[1].type, EventType.Text);
      assert.equal(events[1].content, '最终答复');
    }
  }
  // Positive control: the loop asserted real content, not a fencepost that
  // would pass on an empty event list.
  assert.equal(streamedThinking, 2, 'streamed thinking count changed');
  assert.equal(streamedText, 1, 'streamed text count changed');
});

// Streamed reasoning must not suppress the durable answer that follows it.
test('streamed thinking does not suppress the durable answer', () => {
  const state = createFollowState();
  let result = mapFollow('{"type":"assistant-stream","frame":{"type":"chunk","chunk":{"type":"reasoning-delta","text":"plan"}}}', state);
  assert.equal(result.events.length, 1);
  assert.equal(result.events[0].type, EventType.Thinking);

  result = mapFollow('{"type":"event","event":{"type":"assistant/message","data":{"message":{"content":[{"type":"reasoning","text":"plan"},{"type":"text","text":"answer"}]}}}}', state);
  assert.equal(result.events.length, 1, `expected only the answer, got ${JSON.stringify(result.events)}`);
  assert.equal(result.events[0].type, EventType.Text);
  assert.equal(result.events[0].content, 'answer');
});

// The durable fallback resets per message, so a tool-using turn with several
// steps does not lose every step after the first.
test('durable fallback is per message, not per turn', () => {
  const state = createFollowState();
  for (const text of ['first', 'second']) {
    const { events } = mapFollow(`{"type":"event","event":{"type":"assistant/message","data":{"text":${JSON.stringify(text)}}}}`, state);
    assert.equal(events.length, 1, `message ${text}: ${JSON.stringify(events)}`);
    assert.equal(events[0].type, EventType.Text);
    assert.equal(events[0].content, text);
  }
});

// A streamed answer must not swallow the durable reasoning of the same message.
test('streamed text keeps the durable reasoning of the same message', () => {
  const state = createFollowState();
  mapFollow('{"type":"assistant-stream","frame":{"type":"chunk","chunk":{"type":"text-delta","text":"answer"}}}', state);
  const { events } = mapFollow('{"type":"event","event":{"type":"assistant/message","data":{"message":{"content":[{"type":"reasoning","text":"plan"},{"type":"text","text":"answer"}]}}}}', state);
  assert.equal(events.length, 1, `reasoning fallback: ${JSON.stringify(events)}`);
  assert.equal(events[0].type, EventType.Thinking);
  assert.equal(events[0].content, 'plan');
});

test('non-content chunks stay silent and do not set the streamed flags', () => {
  const chunks = [
    '{"type":"reasoning-delta","text":""}',
    '{"type":"text-delta","text":""}',
    '{"type":"usage","usage":{}}',
    '{"type":"tool-call-delta","name":"write","argumentsDelta":"{}"}',
  ];
  for (const chunk of chunks) {
    const state = createFollowState();
    const { events } = mapFollow(`{"type":"assistant-stream","frame":{"type":"chunk","chunk":${chunk}}}`, state);
    assert.deepEqual(events, [], `chunk ${chunk}: ${JSON.stringify(events)}`);
    assert.equal(state.streamedText, false, `chunk ${chunk} set streamedText`);
    assert.equal(state.streamedThinking, false, `chunk ${chunk} set streamedThinking`);
  }
});

test('a snapshot is acknowledged and never replayed', () => {
  const state = createFollowState();
  const { events, snapshot } = mapFollow({ type: 'snapshot', records: [] }, state);
  assert.equal(snapshot, true);
  assert.deepEqual(events, []);
});

test('tool and turn events still map', () => {
  const state = createFollowState();

  const call = mapFollow('{"type":"event","event":{"type":"tool/call","data":{"name":"write","input":{"path":"a.txt"}}}}', state);
  assert.equal(call.events[0].type, EventType.ToolUse);
  assert.equal(call.events[0].toolName, 'write');
  assert.equal(call.events[0].toolInput, '{"path":"a.txt"}');

  const result = mapFollow('{"type":"event","event":{"type":"tool/result","data":{"name":"write","ok":false,"content":[{"type":"text","text":"denied"}]}}}', state);
  assert.equal(result.events[0].type, EventType.ToolResult);
  assert.equal(result.events[0].toolSuccess, false);
  assert.equal(result.events[0].toolResult, 'denied');

  const ok = mapFollow('{"type":"event","event":{"type":"turn/end","data":{"reason":{"kind":"completed"}}}}', state);
  assert.equal(ok.events[0].type, EventType.Result);
  assert.equal(ok.events[0].done, true);

  const failed = mapFollow('{"type":"event","event":{"type":"turn/end","data":{"reason":{"kind":"failed"}}}}', state);
  assert.equal(failed.events[0].type, EventType.Error);
  assert.equal(failed.events[0].done, true);
});

test('a malformed frame becomes an error event instead of throwing', () => {
  const state = createFollowState();
  const { events } = mapFollow('{not json', state);
  assert.equal(events.length, 1);
  assert.equal(events[0].type, EventType.Error);
  assert.match(events[0].error, /dsh follow frame/);
});

test('turn/start is surfaced and turn/end preserves the turn number for per-turn routing', () => {
  const state = createFollowState();
  const start = mapFollow({ type: 'event', event: { type: 'turn/start', data: { turn: 7 } } }, state);
  assert.deepEqual(start.events, [{ type: 'turn-start', turn: 7 }]);
  const end = mapFollow({ type: 'event', event: { type: 'turn/end', data: { turn: 7, reason: { kind: 'completed' } } } }, state);
  assert.equal(end.events[0].type, EventType.Result);
  assert.equal(end.events[0].turn, 7);
  const top = mapFollow({ type: 'turn/start', turn: 8 }, createFollowState());
  assert.deepEqual(top.events, [{ type: 'turn-start', turn: 8 }]);
});
