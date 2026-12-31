// @fluxstack/live-client - applying a state change sent by the server
//
// The one place where a STATE_DELTA (component or room) becomes state. The client, React, Vue and
// the CLI all use it, so a new kind of change is taught here once.

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === 'object' && !Array.isArray(v) && Object.getPrototypeOf(v) === Object.prototype
}

/**
 * Applies a change and returns the new state; `target` is not touched. Parts the change does not
 * mention are shared with `target`, so a renderer can compare them by reference.
 *
 * Same rules as the server's `deepAssign`:
 * - plain objects merge, key by key; anything else (arrays, strings, numbers) replaces the old value;
 * - `null` at the top level is a value; `null` inside an object removes that key;
 * - `undefined` is skipped: it never crosses the wire.
 *
 * A `target` or `delta` that is not an object counts as an empty one.
 */
export function applyDelta<T>(target: T, delta: unknown): T {
  // As chaves da mudança são as do próprio estado: o resultado mantém o tipo do alvo.
  return merge(isObject(target) ? target : {}, isObject(delta) ? delta : {}, 0, false, new Set()) as T
}

/** Same as `applyDelta`, changing `target` itself: for a state object that has to keep its identity. */
export function applyDeltaInPlace(target: object, delta: unknown): void {
  if (isObject(delta)) merge(target as Record<string, unknown>, delta, 0, true, new Set())
}

function isObject(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === 'object' && !Array.isArray(v)
}

function merge(
  target: Record<string, unknown>,
  source: Record<string, unknown>,
  depth: number,
  inPlace: boolean,
  seen: Set<object>,
): Record<string, unknown> {
  // Um objeto que aponta para si mesmo não pode prender a aplicação num laço.
  if (seen.has(source)) return target
  seen.add(source)

  const result = inPlace ? target : { ...target }
  for (const key of Object.keys(source)) {
    const value = source[key]
    if (value === undefined) continue
    if (value === null) {
      if (depth === 0) result[key] = null
      else delete result[key]
      continue
    }
    const current = result[key]
    result[key] =
      isPlainObject(current) && isPlainObject(value) ? merge(current, value, depth + 1, inPlace, seen) : value
  }
  return result
}
