/**
 * Render the connection page the way React actually renders it.
 *
 * Three rounds of "the 飞书连接 page is blank" fixes shipped because every test
 * inspected the bundle as *text*: the file parsed, the factory returned
 * `{ inject, apply }`, and one render with a hookless React stand-in produced a `div`.
 * None of that observes what happens on the **second** render.
 *
 * The real defect was a hook declared below the `if (loading) return` line: the loading
 * render called 29 hooks, the loaded render called 30, and React answers a changed hook
 * count with 「Rendered more hooks than during the previous render」 — it unmounts the
 * subtree, so the panel goes from 「读取中…」 to blank with nothing the user can see.
 *
 * This harness is a miniature React with the one rule that matters: a component's hook
 * count must be identical on every render. It re-renders until state settles, so the
 * loading → loaded transition is exercised for real.
 */

import { test } from 'node:test';
import { strict as assert } from 'node:assert';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const __dirname = dirname(fileURLToPath(import.meta.url));
const source = readFileSync(join(__dirname, '../../src/client/index.js'), 'utf8');

const KEEP = (child) => child !== null && child !== undefined && child !== false && child !== true;

/**
 * A miniature React that counts hooks per render and re-renders on state changes.
 *
 * Only the component the harness drives runs; child elements are plain data, which is
 * enough — the hooks that decide whether the page survives live in the page component
 * itself.
 */
function createMiniReact() {
  /** @type {Array<object>} one slot per hook, in call order */
  const slots = [];
  let cursor = 0;
  let dirty = false;

  const depsEqual = (left, right) => {
    if (!Array.isArray(left) || !Array.isArray(right)) return false;
    if (left.length !== right.length) return false;
    return left.every((item, index) => Object.is(item, right[index]));
  };

  const react = {
    createElement: (tag, props, ...children) => ({
      tag,
      props: props ?? {},
      children: children.flat(Infinity).filter(KEEP),
    }),
    useState(initial) {
      const index = cursor += 1;
      const slot = slots[index] ?? { kind: 'state' };
      slots[index] = slot;
      if (slot.kind !== 'state') throw new Error(`hook #${index} changed kind to useState`);
      if (!('value' in slot)) slot.value = typeof initial === 'function' ? initial() : initial;
      const set = (next) => {
        const value = typeof next === 'function' ? next(slot.value) : next;
        if (Object.is(value, slot.value)) return;
        slot.value = value;
        dirty = true;
      };
      return [slot.value, set];
    },
    useRef(initial) {
      const index = cursor += 1;
      const slot = slots[index] ?? { kind: 'ref' };
      slots[index] = slot;
      if (slot.kind !== 'ref') throw new Error(`hook #${index} changed kind to useRef`);
      if (!('value' in slot)) slot.value = { current: initial };
      return slot.value;
    },
    useCallback(fn, list) {
      const index = cursor += 1;
      const slot = slots[index] ?? { kind: 'callback' };
      slots[index] = slot;
      if (slot.kind !== 'callback') throw new Error(`hook #${index} changed kind to useCallback`);
      if (!('fn' in slot) || !depsEqual(slot.deps, list)) {
        slot.fn = fn;
        slot.deps = list;
      }
      return slot.fn;
    },
    useEffect(fn, list) {
      const index = cursor += 1;
      const slot = slots[index] ?? { kind: 'effect' };
      slots[index] = slot;
      if (slot.kind !== 'effect') throw new Error(`hook #${index} changed kind to useEffect`);
      slot.pending = !('deps' in slot) || !depsEqual(slot.deps, list);
      if (slot.pending) {
        slot.deps = list;
        slot.fn = fn;
      }
    },
  };

  return {
    react,
    beginRender() {
      cursor = 0;
    },
    hookCount() {
      return cursor;
    },
    takeDirty() {
      const value = dirty;
      dirty = false;
      return value;
    },
    /** Run the effects that asked to run this pass; their setters mark the render dirty. */
    runEffects() {
      const ran = [];
      for (const slot of slots) {
        if (slot?.kind !== 'effect' || slot.pending !== true) continue;
        slot.pending = false;
        const cleanup = slot.fn();
        ran.push(typeof cleanup === 'function' ? cleanup : null);
      }
      return ran;
    },
  };
}

/**
 * Execute the bundle and materialise the page component against `react`.
 * @param {object} options
 * @param {Function} options.fetchImpl stands in for the browser's `fetch`
 * @param {object} options.react the React the bundle will see
 * @param {boolean} [options.panel] full 0.3.0 panel seat; false exercises the settings fallback
 * @returns {{Page: Function, section: object, registrations: object[]}}
 */
function loadPage({ fetchImpl, react, panel = true }) {
  const requireShim = (name) => {
    if (name === 'react') return react;
    throw new Error(`unexpected client require: ${name}`);
  };

  let plugin = null;
  const windowShim = { __ModuleLoader__: { load: (value) => { plugin = value; } } };
  const previousFetch = globalThis.fetch;
  globalThis.fetch = fetchImpl;
  try {
    new Function('window', source)(windowShim);
    assert.ok(plugin !== null, 'the bundle must call __ModuleLoader__.load');

    const registrations = [];
    const ctx = {
      locale: { register: () => () => {}, bind: () => (key) => key },
      slots: {
        inject: (name, fn) => {
          const wanted = panel
            ? ['main', 'sidebar.panellist', 'sidebar.panellist.actions', 'settings.section']
            : ['settings.section'];
          if (wanted.includes(name)) fn();
        },
        register: (definition, Page) => {
          const entry = { definition, Page };
          registrations.push(entry);
          return () => {
            const index = registrations.indexOf(entry);
            if (index !== -1) registrations.splice(index, 1);
          };
        },
      },
      effect: (fn) => fn(),
    };
    plugin.factory(requireShim).apply(ctx);
    if (panel) {
      assert.deepEqual(
        registrations.map((entry) => entry.definition.name).sort(),
        ['main', 'sidebar.panellist'],
        'the 0.3.0 panel seat registers only the page and its sidebar row',
      );
      const main = registrations.find((entry) => entry.definition.name === 'main');
      return { Page: main.Page, section: main.definition, registrations };
    }
    assert.deepEqual(registrations.map((entry) => entry.definition.name), ['settings.section'],
      'without the panel seat the settings fallback registers exactly once');
    return { Page: registrations[0].Page, section: registrations[0].definition, registrations };
  } finally {
    globalThis.fetch = previousFetch;
  }
}

/**
 * Render until state stops changing, failing loudly if the hook count moves.
 * @returns {Promise<{tree: object, passes: number, hookCounts: number[]}>}
 */
async function renderToSettle(Page, mini, { fetchImpl, maxPasses = 20 }) {
  const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
  const hookCounts = [];
  const previousFetch = globalThis.fetch;
  globalThis.fetch = fetchImpl;
  try {
    let tree = null;
    for (let pass = 1; pass <= maxPasses; pass += 1) {
      mini.beginRender();
      tree = Page();
      const count = mini.hookCount();
      hookCounts.push(count);
      if (hookCounts.length > 1 && count !== hookCounts[hookCounts.length - 2]) {
        throw new Error(
          `the page changed its hook count between renders (${hookCounts.join(' then ')}) — `
          + 'that is React\'s "Rendered more hooks than during the previous render", which unmounts '
          + 'the section and leaves a blank panel. A hook is declared below an early return.',
        );
      }
      mini.runEffects();
      await settle();
      await settle();
      if (!mini.takeDirty()) return { tree, passes: pass, hookCounts };
    }
    throw new Error(`the page did not settle within ${maxPasses} renders`);
  } finally {
    globalThis.fetch = previousFetch;
  }
}

/** Collect every rendered string, so assertions need no DOM. */
function strings(node, out = []) {
  if (!KEEP(node)) return out;
  if (typeof node === 'string' || typeof node === 'number') { out.push(String(node)); return out; }
  if (Array.isArray(node)) { for (const child of node) strings(child, out); return out; }
  if (node.children !== undefined) strings(node.children, out);
  return out;
}

const STATUS = {
  ok: true,
  data: {
    name: '@cc-connect/dsh-feishu',
    version: '2.0.0',
    configured: true,
    connected: true,
    connectionState: 'connected',
    sessionSeam: 'session-controller',
  },
};

const CONFIG = {
  ok: true,
  data: {
    feishu: { appId: 'cli_test', region: 'feishu', allowFrom: [] },
    display: {
      mode: 'full', progressStyle: 'card', thinking: true, tool: true,
      mergeText: false, thinkingMaxLen: 300, toolMaxLen: 500,
    },
    quietHours: { enabled: false, weekdayWindows: [], holidayWindows: [], urgent: false },
    behaviour: { waitSeconds: 600, completionNotice: true },
  },
};

/**
 * A fetch stub for the two endpoints the page reads on mount.
 *
 * The old stub also answered `/self-test/recipients`; that route is gone with the chat
 * picker, and the test below now pins its ABSENCE — a page that started asking again
 * would send the test message back into a group.
 */
function stubFetch() {
  const requested = [];
  const impl = async (input) => {
    const path = String(typeof input === 'string' ? input : input.url);
    requested.push(path);
    const body = path.startsWith('/cc-connect-api/status') ? STATUS
      : path.startsWith('/cc-connect-api/config') ? CONFIG
        : { ok: true, data: {} };
    return { ok: true, status: 200, async json() { return body; } };
  };
  impl.requested = requested;
  return impl;
}

test('the main-panel page keeps one hook shape across the loading → loaded transition', async () => {
  const mini = createMiniReact();
  const fetchImpl = stubFetch();
  const { Page, section } = loadPage({ fetchImpl, react: mini.react });
  assert.equal(section.name, 'main');
  assert.equal(section.key, 'cc-connect-feishu');

  const { tree, passes, hookCounts } = await renderToSettle(Page, mini, { fetchImpl });
  assert.ok(passes >= 2, 'the page must render again after the first data arrives');
  assert.deepEqual(
    [...new Set(hookCounts)].length,
    1,
    `hook count changed across renders: ${hookCounts.join(', ')}`,
  );

  const text = strings(tree).join(' | ');
  assert.match(text, /secSelfTest/, 'the loaded page shows the connectivity self-test');
  assert.match(text, /probeMessage/, 'and its buttons');
  assert.match(text, /secDisplay/, 'and the progress-card settings');
  assert.ok(
    !fetchImpl.requested.some((path) => path.startsWith('/cc-connect-api/self-test/recipients')),
    'the chat picker is gone, so no recipient list is requested',
  );
  assert.doesNotMatch(text, /probeGroupHint|targetChat/, 'the redundant target-chat copy is gone');
  assert.match(text, /probeGroup/, 'the group check itself stays');
});

test('the legacy settings fallback still renders when the sidebar seat is absent', async () => {
  const mini = createMiniReact();
  const fetchImpl = stubFetch();
  const { Page, section } = loadPage({ fetchImpl, react: mini.react, panel: false });
  assert.equal(section.name, 'settings.section');
  assert.equal(section.id, 'cc-connect-feishu');
  const { tree, hookCounts } = await renderToSettle(Page, mini, { fetchImpl });
  assert.deepEqual([...new Set(hookCounts)].length, 1, 'fallback hooks stay stable too');
  const text = strings(tree).join(' | ');
  assert.match(text, /secDisplay/);
  assert.match(text, /secSecurity/);
});

test('the error branch also keeps the hook shape', async () => {
  // The failure path returns early too. It must not be the *first* early return that
  // gets a different hook count than the loaded branch.
  const mini = createMiniReact();
  const failing = async (input) => {
    const path = String(typeof input === 'string' ? input : input.url);
    void path;
    return { ok: false, status: 503, async json() { return { ok: false, error: '配置接口不可用' }; } };
  };
  const { Page } = loadPage({ fetchImpl: failing, react: mini.react });
  const { tree, hookCounts } = await renderToSettle(Page, mini, { fetchImpl: failing });
  assert.deepEqual([...new Set(hookCounts)].length, 1, `hook count changed: ${hookCounts.join(', ')}`);
  const text = strings(tree).join(' | ');
  assert.match(text, /配置接口不可用/, 'the failure is shown instead of a blank panel');
});
