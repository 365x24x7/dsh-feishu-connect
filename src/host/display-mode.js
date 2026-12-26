/**
 * Display modes: v1's `display_mode` / `/quiet`.
 *
 * v1's switch was explicit (`engine.go` `cmdQuiet`):
 *
 *   full    — panels per the individual switches
 *   compact — hide thinking + tools, **each paragraph its own message**
 *   quiet   — hide thinking + tools, paragraphs merged into one stream
 *
 * The mode has to reach the renderer, not just the settings page: before this the page
 * offered all three values and the host read none of them.
 */

/** The three modes, in v1's cycle order (full → quiet → compact → full). */
export const DISPLAY_MODES = Object.freeze(['full', 'compact', 'quiet']);

/** v1's `/quiet` replies, verbatim. */
export const MODE_REPLY = Object.freeze({
  quiet: '🔇 安静模式已开启 — 将不再推送思考和工具调用进度消息。',
  compact: '📋 紧凑模式 — 隐藏思考和工具消息，每段文本独立发送。',
  full: '🔔 安静模式已关闭 — 将恢复推送思考和工具调用进度消息。',
});

/** @param {string} mode */
export function isDisplayMode(mode) {
  return typeof mode === 'string' && DISPLAY_MODES.includes(mode);
}

/** Next mode in v1's cycle: full → quiet → compact → full. */
export function nextDisplayMode(mode) {
  if (mode === 'full') return 'quiet';
  if (mode === 'quiet') return 'compact';
  return 'full';
}

/**
 * What the renderer should actually do for a mode.
 *
 * `full` leaves the individual switches alone (that is what makes them useful); the other
 * two override them, which is precisely what v1 did when `/quiet` was used.
 *
 * @param {{mode?: string, thinkingMessages?: boolean, toolMessages?: boolean, mergeText?: boolean}} display
 * @returns {{thinking: boolean, tools: boolean, updates: boolean}}
 */
export function effectiveDisplay(display = {}) {
  const mode = isDisplayMode(display.mode) ? display.mode : 'full';
  if (mode === 'compact') return { thinking: false, tools: false, updates: false };
  if (mode === 'quiet') return { thinking: false, tools: false, updates: true };
  const thinking = display.thinkingMessages !== false;
  const tools = display.toolMessages !== false;
  const updates = display.mergeText !== false;

  return { thinking, tools, updates };
}
