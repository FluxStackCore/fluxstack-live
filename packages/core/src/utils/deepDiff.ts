// @fluxstack/live - Deep Diff Utilities
//
// Shared functions for deep-diffing plain objects in state updates.
// Used by ComponentStateManager (component state) and LiveRoomManager (room state).
//
// Both computeDeepDiff and deepAssign are safe against circular references:
// they track visited objects with a Set and skip cycles.

export function isPlainObject(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === 'object' && !Array.isArray(v) && Object.getPrototypeOf(v) === Object.prototype
}

// ===== Posse: o que entra no estado é uma cópia =====
//
// O estado é alterado no lugar (deepAssign), então guardar o objeto de quem chamou faria o
// framework escrever nele: uma constante atribuída por dois usuários passaria dados de um ao outro.

/** Cópia (ou proxy) -> objeto de onde veio, para reconhecer a mesma referência atribuída de novo. */
const origins = new WeakMap<object, WeakRef<object>>()
const originOf = (v: object): object => origins.get(v)?.deref() ?? v

/** `copy` representa `source` nas comparações por referência. */
export function registerCopy(copy: object, source: object): void {
  origins.set(copy, new WeakRef(originOf(source)))
}

const MAX_COMPARE_DEPTH = 64

function hasSameData(a: unknown, b: unknown, depth = 0): boolean {
  if (a === b) return true
  if (depth > MAX_COMPARE_DEPTH) return false
  if (Array.isArray(a)) {
    return Array.isArray(b) && a.length === b.length && a.every((item, i) => hasSameData(item, b[i], depth + 1))
  }
  if (!isPlainObject(a) || !isPlainObject(b)) return false
  const keys = Object.keys(a)
  let defined = 0
  for (const key of Object.keys(b)) if (b[key] !== undefined) defined++
  return keys.length === defined && keys.every((key) => key in b && hasSameData(a[key], b[key], depth + 1))
}

/** `next` é o mesmo valor que originou `prev`, e nenhum dos dois mudou no lugar desde então. */
export function isSameValue(prev: unknown, next: unknown): boolean {
  if (prev === next) return true
  if (prev === null || next === null || typeof prev !== 'object' || typeof next !== 'object') return false
  return originOf(prev) === originOf(next) && hasSameData(prev, next)
}

/**
 * Cópia de `next` para guardar no estado, reaproveitando de `prev` (o valor atual) o que não mudou.
 * Copia objetos planos e arrays; o resto (função, instância de classe, Date, Map) segue por referência.
 */
export function toOwned<T>(prev: unknown, next: T): T {
  const owned = copyValue(prev, next, true, [], [])
  if (owned !== prev && owned !== next && !Array.isArray(owned)) registerCopy(owned as object, next as object)
  return owned
}

/** `sources` e `copies`: o caminho até aqui, para fechar referências circulares na cópia. */
function copyValue<T>(prev: unknown, next: T, register: boolean, sources: object[], copies: object[]): T {
  if (typeof next !== 'object' || next === null) return next
  const isArray = Array.isArray(next)
  if (!isArray && !isPlainObject(next)) return next
  if (isSameValue(prev, next)) return prev as T
  const cycle = sources.indexOf(next)
  if (cycle !== -1) return copies[cycle] as T
  sources.push(next)
  let copy: object
  if (isArray) {
    const before = Array.isArray(prev) ? prev : []
    const items: unknown[] = new Array(next.length)
    copies.push((copy = items))
    // Item do próprio estado que mudou de posição: já é dele, mas só uma vez, para dois lugares não o dividirem.
    let moved: Set<unknown> | undefined
    for (let i = 0; i < next.length; i++) {
      const item: unknown = next[i]
      if (typeof item === 'object' && item !== before[i]) moved ??= new Set(before.slice(i))
      items[i] = moved?.delete(item) ? item : copyValue(moved ? undefined : before[i], item, false, sources, copies)
    }
    // Dentro de um array a comparação é a do array inteiro.
    if (register) registerCopy(items, next)
  } else {
    const before = isPlainObject(prev) ? prev : {}
    const fields: Record<string, unknown> = {}
    copies.push((copy = fields))
    for (const key of Object.keys(next)) {
      // `undefined` não passa pelo JSON: para o cliente a chave não existe.
      if (next[key] !== undefined) fields[key] = copyValue(before[key], next[key], register, sources, copies)
    }
  }
  sources.pop()
  copies.pop()
  return copy as T
}

/**
 * Recursively compute the diff between two plain objects.
 * Returns null if nothing changed, or an object with only the changed keys.
 *
 * Semantics (fixes #6):
 * - Arrays are compared by reference (the state keeps a copy, see `isSameValue`).
 *   A new array reference produces a full replacement in the delta.
 * - `undefined` values in `next` are skipped entirely. They would desync
 *   server↔wire (JSON strips undefined) so we never include them in the
 *   delta. Callers wanting to "clear" a field should pass `null` if the
 *   type allows it, or use a typed sentinel.
 * - `null` is treated as a regular value in top-level (depth === 0): if the
 *   old value was non-null, the delta carries `{ key: null }` and the
 *   server/client apply it as a real null via `deepAssign`.
 * - At nested depths (depth > 0), keys present in `prev` but absent in
 *   `next` are emitted as `null` — this is the deletion sentinel the
 *   `Record<string, T>` scenario from issue #1/#3 relies on.
 *
 * Safe against circular references (tracked via `seen` Set).
 *
 * @param maxDepth - Maximum recursion depth. Beyond this, falls back to reference equality:
 *   the whole subtree goes in the delta, plus `null` for the keys it no longer has.
 */
export function computeDeepDiff(
  prev: Record<string, unknown>,
  next: Record<string, unknown>,
  depth: number = 0,
  maxDepth: number = 100,
  seen?: Set<object>,
): Record<string, unknown> | null {
  if (depth > maxDepth) return prev === next ? null : markRemovals(prev, next)

  // Circular reference guard
  if (!seen) seen = new Set()
  if (seen.has(next)) return prev === next ? null : markRemovals(prev, next)
  seen.add(next)

  let result: Record<string, unknown> | null = null
  for (const key of Object.keys(next)) {
    const oldVal = prev[key]
    const newVal = next[key]

    // Skip undefined entirely — it would be stripped by JSON.stringify
    // on the wire, creating server↔client drift.
    if (newVal === undefined) continue

    if (oldVal === newVal) continue

    if (Array.isArray(newVal) && isSameValue(oldVal, newVal)) continue

    if (isPlainObject(oldVal) && isPlainObject(newVal)) {
      const nested = computeDeepDiff(oldVal, newVal, depth + 1, maxDepth, seen)
      if (nested !== null) {
        result ??= {}
        result[key] = nested
      }
    } else {
      result ??= {}
      result[key] = newVal
    }
  }

  // Detect removed keys in nested objects (depth > 0).
  // At depth 0 the caller passes a partial update (only changed fields),
  // so missing keys are not removals. Inside nested objects, the caller
  // provides the complete replacement value, so missing keys ARE removals.
  //
  // IMPORTANT: Callers using setState with nested objects MUST pass
  // complete objects (all fields), not partial updates. If only some
  // fields are included, the missing fields will be treated as removals.
  // Use the spread operator: setState({ players: { p1: { ...player, position: newPos } } })
  if (depth > 0) {
    for (const key of Object.keys(prev)) {
      if (!(key in next)) {
        result ??= {}
        result[key] = null
      }
    }
  }

  return result
}

/**
 * `next` inteiro, com `null` nas chaves que só `prev` tem: quem recebe faz merge,
 * então sem a marca elas sobreviveriam. Copia só os níveis que perderam chaves.
 */
function markRemovals(
  prev: Record<string, unknown>,
  next: Record<string, unknown>,
  path: Set<object> = new Set(),
): Record<string, unknown> {
  if (prev === next || path.has(next)) return next
  path.add(next)
  let result = next
  const set = (key: string, value: unknown) => {
    if (result === next) result = { ...next }
    result[key] = value
  }
  for (const key of Object.keys(prev)) {
    const oldVal = prev[key]
    const newVal = next[key]
    if (!(key in next)) {
      set(key, null)
    } else if (isPlainObject(oldVal) && isPlainObject(newVal)) {
      const marked = markRemovals(oldVal, newVal, path)
      if (marked !== newVal) set(key, marked)
    }
  }
  path.delete(next)
  return result
}

/** Só as chaves de `prev` que `next` não tem, marcadas com `null`, em qualquer nível. `null` se nenhuma saiu. */
export function computeRemovals(
  prev: Record<string, unknown>,
  next: Record<string, unknown>,
  path: Set<object> = new Set(),
): Record<string, unknown> | null {
  if (prev === next || path.has(next)) return null
  path.add(next)
  let removals: Record<string, unknown> | null = null
  for (const key of Object.keys(prev)) {
    const oldVal = prev[key]
    const newVal = next[key]
    if (!(key in next)) {
      removals ??= {}
      removals[key] = null
    } else if (isPlainObject(oldVal) && isPlainObject(newVal)) {
      const nested = computeRemovals(oldVal, newVal, path)
      if (nested) {
        removals ??= {}
        removals[key] = nested
      }
    }
  }
  path.delete(next)
  return removals
}

/**
 * Recursively merge source into target (mutates target).
 *
 * Semantics (fixes #6):
 * - At the TOP LEVEL (depth === 0), `null` is a real value: `target[key]`
 *   is set to `null`. Top-level state keys come from the component's
 *   `defaultState` schema — they are not dynamically added/removed by the
 *   user, so there is no ambiguity with a "delete" signal here. This is
 *   what lets `Nullable<T>` state fields work in `setState({ x: null })`.
 * - At NESTED levels (depth > 0), `null` is the deletion sentinel emitted
 *   by `computeDeepDiff` when a key is removed from a `Record<string, T>`
 *   map: `delete target[key]`. This is what issue #1/#3 needed.
 * - Plain objects are merged recursively; everything else is overwritten.
 * - `undefined` is a no-op (skipped) to avoid server↔wire drift: JSON
 *   serialization strips `undefined`, so accepting it on the server would
 *   leave the two sides out of sync.
 *
 * Ownership (fixes #13):
 * - Plain objects and arrays assigned into `target` are copied (`toOwned`)
 *   instead of being aliased in by reference. This preserves the invariant
 *   that `computeDeepDiff` relies on: the "previous" state held by the
 *   framework is owned exclusively by the framework and cannot be mutated
 *   from outside. Without this, mirroring shared data (e.g. `LiveRoom.state`)
 *   into a component via `setState({ x: room.state.x })` would cause the
 *   next diff to short-circuit on `oldVal === newVal` and silently drop
 *   legitimate updates.
 *
 * Safe against circular references (tracked via `seen` Set).
 */
export function deepAssign(target: object, source: unknown, _seen?: Set<object>): void {
  // The public API accepts Set<object> for backward compatibility,
  // but internally we use Map<object, Set<object>> for proper pair tracking.
  assignOwned(target, toOwned(target, source))
}

/** `deepAssign` de um valor que já é do estado (veio de `toOwned`): não copia outra vez. */
export function assignOwned(target: object, source: unknown): void {
  deepAssignImpl(target, source, 0)
}

function deepAssignImpl(targetObj: object, sourceValue: unknown, depth: number, seen?: Map<object, Set<object>>): void {
  if (sourceValue == null || typeof sourceValue !== 'object') return
  // Acesso por chave: ambos são objetos (checado acima / garantido pelo chamador).
  const source = sourceValue as Record<string, unknown>
  const target = targetObj as Record<string, unknown>
  // Circular reference guard: track which (source → target) pairs we've
  // already processed. This prevents infinite recursion from circular refs
  // while still allowing the same source object to be applied to different
  // targets (e.g., multiple players sharing the same item reference in a diff).
  if (!seen) seen = new Map()
  let targets = seen.get(source)
  if (targets?.has(target)) return // already applied this source to this target
  if (!targets) {
    targets = new Set()
    seen.set(source, targets)
  }
  targets.add(target)

  for (const key of Object.keys(source)) {
    const value = source[key]
    if (value === undefined) {
      // No-op: JSON.stringify would strip this, so accepting it on the
      // server would silently desync from the client.
      continue
    }
    if (value === null) {
      if (depth === 0) {
        // Top-level: set the key to null (real value).
        target[key] = null
      } else {
        // Nested: deletion sentinel from computeDeepDiff — remove the key.
        delete target[key]
      }
      continue
    }
    if (isPlainObject(target[key]) && isPlainObject(value)) {
      deepAssignImpl(target[key], value, depth + 1, seen)
    } else {
      target[key] = value
    }
  }
}
