/**
 * Command parsing tests.
 *
 * The v1 engine matched commands with substring checks, so `/switch` inside prose
 * triggered a session change. These pin that a command must be the whole message.
 */

import { test } from 'node:test';
import { strict as assert } from 'node:assert';

import {
  formatSessionList,
  helpText,
  parseCommand,
  parseMode,
  parseReminder,
  parseSwitch,
  parseWorkspace,
  shortId,
  stripMention,
} from '../../src/host/commands.js';

// --- command recognition ---------------------------------------------------

test('a leading slash makes a command', () => {
  const parsed = parseCommand('/list');
  assert.equal(parsed.isCommand, true);
  assert.equal(parsed.name, 'list');
  assert.deepEqual(parsed.args, []);
});

test('plain text is not a command', () => {
  const parsed = parseCommand('please run /list for me');
  assert.equal(parsed.isCommand, false);
  assert.equal(parsed.text, 'please run /list for me');
});

test('a bot mention is stripped before parsing', () => {
  assert.equal(stripMention('@cc_bot /list'), '/list');
  assert.equal(stripMention('<at id="ou_1">bot</at> /list'), '/list');
  assert.equal(parseCommand('@cc_bot /list').name, 'list');
});

test('command names are case-insensitive and arguments are split', () => {
  const parsed = parseCommand('/SWITCH  session-abc  ');
  assert.equal(parsed.name, 'switch');
  assert.deepEqual(parsed.args, ['session-abc']);
});

test('an unknown command is reported, not silently ignored', () => {
  const parsed = parseCommand('/nonsense');
  assert.equal(parsed.isCommand, true);
  assert.match(parsed.error, /unknown command/);
});

test('a bare slash is an error', () => {
  assert.match(parseCommand('/').error, /empty command/);
});

test('an empty message is not a command', () => {
  assert.equal(parseCommand('').isCommand, false);
  assert.equal(parseCommand(undefined).isCommand, false);
});

// --- /remind parsing -------------------------------------------------------

test('relative reminder delays become seconds and keep the task', () => {
  assert.deepEqual(parseReminder('10分钟后 喝水'), { ok: true, afterSeconds: 600, task: '喝水' });
  assert.deepEqual(parseReminder(['2', '小时', '后', '提醒我', '提交报告']), { ok: true, afterSeconds: 7200, task: '提交报告' });
  assert.deepEqual(parseReminder('30秒钟之后 请提醒一下 检查构建'), { ok: true, afterSeconds: 30, task: '检查构建' });
  assert.deepEqual(parseReminder('1天后 备份'), { ok: true, afterSeconds: 86400, task: '备份' });
});

test('an invalid or incomplete reminder is refused with usable guidance', () => {
  const empty = parseReminder('');
  assert.equal(empty.ok, false);
  assert.match(empty.error, /用法/);
  assert.match(parseReminder('喝水').error, /没看懂提醒时间/);
  assert.match(parseReminder('10分钟后').error, /缺少提醒事项/);
  assert.match(parseReminder('0分钟后 喝水').error, /大于 0/);
});

// --- /mode ----------------------------------------------------------------

test('the three permission levels are accepted', () => {
  for (const mode of ['default', 'read-only', 'workspace-write', 'danger-full-access']) {
    assert.deepEqual(parseMode([mode]), { ok: true, mode });
  }
});

test('an unknown level is refused with the valid list', () => {
  const result = parseMode(['sudo']);
  assert.equal(result.ok, false);
  assert.match(result.error, /workspace-write/);
});

test('a missing or extra argument is refused', () => {
  assert.equal(parseMode([]).ok, false);
  assert.equal(parseMode(['default', 'extra']).ok, false);
});

// --- /workspace -----------------------------------------------------------

test('/workspace with no argument shows the current binding', () => {
  assert.deepEqual(parseWorkspace([]), { ok: true, action: 'show' });
  assert.deepEqual(parseWorkspace(['show']), { ok: true, action: 'show' });
});

test('/workspace bind captures a path that contains spaces', () => {
  const result = parseWorkspace(['bind', 'D:\\my', 'work', 'dir']);
  assert.equal(result.ok, true);
  assert.equal(result.action, 'bind');
  assert.equal(result.path, 'D:\\my work dir');
});

test('/workspace bind without a path is refused', () => {
  const result = parseWorkspace(['bind']);
  assert.equal(result.ok, false);
  assert.match(result.error, /绝对路径/);
});

test('an unknown workspace action is refused', () => {
  assert.equal(parseWorkspace(['delete', 'x']).ok, false);
});

// --- /switch --------------------------------------------------------------

const SESSIONS = [
  { id: 'session-aaaa1111' },
  { id: 'session-bbbb2222' },
  { id: 'session-aaaa3333' },
];

test('/switch accepts a 1-based index', () => {
  assert.deepEqual(parseSwitch(['1'], SESSIONS), { ok: true, id: 'session-aaaa1111' });
  assert.deepEqual(parseSwitch(['3'], SESSIONS), { ok: true, id: 'session-aaaa3333' });
});

test('an out-of-range index is refused with the valid range', () => {
  const result = parseSwitch(['9'], SESSIONS);
  assert.equal(result.ok, false);
  assert.match(result.error, /1-3/);
  assert.equal(parseSwitch(['0'], SESSIONS).ok, false);
});

test('/switch accepts an unambiguous id prefix', () => {
  assert.deepEqual(parseSwitch(['session-bbbb'], SESSIONS), { ok: true, id: 'session-bbbb2222' });
});

test('an ambiguous prefix is refused rather than guessed', () => {
  // session-aaaa1111 and session-aaaa3333 both start with "session-aaaa".
  const result = parseSwitch(['session-aaaa'], SESSIONS);
  assert.equal(result.ok, false);
  assert.match(result.error, /2 个会话/);
});

test('an unknown prefix is refused', () => {
  assert.equal(parseSwitch(['zzz'], SESSIONS).ok, false);
});

test('/switch needs exactly one argument', () => {
  assert.equal(parseSwitch([], SESSIONS).ok, false);
  assert.equal(parseSwitch(['1', '2'], SESSIONS).ok, false);
});

// --- /list rendering ------------------------------------------------------

test('an empty list explains how to start', () => {
  assert.match(formatSessionList([]), /没有会话/);
});

test('blank sessions are hidden', () => {
  const text = formatSessionList([
    { id: 'session-1111', title: 'real' },
    { id: 'session-2222', title: 'abandoned', blank: true },
  ]);
  assert.match(text, /real/);
  assert.doesNotMatch(text, /abandoned/);
  assert.match(text, /共 1 个会话/);
});

test('a workspace name prefixes the title', () => {
  const text = formatSessionList([{ id: 'session-1111', title: 'fix the parser', workspace: 'cc-work' }]);
  assert.match(text, /1\. cc-work · fix the parser/);
});

test('the printed id is the shortest unambiguous prefix', () => {
  // session-aaaa1111 and session-aaaa3333 diverge at the 13th character.
  assert.equal(shortId('session-aaaa1111', SESSIONS), 'session-aaaa1');
  assert.equal(shortId('session-aaaa3333', SESSIONS), 'session-aaaa3');
  assert.equal(shortId('session-bbbb2222', SESSIONS), 'session-b', 'unique from the 9th character');
});

test('the rendered id can be fed straight back into /switch', () => {
  const text = formatSessionList(SESSIONS);
  const printed = [...text.matchAll(/`([^`]+)`/g)].map((match) => match[1]);
  assert.equal(printed.length, 3);
  for (const [index, id] of printed.entries()) {
    const result = parseSwitch([id], SESSIONS);
    assert.equal(result.ok, true, `printed id ${id} must be switchable`);
    assert.equal(result.id, SESSIONS[index].id);
  }
});

// --- help -----------------------------------------------------------------

test('help lists every supported command', () => {
  const help = helpText();
  for (const command of ['list', 'switch', 'new', 'mode', 'plan', 'workspace', 'cancel', 'quiet']) {
    assert.match(help, new RegExp(`/${command}\\b`), `help is missing /${command}`);
  }
});
