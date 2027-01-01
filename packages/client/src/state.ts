// @fluxstack/live/client - applying a state change sent by the server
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
 * A top-level list may come as operations, `{ $list: { del, set, order, len } }`, when the client
 * said `listOps: true` on mount: items are removed, replaced or added by `id`, and the ones that did
 * not change stay the same objects. If the operations do not fit the list this side has (it fell
 * behind, or the field is not a list here), the field is left as it is and `onStale` is called: ask
 * the server for the whole state with `clientMessages.sync(componentId)`, or use `stateSync()`,
 * which sends one request for a burst of operations that do not fit.
 *
 * A `target` or `delta` that is not an object counts as an empty one.
 */
export function applyDelta<T>(target: T, delta: unknown, onStale?: () => void): T {
  // As chaves da mudança são as do próprio estado: o resultado mantém o tipo do alvo.
  return merge(isObject(target) ? target : {}, isObject(delta) ? delta : {}, 0, false, new Set(), onStale) as T
}

/** Same as `applyDelta`, changing `target` itself: for a state object that has to keep its identity. */
export function applyDeltaInPlace(target: object, delta: unknown, onStale?: () => void): void {
  if (isObject(delta)) merge(target as Record<string, unknown>, delta, 0, true, new Set(), onStale)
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
  onStale: (() => void) | undefined,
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
    const ops = depth === 0 ? listOpsOf(value) : null
    if (ops) {
      // Operações só se aplicam a uma lista. Sobre `null` ou um objeto, mesclar deixaria o campo
      // com um `$list` dentro: fica como está e o estado inteiro é pedido.
      const list = Array.isArray(current) ? applyListOps(current, ops) : null
      if (list) result[key] = list
      else onStale?.()
      continue
    }
    result[key] =
      isPlainObject(current) && isPlainObject(value) ? merge(current, value, depth + 1, inPlace, seen, onStale) : value
  }
  return result
}

// ===== Lists as operations =====

type ItemId = string | number

interface ListOps {
  /** ids that left */
  del?: ItemId[]
  /** new items (they go to the end) and changed items (they stay where they were) */
  set?: unknown[]
  /** final order of the ids, when it is not "the ones that stayed, then the new ones" */
  order?: ItemId[]
  /** final length */
  len: number
}

function listOpsOf(value: unknown): ListOps | null {
  if (!isPlainObject(value)) return null
  const ops = value.$list
  if (!isPlainObject(ops) || typeof ops.len !== 'number' || Object.keys(value).length !== 1) return null
  if (ops.del !== undefined && !Array.isArray(ops.del)) return null
  if (ops.set !== undefined && !Array.isArray(ops.set)) return null
  if (ops.order !== undefined && !Array.isArray(ops.order)) return null
  return ops as unknown as ListOps
}

function idOf(item: unknown): ItemId | undefined {
  if (!isPlainObject(item)) return undefined
  const id = item.id
  return typeof id === 'string' || typeof id === 'number' ? id : undefined
}

/** `null`: the operations do not fit this list. */
function applyListOps(list: unknown[], ops: ListOps): unknown[] | null {
  const gone = new Set<ItemId>(ops.del)
  const changed = new Map<ItemId, unknown>()
  for (const item of ops.set ?? []) {
    const id = idOf(item)
    if (id === undefined) return null
    changed.set(id, item)
  }

  let result: unknown[] = []
  for (const item of list) {
    const id = idOf(item)
    if (id === undefined) return null
    if (gone.has(id)) continue
    if (changed.has(id)) {
      result.push(changed.get(id))
      changed.delete(id)
    } else result.push(item)
  }
  for (const item of changed.values()) result.push(item)

  if (ops.order) {
    const byId = new Map<ItemId, unknown>()
    for (const item of result) byId.set(idOf(item) as ItemId, item)
    // A ordem tem de falar de todos os itens, e só deles.
    if (byId.size !== result.length || ops.order.length !== byId.size) return null
    result = []
    for (const id of ops.order) {
      if (!byId.has(id)) return null
      result.push(byId.get(id))
    }
  }
  return result.length === ops.len ? result : null
}

/**
 * Asks for the whole state once, however many operations fail to fit before it arrives: pass `ask`
 * as `onStale`, and call `arrived()` when a whole state comes (STATE_UPDATE, STATE_REHYDRATED, a new
 * mount) and when the component goes away. While nothing comes, it asks again every `retryAfter` ms.
 */
export function stateSync(send: () => void, retryAfter = 5000): { ask: () => void; arrived: () => void } {
  let waiting: ReturnType<typeof setInterval> | undefined
  return {
    ask() {
      if (waiting !== undefined) return
      waiting = setInterval(send, retryAfter)
      send()
    },
    arrived() {
      clearInterval(waiting)
      waiting = undefined
    },
  }
}
