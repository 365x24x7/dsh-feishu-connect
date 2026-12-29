/**
 * REST client tests.
 *
 * The interesting branch is not "sends a message" — it is the token refresh, which
 * in production happens once every two hours and would otherwise only be exercised
 * by a live expiry. A fake fetch makes it a millisecond-long deterministic test.
 */

import { test } from 'node:test';
import { strict as assert } from 'node:assert';

import {
  FeishuApiError,
  SUPPORTED_IMAGE_MEDIA_TYPES,
  cardContent,
  createRestClient,
  imageMediaType,
  textContent,
} from '../../src/host/feishu/rest.js';

const TOKEN = 't-tenant-abc';

function response(body, { status = 200 } = {}) {
  return {
    ok: status >= 200 && status < 300,
    status,
    text: async () => JSON.stringify(body),
    json: async () => body,
  };
}

/** A scripted fetch: each call consumes the next planned reply. */
function scripted(replies) {
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    calls.push({ url: String(url), init });
    const next = replies.shift();
    if (next === undefined) throw new Error(`unexpected request to ${url}`);
    return next;
  };
  return { fetchImpl, calls };
}

/** A successful binary resource response. */
function binary(bytes, contentType = '') {
  const data = Buffer.from(bytes);
  return {
    ok: true,
    status: 200,
    headers: { get: (name) => (name.toLowerCase() === 'content-type' ? contentType : null) },
    arrayBuffer: async () => data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength),
  };
}

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00]);
const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00]);

function client(fetchImpl, options = {}) {
  return createRestClient({
    appId: 'cli_abc',
    appSecret: 'super-secret-value',
    fetchImpl,
    now: () => 1_000,
    sleep: async () => {},
    ...options,
  });
}

const TOKEN_OK = () => response({ code: 0, tenant_access_token: TOKEN, expire: 7200 });

// --- content helpers -------------------------------------------------------

test('text content is the JSON string Feishu expects', () => {
  assert.equal(textContent('hello'), '{"text":"hello"}');
  assert.equal(textContent(undefined), '{"text":""}');
});

test('card content passes the card through as JSON', () => {
  assert.equal(cardContent({ schema: '2.0' }), '{"schema":"2.0"}');
});

// --- token handling --------------------------------------------------------

test('the tenant token is fetched once and reused', async () => {
  const { fetchImpl, calls } = scripted([
    TOKEN_OK(),
    response({ code: 0, data: { message_id: 'om_1' } }),
    response({ code: 0, data: { message_id: 'om_2' } }),
  ]);
  const rest = client(fetchImpl);

  await rest.sendText('chat-a', 'one');
  await rest.sendText('chat-a', 'two');

  assert.equal(calls.filter((call) => call.url.includes('tenant_access_token')).length, 1, 'token cached');
  assert.match(calls[1].init.headers.authorization, new RegExp(`Bearer ${TOKEN}`));
  assert.match(calls[2].init.headers.authorization, new RegExp(`Bearer ${TOKEN}`));
});

test('an invalid token is refreshed once and the call retried', async () => {
  // The v1 code had this too; without it every send fails until restart.
  const { fetchImpl, calls } = scripted([
    TOKEN_OK(),
    response({ code: 99991663, msg: 'token expired' }, { status: 401 }),
    response({ code: 0, tenant_access_token: 't-fresh', expire: 7200 }),
    response({ code: 0, data: { message_id: 'om_ok' } }),
  ]);
  const rest = client(fetchImpl);

  const result = await rest.sendText('chat-a', 'hi');
  assert.equal(result.messageId, 'om_ok');
  assert.equal(calls.filter((call) => call.url.includes('tenant_access_token')).length, 2, 'refreshed once');
  assert.match(calls[3].init.headers.authorization, /Bearer t-fresh/);
});

test('the app secret never appears in an error message', async () => {
  const { fetchImpl } = scripted([response({ code: 514, msg: 'invalid app_secret' })]);
  const rest = client(fetchImpl);
  await assert.rejects(() => rest.sendText('chat-a', 'x'), (error) => {
    assert.ok(error instanceof FeishuApiError);
    assert.doesNotMatch(error.message, /super-secret-value/);
    return true;
  });
});

test('an expired cached token is refreshed before use', async () => {
  let clock = 1_000;
  const { fetchImpl, calls } = scripted([
    response({ code: 0, tenant_access_token: 't-1', expire: 120 }),
    response({ code: 0, data: { message_id: 'om_1' } }),
    response({ code: 0, tenant_access_token: 't-2', expire: 7200 }),
    response({ code: 0, data: { message_id: 'om_2' } }),
  ]);
  const rest = client(fetchImpl, { now: () => clock });

  await rest.sendText('chat-a', 'one');
  clock += 120_000;                       // past the 120s lifetime
  await rest.sendText('chat-a', 'two');

  assert.match(calls[3].init.headers.authorization, /Bearer t-2/);
});

// --- retry policy ----------------------------------------------------------

test('a rate limit is retried', async () => {
  const { fetchImpl, calls } = scripted([
    TOKEN_OK(),
    response({ code: 99991400, msg: 'rate limit' }, { status: 429 }),
    response({ code: 0, data: { message_id: 'om_after' } }),
  ]);
  const rest = client(fetchImpl);
  const result = await rest.sendText('chat-a', 'hi');
  assert.equal(result.messageId, 'om_after');
  assert.equal(calls.length, 3);
});

test('a payload error is NOT retried', async () => {
  // Retrying a 400 just makes the same failure four times and delays the report.
  const { fetchImpl, calls } = scripted([
    TOKEN_OK(),
    response({ code: 230001, msg: 'invalid receive_id' }, { status: 400 }),
  ]);
  const rest = client(fetchImpl);
  await assert.rejects(() => rest.sendText('bad', 'x'), FeishuApiError);
  assert.equal(calls.length, 2, 'exactly one attempt for the message');
});

test('a retryable error gives up after the configured retries', async () => {
  const { fetchImpl, calls } = scripted([
    TOKEN_OK(),
    response({ code: 0, msg: 'boom' }, { status: 503 }),
    response({ code: 0, msg: 'boom' }, { status: 503 }),
    response({ code: 0, msg: 'boom' }, { status: 503 }),
  ]);
  const rest = client(fetchImpl, { retries: 2 });
  await assert.rejects(() => rest.sendText('chat-a', 'x'), FeishuApiError);
  assert.equal(calls.length, 4, 'token + 3 attempts');
});

// --- endpoints -------------------------------------------------------------

test('sendText posts to the documented endpoint, as a markdown card', async () => {
  const { fetchImpl, calls } = scripted([TOKEN_OK(), response({ code: 0, data: { message_id: 'om_1' } })]);
  const rest = client(fetchImpl);
  await rest.sendText('chat-9', 'hello');

  const send = calls[1];
  assert.match(send.url, /\/open-apis\/im\/v1\/messages\?receive_id_type=chat_id$/);
  assert.equal(send.init.method, 'POST');
  // v1 sends every reply as a markdown card: a Feishu text message renders no markdown.
  const body = JSON.parse(send.init.body);
  assert.equal(body.receive_id, 'chat-9');
  assert.equal(body.msg_type, 'interactive');
  const card = JSON.parse(body.content);
  assert.equal(card.schema, '2.0');
  assert.deepEqual(card.body.elements, [{ tag: 'markdown', content: 'hello' }]);
});

test('sendText stays plain text when the caller insists', async () => {
  const { fetchImpl, calls } = scripted([TOKEN_OK(), response({ code: 0, data: { message_id: 'om_1' } })]);
  const rest = client(fetchImpl);
  await rest.sendText('chat-9', '**not markdown**', { forceText: true });

  const body = JSON.parse(calls[1].init.body);
  assert.equal(body.msg_type, 'text');
  assert.deepEqual(JSON.parse(body.content), { text: '**not markdown**' });
});

test('a resolved mention forces a text message, as in v1', async () => {
  const { fetchImpl, calls } = scripted([TOKEN_OK(), response({ code: 0, data: { message_id: 'om_1' } })]);
  const rest = client(fetchImpl);
  await rest.sendText('chat-9', '<at user_id="ou_1">张三</at> 看一下');

  assert.equal(JSON.parse(calls[1].init.body).msg_type, 'text');
});

test('replyText targets the specific message', async () => {
  const { fetchImpl, calls } = scripted([TOKEN_OK(), response({ code: 0, data: { message_id: 'om_reply' } })]);
  const rest = client(fetchImpl);
  await rest.replyText('om_parent', 'answer');
  assert.match(calls[1].url, /\/im\/v1\/messages\/om_parent\/reply$/);
  // Also a card — the reply target and the content type are independent.
  assert.equal(JSON.parse(calls[1].init.body).msg_type, 'interactive');
});

test('a reply receipt includes the root and thread Feishu created for it', async () => {
  const { fetchImpl } = scripted([TOKEN_OK(), response({
    code: 0,
    data: { message_id: 'om_reply', root_id: 'om_root', thread_id: 'omt_new' },
  })]);
  const rest = client(fetchImpl);
  const receipt = await rest.replyText('om_root', 'hello', { inThread: true });

  assert.deepEqual(receipt, { messageId: 'om_reply', rootId: 'om_root', threadId: 'omt_new' });
});

test('sendCard uses msg_type=interactive with the card json', async () => {
  const { fetchImpl, calls } = scripted([TOKEN_OK(), response({ code: 0, data: { message_id: 'om_card' } })]);
  const rest = client(fetchImpl);
  await rest.sendCard('chat-9', { schema: '2.0', body: {} });

  const body = JSON.parse(calls[1].init.body);
  assert.equal(body.msg_type, 'interactive');
  assert.deepEqual(JSON.parse(body.content), { schema: '2.0', body: {} });
});

test('updateCard PATCHes the message so the progress card stays one message', async () => {
  const { fetchImpl, calls } = scripted([TOKEN_OK(), response({ code: 0, data: {} })]);
  const rest = client(fetchImpl);
  await rest.updateCard('om_card', { schema: '2.0' });

  assert.equal(calls[1].init.method, 'PATCH');
  assert.match(calls[1].url, /\/im\/v1\/messages\/om_card$/);
});

test('recallMessage deletes only the bot-owned card message', async () => {
  const { fetchImpl, calls } = scripted([TOKEN_OK(), response({ code: 0, data: {} })]);
  const rest = client(fetchImpl);
  await rest.recallMessage('om/card');

  assert.equal(calls[1].init.method, 'DELETE');
  assert.match(calls[1].url, /\/im\/v1\/messages\/om%2Fcard$/);
});

test('urgent targets one recipient by open_id', async () => {
  const { fetchImpl, calls } = scripted([TOKEN_OK(), response({ code: 0, data: {} })]);
  const rest = client(fetchImpl);
  await rest.urgent('om_card', 'ou_user');

  assert.equal(calls[1].init.method, 'PATCH');
  assert.match(calls[1].url, /\/im\/v1\/messages\/om_card\/urgent_app\?user_id_type=open_id$/);
  assert.deepEqual(JSON.parse(calls[1].init.body), { user_id_list: ['ou_user'] });
});

test('uploadFile posts a multipart form and returns the file key', async () => {
  const { fetchImpl, calls } = scripted([TOKEN_OK(), response({ code: 0, data: { file_key: 'file_x' } })]);
  const rest = client(fetchImpl);
  const key = await rest.uploadFile(Buffer.from('hello'), 'report.txt');

  assert.equal(key, 'file_x');
  assert.equal(calls[1].init.method, 'POST');
  assert.match(calls[1].url, /\/im\/v1\/files$/);
  assert.ok(calls[1].init.body instanceof FormData, 'the upload must be multipart');
});

test('uploadImage posts image_type=message', async () => {
  const { fetchImpl, calls } = scripted([TOKEN_OK(), response({ code: 0, data: { image_key: 'img_x' } })]);
  const rest = client(fetchImpl);
  const key = await rest.uploadImage(Buffer.from('png'), 'chart.png');
  assert.equal(key, 'img_x');
  assert.match(calls[1].url, /\/im\/v1\/images$/);
});

test('image type detection trusts bytes and accepts only DSH raster formats', () => {
  assert.deepEqual(SUPPORTED_IMAGE_MEDIA_TYPES, ['image/png', 'image/jpeg', 'image/webp', 'image/gif']);
  assert.equal(imageMediaType(PNG, ''), 'image/png');
  assert.equal(imageMediaType(JPEG, 'application/octet-stream'), 'image/jpeg');
  assert.equal(imageMediaType(Buffer.from('RIFF0000WEBP'), 'image/png'), 'image/webp');
  assert.equal(imageMediaType(Buffer.from('GIF89a'), ''), 'image/gif');
  assert.equal(imageMediaType(Buffer.from('<svg></svg>'), 'image/svg+xml'), '');
  assert.equal(imageMediaType(Buffer.from('not-an-image'), 'image/png'), 'image/png',
    'a declared supported type remains usable when no signature is available');
});

test('getMessageResource reads the documented resources endpoint with encoded ids', async () => {
  const { fetchImpl, calls } = scripted([TOKEN_OK(), binary(PNG, 'image/png; charset=binary')]);
  const rest = client(fetchImpl);
  const resource = await rest.getMessageResource('om/1', 'img key?', 'image');

  assert.equal(
    calls[1].url,
    'https://open.feishu.cn/open-apis/im/v1/messages/om%2F1/resources/img%20key%3F?type=image',
  );
  assert.equal(calls[1].init.method, 'GET');
  assert.equal(calls[1].init.headers.authorization, `Bearer ${TOKEN}`);
  assert.deepEqual([...resource.bytes], [...PNG]);
  assert.equal(resource.contentType, 'image/png; charset=binary');
});

test('a binary download refreshes an expired token and retries once', async () => {
  const { fetchImpl, calls } = scripted([
    TOKEN_OK(),
    response({ code: 99991663, msg: 'token expired' }, { status: 401 }),
    response({ code: 0, tenant_access_token: 't-fresh', expire: 7200 }),
    binary(PNG, 'image/png'),
  ]);
  const rest = client(fetchImpl);
  const resource = await rest.getMessageResource('om_1', 'img_1', 'image');

  assert.deepEqual([...resource.bytes], [...PNG]);
  assert.equal(calls.filter((call) => call.url.includes('tenant_access_token')).length, 2);
  assert.match(calls[3].init.headers.authorization, /Bearer t-fresh/);
});

test('a missing image resource keeps Feishu’s code and is not retried', async () => {
  const { fetchImpl, calls } = scripted([
    TOKEN_OK(),
    response({ code: 234007, msg: 'resource not found' }, { status: 404 }),
  ]);
  const rest = client(fetchImpl);
  await assert.rejects(() => rest.getMessageResource('om_1', 'img_gone', 'image'), (error) => {
    assert.ok(error instanceof FeishuApiError);
    assert.equal(error.code, 234007);
    assert.equal(error.httpStatus, 404);
    assert.match(error.message, /resource not found/);
    assert.match(error.path, /\/resources\/img_gone$/);
    return true;
  });
  assert.equal(calls.length, 2, 'token plus exactly one resource request');
});

test('verifyCredentials asks for a fresh token and does not leak the secret', async () => {
  const { fetchImpl, calls } = scripted([TOKEN_OK()]);
  const rest = client(fetchImpl);
  assert.equal(await rest.verifyCredentials(), true);
  assert.equal(calls.length, 1);
  assert.equal(JSON.parse(calls[0].init.body).app_id, 'cli_abc');
});

test('a network failure surfaces as-is instead of being swallowed', async () => {
  const rest = client(async () => { throw new Error('ECONNREFUSED'); });
  await assert.rejects(() => rest.sendText('chat-a', 'x'), /ECONNREFUSED/);
});
test('listChats skips dissolved chats instead of handing the probe a dead target', async () => {
  // GET /im/v1/chats keeps listing groups whose membership ended; touching them answers
  // 232009. The probe used to pick the first one and report the setup broken.
  const fetchImpl = async (url, init) => {
    const target = String(url);
    if (target.includes('tenant_access_token')) {
      return { ok: true, status: 200, json: async () => ({ code: 0, tenant_access_token: 't', expire: 7200 }), text: async () => '{}' };
    }
    if (target.includes('/im/v1/chats?')) {
      const body = { code: 0, data: { items: [
        { chat_id: 'oc_dead', name: 'old group', owner_id: 'ou_me', user_count: 2 },
        { chat_id: 'oc_live', name: 'cc-work', owner_id: 'ou_me', user_count: 3 },
      ] } };
      return { ok: true, status: 200, json: async () => body, text: async () => JSON.stringify(body) };
    }
    if (target.includes('container_id=oc_dead')) {
      const failure = { code: 232009, msg: 'chat dissolved' };
      return { ok: true, status: 200, json: async () => failure, text: async () => JSON.stringify(failure) };
    }
    const body = { code: 0, data: { items: [] } };
    return { ok: true, status: 200, json: async () => body, text: async () => JSON.stringify(body) };
  };
  const client = createRestClient({ appId: 'a', appSecret: 's', logger: { warn() {}, info() {}, error() {} }, fetchImpl });

  const chats = await client.listChats();
  assert.deepEqual(chats.map((chat) => chat.chatId), ['oc_live'], 'the dissolved chat is filtered out');
});
