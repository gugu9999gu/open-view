// Lightweight zero-dependency live instrumentation helper for web apps and games.
// Delegates to globalThis.__OPEN_VIEW_RT__ when running inside Open View Studio; pure no-op otherwise.

function rt() {
  return typeof globalThis !== 'undefined' ? globalThis.__OPEN_VIEW_RT__ || null : null;
}

/**
 * Registers a pull-sampled state watch (read up to 10Hz by Open View; zero cost per frame).
 * Options: { maxItems?: number, groupBy?: string } for high-entity arrays.
 */
export function watch(name, getter, opts = {}) {
  const api = rt();
  if (!api || typeof api.watch !== 'function') return () => {};
  return api.watch(name, getter, opts);
}

/** Sets a latest value snapshot for the current window. */
export function set(name, value) {
  const api = rt();
  if (api && typeof api.set === 'function') api.set(name, value);
}

/** Increments a live counter. */
export function count(name, n = 1) {
  const api = rt();
  if (api && typeof api.count === 'function') api.count(name, n);
}

/** Emits a discrete event and returns its id (pass { cause: id } to link causal chains). */
export function event(name, data, opts = {}) {
  const api = rt();
  if (!api || typeof api.event !== 'function') return null;
  return api.event(name, data, opts);
}

/** Times a synchronous callback and aggregates calls/totalMs/maxMs per window. */
export function span(name, fn) {
  const api = rt();
  if (!api || typeof api.span !== 'function') return typeof fn === 'function' ? fn() : undefined;
  return api.span(name, fn);
}

export default { watch, set, count, event, span };
