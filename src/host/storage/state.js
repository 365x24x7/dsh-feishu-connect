/**
 * Everything the plugin has to remember between two desktop restarts.
 *
 * v1 kept this in `~/.cc-connect/workspace_bindings.json` and the daemon re-read it on
 * every mtime change. v2 kept it **nowhere**: `createRoutingStore()` was called without
 * a state argument and `snapshot()` had no caller, so every restart silently dropped
 * every chat → workspace binding and the user had to `/bind` again. That is the defect
 * this file exists for; everything else below hangs off the same file.
 *
 * It is deliberately **not** part of `config.json`. `validateConfig()` merges through
 * `withDefaults()`, which keeps only keys it knows — writing runtime state there would
 * be erased by the next settings save. Separate file, separate owner, separate schema
 * version, atomic write, `0600`.
 *
 * Contents:
 *  - `routing`         — the chat/topic → workspace store (its own schema version)
 *  - `desktopSessions` — sessions the user sent back to the desktop (v1: 24 h)
 *  - `groupCache`      — workspace → the group that carries it (v1 `group_qa_channels`)
 *  - `topicRoots`      — `chat|session` → the session's own topic root (v1: 24 h)
 *  - `topicOwners`     — Feishu root/thread ids → the DSH session that owns the topic
 *                        (durable; separate from the 24 h root-message cache above)
 *  - `badChats`        — groups that stopped working (dissolved / kicked), so a dead
 *                        group is not retried on every single card
 */

import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

import {
  applyTopicCleanup, applyTopicRepairs, normaliseTopicOwners, pruneTopicOwners, seedTopicOwnersFromRoots,
} from '../routing/topics.js';

export const STATE_VERSION = 1;
export const STATE_FILE = 'state.json';

/** v1's numbers, kept because they are what users experienced. */
export const DESKTOP_SESSION_TTL_MS = 24 * 60 * 60 * 1000;
export const SESSION_TOPIC_TTL_MS = 24 * 60 * 60 * 1000;
export const BOUND_GROUP_TTL_MS = 10 * 60 * 1000;
export const BAD_CHAT_TTL_MS = 24 * 60 * 60 * 1000;
/** How many chats the 「最近在哪说过话」 hint remembers. */
export const RECENT_CHAT_LIMIT = 20;

const ROUTING_VERSION = 2;

/** Where the state file lives; `CC_CONNECT_V2_HOME` mirrors the config override. */
export function resolveStatePath({ home = homedir(), environment = process.env } = {}) {
  const override = environment.CC_CONNECT_V2_HOME;
  const root = typeof override === 'string' && override.trim() !== ''
    ? override.trim()
    : join(home, '.cc-connect-v2');
  return { directory: root, file: join(root, STATE_FILE) };
}

function emptyRouting() {
  return { version: ROUTING_VERSION, workspaces: [], bindings: [] };
}

/** A fresh state object. Exported so tests and the loader share one shape. */
export function emptyState() {
  return {
    version: STATE_VERSION,
    routing: emptyRouting(),
    desktopSessions: {},
    groupCache: {},
    topicRoots: {},
    topicOwners: {},
    badChats: {},
    /**
     * Chats that have actually talked to the bot, newest last: `{ [chatId]: { ts, chatType } }`.
     *
     * This is v1's 「最近与该 agent 交互过的聊天」 fallback. Without it, a desktop session
     * had nowhere to go except a group the plugin created for it — which is how notices
     * ended up in empty, unfamiliar groups instead of the one the user talks in.
     */
    recentChats: {},
  };
}

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

/**
 * Normalise a loaded blob, keeping what is usable and dropping what is not.
 *
 * Unlike `routing.validateState` (which throws, because a wrong binding sends private
 * cards to the wrong group), this is forgiving: a damaged runtime cache must never stop
 * the plugin from starting. The routing section keeps the strict validator and is
 * dropped as a whole when it does not parse.
 */
export function normaliseState(raw) {
  const state = emptyState();
  if (!isObject(raw) || raw.version !== STATE_VERSION) return state;

  state.routing = isObject(raw.routing) && Array.isArray(raw.routing.workspaces) && Array.isArray(raw.routing.bindings)
    ? { version: ROUTING_VERSION, workspaces: raw.routing.workspaces, bindings: raw.routing.bindings }
    : emptyRouting();

  if (isObject(raw.desktopSessions)) {
    for (const [sessionId, entry] of Object.entries(raw.desktopSessions)) {
      if (!isObject(entry)) continue;
      const until = Number(entry.until);
      if (!Number.isFinite(until)) continue;
      state.desktopSessions[sessionId] = { until, reason: String(entry.reason ?? '') };
    }
  }

  if (isObject(raw.groupCache)) {
    for (const [workspaceKey, entry] of Object.entries(raw.groupCache)) {
      if (!isObject(entry) || typeof entry.chatId !== 'string' || entry.chatId === '') continue;
      state.groupCache[workspaceKey] = {
        chatId: entry.chatId,
        created: entry.created === true,
        ts: Number.isFinite(Number(entry.ts)) ? Number(entry.ts) : 0,
      };
    }
  }

  if (isObject(raw.topicRoots)) {
    for (const [key, entry] of Object.entries(raw.topicRoots)) {
      if (!isObject(entry) || typeof entry.rootId !== 'string' || entry.rootId === '') continue;
      // `title`/`titled` are diagnostic (was the root the real session title or the
      // generated heading?); kept when present so a restart can still answer that.
      state.topicRoots[key] = {
        rootId: entry.rootId,
        ts: Number.isFinite(Number(entry.ts)) ? Number(entry.ts) : 0,
        ...(typeof entry.title === 'string' ? { title: entry.title } : {}),
        ...(typeof entry.titled === 'boolean' ? { titled: entry.titled } : {}),
      };
    }
  }

  if (isObject(raw.badChats)) {
    for (const [chatId, entry] of Object.entries(raw.badChats)) {
      if (!isObject(entry)) continue;
      state.badChats[chatId] = { ts: Number.isFinite(Number(entry.ts)) ? Number(entry.ts) : 0, error: String(entry.error ?? '') };
    }
  }

  // A state file written before this section existed simply has none; the default empty
  // object stays, and the first accepted message fills it.
  if (isObject(raw.recentChats)) {
    for (const [chatId, entry] of Object.entries(raw.recentChats)) {
      if (!isObject(entry) || typeof chatId !== 'string' || chatId === '') continue;
      const ts = Number(entry.ts);
      if (!Number.isFinite(ts)) continue;
      state.recentChats[chatId] = { ts, chatType: String(entry.chatType ?? '') };
    }
  }
  state.topicOwners = normaliseTopicOwners(raw.topicOwners);
  // Installations upgraded from a build without `topicOwners` still have the root
  // message ids in `topicRoots`. Seed ownership before the TTL sweep can discard them.
  seedTopicOwnersFromRoots(state);
  pruneTopicOwners(state);
  return state;
}

/** Drop everything whose TTL has passed. Returns how many entries went away. */
export function sweepState(state, now) {
  let removed = 0;
  for (const [sessionId, entry] of Object.entries(state.desktopSessions)) {
    if (entry.until <= now) { delete state.desktopSessions[sessionId]; removed += 1; }
  }
  for (const [key, entry] of Object.entries(state.topicRoots)) {
    if (now - entry.ts > SESSION_TOPIC_TTL_MS) { delete state.topicRoots[key]; removed += 1; }
  }
  for (const [chatId, entry] of Object.entries(state.badChats)) {
    if (now - entry.ts > BAD_CHAT_TTL_MS) { delete state.badChats[chatId]; removed += 1; }
  }
  for (const [workspaceKey, entry] of Object.entries(state.groupCache)) {
    // A group we CREATED has no binding behind it, so it never expires; a bound group is
    // re-resolved after the TTL in case the binding moved.
    if (entry.created) continue;
    if (now - entry.ts > BOUND_GROUP_TTL_MS) { delete state.groupCache[workspaceKey]; removed += 1; }
  }
  // Only the newest few dozen chats are remembered. This is a 「where did the user last
  // talk」 hint, not a history: keeping every chat forever would make the file grow with
  // no benefit to the one question it answers.
  const chats = Object.entries(state.recentChats ?? {});
  if (chats.length > RECENT_CHAT_LIMIT) {
    chats.sort((a, b) => (b[1]?.ts ?? 0) - (a[1]?.ts ?? 0));
    for (const [chatId] of chats.slice(RECENT_CHAT_LIMIT)) {
      delete state.recentChats[chatId];
      removed += 1;
    }
  }
  return removed;
}

function atomicWrite(file, content) {
  const temporary = `${file}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temporary, content, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
    renameSync(temporary, file);
  } finally {
    try { unlinkSync(temporary); } catch (error) { if (error?.code !== 'ENOENT') throw error; }
  }
}

/**
 * Load the state file and hand back a save-scheduling handle.
 *
 * @param {object} [options]
 * @param {string} [options.home]
 * @param {object} [options.environment]
 * @param {() => number} [options.now]
 * @param {number} [options.debounceMs] coalesce bursts (a `/list` touches several rows)
 */
export function createStateStore(options = {}) {
  const now = typeof options.now === 'function' ? options.now : Date.now;
  const debounceMs = Number.isFinite(options.debounceMs) ? options.debounceMs : 200;
  const paths = resolveStatePath(options);
  const load = { ok: true, error: '', created: false };

  let state = emptyState();
  if (existsSync(paths.file)) {
    try {
      state = normaliseState(JSON.parse(readFileSync(paths.file, 'utf8')));
    } catch (error) {
      // A broken cache must not stop the plugin. Rename it so the evidence survives.
      load.ok = false;
      load.error = `state.json unreadable: ${error?.message ?? error}`;
      try { renameSync(paths.file, `${paths.file}.corrupt-${now()}`); } catch { /* best effort */ }
    }
  } else {
    load.created = true;
  }

  const sweptAtStart = sweepState(state, now());
  let timer = null;
  let saving = false;

  const flush = () => {
    if (timer !== null) { clearTimeout(timer); timer = null; }
    try {
      mkdirSync(dirname(paths.file), { recursive: true, mode: 0o700 });
      atomicWrite(paths.file, `${JSON.stringify(state, null, 2)}\n`);
      saving = false;
      return true;
    } catch (error) {
      saving = false;
      load.error = `state.json write failed: ${error?.message ?? error}`;
      return false;
    }
  };

  const scheduleSave = () => {
    saving = true;
    if (timer !== null) return;
    timer = setTimeout(() => { timer = null; flush(); }, debounceMs);
    timer.unref?.();
  };

  // A running process flushes its in-memory state during shutdown, which would
  // overwrite an offline correction made while it was still alive. An operator can
  // therefore leave an explicit repair journal beside state.json; the next boot
  // applies it to the freshly loaded object, persists it, and consumes the journal
  // before anything can route a message through the old mapping.
  let topicRepairs = 0;
  const journalPath = join(paths.directory, 'pending-topic-repair.json');
  if (existsSync(journalPath)) {
    try {
      const journal = JSON.parse(readFileSync(journalPath, 'utf8'));
      topicRepairs = applyTopicRepairs(state, journal?.repairs, now());
      topicRepairs += applyTopicCleanup(state, journal?.cleanup, now());
      if (topicRepairs === 0 || flush()) {
        renameSync(journalPath, `${journalPath}.applied-${now()}`);
      }
    } catch (error) {
      load.error = `topic repair journal ignored: ${error?.message ?? error}`;
    }
  }

  return {
    state,
    path: paths.file,
    load,
    sweptAtStart,
    /** True while a write is pending, so `stop()` knows to flush. */
    get pending() { return saving; },
    /** Number of persisted fields fixed from the one-shot repair journal. */
    topicRepairs,
    scheduleSave,
    flush,
    /** Run the TTL sweep now (called on start and on idle ticks). */
    sweep() { return sweepState(state, now()); },
  };
}
