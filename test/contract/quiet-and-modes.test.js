/**
 * The v1-parity round: quiet hours, display modes, and the command shapes people type.
 *
 * Each case exists because the v1 behaviour was documented but not implemented, or because
 * a v1 command did something different from what v2 did with the same name.
 */

import { test } from 'node:test';
import { strict as assert } from 'node:assert';

import { effectiveDisplay, nextDisplayMode, DISPLAY_MODES, MODE_REPLY } from '../../src/host/display-mode.js';
import { parseModelSwitch, parseSwitch } from '../../src/host/commands.js';
import { archiveCallback, parseArchiveCallback, parseCommandCallback } from '../../src/host/interaction/callback.js';
import { createInteractionBridge } from '../../src/host/interaction/bridge.js';
import { createInteractionManager } from '../../src/host/interaction/manager.js';
import { cardCallbacks, cardText } from '../support/card-text.js';

// --- display modes ----------------------------------------------------------

test('compact and quiet hide both panels, and differ in how text is sent', () => {
  const base = { thinkingMessages: true, toolMessages: true, mergeText: true };
  assert.deepEqual(effectiveDisplay({ ...base, mode: 'full' }), { thinking: true, tools: true, updates: true });
  assert.deepEqual(effectiveDisplay({ ...base, mode: 'compact' }), { thinking: false, tools: false, updates: false });
  assert.deepEqual(effectiveDisplay({ ...base, mode: 'quiet' }), { thinking: false, tools: false, updates: true });
});

test('full mode leaves the individual switches alone', () => {
  // That is the point of keeping three switches: the mode is a preset, not a cage.
  assert.deepEqual(
    effectiveDisplay({ mode: 'full', thinkingMessages: false, toolMessages: true, mergeText: false }),
    { thinking: false, tools: true, updates: false },
  );
});

test('the mode cycles in v1 order: full → quiet → compact → full', () => {
  assert.equal(nextDisplayMode('full'), 'quiet');
  assert.equal(nextDisplayMode('quiet'), 'compact');
  assert.equal(nextDisplayMode('compact'), 'full');
  assert.deepEqual([...DISPLAY_MODES].sort(), ['compact', 'full', 'quiet']);
});

test("the three replies are v1's own words", () => {
  assert.match(MODE_REPLY.quiet, /安静模式已开启/);
  assert.match(MODE_REPLY.compact, /紧凑模式/);
  assert.match(MODE_REPLY.full, /安静模式已关闭/);
});

// --- command shapes ---------------------------------------------------------

test('/switch accepts a session title, the way v1 did', () => {
  const sessions = [
    { id: 'session-aaaaaaaa', title: '论文第三章' },
    { id: 'session-bbbbbbbb', title: 'cc-work' },
  ];
  assert.deepEqual(parseSwitch(['论文第三章'], sessions), { ok: true, id: 'session-aaaaaaaa' });
  assert.deepEqual(parseSwitch(['CC-WORK'], sessions), { ok: true, id: 'session-bbbbbbbb' }, 'case-insensitive');
});

test('a title beats an id prefix (v1\'s matchSession order)', () => {
  // The title deliberately starts with what is also an id prefix: the name must win.
  const sessions = [
    { id: 'session-thesis-1', title: 'other' },
    { id: 'zzz', title: 'session-thesis' },
  ];
  assert.deepEqual(parseSwitch(['session-thesis'], sessions), { ok: true, id: 'zzz' });
});

test('two sessions with the same title are refused rather than guessed', () => {
  const sessions = [
    { id: 'session-11111111', title: '论文' },
    { id: 'session-22222222', title: '论文' },
  ];
  const result = parseSwitch(['论文'], sessions);
  assert.equal(result.ok, false);
  assert.match(result.error, /2 个会话/);
});

test('a title that nobody has still falls back to the id prefix', () => {
  const sessions = [{ id: 'session-abcdef12', title: 'thesis' }];
  assert.deepEqual(parseSwitch(['session-abc'], sessions), { ok: true, id: 'session-abcdef12' });
});

test('/model switch <n> is the same as /model <n>', () => {
  const catalog = [{ provider: 'deepseek', model: 'v4' }, { provider: 'deepseek', model: 'v4-pro' }];
  assert.deepEqual(parseModelSwitch(['switch', '2'], catalog), parseModelSwitch(['2'], catalog));
  assert.deepEqual(parseModelSwitch(['switch', 'v4-pro'], catalog), parseModelSwitch(['v4-pro'], catalog));
  assert.equal(parseModelSwitch(['switch'], catalog).ok, false);
});

// --- archive confirmation ---------------------------------------------------

test('the archive confirmation has its own prefix, so a picker cannot archive by itself', () => {
  assert.equal(archiveCallback(2), 'ccdel:2');
  assert.equal(archiveCallback(2, { stopActivity: true }), 'ccdel:x2');
  assert.deepEqual(parseArchiveCallback('ccdel:2'), { index: 2, stopActivity: false });
  assert.deepEqual(parseArchiveCallback('ccdel:x2'), { index: 2, stopActivity: true });
  assert.equal(parseArchiveCallback('act:/delete 2'), null, 'the picker command is not a confirmation');
  assert.equal(parseArchiveCallback('ccdel:0'), null);
  assert.equal(parseCommandCallback('act:/delete 2')?.name, 'delete', 'but the picker itself is reachable');
});

// --- quiet hours ------------------------------------------------------------

function fakeRest() {
  const sent = [];
  return {
    sent,
    async sendCard(chatId, card) { sent.push({ kind: 'card', chatId, card }); return { messageId: `om_${sent.length}` }; },
    async replyCard(messageId, card) { sent.push({ kind: 'reply-card', messageId, card }); return { messageId: `om_${sent.length}` }; },
    async sendText(chatId, text) { sent.push({ kind: 'text', chatId, text }); return { messageId: `om_${sent.length}` }; },
    async replyText(messageId, text) { sent.push({ kind: 'reply', messageId, text }); return { messageId: `om_${sent.length}` }; },
    async updateCard() {},
    async urgent() {},
  };
}

function bridgeWith(quiet) {
  const rest = fakeRest();
  const interactions = createInteractionManager({ now: () => 1000, timeoutMs: 60_000, questionWaitMs: 60_000 });
  const bridge = createInteractionBridge({
    rest,
    routing: { resolveDeliveryForSession: () => ({ chatId: 'oc_chat', topicId: null }), bindings: () => [] },
    interactions,
    quiet,
    now: () => 1000,
    logger: { info() {}, warn() {}, error() {} },
  });
  return { rest, bridge };
}

const approvalRequest = () => ({
  agent: { session: { id: 'session-1' } },
  toolName: 'Bash',
  callId: 'call-quiet',
  reason: 'npm test',
});

const desktopSilent = () => new Promise(() => {});

test('during a silent window no card is pushed into the chat', async () => {
  // v1: 「quiet_hours: silent window active, keeping the desktop approval on the desktop」.
  const quiet = { evaluate: async () => ({ enabled: true, quiet: true, dayKind: 'weekday', daySource: 'window' }) };
  const { rest, bridge } = bridgeWith(quiet);
  const pending = bridge.onApproval(approvalRequest(), desktopSilent);
  await new Promise((resolve) => setImmediate(resolve));

  assert.equal(rest.sent.length, 0, 'the card is the push, so there is no card');
  // The pending entry still exists: a text answer typed in Feishu anyway still works.
  const answered = await bridge.handleText({ chatId: 'oc_chat', text: '允许' });
  assert.equal(answered.reason, 'allow');
  assert.equal(await pending, 'allowed-once');
});

test('outside a silent window the card is posted as usual', async () => {
  const quiet = { evaluate: async () => ({ enabled: true, quiet: false }) };
  const { rest, bridge } = bridgeWith(quiet);
  const pending = bridge.onApproval(approvalRequest(), desktopSilent);
  await new Promise((resolve) => setImmediate(resolve));

  assert.equal(rest.sent.length, 1);
  assert.match(cardText(rest.sent[0].card), /工具待授权/);
  await bridge.handleCardAction({
    operator: { open_id: 'ou_me' },
    open_chat_id: 'oc_chat',
    action: { value: { callback: cardCallbacks(rest.sent[0].card)[0] } },
  });
  assert.equal(await pending, 'allowed-once');
});

test('a broken quiet-hours evaluator must not silence every notice', async () => {
  const quiet = { evaluate: async () => { throw new Error('holiday api down'); } };
  const { rest, bridge } = bridgeWith(quiet);
  bridge.onApproval(approvalRequest(), desktopSilent);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(rest.sent.length, 1, 'fail-open: sending is the lesser evil');
});

// --- config normalisation ---------------------------------------------------

test('progress_style=compact folds into card instead of being a third no-op option', async () => {
  const { validateConfig } = await import('../../src/host/config.js');
  const result = validateConfig({ display: { progressStyle: 'compact' } });
  assert.equal(result.ok, true, 'an existing v1 config must still load');
  assert.equal(result.config.display.progressStyle, 'card');
  assert.equal(validateConfig({ display: { progressStyle: 'legacy' } }).config.display.progressStyle, 'legacy');
});
