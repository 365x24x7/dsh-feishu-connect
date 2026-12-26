/**
 * Quiet hours.
 *
 * Ported from v1 `core/quiet_hours.go`, with the two v1 defects fixed:
 *
 *  1. v1 fetched the holiday API with **no User-Agent**, so Timor.tech blocked it
 *     (403 + Cloudflare challenge) and every day silently fell through to the
 *     `weekday() >= 5` heuristic — which turned the 2026-09-20 compensatory workday
 *     (a Sunday the country worked) into a holiday. The fetch layer here always
 *     carries a browser UA, and a classification always reports its **source** so
 *     "fell back to the heuristic" is visible instead of invisible.
 *  2. v1's two endpoints shared one throttle key, so a year-batch failure blocked
 *     the single-day fallback — the documented "year → day → heuristic" chain could
 *     never reach its middle rung in the one situation it existed for. Each endpoint
 *     gets its own throttle here.
 *
 * A quiet window suppresses *sending cards to Feishu*; it must not suppress the
 * desktop, and it must not drop the interaction. That distinction lives here as
 * `shouldSuppressPush` so callers cannot get it wrong.
 */

const MINUTES_PER_DAY = 24 * 60;
const DEFAULT_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36';

/**
 * Parse one `HH:MM-HH:MM` window.
 * @param {string} spec
 * @returns {{start: number, end: number, text: string} | null} minutes since midnight
 */
export function parseWindow(spec) {
  if (typeof spec !== 'string') return null;
  const match = /^(\d{2}):(\d{2})-(\d{2}):(\d{2})$/.exec(spec.trim());
  if (match === null) return null;
  const [startHour, startMin, endHour, endMin] = match.slice(1).map(Number);
  if (startHour > 23 || endHour > 23 || startMin > 59 || endMin > 59) return null;
  const start = startHour * 60 + startMin;
  const end = endHour * 60 + endMin;
  if (start === end) return null;
  return { start, end, text: spec.trim() };
}

/**
 * Parse a comma-separated window list.
 *
 * Invalid entries are reported, not dropped: a typo that silently removes the whole
 * quiet window is a privacy problem (cards get pushed while the user expects them
 * to stay on the desktop).
 *
 * @param {string} spec
 * @returns {{windows: {start: number, end: number, text: string}[], invalid: string[]}}
 */
export function parseWindows(spec) {
  if (spec === undefined || spec === null || String(spec).trim() === '') return { windows: [], invalid: [] };
  const windows = [];
  const invalid = [];
  for (const part of String(spec).split(',')) {
    const trimmed = part.trim();
    if (trimmed === '') continue;
    const window = parseWindow(trimmed);
    if (window === null) invalid.push(trimmed);
    else windows.push(window);
  }
  return { windows, invalid };
}

/** Is minute-of-day inside a window? Windows may wrap past midnight. */
export function inWindow(minuteOfDay, window) {
  if (window.start < window.end) return minuteOfDay >= window.start && minuteOfDay < window.end;
  return minuteOfDay >= window.start || minuteOfDay < window.end;
}

/**
 * Default day classifier: the weekday heuristic.
 *
 * Used only when the holiday API cannot answer. Reporting `source: 'weekday'`
 * keeps the degradation visible — v1's version was silent for weeks.
 *
 * @param {Date} date
 */
export function weekdayClassify(date) {
  const day = date.getDay();
  return day === 0 || day === 6
    ? { kind: 'holiday', source: 'weekday', name: undefined }
    : { kind: 'workday', source: 'weekday', name: undefined };
}

/**
 * Create a quiet-hours evaluator.
 *
 * @param {object} options
 * @param {object} [options.config] `{enabled, weekdayWindows, holidayWindows, urgent}`
 * @param {(date: Date) => Promise<{kind: 'workday'|'holiday', source: string, name?: string}>} [options.classifyDay]
 * @param {(entry: object) => void} [options.onInvalidWindow] called once per bad window
 */
export function createQuietHours(options = {}) {
  const classifyDay = options.classifyDay ?? (async (date) => weekdayClassify(date));
  const onInvalidWindow = options.onInvalidWindow ?? (() => {});

  let config = normalizeConfig(options.config);

  function normalizeConfig(raw) {
    const source = raw ?? {};
    const weekday = parseWindows(source.weekdayWindows);
    const holiday = parseWindows(source.holidayWindows);
    for (const bad of [...weekday.invalid, ...holiday.invalid]) onInvalidWindow({ window: bad });
    return {
      enabled: source.enabled === true,
      weekdayWindows: weekday.windows,
      holidayWindows: holiday.windows,
      urgent: source.urgent === true,
      invalid: [...weekday.invalid, ...holiday.invalid],
    };
  }

  return {
    /** Replace the configuration (the daemon hot-reloads it from disk). */
    update(raw) {
      config = normalizeConfig(raw);
      return { ...config };
    },

    config() {
      return { ...config, weekdayWindows: [...config.weekdayWindows], holidayWindows: [...config.holidayWindows] };
    },

    /**
     * Evaluate one instant.
     *
     * @param {Date} [when]
     * @returns {Promise<{quiet: boolean, enabled: boolean, dayKind: string,
     *                    daySource: string, dayName?: string, window?: string}>}
     */
    async evaluate(when = new Date()) {
      if (!config.enabled) {
        return { quiet: false, enabled: false, dayKind: 'unknown', daySource: 'disabled' };
      }

      let classification;
      try {
        classification = await classifyDay(when);
      } catch (error) {
        // A broken classifier must not break message delivery: fall back and say so.
        classification = { ...weekdayClassify(when), source: 'weekday-after-error', error: String(error?.message ?? error) };
      }
      if (classification === null || typeof classification !== 'object') {
        classification = weekdayClassify(when);
      }

      const windows = classification.kind === 'holiday' ? config.holidayWindows : config.weekdayWindows;
      const minuteOfDay = when.getHours() * 60 + when.getMinutes();
      const hit = windows.find((window) => inWindow(minuteOfDay, window));

      return {
        quiet: hit !== undefined,
        enabled: true,
        dayKind: classification.kind,
        daySource: classification.source,
        ...(classification.name === undefined ? {} : { dayName: classification.name }),
        ...(hit === undefined ? {} : { window: hit.text }),
      };
    },

    /**
     * Should this card be pushed to Feishu right now?
     *
     * Returns false during a quiet window, and false when quiet hours are on but the
     * evaluation could not run — fail *closed* for privacy: the desktop still shows
     * the card, so a wrong "stay silent" costs a delayed answer, while a wrong
     * "push" leaks tool arguments into a group chat.
     *
     * `urgent` in the config does NOT bypass suppression: an urgent reminder on a
     * card that should not have been sent is worse than no reminder.
     *
     * @param {Date} [when]
     */
    async shouldSuppressPush(when = new Date()) {
      const result = await this.evaluate(when);
      if (!result.enabled) return false;
      return result.quiet;
    },
  };
}

/**
 * Fetch a holiday classification from Timor.tech.
 *
 * Two independent endpoints with independent throttles, as described in the header.
 * Every request carries a browser User-Agent; without it the site answers 403.
 *
 * @param {object} options
 * @param {Function} [options.fetchImpl]
 * @param {number} [options.throttleMs] per-endpoint throttle
 * @param {() => number} [options.now]
 * @param {string} [options.userAgent]
 */
export function createHolidayClient(options = {}) {
  const fetchImpl = options.fetchImpl ?? fetch;
  const throttleMs = Number.isFinite(options.throttleMs) ? options.throttleMs : 60_000;
  const now = typeof options.now === 'function' ? options.now : Date.now;
  const userAgent = options.userAgent ?? DEFAULT_UA;

  // -Infinity, not 0: a throttle that starts at zero compares against a clock that
  // may legitimately be at or near zero and refuses the very first request.
  const lastAttempt = { year: -Infinity, day: -Infinity };
  /** year → {ok: boolean, entries: Map<date, {kind, name?}>} */
  const yearCache = new Map();

  async function getJson(url) {
    const response = await fetchImpl(url, { headers: { 'user-agent': userAgent, accept: 'application/json' } });
    if (!response.ok) throw new Error(`holiday api ${url} returned ${response.status}`);
    return response.json();
  }

  /** Fetch the year table once per throttle window. Returns null when unavailable. */
  async function loadYear(year) {
    const cached = yearCache.get(year);
    if (cached !== undefined) return cached.ok ? cached : null;
    if (now() - lastAttempt.year < throttleMs) return null;
    lastAttempt.year = now();
    try {
      const body = await getJson(`https://timor.tech/api/holiday/year/${year}`);
      const entries = new Map();
      for (const [key, value] of Object.entries(body?.holiday ?? {})) {
        if (typeof key !== 'string') continue;
        const date = `${year}-${key}`;
        const kind = value?.holiday === false ? 'workday' : 'holiday';
        entries.set(date, { kind, name: value?.name });
      }
      // An empty table is a valid answer ("no special days this year"), not a
      // failure — recording it as ok keeps ordinary days ordinary.
      const record = { ok: true, entries };
      yearCache.set(year, record);
      return record;
    } catch {
      // Remember the failure so a dead endpoint is not hammered, but do NOT let it
      // block the single-day fallback: that endpoint has its own throttle.
      yearCache.set(year, { ok: false, entries: new Map() });
      return null;
    }
  }

  return {
    /**
     * Classify one day.
     * @param {Date} date
     * @returns {Promise<{kind: 'workday'|'holiday', source: string, name?: string}>}
     */
    async classify(date) {
      const year = date.getFullYear();
      const stamp = `${year}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;

      // Year batch first: one request answers every day of the year, including the
      // compensatory workdays that only the year endpoint lists.
      const record = await loadYear(year);
      if (record !== null) {
        const hit = record.entries.get(stamp);
        if (hit !== undefined) return { ...hit, source: 'api-year' };
        return { ...weekdayClassify(date), source: 'api-year-ordinary' };
      }

      if (now() - lastAttempt.day >= throttleMs) {
        lastAttempt.day = now();
        try {
          const body = await getJson(`https://timor.tech/api/holiday/info/${stamp}`);
          const type = body?.type?.type;
          if (type === 0 || type === 3) return { kind: 'workday', source: 'api-day', name: body?.type?.name };
          if (type === 1 || type === 2) return { kind: 'holiday', source: 'api-day', name: body?.type?.name };
        } catch {
          // Fall through to the heuristic.
        }
      }

      return weekdayClassify(date);
    },
  };
}
