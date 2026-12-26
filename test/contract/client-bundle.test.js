/**
 * Client bundle contract test.
 *
 * The client half is not executed by Node, but its contract can still be pinned:
 * it must register a lazy factory, and that factory must return a plugin object
 * (`{ inject, apply }`) rather than doing work at materialisation time. An earlier
 * draft required a module that does not exist, which would have thrown the moment
 * the browser materialised the bundle — invisible to every host-side test.
 */

import { test } from 'node:test';
import { strict as assert } from 'node:assert';
import { existsSync, readFileSync } from 'node:fs';
import { Script } from 'node:vm';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const __dirname = dirname(fileURLToPath(import.meta.url));
const root_dir = join(__dirname, '../..');
const source = readFileSync(join(__dirname, '../../src/client/index.js'), 'utf8');

test('the client source parses as JavaScript', () => {
  // The host never executes this file, and every other assertion here is a
  // regex over its text — so a stray unbalanced paren used to ship green and
  // surfaced only as `web boot: entry did not activate` in the browser.
  assert.doesNotThrow(
    () => new Script(source, { filename: 'src/client/index.js' }),
    'client source must parse before it can be bundled',
  );
});

test('the client registers one lazy factory under the package id', () => {
  assert.match(source, /window\.__ModuleLoader__\.load\(/);
  assert.match(source, /id:\s*'@cc-connect\/dsh-feishu'/);
  assert.match(source, /factory\s*\(require\)/);
});

test('the factory returns a plugin object instead of acting at materialisation', () => {
  // Materialisation-time side effects beyond rendering are the failure mode; the
  // plugin must hand back { inject, apply } so the Loader can manage lifecycle.
  assert.match(source, /inject:\s*\[/, 'must declare injected client services');
  assert.match(source, /apply\s*\(ctx\)/, 'must expose apply(ctx)');
  assert.doesNotMatch(
    source,
    /require\('@deepseek-ai\/dsh-client-context'\)/,
    'that module does not exist; requiring it throws at materialisation',
  );
});

test('only known client modules are required', () => {
  const requires = [...source.matchAll(/require\('([^']+)'\)/g)].map((m) => m[1]);
  for (const specifier of requires) {
    assert.equal(specifier, 'react', `unexpected client require: ${specifier}`);
  }
});

test('the client contributes a sidebar panel and keeps a settings fallback', () => {
  assert.match(source, /name:\s*'main',\s*key:\s*PANEL_ID/);
  assert.match(source, /name:\s*'sidebar\.panellist',\s*id:\s*PANEL_ID/);
  assert.match(source, /name:\s*'settings\.section',\s*id:\s*PANEL_ID/);
  assert.match(source, /PANEL_SLOTS\s*=\s*\['main', 'sidebar\.panellist', 'sidebar\.panellist\.actions'\]/);
  assert.match(source, /'sidebar\.label'/);
});

test('both locales are registered and disposed together', () => {
  assert.match(source, /locale\.register\('cc-connect-feishu',\s*'zh'/);
  assert.match(source, /locale\.register\('cc-connect-feishu',\s*'en'/);
  assert.match(source, /return \(\) => \{ for \(const dispose of disposers\) dispose\(\); \}/);
});

test('the zh and en copy tables have identical key sets', () => {
  const zhStart = source.indexOf('      zh: {');
  const enStart = source.indexOf('      en: {', zhStart);
  const end = source.indexOf('\n    };', enStart);
  assert.ok(zhStart > 0 && enStart > zhStart && end > enStart, 'both locale tables must be found');
  const zh = source.slice(zhStart, enStart);
  const en = source.slice(enStart, end);
  // Keys are written both ways: `'nav.label'` needs quotes, `unavailable` does
  // not. `\s` would also match newlines, letting a quantifier span lines and
  // match the wrong key; require literal spaces.
  const KEYS = /^ {8}(?:'([^']+)'|([A-Za-z_$][\w$]*)):/gm;
  const keys = (block) => [...block.matchAll(KEYS)].map((m) => m[1] ?? m[2]).sort();
  const zhKeys = keys(zh);
  const enKeys = keys(en);
  assert.ok(zhKeys.length > 0, 'no zh keys parsed');
  assert.deepEqual(zhKeys, enKeys, 'a key exists in one locale only');
});

test('every t() key used by the page exists in the copy table', () => {
  const start = source.indexOf('      zh: {');
  const end = source.indexOf('\n    };', source.indexOf('      en: {', start));
  const table = source.slice(start, end);
  const declared = new Set(
    [...table.matchAll(/^ {8}(?:'([^']+)'|([A-Za-z_$][\w$]*)):/gm)].map((m) => m[1] ?? m[2]),
  );
  const used = new Set([...source.matchAll(/\bt\('([^']+)'\)/g)].map((m) => m[1]));
  assert.ok(used.size > 0, 'no t() calls found');
  for (const key of used) {
    assert.ok(declared.has(key), `t('${key}') is used but not declared`);
  }
});

test('the page never asks the host for a credential', () => {
  assert.doesNotMatch(source, /app_secret/i, 'the page must not reference app_secret');
  assert.doesNotMatch(source, /localStorage/, 'no credential caching in the browser');
});
test('the served entry is the file exports["./client"] names, and only that file ships', () => {
  // What the host actually reads is `exports["./client"]`, resolved relative to the
  // package.json the Loader located — nothing else. A second copy at the package root
  // looked reassuring and had to be hand-synced, so a fix could land in one file while
  // the browser kept running the other. One entry, one path.
  const manifest = JSON.parse(readFileSync(join(root_dir, 'package.json'), 'utf8'));
  const declared = manifest.exports?.['./client'];
  assert.equal(typeof declared, 'string', 'exports["./client"] must be a string path');
  const entry = join(root_dir, declared);
  assert.ok(existsSync(entry), `${declared} must exist`);
  const entrySource = readFileSync(entry, 'utf8');
  assert.match(entrySource, /__ModuleLoader__\.load\(/, 'it is the loader entry');
  assert.equal(
    entrySource.match(/__ModuleLoader__\.load\(/g)?.length,
    1,
    'one registration per file: the loader serves this file verbatim',
  );
  assert.ok(
    !existsSync(join(root_dir, 'client.js')),
    'no second copy at the package root — it would silently diverge from the served file',
  );
  assert.ok(
    !manifest.files.includes('client.js'),
    'the published file list must not promise a root client.js',
  );
});

test('every require() in the client half names a module the shell provides', () => {
  // `require` inside the factory resolves the same way the host does; an unknown
  // specifier throws at materialisation, which the browser reports only as
  // "import failed" for the whole package.
  const requires = [...source.matchAll(/require\('([^']+)'\)/g)].map((m) => m[1]);
  assert.deepEqual([...new Set(requires)], ['react']);
});
test('the page component renders without a temporal-dead-zone throw', () => {
  // A settings section that throws during render shows a blank panel — the exact
  // 「飞书连接是空白的」 report. This executes the real bundle text with a minimal
  // React stand-in and fails on any reference-before-initialization.
  const React = {
    createElement: (tag, props, ...children) => ({ tag, props, children: children.flat() }),
    useState: (initial) => [typeof initial === 'function' ? initial() : initial, () => {}],
    useEffect: () => {},
    useCallback: (fn) => fn,
    useRef: () => ({ current: null }),
  };
  const requireShim = (name) => { if (name !== 'react') throw new Error('unexpected require: ' + name); return React; };
  let plugin = null;
  const windowShim = { __ModuleLoader__: { load: (options) => { plugin = options; } } };
  // Execute the real bundle text — this is what the browser does at materialisation.
  new Function('window', 'require', source)(windowShim, requireShim);
  assert.ok(plugin !== null, 'the bundle called __ModuleLoader__.load');

  const registered = [];
  const ctx = {
    locale: { register: () => () => {}, bind: () => (key) => key },
    slots: {
      inject: (_name, fn) => { fn(); },
      register: (def, Page) => {
        registered.push({ def, Page });
        return () => {
          const index = registered.findIndex((entry) => entry.def === def);
          if (index !== -1) registered.splice(index, 1);
        };
      },
    },
    effect: (fn) => fn(),
  };
  plugin.factory(requireShim).apply(ctx);
  assert.deepEqual(
    registered.map((entry) => entry.def.name).sort(),
    ['main', 'sidebar.panellist'],
    'a full 0.3.0 seat registers the panel page and its sidebar row, not a settings section',
  );
  const main = registered.find((entry) => entry.def.name === 'main');
  const row = registered.find((entry) => entry.def.name === 'sidebar.panellist');
  assert.equal(main.def.key, 'cc-connect-feishu');
  assert.equal(row.def.id, main.def.key, 'the row id and main key address each other');
  assert.equal(row.def.order, 30);
  const tree = main.Page();
  assert.equal(tree.tag, 'div', 'the page renders a root element');
});
