/**
 * DSH follow-protocol mapper.
 *
 * Ported from v1 agent/dsh/map.go. The critical detail — and the reason the v1
 * progress card lost its 「思考」 section — is that the Host nests the LLM delta
 * inside a lifecycle frame:
 *
 *   { type: 'chunk', attemptId, revision, index, time, chunk: StreamChunk }
 *
 * Reading `type`/`text`/`delta` from the outer frame matches nothing, so every
 * streamed reasoning and text fragment is silently discarded. Tools and updates
 * survive because they arrive as durable events through a different path.
 *
 * Two independent streamed flags are required as well: an attempt (one assistant
 * message) may stream its text but not its reasoning, and using a single flag
 * would then swallow the durable reasoning block of that same message.
 */

import { EventType, errorEvent, textEvent, thinkingEvent } from '../events.js';

/**
 * Per-follow state. `streamedText` and `streamedThinking` are tracked separately
 * so a streamed answer never suppresses the durable reasoning of the same message.
 */
export function createFollowState() {
  return { streamedText: false, streamedThinking: false };
}

function resetStreamFlags(state) {
  state.streamedText = false;
  state.streamedThinking = false;
}

/**
 * Convert one follow yield into engine events.
 * @param {object|string} raw parsed frame, or its JSON text
 * @param {object} state follow state from {@link createFollowState}
 * @returns {{events: object[], snapshot: boolean}}
 */
export function mapFollow(raw, state) {
  let frame = raw;
  if (typeof raw === 'string') {
    try {
      frame = JSON.parse(raw);
    } catch (error) {
      return { events: [errorEvent(`dsh follow frame: ${error.message}`)], snapshot: false };
    }
  }
  if (frame === null || typeof frame !== 'object') {
    return { events: [errorEvent('dsh follow frame: not an object')], snapshot: false };
  }
  switch (frame.type) {
    case 'snapshot':
      // A snapshot is acknowledged and never replayed as live output.
      return { events: [], snapshot: true };
    case 'assistant-stream':
      return { events: mapAssistantStream(frame, state), snapshot: false };
    case 'event':
      return { events: mapDurableEvent(frame, state), snapshot: false };
    // Turn lifecycle arrives as its own follow-frame type, not wrapped in `event`.
    // Without these two cases the end of a turn was silently dropped, which meant the
    // progress card never reached 「已完成」 and — much worse — the orchestrator never
    // learned the turn was over, so its concurrency counter only ever went up.
    case 'turn/start':
      resetStreamFlags(state);
      return { events: [turnStartEvent(frame?.turn ?? frame?.data?.turn)], snapshot: false };
    case 'turn/end':
      // The follow frame may carry the payload directly or under `data`/`outcome`.
      return { events: mapTurnEnd(frame?.data ?? frame?.outcome ?? frame, state), snapshot: false };
    default:
      return { events: [], snapshot: false };
  }
}

/**
 * Map the end of a turn from its payload.
 *
 * Shared by both the follow-frame path and the durable-event path so the two can never
 * disagree about what "done" means.
 *
 * @param {object} payload the turn-end payload (`{reason:{kind}}` or similar)
 * @param {object} state
 */
export function mapTurnEnd(payload, state) {
  resetStreamFlags(state);
  const kind = reasonKind(payload);
  const turn = Number.isFinite(payload?.turn) ? payload.turn : undefined;
  if (kind === 'error' || kind === 'failed') {
    return [{ ...errorEvent(`dsh turn ended: ${kind}`, true), ...(turn === undefined ? {} : { turn }) }];
  }
  return [{ type: EventType.Result, done: true, ...(turn === undefined ? {} : { turn }) }];
}

/** The durable `turn/start` event names the turn that just became active. */
function turnStartEvent(turn) {
  return { type: 'turn-start', ...(Number.isFinite(turn) ? { turn } : {}) };
}

/**
 * Map one `assistant-stream` frame.
 *
 * `start` and `end` are lifecycle markers: `start` resets the streamed flags
 * because an attempt is one assistant message, not the entire tool-using turn.
 * Content only exists inside `chunk`.
 */
export function mapAssistantStream(frame, state) {
  const outer = frame?.frame;
  if (outer === null || typeof outer !== 'object') return [];

  let chunk = outer;
  switch (outer.type) {
    case 'start':
      resetStreamFlags(state);
      return [];
    case 'chunk':
      // SessionFollowFrame wraps each LLM StreamChunk in a lifecycle frame.
      chunk = outer.chunk;
      break;
    default:
      break;
  }
  if (chunk === null || typeof chunk !== 'object') return [];

  const text = typeof chunk.text === 'string' && chunk.text !== ''
    ? chunk.text
    : typeof chunk.delta === 'string' ? chunk.delta : '';

  switch (chunk.type) {
    case 'text-delta':
      if (text === '') return [];
      state.streamedText = true;
      return [textEvent(text)];
    case 'reasoning-delta':
      if (text === '') return [];
      state.streamedThinking = true;
      return [thinkingEvent(text)];
    default:
      return [];
  }
}

/**
 * Map one durable `event` frame.
 *
 * The `assistant/message` settlement only emits what the live stream did not
 * already carry, and then resets both flags: settlement consumes this message's
 * live prefix, while subsequent steps in the same turn still need their own
 * durable fallback.
 */
export function mapDurableEvent(frame, state) {
  const event = frame?.event;
  if (event === null || typeof event !== 'object') {
    return [errorEvent('dsh event: not an object')];
  }
  const data = event.data;

  switch (event.type) {
    case 'assistant/message': {
      const events = [];
      if (!state.streamedThinking) {
        for (const block of contentBlocks(data)) {
          if (block?.type !== 'reasoning') continue;
          if (typeof block.text === 'string' && block.text !== '') {
            events.push(thinkingEvent(block.text));
          }
        }
      }
      if (!state.streamedText) {
        const text = messageText(data);
        if (text !== '') events.push(textEvent(text));
      }
      resetStreamFlags(state);
      return events;
    }
    case 'tool/call':
      return [{
        type: EventType.ToolUse,
        toolName: firstString(data, ['name', 'toolName', 'tool']),
        toolInput: toolInput(data),
      }];
    case 'tool/result': {
      const ok = typeof data?.ok === 'boolean' ? data.ok : true;
      return [{
        type: EventType.ToolResult,
        toolName: firstString(data, ['name', 'toolName', 'tool']),
        toolResult: messageText(data),
        toolSuccess: ok,
      }];
    }
    case 'todo/write': {
      // The model's own task list. Surfaced as an event so `/todo` can show where a
      // long turn actually is, without the desktop.
      const todos = Array.isArray(data?.todos) ? data.todos : [];
      if (todos.length === 0) return [];
      return [{
        type: EventType.Todo,
        todos: todos.map((item) => ({
          content: typeof item?.content === 'string' ? item.content : '',
          status: typeof item?.status === 'string' ? item.status : 'pending',
        })),
      }];
    }
    case 'turn/end':
      // `data` is already unwrapped here; the follow path unwraps its own frame.
      return mapTurnEnd(data, state);
    case 'turn/start':
      return [turnStartEvent(data?.turn)];
    default:
      return [];
  }
}

/** The content blocks of a durable message, tolerating the nested `message` shape. */
function contentBlocks(data) {
  if (data === null || typeof data !== 'object') return [];
  const message = data.message !== null && typeof data.message === 'object' ? data.message : data;
  const content = message.content;
  return Array.isArray(content) ? content : [];
}

/** Concatenate the text blocks of a durable message. Non-text blocks are skipped. */
export function messageText(data) {
  if (data === null || typeof data !== 'object') return '';
  const message = data.message !== null && typeof data.message === 'object' ? data.message : data;
  if (message.content !== undefined) return contentText(message.content);
  if (typeof message.text === 'string') return message.text;
  return '';
}

function contentText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  let out = '';
  for (const item of content) {
    if (item === null || typeof item !== 'object') continue;
    const type = typeof item.type === 'string' ? item.type : '';
    if (type !== '' && type !== 'text') continue;
    if (typeof item.text === 'string') out += item.text;
  }
  return out;
}

function toolInput(data) {
  if (data === null || typeof data !== 'object') return '';
  for (const key of ['input', 'args', 'arguments']) {
    const value = data[key];
    if (value === undefined || value === null) continue;
    try {
      return JSON.stringify(value);
    } catch {
      return '';
    }
  }
  return '';
}

function firstString(data, keys) {
  if (data !== null && typeof data === 'object') {
    for (const key of keys) {
      const value = data[key];
      if (typeof value === 'string' && value.trim() !== '') return value;
    }
  }
  return 'tool';
}

function reasonKind(data) {
  const reason = data?.reason;
  if (reason === null || typeof reason !== 'object') return '';
  return typeof reason.kind === 'string' ? reason.kind : '';
}

/**
 * Extract history entries from a follow snapshot.
 * @param {object} snapshot the first follow yield
 * @param {number} [limit] keep only the newest N entries
 */
export function historyFromSnapshot(snapshot, limit = 0) {
  if (snapshot?.type !== 'snapshot') {
    throw new Error('dsh history did not start with a snapshot');
  }
  const out = [];
  for (const record of Array.isArray(snapshot.records) ? snapshot.records : []) {
    if (record?.type !== undefined && record.type !== '' && record.type !== 'event') continue;
    const event = record?.event;
    let role = '';
    if (event?.type === 'user/message') role = 'user';
    else if (event?.type === 'assistant/message') role = 'assistant';
    else continue;
    const text = messageText(event.data);
    if (text.trim() === '') continue;
    out.push({ role, content: text, timestamp: eventTime(event.time) });
  }
  return limit > 0 && out.length > limit ? out.slice(out.length - limit) : out;
}

/**
 * Normalise a Host timestamp. The Host sends seconds in some records and
 * milliseconds in others; anything below 1e12 is treated as seconds.
 */
export function eventTime(ms) {
  const value = Number(ms);
  if (!Number.isFinite(value) || value <= 0) return null;
  return value < 1e12 ? value * 1000 : value;
}
