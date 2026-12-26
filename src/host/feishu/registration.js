/**
 * Feishu QR onboarding.
 *
 * This is how v1 created a bot, and it is the primary path here too: scan a code with
 * the Feishu mobile app, and the app is created, authorised and its credentials handed
 * back — no trip to the developer console, no copying of secrets.
 *
 * The protocol is a device-code flow, identical to what `cc-connect feishu new` did:
 *
 *   1. `init`  → which auth methods the environment supports
 *   2. `begin` → a `device_code` plus the `verification_uri_complete` to encode as a QR
 *   3. `poll`  → `authorization_pending` until the user scans, then `client_id` and
 *                `client_secret`
 *
 * Three details from v1 are preserved because they were load-bearing:
 *
 *  - **The tenant brand decides the domain.** An international tenant answers with
 *    `tenant_brand: "lark"`, and the flow must restart its polling against
 *    `accounts.larksuite.com` or every later call fails against the wrong region.
 *  - **`slow_down` widens the interval** instead of failing; the server is asking for
 *    less traffic, not reporting an error.
 *  - **`expire_in` is capped by our own deadline**, so a server that hands back a huge
 *    expiry cannot keep a stale session alive.
 *
 * The polling session lives in this process, so a slow scan does not hold an HTTP
 * request open: the page asks `begin` once and then `poll` on its own schedule.
 */

import { randomUUID } from 'node:crypto';

import { toSvg } from '../qr/encode.js';

export const ACCOUNTS_FEISHU = 'https://accounts.feishu.cn';
export const ACCOUNTS_LARK = 'https://accounts.larksuite.com';

const REGISTRATION_PATH = '/oauth/v1/app/registration';
const TENANT_TOKEN_PATH = '/open-apis/auth/v3/tenant_access_token/internal';

/** Server-side poll interval bounds, in seconds. */
const MIN_INTERVAL = 5;
const MAX_INTERVAL = 60;
const DEFAULT_TIMEOUT_SECONDS = 600;

/** Error codes the device flow uses conversationally rather than as failures. */
const PENDING = new Set(['', 'authorization_pending']);

/**
 * One form-encoded call to the registration endpoint.
 * @returns {Promise<object>} the parsed body, even when it carries an `error`
 */
async function registrationCall(fetchImpl, base, action, params = {}) {
  const form = new URLSearchParams({ action, ...params });
  const response = await fetchImpl(`${base}${REGISTRATION_PATH}`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: form.toString(),
  });
  const text = await response.text();
  let parsed = {};
  if (text !== '') {
    try { parsed = JSON.parse(text); } catch { parsed = {}; }
  }
  return parsed;
}

/** Verify an app id/secret pair against the tenant token endpoint. */
export async function validateCredentials({ appId, appSecret, domain, fetchImpl = fetch }) {
  const response = await fetchImpl(`${domain}${TENANT_TOKEN_PATH}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ app_id: appId, app_secret: appSecret }),
  });
  const body = await response.json().catch(() => ({}));
  if (body?.code === 0 && typeof body?.tenant_access_token === 'string' && body.tenant_access_token !== '') {
    return { ok: true };
  }
  return { ok: false, error: `code=${body?.code ?? '-'} msg=${body?.msg ?? 'no tenant_access_token'}` };
}

/**
 * @param {object} [options]
 * @param {Function} [options.fetchImpl]
 * @param {() => number} [options.now]
 * @param {number} [options.timeoutSeconds] hard deadline for the whole flow
 * @param {(text: string) => string} [options.renderQr] injectable for tests
 */
export function createOnboarding(options = {}) {
  const fetchImpl = options.fetchImpl ?? fetch;
  const now = typeof options.now === 'function' ? options.now : Date.now;
  const timeoutSeconds = Number.isFinite(options.timeoutSeconds) ? options.timeoutSeconds : DEFAULT_TIMEOUT_SECONDS;
  const renderQr = options.renderQr ?? ((text) => toSvg(text, { scale: 5 }));

  /** sessionId → session state */
  const sessions = new Map();

  /** Drop sessions that can no longer complete; a scan flow must not leak. */
  function sweep() {
    const current = now();
    for (const [id, session] of sessions) {
      if (current >= session.deadline) sessions.delete(id);
    }
  }

  return {
    /**
     * Start a flow and return what the page needs to draw the code.
     *
     * @returns {Promise<{sessionId: string, url: string, qr: string, intervalSeconds: number,
     *                    expiresAt: number, platform: string}>}
     */
    async begin({ platform = 'feishu' } = {}) {
      sweep();
      let base = platform === 'lark' ? ACCOUNTS_LARK : ACCOUNTS_FEISHU;

      const init = await registrationCall(fetchImpl, base, 'init');
      if (init.error) {
        throw new Error(`${init.error}: ${init.error_description ?? ''}`.trim());
      }
      const methods = Array.isArray(init.supported_auth_methods) ? init.supported_auth_methods : [];
      if (methods.length > 0 && !methods.includes('client_secret')) {
        throw new Error('当前环境不支持 client_secret 授权，无法扫码创建应用');
      }

      const begun = await registrationCall(fetchImpl, base, 'begin', {
        archetype: 'PersonalAgent',
        auth_method: 'client_secret',
        request_user_info: 'open_id',
      });
      if (begun.error) {
        throw new Error(`${begun.error}: ${begun.error_description ?? ''}`.trim());
      }
      if (typeof begun.device_code !== 'string' || begun.device_code === ''
        || typeof begun.verification_uri_complete !== 'string' || begun.verification_uri_complete === '') {
        throw new Error('扫码创建失败：飞书返回的授权信息不完整');
      }

      const interval = clampInterval(Number(begun.interval) || MIN_INTERVAL);
      const serverExpiry = Number(begun.expire_in) > 0 ? Number(begun.expire_in) : timeoutSeconds;
      const deadline = now() + Math.min(serverExpiry, timeoutSeconds) * 1000;

      const sessionId = randomUUID();
      sessions.set(sessionId, {
        sessionId,
        base,
        platform,
        deviceCode: begun.device_code,
        url: begun.verification_uri_complete,
        interval,
        deadline,
      });

      return {
        sessionId,
        url: begun.verification_uri_complete,
        qr: renderQr(begun.verification_uri_complete),
        intervalSeconds: interval,
        expiresAt: deadline,
        platform,
      };
    },

    /**
     * Poll once. The caller decides how often; `intervalSeconds` is the server's wish.
     *
     * @param {string} sessionId
     * @returns {Promise<{status: 'pending'|'slow_down'|'done'|'denied'|'expired'|'error',
     *                    intervalSeconds?: number, credentials?: {appId: string, appSecret: string,
     *                    ownerOpenId: string, platform: string}, error?: string}>}
     */
    async poll(sessionId) {
      const session = sessions.get(sessionId);
      if (session === undefined) return { status: 'expired', error: '扫码会话已过期或不存在' };
      if (now() >= session.deadline) {
        sessions.delete(sessionId);
        return { status: 'expired', error: '扫码超时，请重新生成二维码' };
      }

      const body = await registrationCall(fetchImpl, session.base, 'poll', { device_code: session.deviceCode });

      // A Lark tenant must be re-polled against the international domain; the first
      // answer only reveals the brand.
      const brand = String(body?.user_info?.tenant_brand ?? '').toLowerCase();
      if (brand === 'lark' && session.base !== ACCOUNTS_LARK) {
        session.base = ACCOUNTS_LARK;
        session.platform = 'lark';
        return { status: 'pending', intervalSeconds: session.interval, platform: 'lark' };
      }

      if (typeof body?.client_id === 'string' && body.client_id !== ''
        && typeof body?.client_secret === 'string' && body.client_secret !== '') {
        sessions.delete(sessionId);
        return {
          status: 'done',
          credentials: {
            appId: body.client_id,
            appSecret: body.client_secret,
            ownerOpenId: body?.user_info?.open_id ?? '',
            platform: session.platform,
          },
        };
      }

      const error = String(body?.error ?? '');
      if (PENDING.has(error)) {
        return { status: 'pending', intervalSeconds: session.interval, platform: session.platform };
      }
      if (error === 'slow_down') {
        session.interval = clampInterval(session.interval + 5);
        return { status: 'slow_down', intervalSeconds: session.interval, platform: session.platform };
      }
      if (error === 'access_denied') {
        sessions.delete(sessionId);
        return { status: 'denied', error: '已取消授权' };
      }
      if (error === 'expired_token') {
        sessions.delete(sessionId);
        return { status: 'expired', error: '二维码已过期，请重新生成' };
      }
      sessions.delete(sessionId);
      return { status: 'error', error: `${error}: ${body?.error_description ?? ''}`.trim() };
    },

    /** Abandon a flow (the page was closed, or the user pressed cancel). */
    cancel(sessionId) {
      return sessions.delete(sessionId);
    },

    /** Number of live sessions, for diagnostics. */
    size() {
      sweep();
      return sessions.size;
    },
  };
}

function clampInterval(seconds) {
  if (!Number.isFinite(seconds)) return MIN_INTERVAL;
  return Math.min(MAX_INTERVAL, Math.max(MIN_INTERVAL, Math.round(seconds)));
}
