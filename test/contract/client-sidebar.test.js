/**
 * DSH 0.3.0 sidebar contribution.
 *
 * The page is reachable only when the keyed `main` entry and its `sidebar.panellist`
 * row both exist under the same id. Older compositions have no panel seat; they keep
 * the settings section instead. Declarations can arrive before or after the plugin
 * loads, so every transition is exercised with a declaration-aware fake registry that
 * throws on undeclared or duplicate registrations, like the host does.
 */

import { test } from 'node:test';
import { strict as assert } from 'node:assert';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const __dirname = dirname(fileURLToPath(import.meta.url));
const source = readFileSync(join(__dirname, '../../src/client/index.js'), 'utf8');

const PANEL_ID = 'cc-connect-feishu';
const FULL_SEAT = ['main', 'sidebar.panellist', 'sidebar.panellist.actions'];

function loadClient({ declared = [] } = {}) {
  const React = {
    createElement: (tag, props, ...children) => ({ tag, props: props ?? {}, children: children.flat(Infinity) }),
    useState: (initial) => [typeof initial === 'function' ? initial() : initial, () => {}],
    useEffect: () => {},
    useCallback: (fn) => fn,
    useRef: () => ({ current: null }),
  };
  const requireShim = (name) => {
    if (name !== 'react') throw new Error(`unexpected require: ${name}`);
    return React;
  };
  let plugin = null;
  new Function('window', 'require', source)(
    { __ModuleLoader__: { load: (value) => { plugin = value; } } },
    requireShim,
  );
  assert.ok(plugin !== null);

  let language = 'zh';
  const present = new Set(declared);
  const watchers = new Map();
  const registrations = [];
  const ctx = {
    effect: (fn) => fn(),
    locale: {
      register: () => () => {},
      bind: () => (key) => `${language}:${key}`,
    },
    slots: {
      inject(name, fn) {
        if (!watchers.has(name)) watchers.set(name, []);
        watchers.get(name).push(fn);
        if (present.has(name)) fn.cleanup = fn() ?? null;
      },
      register(definition, component) {
        if (!present.has(definition.name)) throw new Error(`slot not declared: ${definition.name}`);
        if (registrations.some((entry) => entry.def.name === definition.name
          && (definition.name !== 'sidebar.panellist' || entry.def.id === definition.id))) {
          throw new Error(`duplicate ${definition.name} registration`);
        }
        const entry = { def: definition, component };
        registrations.push(entry);
        return () => {
          const index = registrations.indexOf(entry);
          if (index !== -1) registrations.splice(index, 1);
        };
      },
    },
  };
  plugin.factory(requireShim).apply(ctx);

  return {
    registrations,
    setLanguage(next) { language = next; },
    registerNames() { return registrations.map((entry) => entry.def.name).sort(); },
    declare(name) {
      assert.equal(present.has(name), false);
      present.add(name);
      for (const fn of watchers.get(name) ?? []) fn.cleanup = fn() ?? null;
    },
    undeclare(name) {
      assert.equal(present.has(name), true);
      present.delete(name);
      for (const fn of watchers.get(name) ?? []) {
        if (typeof fn.cleanup === 'function') {
          fn.cleanup();
          fn.cleanup = null;
        }
      }
    },
  };
}

test('a full 0.3.0 seat registers the panel page and sidebar row under the same id', () => {
  const harness = loadClient({ declared: [...FULL_SEAT] });
  assert.deepEqual(harness.registerNames(), ['main', 'sidebar.panellist']);
  const main = harness.registrations.find((entry) => entry.def.name === 'main');
  const row = harness.registrations.find((entry) => entry.def.name === 'sidebar.panellist');
  assert.equal(main.def.key, PANEL_ID);
  assert.equal(row.def.id, main.def.key);
  assert.equal(row.def.order, 30);
  assert.equal(harness.registrations.some((entry) => entry.def.name === 'settings.section'), false);

  assert.equal(row.def.label(), 'zh:sidebar.label', 'the label follows the active locale');
  harness.setLanguage('en');
  assert.equal(row.def.label(), 'en:sidebar.label', 'including a later language switch');

  const icon = row.component({ size: 18, active: true });
  assert.equal(icon.tag, 'svg');
  assert.equal(icon.props.width, 18);
  assert.equal(icon.props.height, 18);
  assert.equal(icon.props.stroke, 'currentColor', 'the glyph inherits the theme foreground');
  assert.equal(icon.props['aria-hidden'], 'true', 'the sidebar row owns the accessible name');
  assert.equal(icon.props.focusable, 'false');

  const page = main.component();
  assert.equal(page.tag, 'div');
  assert.equal(page.props.className.includes('cc-feishu-page'), true);
});

test('the panel waits for all three declarations and never registers while the seat is incomplete', () => {
  const harness = loadClient();
  assert.deepEqual(harness.registerNames(), []);
  harness.declare('main');
  harness.declare('sidebar.panellist');
  assert.deepEqual(harness.registerNames(), [], 'no More/pin support means no complete seat');
  harness.declare('sidebar.panellist.actions');
  assert.deepEqual(harness.registerNames(), ['main', 'sidebar.panellist']);
  harness.declare('settings.section');
  assert.deepEqual(harness.registerNames(), ['main', 'sidebar.panellist'],
    'the settings page stays absent once the sidebar is available');
});

test('missing panel slots fall back to settings, and later slot changes switch cleanly without duplicates', () => {
  const harness = loadClient({ declared: ['settings.section'] });
  assert.deepEqual(harness.registerNames(), ['settings.section']);

  harness.declare('main');
  harness.declare('sidebar.panellist');
  assert.deepEqual(harness.registerNames(), ['settings.section']);
  harness.declare('sidebar.panellist.actions');
  assert.deepEqual(harness.registerNames(), ['main', 'sidebar.panellist'],
    'the panel replaces the fallback instead of showing two entries');

  harness.undeclare('main');
  assert.deepEqual(harness.registerNames(), ['settings.section'],
    'losing the panel page restores the single settings fallback');
  harness.declare('main');
  assert.deepEqual(harness.registerNames(), ['main', 'sidebar.panellist'],
    're-declaration restores the panel without a duplicate');

  harness.undeclare('sidebar.panellist');
  assert.deepEqual(harness.registerNames(), ['settings.section'],
    'the still-declared settings seat takes over with no orphan panel page');
});
