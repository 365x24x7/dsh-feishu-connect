/**
 * The client-half probe is the tool that answers 「设置页为什么是白的」 from inside the
 * host, so it has to be right about the three things it claims to distinguish: the
 * package is composed, the served bytes compile, and the served bytes are the ones on
 * disk. Each case below pins one of those, plus the sibling-damage attribution that
 * names the plugin whose syntax error killed a shared combo.
 */

import { test } from 'node:test';
import { strict as assert } from 'node:assert';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

import { probeClientHalf } from '../../src/host/diagnostics/client-probe.js';

const ID = '@cc-connect/dsh-feishu';
const GOOD = [
  'window.__ModuleLoader__.load({',
  `  id: '${ID}',`,
  '  factory(require) { return { inject: [], apply() {} }; },',
  '});',
  '',
].join('\n');

function sandbox(t) {
  const dir = mkdtempSync(join(tmpdir(), 'cc-probe-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function writeBundle(t, source) {
  const dir = sandbox(t);
  const path = join(dir, 'index.js');
  writeFileSync(path, source);
  return path;
}

/**
 * A `clientModules` stand-in shaped like the real service.
 * @param {object} options
 * @param {string} options.clientPath
 * @param {string} [options.served] bytes returned for this package's combo
 * @param {Array<{phase: string, url: string, entries: string[], served: string}>} [options.batches]
 */
function fakeModules({ clientPath, served = GOOD, batches = [] }) {
  return {
    graph: () => ({
      rev: 'combo0000000',
      release: { version: '0.2.1-rc.2', commit: 'test' },
      entries: [{ id: ID, url: `plugins/??${ID}/client.js&rev=aaaa11112222`, rev: 'aaaa11112222' }],
      batches: batches.map((batch) => ({
        phase: batch.phase,
        rev: 'bbbb22223333',
        url: batch.url,
        entries: batch.entries,
      })),
    }),
    clientPath: () => clientPath,
    artifactBaseline: () => ({ path: clientPath, mtimeMs: 1, ctimeMs: 2, size: 3 }),
    fetchBundle: async ({ method, url }) => {
      assert.equal(method, 'GET');
      const batch = batches.find((candidate) => url === `/${candidate.url}`);
      const body = batch === undefined ? served : batch.served;
      if (body === undefined) return new Response('missing', { status: 404 });
      return new Response(body, { status: 200, headers: { 'content-type': 'text/javascript' } });
    },
  };
}

const ctxWith = (modules) => ({ get: (name) => (name === 'clientModules' ? modules : undefined) });

test('a healthy composition reports a compiling bundle and a matching snapshot', async (t) => {
  const path = writeBundle(t, GOOD);
  const report = await probeClientHalf({ ctx: ctxWith(fakeModules({ clientPath: path })), id: ID });

  assert.equal(report.service.available, true);
  assert.equal(report.graph.entry.id, ID);
  assert.deepEqual(report.graph.knownIds, [ID]);
  assert.equal(report.disk.present, true);
  assert.equal(report.disk.syntax.ok, true);
  assert.equal(report.disk.registersFactory, true);
  assert.equal(report.served.status, 200);
  assert.equal(report.served.syntax.ok, true);
  assert.equal(report.served.matchesDisk, true);
  assert.equal(report.served.registrationLine, 1);
});

test('a missing client-modules service is reported, not thrown', async () => {
  const report = await probeClientHalf({ ctx: { get: () => undefined }, id: ID });
  assert.equal(report.service.available, false);
  assert.equal(report.graph, null);
  assert.equal(report.served, null);
});

test('a package the host did not compose is visible as an absent graph entry', async (t) => {
  const path = writeBundle(t, GOOD);
  const modules = fakeModules({ clientPath: path });
  const original = modules.graph;
  modules.graph = () => {
    const graph = original();
    return { ...graph, entries: [], batches: [] };
  };
  const report = await probeClientHalf({ ctx: ctxWith(modules), id: ID });
  assert.equal(report.graph.entry, null);
  assert.equal(report.served, null, 'nothing to fetch without an entry url');
  assert.equal(report.disk.syntax.ok, true, 'the file itself is still inspected');
});

test('a syntax error in the served bytes is reported with its line', async (t) => {
  const path = writeBundle(t, GOOD);
  const broken = GOOD.replace('factory(require) {', 'factory(require {');
  const report = await probeClientHalf({
    ctx: ctxWith(fakeModules({ clientPath: path, served: broken })),
    id: ID,
  });
  assert.equal(report.served.syntax.ok, false);
  assert.match(report.served.syntax.error, /Unexpected|SyntaxError|missing/i);
  assert.equal(typeof report.served.syntax.line, 'number');
  assert.equal(report.disk.syntax.ok, true, 'the disk copy is judged on its own');
});

test('a syntax error in a shared combo is attributed to the package that owns the line', async (t) => {
  const path = writeBundle(t, GOOD);
  // Two packages concatenated the way the loader does it; the second one is broken.
  const first = 'window.__ModuleLoader__.load({ id: "first-pkg", factory: () => ({}) });\n';
  const brokenSecond = 'window.__ModuleLoader__.load({ id: "second-pkg", factory: () => ({} });\n';
  const combo = `${first};\n${brokenSecond};\n`;
  const report = await probeClientHalf({
    ctx: ctxWith(fakeModules({
      clientPath: path,
      batches: [{
        phase: 'application',
        url: 'plugins/??first-pkg/client.js,second-pkg/client.js&rev=bbbb22223333',
        entries: ['first-pkg', 'second-pkg'],
        served: combo,
      }],
    })),
    id: ID,
    batches: true,
  });
  assert.equal(report.batchCompiles.length, 1);
  const batch = report.batchCompiles[0];
  assert.equal(batch.syntax.ok, false);
  assert.equal(batch.culprit, 'second-pkg', 'the failing line belongs to the second bundle');
});

test('batch checking is opt-in, so the default response stays small', async (t) => {
  const path = writeBundle(t, GOOD);
  const modules = fakeModules({
    clientPath: path,
    batches: [{ phase: 'application', url: 'plugins/??a/client.js&rev=x', entries: ['a'], served: GOOD }],
  });
  const without = await probeClientHalf({ ctx: ctxWith(modules), id: ID });
  assert.equal(without.batchCompiles, undefined);
  const withBatches = await probeClientHalf({ ctx: ctxWith(modules), id: ID, batches: true });
  assert.equal(withBatches.batchCompiles.length, 1);
  assert.equal(withBatches.batchCompiles[0].syntax.ok, true);
});

test('a missing file is reported without throwing', async (t) => {
  const dir = sandbox(t);
  const report = await probeClientHalf({ ctx: ctxWith(fakeModules({ clientPath: join(dir, 'nope.js') })), id: ID });
  assert.equal(report.disk.present, false);
  assert.equal(report.served.matchesDisk, false);
});
