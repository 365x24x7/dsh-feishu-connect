/**
 * Inbound attachments and the new commands (/remind, /todo).
 *
 * v1 forwarded an image a user sent in Feishu into the session as an attachment; v2
 * dropped every non-text message silently, which read as 「发图片没反应」. The host's
 * `session/prompt` contract carries `content: [{type:'image', mediaType, data}, …]`
 * natively, so no upload step is needed — just the download.
 */

import { test } from 'node:test';
import { strict as assert } from 'node:assert';

import { normalizeInbound } from '../../src/host/runtime.js';

const base = (message) => ({
  event: {
    sender: { sender_id: { open_id: 'ou_me' } },
    message: {
      message_id: 'om_img',
      chat_id: 'chat-1',
      chat_type: 'group',
      ...message,
    },
  },
});

test('an image message carries its key and type', () => {
  const inbound = normalizeInbound(base({
    message_type: 'image',
    content: JSON.stringify({ image_key: 'img_abc' }),
  }));
  assert.equal(inbound.messageType, 'image');
  assert.equal(inbound.imageKey, 'img_abc');
  assert.deepEqual(inbound.imageKeys, ['img_abc']);
  assert.equal(inbound.text, '');
});

test('a post message keeps its title and text and collects images in reading order', () => {
  const inbound = normalizeInbound(base({
    message_type: 'post',
    content: JSON.stringify({
      title: { text: '报告' },
      content: [[
        { tag: 'text', text: '第一段' },
        { tag: 'img', image_key: 'img_first' },
        { tag: 'text', text: '第二段' },
        { tag: 'img', image_key: 'img_second' },
      ]],
    }),
  }));
  assert.equal(inbound.messageType, 'post');
  assert.match(inbound.text, /报告/);
  assert.match(inbound.text, /第一段/);
  assert.match(inbound.text, /第二段/);
  assert.deepEqual(inbound.imageKeys, ['img_first', 'img_second']);
  assert.equal(inbound.imageKey, 'img_first');
});

test('a localized post uses its matching content tree instead of losing the images', () => {
  const inbound = normalizeInbound(base({
    message_type: 'post',
    content: JSON.stringify({
      en_us: {
        title: '本周截图',
        content: [[{ tag: 'img', image_key: 'img_local' }]],
      },
    }),
  }));
  assert.equal(inbound.text, '本周截图');
  assert.deepEqual(inbound.imageKeys, ['img_local']);
});

test('a file message records its name', () => {
  const inbound = normalizeInbound(base({
    message_type: 'file',
    content: JSON.stringify({ file_key: 'file_x', file_name: '报告.docx' }),
  }));
  assert.equal(inbound.messageType, 'file');
  assert.equal(inbound.fileName, '报告.docx');
});

test('a text message keeps the old shape (no messageType noise)', () => {
  const inbound = normalizeInbound(base({
    content: JSON.stringify({ text: '你好' }),
  }));
  assert.equal(inbound.text, '你好');
  assert.equal(inbound.messageType, '');
  assert.equal(inbound.imageKey, '');
  assert.deepEqual(inbound.imageKeys, []);
});
