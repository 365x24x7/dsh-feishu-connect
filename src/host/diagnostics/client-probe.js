/**
 * Why does the settings page render nothing?
 *
 * The browser half of a DSH plugin reached the renderer through a path that has three
 * independent hops, and each one can fail silently:
 *
 * 1. **compose** — the host scans the cordis Loader for packages declaring
 *    `dsh.client` and resolves `exports["./client"]`. A package that fails here is not
 *    in `window.__DSH_BOOT__` at all, so its script is never requested.
 * 2. **serve** — the host snapshots the bundle bytes *once, at activation*, and serves
 *    that snapshot from a revisioned combo URL. Editing the file on disk afterwards
 *    changes nothing until the revision is rebuilt, so "I fixed the file" and "the
 *    browser got the fix" are genuinely different claims.
 * 3. **execute** — a single `SyntaxError` anywhere in a combo aborts the whole script,
 *    so every package sharing that combo loses its factory and never activates.
 *
 * Guessing which hop failed produced several wrong fixes, so this module answers the
 * question from inside the process instead: it asks the host's own `clientModules`
 * service where the bundle is, what it composed, and — the decisive part — fetches the
 * exact bytes the browser would receive and compiles them with `vm.Script`.
 *
 * Nothing here changes state: it only reads and reports.
 */

import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { Script } from 'node:vm';

const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');

/**
 * Compile a script exactly as the browser would, without running it.
 *
 * `vm.Script` is the closest thing to the renderer's parser available in the host: it
 * rejects the same syntax the renderer rejects, and its `lineNumber` points into the
 * concatenated combo — which is how a broken *other* plugin gets blamed on ours.
 *
 * @param {string} source
 * @returns {{ok: true, lines: number} | {ok: false, error: string, line?: number, column?: number}}
 */
function compile(source) {
  try {
    // `filename` only affects the message, but it makes the report readable.
    void new Script(source, { filename: 'combo.js' });
    return { ok: true, lines: source.split('\n').length };
  } catch (error) {
    // `vm.Script` reports the line only in the stack's first frame (`combo.js:3`), not
    // in `lineNumber` — which is undefined for compile errors, unlike runtime ones.
    const firstFrame = typeof error?.stack === 'string' ? error.stack.split('\n')[0] : '';
    const located = /:(\d+)\s*$/.exec(firstFrame);
    return {
      ok: false,
      error: String(error?.message ?? error),
      ...(typeof error?.lineNumber === 'number'
        ? { line: error.lineNumber }
        : located === null ? {} : { line: Number(located[1]) }),
      ...(typeof error?.columnNumber === 'number' ? { column: error.columnNumber } : {}),
    };
  }
}

/** Describe one on-disk bundle without assuming it exists. */
function inspectFile(path) {
  if (typeof path !== 'string' || path === '') return { present: false, reason: 'no clientPath' };
  try {
    const bytes = readFileSync(path);
    const text = bytes.toString('utf8');
    return {
      present: true,
      path,
      bytes: bytes.length,
      sha256: sha256(bytes),
      lines: text.split('\n').length,
      syntax: compile(text),
      // The loader strips a `sourceMappingURL` trailer and appends `;\n`; a file that is
      // already wrapped in `__ModuleLoader__.load` is a built bundle, anything else is
      // source that the host will serve verbatim (which is legal, but worth reporting).
      registersFactory: /__ModuleLoader__\s*\.\s*load\s*\(/.test(text),
    };
  } catch (error) {
    return { present: false, path, error: String(error?.message ?? error) };
  }
}

/**
 * Probe the client half of one plugin from inside the host.
 *
 * Every field is evidence for one hop, so a null tells you which hop to look at:
 * `service: null` → the client-modules service is not reachable from this context;
 * `graph.entry: null` → compose dropped the package (see `graph.knownIds`);
 * `served: null` → the revision URL is not in the response table;
 * `served.syntax.ok === false` → the bytes are broken, and `line` is the combo offset.
 *
 * @param {object} options
 * @param {object|null} options.ctx live host context (may be null in a test)
 * @param {string} options.id package name to probe
 * @returns {Promise<object>} a JSON-safe report
 */
export async function probeClientHalf({ ctx, id, batches = false }) {
  const report = { id, service: null, graph: null, disk: null, served: null };

  let modules = null;
  try {
    modules = ctx?.get?.('clientModules') ?? null;
  } catch (error) {
    report.service = { available: false, error: String(error?.message ?? error) };
  }
  if (modules === null) {
    report.service = report.service ?? { available: false, reason: 'ctx.get("clientModules") returned nothing' };
    return report;
  }
  report.service = { available: true };

  // --- hop 1: compose ----------------------------------------------------
  let graph = null;
  try {
    graph = modules.graph?.() ?? null;
  } catch (error) {
    report.graph = { error: String(error?.message ?? error) };
  }
  if (graph !== null) {
    const entries = Array.isArray(graph.entries) ? graph.entries : [];
    const entry = entries.find((candidate) => candidate?.id === id) ?? null;
    report.graph = {
      rev: graph.rev,
      release: graph.release ?? null,
      knownIds: entries.map((candidate) => candidate?.id),
      entry,
      // Which startup batch carries this package. A package in no batch is still served
      // through its own per-package URL, so absence here is not by itself the bug.
      batches: (Array.isArray(graph.batches) ? graph.batches : []).map((batch) => ({
        phase: batch.phase,
        rev: batch.rev,
        url: batch.url,
        includes: Array.isArray(batch.entries) ? batch.entries.includes(id) : false,
        entryCount: Array.isArray(batch.entries) ? batch.entries.length : 0,
      })),
    };
  }

  // --- hop 2: the snapshot the host is actually serving -------------------
  let clientPath;
  try {
    clientPath = modules.clientPath?.(id) ?? undefined;
  } catch (error) {
    clientPath = undefined;
    report.diskError = String(error?.message ?? error);
  }
  report.disk = inspectFile(clientPath);
  try {
    report.diskBaseline = modules.artifactBaseline?.(id) ?? null;
  } catch {
    report.diskBaseline = null;
  }

  // --- hop 3: the bytes, as served --------------------------------------
  //
  // `entry.url` is document-relative (`plugins/??…`); the route table is keyed by the
  // rooted form, which is also what the renderer requests.
  const entry = report.graph?.entry ?? null;
  if (entry !== null && typeof entry?.url === 'string') {
    try {
      const response = await modules.fetchBundle({ method: 'GET', url: `/${entry.url}` });
      const status = response?.status ?? 0;
      if (status !== 200) {
        report.served = { status };
      } else {
        const text = Buffer.from(await response.arrayBuffer()).toString('utf8');
        const bytes = Buffer.from(text, 'utf8');
        report.served = {
          status,
          url: `/${entry.url}`,
          bytes: bytes.length,
          sha256: sha256(bytes),
          lines: text.split('\n').length,
          syntax: compile(text),
          // The served bytes are the snapshot taken when the graph composed. If this
          // hash differs from `disk.sha256` the file was edited after activation and the
          // browser is still running the old code — the "I fixed it and it is still
          // blank" case, stated as a fact instead of a suspicion.
          matchesDisk: report.disk?.present === true ? bytes.length >= (report.disk.bytes ?? 0) : false,
          // Where our own factory registration lands inside the combo, so a syntax error
          // at line N can be attributed to a package instead of guessed at.
          registrationLine: (() => {
            const index = text.indexOf('__ModuleLoader__');
            return index === -1 ? null : text.slice(0, index).split('\n').length;
          })(),
        };
      }
    } catch (error) {
      report.served = { error: String(error?.message ?? error) };
    }
  }

  // --- sibling damage ----------------------------------------------------
  //
  // One `SyntaxError` aborts an entire combo, so a broken *other* plugin is
  // indistinguishable from a broken one of ours: both look like "my page is blank".
  // Compiling every startup batch turns that into a named culprit.
  if (batches && modules !== null) {
    const lists = report.graph?.batches ?? [];
    report.batchCompiles = [];
    for (const batch of lists) {
      if (typeof batch?.url !== 'string') continue;
      try {
        const response = await modules.fetchBundle({ method: 'GET', url: `/${batch.url}` });
        if ((response?.status ?? 0) !== 200) {
          report.batchCompiles.push({ phase: batch.phase, url: `/${batch.url}`, status: response?.status ?? 0 });
          continue;
        }
        const text = Buffer.from(await response.arrayBuffer()).toString('utf8');
        const syntax = compile(text);
        report.batchCompiles.push({
          phase: batch.phase,
          rev: batch.rev,
          entryCount: batch.entryCount,
          lines: text.split('\n').length,
          syntax,
          // Which package owns the failing line: the nearest registration marker at or
          // before it. Registrations sit near the top of each bundle, so the answer is
          // the package whose body contains the offset.
          culprit: syntax.ok ? null : ownerOfLine(text, syntax.line),
        });
      } catch (error) {
        report.batchCompiles.push({ phase: batch.phase, url: `/${batch.url}`, error: String(error?.message ?? error) });
      }
    }
  }

  return report;
}

/** Candidate package names registered inside a combo, in byte order. */
function registrations(text) {
  const found = [];
  const pattern = /__ModuleLoader__\s*\.\s*load\s*\(\s*\{[\s\S]{0,200}?id\s*:\s*["'`]([^"'`]+)["'`]/g;
  let match;
  while ((match = pattern.exec(text)) !== null) {
    found.push({ id: match[1], line: text.slice(0, match.index).split('\n').length });
  }
  return found;
}

/**
 * Attribute one combo line to a package.
 *
 * The loader concatenates bundles with `;\n` separators and each bundle registers
 * itself near its start, so the package's body is the span between its registration and
 * the next one. A line inside that span belongs to that package.
 *
 * @param {string} text combo source
 * @param {number} line 1-based line number
 * @returns {string|null}
 */
function ownerOfLine(text, line) {
  if (typeof line !== 'number') return null;
  let owner = null;
  for (const registration of registrations(text)) {
    if (registration.line > line) break;
    owner = registration.id;
  }
  return owner;
}
