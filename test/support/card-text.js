/**
 * Readable text of a Feishu card, for assertions.
 *
 * Command replies are cards now (v1's `replyWithCard`), so a test that used to read
 * `rest.texts().at(-1)` has to look inside the card. Walking the whole JSON is the
 * honest way: it finds the title, every markdown vector and every button label without
 * each test re-declaring the element shape.
 */

/**
 * @param {unknown} card
 * @returns {string} every visible string in the card, newline separated
 */
export function cardText(card) {
  const out = [];
  const seen = new Set();
  const walk = (node) => {
    if (node === null || node === undefined || typeof node !== 'object') return;
    if (seen.has(node)) return;
    seen.add(node);
    if (Array.isArray(node)) {
      for (const item of node) walk(item);
      return;
    }
    if (typeof node.content === 'string') out.push(node.content);
    for (const [key, value] of Object.entries(node)) {
      if (key === 'content') continue;
      if (typeof value === 'object') walk(value);
    }
  };
  walk(card);
  return out.join('\n');
}

/**
 * Every command/callback a card carries in its buttons and dropdowns, in element order.
 *
 * A button can express its payload two ways — `behaviors[0].value.callback` (the current
 * Feishu shape) or `value.callback` (the older one) — and **both must yield one entry**.
 * Descending into a button's `behaviors` would count the same button twice, which turns
 * 「the second button」 into a duplicate of the first and makes a click test lie.
 */
export function cardCallbacks(card) {
  const out = [];
  const walk = (node) => {
    if (node === null || node === undefined || typeof node !== 'object') return;
    if (Array.isArray(node)) {
      for (const item of node) walk(item);
      return;
    }
    if (node.tag === 'button') {
      const value = node.behaviors?.[0]?.value?.callback ?? node.value?.callback;
      if (typeof value === 'string') out.push(value);
      return;
    }
    if (node.tag === 'select_static') {
      for (const option of node.options ?? []) {
        const value = option?.value?.callback;
        if (typeof value === 'string') out.push(value);
      }
      return;
    }
    for (const value of Object.values(node)) walk(value);
  };
  walk(card);
  return out;
}
