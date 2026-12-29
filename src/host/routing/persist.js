/**
 * Make the routing store durable.
 *
 * `state.json` exists because v2 used to build the routing store empty on every boot:
 * `createRoutingStore()` got no state and `snapshot()` had no caller, so every restart
 * silently forgot every chat → workspace binding.
 *
 * The store itself should not know about files (it is pure state), so durability is a
 * wrapper: every writer that changes the store also hands a fresh snapshot to the state
 * store, which coalesces the writes. One wrapper, one list of writers — a new writer
 * added to `store.js` and forgotten here would be a silent regression, which is why the
 * list lives next to this comment and the tests assert each method persists.
 */

/** Every method on the routing store that mutates it. */
export const ROUTING_WRITERS = [
  'bind',
  'unbind',
  'bindSession',
  'selectSession',
  'clearSession',
  'registerWorkspace',
  'addSession',
  'removeSession',
];

/**
 * @param {object} store a routing store from {@link createRoutingStore}
 * @param {{state: object, scheduleSave: () => void}} stateStore from `createStateStore`
 * @returns {object} the same API, with each writer persisting afterwards
 */
export function persistRouting(store, stateStore) {
  const wrapped = { ...store };
  for (const method of ROUTING_WRITERS) {
    const original = store[method];
    if (typeof original !== 'function') continue;
    wrapped[method] = (...args) => {
      const result = original.apply(store, args);
      stateStore.state.routing = store.snapshot();
      stateStore.scheduleSave?.();
      return result;
    };
  }
  return wrapped;
}
