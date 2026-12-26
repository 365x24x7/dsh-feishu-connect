/**
 * Engine events.
 *
 * These mirror v1 core.EventType so the ported mapper, the progress renderer and
 * the interaction manager keep the same vocabulary across versions. The names are
 * the contract; do not rename them when refactoring internals.
 */

export const EventType = Object.freeze({
  Text: 'text',
  Thinking: 'thinking',
  ToolUse: 'tool_use',
  ToolResult: 'tool_result',
  Result: 'result',
  Error: 'error',
  PermissionRequest: 'permission_request',
  Status: 'status',
  /** The model rewrote its task list (`todo/write`), for `/todo`. */
  Todo: 'todo',
});

/**
 * Build a text event.
 * @param {string} content
 * @returns {{type: string, content: string}}
 */
export function textEvent(content) {
  return { type: EventType.Text, content };
}

/**
 * Build a thinking event.
 * @param {string} content
 * @returns {{type: string, content: string}}
 */
export function thinkingEvent(content) {
  return { type: EventType.Thinking, content };
}

/**
 * Build an error event.
 * @param {string|Error} error
 * @param {boolean} [done]
 * @returns {{type: string, error: string, done?: boolean}}
 */
export function errorEvent(error, done) {
  const message = error instanceof Error ? error.message : String(error);
  return done === undefined
    ? { type: EventType.Error, error: message }
    : { type: EventType.Error, error: message, done };
}
