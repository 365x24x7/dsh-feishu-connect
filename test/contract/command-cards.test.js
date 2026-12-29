/**
 * Command cards: shape, callbacks, and the fact that a button runs the command.
 *
 * These are the tests that would have caught 「/list 不能点」 — the card existed in v1 with
 * a `#n` button per row, and v2 replied with a numbered text block for months.
 */

import { test } from 'node:test';
import { strict as assert } from 'node:assert';

import {
  PAGE_SIZE, archiveConfirmCard, archivePickerCard, configCard, currentCard, dirCard,
  helpCard, historyCard, langCard, modeCard, modelCard, reasoningCard, sessionListCard,
  statusCard, versionCard, workspacePickerCard,
} from '../../src/host/interaction/command-cards.js';
import { BUTTON_COMMANDS, commandCallback, parseCommandCallback } from '../../src/host/interaction/callback.js';
import { cardCallbacks, cardText } from '../support/card-text.js';

const SESSIONS = [
  { id: 'a'.repeat(20), title: 'one', dir: 'D:/work/cc-work', updated: Date.parse('2026-10-31T12:00:00') },
  { id: 'b'.repeat(20), title: 'two', dir: 'D:/work/writing', updated: Date.parse('2026-10-31T11:00:00') },
];

test('/list is a card with one numbered button per row, and marks the current session', () => {
  const card = sessionListCard(SESSIONS, { currentId: SESSIONS[1].id });
  assert.equal(card.header.title.content, 'DSH 会话列表 (2)');
  assert.equal(card.header.template, 'turquoise');
  assert.deepEqual(cardCallbacks(card), ['act:/switch 1', 'act:/switch 2', 'act:/help']);

  const rows = card.elements.filter((element) => element.tag === 'column_set');
  assert.equal(rows.length, 2);
  assert.match(cardText(rows[0]), /◻ \*\*1\.\*\* cc-work · one/);
  assert.match(cardText(rows[1]), /▶ \*\*2\.\*\* writing · two/, 'the active session is marked');
  assert.equal(rows[1].columns[1].elements[0].type, 'primary', 'and its button is emphasised');
});

test('/list pages at ten rows with prev/next navigation', () => {
  const many = Array.from({ length: PAGE_SIZE + 3 }, (_, index) => ({
    id: `id-${index}`,
    title: `s${index + 1}`,
    updated: 0,
  }));
  const first = sessionListCard(many);
  assert.equal(first.header.title.content, `DSH 会话列表 (${PAGE_SIZE + 3}) · 第 1/2 页`);
  assert.ok(cardCallbacks(first).includes(`act:/list 2`), 'there is a next page');
  assert.equal(cardCallbacks(first).includes('act:/list 0'), false, 'no previous page on page 1');

  const second = sessionListCard(many, { page: 2 });
  assert.ok(cardCallbacks(second).includes('act:/list 1'), 'and a way back');
  assert.equal(second.elements.filter((element) => element.tag === 'column_set').length, 3);
});

test('/list with no sessions says so instead of rendering an empty card', () => {
  const card = sessionListCard([]);
  assert.equal(card.header.title.content, 'DSH 会话列表 (0)');
  assert.match(cardText(card), /发一条消息/);
});

test('/model is a dropdown whose options are /model <n>', () => {
  const catalog = [
    { provider: 'deepseek', model: 'v4' },
    { provider: 'deepseek', model: 'v4-pro' },
  ];
  const card = modelCard(catalog, { provider: 'deepseek', model: 'v4-pro' });
  assert.equal(card.header.title.content, '模型');
  const row = card.elements.find((element) => element.tag === 'action');
  const select = row?.actions?.find((element) => element.tag === 'select_static');
  assert.ok(select !== undefined, 'the picker is a select, like v1');
  assert.equal(select.initial_option, 'act:/model 2', 'the current model is preselected');
  assert.deepEqual(select.options.map((option) => option.value), ['act:/model 1', 'act:/model 2']);
});

test('/reasoning advertises the efforts the model actually has', () => {
  const card = reasoningCard(['low', 'high'], 'high');
  const row = card.elements.find((element) => element.tag === 'action');
  const select = row?.actions?.find((element) => element.tag === 'select_static');
  assert.equal(select.initial_option, 'act:/reasoning 2');
  assert.match(cardText(card), /当前推理强度：`high`/);
});

test('/reasoning with no efforts explains that instead of showing an empty picker', () => {
  const card = reasoningCard([], '');
  assert.match(cardText(card), /没有可选的思考档位/);
  const actions = card.elements.filter((element) => element.tag === 'action');
  assert.equal(actions.some((element) => element.actions.some((item) => item.tag === 'select_static')), false);
});

test('/mode lists the real presets and makes each one switchable', () => {
  const card = modeCard(['read-only', 'workspace-write', 'danger-full-access'], 'workspace-write');
  assert.equal(card.header.title.content, '权限模式');
  const body = cardText(card);
  assert.match(body, /当前档位：`workspace-write`/);
  // Every level is a real /mode command — the buttons run the same command a user types.
  const callbacks = cardCallbacks(card);
  for (const level of ['read-only', 'workspace-write', 'danger-full-access']) {
    assert.ok(callbacks.includes(`act:/mode ${level}`), `missing button for ${level}`);
  }
  assert.match(body, /danger-full-access 同时把审批策略设为 never/, 'the full-access caveat is stated');
});

test('/mode without a permission service says so instead of pretending', () => {
  const card = modeCard(['read-only'], '', { error: '宿主没有 permissionPresets 服务' });
  assert.match(cardText(card), /宿主没有 permissionPresets 服务/);
  // No fake buttons when nothing can be switched.
  assert.equal(cardCallbacks(card).some((callback) => callback.startsWith('act:/mode ')), false);
});

test('/current renders the three identifying lines', () => {
  const card = currentCard({ title: 'thesis', dir: 'D:/work/writing', id: 'sess-1' });
  const body = cardText(card);
  assert.match(body, /\*\*会话\*\*：thesis/);
  assert.match(body, /\*\*目录\*\*：`D:\/work\/writing`/);
  assert.match(body, /\*\*ID\*\*：`sess-1`/);
});

test('/current without a session offers the list', () => {
  const card = currentCard({ title: '', dir: '', id: '', empty: true });
  assert.match(cardText(card), /还没有会话/);
  assert.ok(cardCallbacks(card).includes('act:/list'));
});

test('/dir and /status carry the fields v1 showed', () => {
  assert.match(cardText(dirCard({ workspacePath: 'D:/work/cc-work', sessionId: 's1' })), /D:\/work\/cc-work/);
  const status = statusCard({ 版本: '2.0.0', 模型: '`deepseek/v4`' });
  assert.equal(status.header.title.content, 'cc-connect 状态');
  assert.match(cardText(status), /\*\*版本\*\*：2\.0\.0/);
  assert.match(cardText(status), /\*\*模型\*\*：`deepseek\/v4`/);
});

test('/config and /help are cards with a back button', () => {
  assert.equal(configCard(['**a**=1']).header.title.content, 'cc-connect 配置');
  assert.deepEqual(cardCallbacks(helpCard('可用命令：')), ['act:/help']);
});

test('/lang offers the two languages and marks the current one', () => {
  const card = langCard('zh');
  const buttons = card.elements.find((element) => element.tag === 'action' && element.actions.length === 2);
  assert.equal(buttons.actions[0].value.callback, 'act:/lang zh');
  assert.equal(buttons.actions[0].type, 'primary');
  assert.equal(buttons.actions[1].value.callback, 'act:/lang en');
});

test('/bind is a picker of workspaces, with the current binding on top', () => {
  const card = workspacePickerCard(
    [{ id: 'w1', path: 'D:/work/cc-work' }, { id: 'w2', path: 'D:/other' }],
    { boundPath: 'D:/work/cc-work' },
  );
  assert.equal(card.header.title.content, '选择工作区 (2)');
  assert.match(cardText(card), /当前工作区：`D:\/work\/cc-work`/);
  assert.deepEqual(cardCallbacks(card).filter((value) => value.startsWith('act:/bind')), ['act:/bind 1', 'act:/bind 2']);
});

test('the workspace picker says so when the chat is unbound', () => {
  assert.match(cardText(workspacePickerCard([{ id: 'w1', path: 'D:/a' }])), /还没有绑定工作区/);
});

test('a button callback round-trips the command', () => {
  assert.equal(commandCallback('/switch 2'), 'act:/switch 2');
  assert.equal(commandCallback('switch 2'), 'act:/switch 2', 'the slash is added, not required');
  assert.equal(commandCallback('/list 2', 'nav'), 'nav:/list 2');
  assert.deepEqual(parseCommandCallback('act:/switch 2'), { kind: 'act', text: '/switch 2', name: 'switch' });
  assert.deepEqual(parseCommandCallback('nav:/list 3'), { kind: 'nav', text: '/list 3', name: 'list' });
});

test('a button cannot run a command outside the whitelist', () => {
  for (const forbidden of ['/unbind', '/cancel', '/new', '/name x', '/allow']) {
    assert.equal(parseCommandCallback(commandCallback(forbidden)), null, `${forbidden} must not be reachable from a card`);
  }
  assert.equal(parseCommandCallback('act:switch'), null, 'no slash, no command');
  assert.equal(parseCommandCallback('ccap:a:x'), null, 'approval callbacks are untouched');
});

test('the whitelist only names commands that exist', () => {
  assert.deepEqual(BUTTON_COMMANDS.filter((name) => name === ''), []);
  assert.ok(BUTTON_COMMANDS.includes('switch'));
  assert.equal(BUTTON_COMMANDS.includes('unbind'), false);
});

test('every command card uses the legacy v1 envelope and never mixes schema 2.0 components', () => {
  const cards = [
    helpCard('可用命令'),
    sessionListCard(SESSIONS),
    modelCard([{ provider: 'deepseek', model: 'v4' }], null),
    reasoningCard(['low'], ''),
    modeCard(['read-only'], ''),
    dirCard({ workspacePath: 'D:/work/cc-work', sessionId: 's1' }),
    statusCard({ 版本: '1.0.0' }),
    currentCard({ title: 't', dir: 'D:/x', id: 's1' }),
    configCard(['**x**=1']),
    langCard('zh'),
    workspacePickerCard([{ id: 'w1', path: 'D:/x' }]),
    versionCard(['**插件**：1.0.0']),
    historyCard([{ role: 'user', text: 'hi' }]),
    archivePickerCard(SESSIONS),
    archiveConfirmCard(SESSIONS[0], 'ccdel:1'),
  ];

  for (const card of cards) {
    assert.equal('schema' in card, false, 'no schema: 2.0 root on an action card');
    assert.equal('body' in card, false, '2.0 body would pair with the forbidden action rows');
    assert.ok(Array.isArray(card.elements), 'v1 cards put elements at the root');
    assert.equal(card.config.update_multi, true,
      'a later PATCH (archive confirmation) is only visible to group members on a shared card');
    assert.match(card.header.title.content, /^[\s\S]+$/);
  }

  const check = (node, parentTag) => {
    if (Array.isArray(node)) { for (const child of node) check(child, parentTag); return; }
    if (node === null || typeof node !== 'object') return;
    if (node.tag === 'button') {
      assert.equal(typeof node.value?.callback, 'string', 'a button callback lives in value.callback');
      assert.equal('behaviors' in node, false, 'no 2.0 behaviors on a legacy button');
    }
    if (node.tag === 'select_static') {
      assert.equal(parentTag, 'action', 'every dropdown is wrapped in an action row');
      for (const option of node.options ?? []) assert.equal(typeof option.value, 'string');
      if (node.initial_option !== undefined) {
        assert.ok(node.options.some((option) => option.value === node.initial_option));
      }
    }
    if (node.tag === 'button' && parentTag === 'elements') {
      assert.fail('a top-level button must be inside an action or column_set');
    }
    for (const value of Object.values(node)) {
      if (value !== null && typeof value === 'object') check(value, node.tag);
    }
  };
  for (const card of cards) {
    check(card.elements, 'elements');
    assert.equal(JSON.stringify(card).includes('"schema":"2.0"'), false);
    assert.equal(JSON.stringify(card).includes('"behaviors"'), false);
  }
});
