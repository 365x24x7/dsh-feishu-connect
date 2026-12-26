/**
 * Quiet-hours tests.
 *
 * Pinned against the two v1 defects:
 *   2026-09-20 was a Sunday the country WORKED (中秋节前补班). The weekday heuristic
 *   calls that a holiday, so the classification source must be visible and the
 *   holiday API must actually be reachable (browser UA, independent throttles).
 */

import { test } from 'node:test';
import { strict as assert } from 'node:assert';

import {
  createHolidayClient,
  createQuietHours,
  inWindow,
  parseWindow,
  parseWindows,
  weekdayClassify,
} from '../../src/host/quiet/hours.js';

// --- window parsing --------------------------------------------------------

test('a well-formed window parses to minutes since midnight', () => {
  const window = parseWindow('08:00-11:30');
  assert.equal(window.start, 8 * 60);
  assert.equal(window.end, 11 * 60 + 30);
});

test('malformed windows are refused rather than coerced', () => {
  for (const bad of ['8:00-11:30', '08:00-11:3', '24:00-01:00', '08:60-09:00', '08:00-08:00', '', 'noon']) {
    assert.equal(parseWindow(bad), null, `${bad} must not parse`);
  }
});

test('a window list reports its invalid entries', () => {
  const { windows, invalid } = parseWindows('08:00-11:30, oops ,19:00-21:00');
  assert.equal(windows.length, 2);
  assert.deepEqual(invalid, ['oops']);
});

test('an empty window list means no quiet period at all', () => {
  assert.deepEqual(parseWindows('').windows, []);
  assert.deepEqual(parseWindows(undefined).windows, []);
  assert.deepEqual(parseWindows('   ').windows, []);
});

test('window membership is half-open so the end minute is not quiet', () => {
  const window = parseWindow('08:00-11:30');
  assert.equal(inWindow(8 * 60, window), true, 'start is quiet');
  assert.equal(inWindow(11 * 60 + 29, window), true);
  assert.equal(inWindow(11 * 60 + 30, window), false, 'end is not quiet');
  assert.equal(inWindow(7 * 60 + 59, window), false);
});

test('a window may wrap past midnight', () => {
  const window = parseWindow('23:00-02:00');
  assert.equal(inWindow(23 * 60 + 30, window), true);
  assert.equal(inWindow(1 * 60, window), true);
  assert.equal(inWindow(12 * 60, window), false);
});

// --- day classification ----------------------------------------------------

test('the weekday heuristic treats a weekend as holiday', () => {
  // 2026-09-20 is a Sunday — the day the country actually worked.
  const sunday = new Date(2026, 8, 20, 9, 0);
  assert.equal(sunday.getDay(), 0);
  assert.deepEqual(weekdayClassify(sunday), { kind: 'holiday', source: 'weekday', name: undefined });
});

test('the classifier source is always reported', async () => {
  const quiet = createQuietHours({
    config: { enabled: true, weekdayWindows: '08:00-11:30', holidayWindows: '' },
  });
  const result = await quiet.evaluate(new Date(2026, 7, 26, 9, 0)); // Wednesday
  assert.equal(result.daySource, 'weekday');
  assert.equal(result.dayKind, 'workday');
});

// --- evaluation ------------------------------------------------------------

function fixed(kind, source = 'test') {
  return async () => ({ kind, source });
}

test('disabled quiet hours never suppress', async () => {
  const quiet = createQuietHours({ config: { enabled: false, weekdayWindows: '00:00-23:59' } });
  const result = await quiet.evaluate(new Date(2026, 7, 26, 9, 0));
  assert.equal(result.quiet, false);
  assert.equal(result.enabled, false);
  assert.equal(await quiet.shouldSuppressPush(new Date(2026, 7, 26, 9, 0)), false);
});

test('a workday window suppresses inside it and releases outside it', async () => {
  const quiet = createQuietHours({
    config: { enabled: true, weekdayWindows: '08:00-11:30', holidayWindows: '' },
    classifyDay: fixed('workday'),
  });
  const inside = await quiet.evaluate(new Date(2026, 7, 26, 9, 0));
  assert.equal(inside.quiet, true);
  assert.equal(inside.window, '08:00-11:30');

  const outside = await quiet.evaluate(new Date(2026, 7, 26, 14, 0));
  assert.equal(outside.quiet, false);
});

test('holiday and workday use different window lists', async () => {
  const config = {
    enabled: true,
    weekdayWindows: '08:00-11:30',
    holidayWindows: '10:00-16:00',
  };
  const workday = createQuietHours({ config, classifyDay: fixed('workday') });
  const holiday = createQuietHours({ config, classifyDay: fixed('holiday') });

  const at = new Date(2026, 7, 26, 12, 0);
  assert.equal((await workday.evaluate(at)).quiet, false, 'noon is outside the weekday window');
  assert.equal((await holiday.evaluate(at)).quiet, true, 'noon is inside the holiday window');
});

test('a compensatory workday is not treated as a holiday', async () => {
  // The 2026-09-20 regression: classified holiday ⇒ the holiday window applied.
  const config = { enabled: true, weekdayWindows: '08:00-11:30', holidayWindows: '10:00-16:00' };
  const quiet = createQuietHours({
    config,
    classifyDay: async () => ({ kind: 'workday', source: 'api-year', name: '中秋节前补班' }),
  });
  const result = await quiet.evaluate(new Date(2026, 8, 20, 12, 0));
  assert.equal(result.dayKind, 'workday');
  assert.equal(result.quiet, false, 'the workday window does not cover noon');
  assert.equal(result.dayName, '中秋节前补班');
});

test('a throwing classifier falls back to the heuristic and says so', async () => {
  const quiet = createQuietHours({
    config: { enabled: true, weekdayWindows: '00:00-23:59', holidayWindows: '' },
    classifyDay: async () => { throw new Error('network down'); },
  });
  const result = await quiet.evaluate(new Date(2026, 7, 26, 9, 0)); // Wednesday
  assert.equal(result.dayKind, 'workday', 'heuristic keeps the week working');
  assert.equal(result.daySource, 'weekday-after-error');
});

test('an empty window list can never be quiet', async () => {
  const quiet = createQuietHours({
    config: { enabled: true, weekdayWindows: '', holidayWindows: '' },
    classifyDay: fixed('workday'),
  });
  assert.equal((await quiet.evaluate(new Date(2026, 7, 26, 9, 0))).quiet, false);
});

test('an invalid window is reported to the caller instead of vanishing', () => {
  const seen = [];
  createQuietHours({
    config: { enabled: true, weekdayWindows: '08:00-11:30,oops', holidayWindows: 'bad' },
    onInvalidWindow: (entry) => seen.push(entry.window),
  });
  assert.deepEqual(seen, ['oops', 'bad']);
});

test('updating the configuration takes effect immediately', async () => {
  const quiet = createQuietHours({
    config: { enabled: true, weekdayWindows: '08:00-11:30' },
    classifyDay: fixed('workday'),
  });
  const at = new Date(2026, 7, 26, 9, 0);
  assert.equal((await quiet.evaluate(at)).quiet, true);
  quiet.update({ enabled: true, weekdayWindows: '19:00-21:00' });
  assert.equal((await quiet.evaluate(at)).quiet, false);
});

test('the urgent flag does not bypass suppression', async () => {
  // An urgent reminder attached to a card that should never have been sent is
  // worse than no reminder; the card stays on the desktop either way.
  const quiet = createQuietHours({
    config: { enabled: true, weekdayWindows: '08:00-11:30', urgent: true },
    classifyDay: fixed('workday'),
  });
  assert.equal(await quiet.shouldSuppressPush(new Date(2026, 7, 26, 9, 0)), true);
});

// --- holiday client --------------------------------------------------------

test('holiday requests carry a browser user agent', async () => {
  // Without it Timor.tech answers 403 + Cloudflare challenge, which made v1 fall
  // through to the heuristic forever.
  const calls = [];
  const client = createHolidayClient({
    now: () => 0,
    fetchImpl: async (url, init) => {
      calls.push({ url, init });
      return { ok: true, status: 200, json: async () => ({ holiday: {} }) };
    },
  });
  await client.classify(new Date(2026, 8, 20, 9, 0));
  assert.ok(calls.length >= 1);
  assert.match(calls[0].init.headers['user-agent'], /Mozilla\/5\.0/, 'a UA is mandatory');
});

test('the year table classifies a compensatory workday from one request', async () => {
  let requests = 0;
  const client = createHolidayClient({
    now: () => 0,
    fetchImpl: async () => {
      requests += 1;
      return {
        ok: true,
        status: 200,
        json: async () => ({ holiday: { '09-20': { holiday: false, name: '中秋节前补班' } } }),
      };
    },
  });
  const result = await client.classify(new Date(2026, 8, 20, 9, 0));
  assert.equal(result.kind, 'workday');
  assert.equal(result.source, 'api-year');
  assert.equal(result.name, '中秋节前补班');
  assert.equal(requests, 1);
});

test('a day absent from the year table is an ordinary weekday', async () => {
  const client = createHolidayClient({
    now: () => 0,
    fetchImpl: async () => ({ ok: true, status: 200, json: async () => ({ holiday: {} }) }),
  });
  const wednesday = await client.classify(new Date(2026, 7, 26, 9, 0));
  assert.equal(wednesday.kind, 'workday');
  assert.equal(wednesday.source, 'api-year-ordinary');

  const sunday = await client.classify(new Date(2026, 8, 27, 9, 0));
  assert.equal(sunday.kind, 'holiday', 'an ordinary weekend still falls to the heuristic');
});

test('a year-endpoint failure does not block the single-day fallback', async () => {
  // v1 shared one throttle key between the endpoints, so a year failure silenced
  // the day fallback too — the chain could never reach its middle rung.
  const urls = [];
  const client = createHolidayClient({
    now: () => 0,
    fetchImpl: async (url) => {
      urls.push(url);
      if (url.includes('/year/')) return { ok: false, status: 503, json: async () => ({}) };
      return { ok: true, status: 200, json: async () => ({ type: { type: 3, name: '补班' } }) };
    },
  });
  const result = await client.classify(new Date(2026, 8, 20, 9, 0));
  assert.equal(result.kind, 'workday');
  assert.equal(result.source, 'api-day', 'the day endpoint must still be tried');
  assert.ok(urls.some((url) => url.includes('/holiday/info/')), 'the day endpoint was called');
});

test('total API failure degrades to the weekday heuristic', async () => {
  const client = createHolidayClient({
    now: () => 0,
    fetchImpl: async () => { throw new Error('offline'); },
  });
  const result = await client.classify(new Date(2026, 7, 26, 9, 0));
  assert.equal(result.source, 'weekday');
  assert.equal(result.kind, 'workday');
});

test('repeated calls inside the throttle window do not refetch', async () => {
  let requests = 0;
  let clock = 0;
  const client = createHolidayClient({
    now: () => clock,
    throttleMs: 60_000,
    fetchImpl: async () => {
      requests += 1;
      return { ok: true, status: 200, json: async () => ({ holiday: {} }) };
    },
  });
  await client.classify(new Date(2026, 7, 26, 9, 0));
  const afterFirst = requests;
  clock = 1_000;
  await client.classify(new Date(2026, 7, 26, 10, 0));
  assert.equal(requests, afterFirst, 'the year table is cached, not refetched');
});
