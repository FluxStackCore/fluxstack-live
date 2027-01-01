// @fluxstack/live - Room changes that can be applied again over another state (`shareRoomState`)
//
// A write is kept as what it does, not as its result: "add this message", "set hp of this player". Every server
// applies the same changes in the same order, so the functions here must depend on nothing but their arguments.
// Values are never changed in place: what did not change is shared with the previous state.

import { isPlainObject } from '../utils/deepDiff'

const SET = 0
const REMOVE = 1
const MERGE = 2
const LIST = 3
const APPEND = 4

const AT_START = 0
const AT_END = 1
const AFTER = 2

type ItemId = string | number
type Insert = [where: typeof AT_START | typeof AT_END, items: unknown[]] | [typeof AFTER, unknown[], ItemId]

type Change =
  | [typeof SET, unknown]
  | [typeof REMOVE]
  | [typeof MERGE, RoomPatch]
  /** Items with a unique `id`. `order` only when the ones that stayed changed places. */
  | [typeof LIST, removed: ItemId[], changed: [ItemId, Change][], added: Insert[], order?: ItemId[]]
  /** Other lists that only grew. With `max`, the oldest items leave. */
  | [typeof APPEND, unknown[], max?: number]

/** By field. It travels as JSON. */
export type RoomPatch = Record<string, Change>

type Fields = Record<string, unknown>

export interface PatchOptions {
  /**
   * For `meta`, which never goes to a browser: `null` and `undefined` inside objects are kept apart as they are, and
   * what JSON cannot hold stays on this server. Receives the name of each field left out.
   */
  onLocal?: (field: string) => void
  /** An empty list that received several items grew. Otherwise it may be a board being set up: the whole list goes. */
  grow?: boolean
}

interface Mode extends PatchOptions {
  /** `null` is a value, and a missing key a removed one. In the state this is so inside lists, which travel whole. */
  exact: boolean
}

const MAX_DEPTH = 100
/** What only makes sense in this process. */
const LOCAL = Symbol('local')

const isFields = (v: unknown): v is Fields =>
  isPlainObject(v) || (typeof v === 'object' && v !== null && Object.getPrototypeOf(v) === null)

export function isSameJson(a: unknown, b: unknown): boolean {
  if (a === b) return true
  if (Array.isArray(a)) return Array.isArray(b) && a.length === b.length && a.every((item, i) => isSameJson(item, b[i]))
  if (!isPlainObject(a) || !isPlainObject(b)) return false
  const keys = Object.keys(a)
  return (
    keys.length === Object.keys(b).length && keys.every((key) => Object.hasOwn(b, key) && isSameJson(a[key], b[key]))
  )
}

/** Copy of `value` as the other servers will read it from the JSON. */
function toJson(value: unknown, mode: Mode, depth = 0): unknown {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return value
  if (typeof value === 'number') return Number.isFinite(value) ? value + 0 : null
  if (depth > MAX_DEPTH) {
    if (mode.onLocal) return LOCAL
    throw new Error('Room state is nested too deep, or refers to itself')
  }
  if (Array.isArray(value)) {
    const exact = { ...mode, exact: true }
    const items = Array.from(value, (item: unknown) => (item === undefined ? null : toJson(item, exact, depth + 1)))
    return items.includes(LOCAL) ? LOCAL : items
  }
  if (isFields(value)) {
    const copy: Fields = {}
    for (const key of Object.keys(value)) {
      const field = value[key]
      if (field === undefined || key === '__proto__' || (field === null && !mode.exact)) continue
      const json = toJson(field, mode, depth + 1)
      if (json === LOCAL) mode.onLocal?.(key)
      else if (json !== null || mode.exact) copy[key] = json
    }
    return copy
  }
  if (mode.onLocal) return LOCAL
  const text = JSON.stringify(value) as string | undefined
  return text === undefined ? null : toJson(JSON.parse(text), mode, depth + 1)
}

/** `null` when some item has no usable `id`, or two have the same one. */
function idsOf(list: unknown[]): Map<ItemId, unknown> | null {
  const ids = new Map<ItemId, unknown>()
  for (const item of list) {
    const id = idOf(item)
    if (id === undefined || ids.has(id)) return null
    ids.set(id, item)
  }
  return ids
}

function idOf(item: unknown): ItemId | undefined {
  const id = isPlainObject(item) ? item.id : undefined
  return typeof id === 'string' || typeof id === 'number' ? id : undefined
}

/**
 * What turns `prev` into `next`, or `null`. At the first level `next` has only the fields that changed, as in
 * `setState()`, unless `whole`; inside them, a key that is missing was removed.
 */
export function diffFields(prev: Fields, next: object, options: PatchOptions = {}, whole = false): RoomPatch | null {
  return diffObject(prev, next as Fields, { ...options, exact: options.onLocal !== undefined }, whole, 0)
}

function diffObject(prev: Fields, next: Fields, mode: Mode, whole: boolean, depth: number): RoomPatch | null {
  const patch: RoomPatch = {}
  for (const key of Object.keys(next)) {
    const value = next[key]
    if (key === '__proto__' || (value === undefined && !mode.exact)) continue
    const known = Object.hasOwn(prev, key)
    if (known && prev[key] === value) continue
    // Inside an object, `null` is how a browser is told that a key left: it cannot be kept there as a value.
    if (value === undefined || (value === null && !mode.exact && depth > 0)) {
      if (known) patch[key] = [REMOVE]
      continue
    }
    const change = diffValue(known ? prev[key] : undefined, value, mode, depth + 1)
    if (change === LOCAL) mode.onLocal?.(key)
    else if (change) patch[key] = change
  }
  if (whole || depth > 0) for (const key of Object.keys(prev)) if (!(key in next)) patch[key] = [REMOVE]
  return Object.keys(patch).length > 0 ? patch : null
}

function diffValue(prev: unknown, next: unknown, mode: Mode, depth: number): Change | typeof LOCAL | null {
  if (isPlainObject(prev) && isFields(next) && depth <= MAX_DEPTH) {
    const patch = diffObject(prev, next, mode, false, depth)
    return patch && [MERGE, patch]
  }
  const value = toJson(next, mode, depth)
  if (value === LOCAL) return LOCAL
  if (isSameJson(prev, value)) return null
  return Array.isArray(prev) && Array.isArray(value) ? diffList(prev, value, mode, depth) : [SET, value]
}

function diffList(prev: unknown[], next: unknown[], mode: Mode, depth: number): Change {
  const before = idsOf(prev)
  const after = idsOf(next)
  if (before && after) return diffById(before, after, mode, depth)

  const grown = next.length > prev.length && prev.every((item, i) => isSameJson(item, next[i]))
  if (grown && (prev.length > 0 || next.length === 1 || mode.grow)) return [APPEND, next.slice(prev.length)]

  // `[...list, item].slice(-100)`. With repeated items it may be a board where the last square changed.
  const first = prev.findIndex((item, i) => i > 0 && isSameJson(item, next[0]))
  const kept = prev.length - first
  if (
    first > 0 &&
    next.length > kept &&
    prev.every((item, i) => i < first || isSameJson(item, next[i - first])) &&
    new Set(prev.map((item) => JSON.stringify(item))).size === prev.length
  ) {
    return [APPEND, next.slice(kept), next.length]
  }
  return [SET, next]
}

function diffById(before: Map<ItemId, unknown>, after: Map<ItemId, unknown>, mode: Mode, depth: number): Change {
  const removed = [...before.keys()].filter((id) => !after.has(id))
  const changed: [ItemId, Change][] = []
  const added: Insert[] = []
  const exact = { ...mode, exact: true }
  let run: unknown[] | undefined
  let last: ItemId | undefined
  for (const [id, item] of after) {
    if (before.has(id)) {
      const change = diffValue(before.get(id), item, exact, depth + 1)
      if (change && change !== LOCAL) changed.push([id, change])
      run = undefined
    } else if (run) {
      run.push(item)
    } else {
      run = [item]
      added.push(last === undefined ? [AT_START, run] : [AFTER, run, last])
    }
    last = id
  }
  const end = added.at(-1)
  if (run && end) added[added.length - 1] = [AT_END, run]

  const stayed = [...before.keys()].filter((id) => after.has(id))
  const moved = [...after.keys()].filter((id) => before.has(id)).some((id, i) => id !== stayed[i])
  return moved ? [LIST, removed, changed, added, [...after.keys()]] : [LIST, removed, changed, added]
}

/** Applies `patch` to `fields`. What it changes and is no longer there is ignored: whoever removed it wins. */
export function applyPatch<T extends object>(fields: T, patch: RoomPatch): T {
  const before = fields as Fields
  let after = before
  for (const key of Object.keys(patch)) {
    if (key === '__proto__') continue
    const change = patch[key] as Change
    const known = Object.hasOwn(before, key)
    if (!known && change[0] !== SET) continue
    const value = change[0] === REMOVE ? undefined : applyChange(before[key], change)
    if (known && change[0] !== REMOVE && value === before[key]) continue
    if (after === before) after = { ...before }
    if (change[0] === REMOVE) delete after[key]
    else after[key] = value
  }
  return after as T
}

function applyChange(current: unknown, change: Change): unknown {
  switch (change[0]) {
    case SET:
      return change[1]
    case MERGE:
      return isPlainObject(current) ? applyPatch(current, change[1]) : current
    case APPEND: {
      if (!Array.isArray(current)) return current
      const list = [...(current as unknown[]), ...change[1]]
      return change[2] === undefined ? list : list.slice(-change[2])
    }
    case LIST:
      return Array.isArray(current) ? applyById(current, change) : current
    default:
      return current
  }
}

function applyById(current: unknown[], [, removed, changed, added, order]: Extract<Change, [3, ...unknown[]]>) {
  const gone = new Set(removed)
  const changes = new Map(changed)
  let list = current.filter((item) => !gone.has(idOf(item) as ItemId))
  if (changes.size > 0) {
    list = list.map((item) => {
      const change = changes.get(idOf(item) as ItemId)
      return change ? applyChange(item, change) : item
    })
  }
  for (const [where, items, anchor] of added) {
    const fresh = items.filter((item) => {
      // Another server added the same one: the last to arrive stays, in the place of the first.
      const index = list.findIndex((other) => idOf(other) === idOf(item))
      if (index !== -1) list[index] = item
      return index === -1
    })
    const after = where === AFTER ? list.findIndex((item) => idOf(item) === anchor) : -1
    list.splice(where === AT_START ? 0 : after === -1 ? list.length : after + 1, 0, ...fresh)
  }
  if (order) {
    const place = new Map(order.map((id, i) => [id, i]))
    const placeOf = (item: unknown) => place.get(idOf(item) as ItemId) ?? order.length
    list.sort((a, b) => placeOf(a) - placeOf(b))
  }
  return list
}

/** The difference as the members receive it (see `computeDeepDiff`), for states that share what did not change. */
export function wireDelta(before: Fields, after: Fields): Fields | null {
  let delta: Fields | null = null
  const set = (key: string, value: unknown) => {
    delta ??= {}
    delta[key] = value
  }
  for (const key of Object.keys(after)) {
    const [old, value] = [before[key], after[key]]
    if (old === value) continue
    if (isPlainObject(old) && isPlainObject(value)) {
      const nested = wireDelta(old, value)
      if (nested) set(key, nested)
    } else if (!Object.hasOwn(before, key) || !isSameJson(old, value)) set(key, value)
  }
  for (const key of Object.keys(before)) if (!Object.hasOwn(after, key)) set(key, null)
  return delta
}

/** Of what came from a JSON: much faster than `structuredClone`. */
function copyOf(value: unknown): unknown {
  if (typeof value !== 'object' || value === null) return value
  if (Array.isArray(value)) return value.map(copyOf)
  const copy: Fields = {}
  for (const key of Object.keys(value)) copy[key] = copyOf((value as Fields)[key])
  return copy
}

/** Takes `target`, the object the application sees, from `before` to `after`, without sharing anything with them. */
export function patchInto(target: object, before: Fields, after: Fields): void {
  const fields = target as Fields
  for (const key of Object.keys(after)) {
    const [old, value] = [before[key], after[key]]
    if (old === value && Object.hasOwn(before, key)) continue
    const current = fields[key]
    if (isPlainObject(old) && isPlainObject(value) && isPlainObject(current)) patchInto(current, old, value)
    else if (!Object.hasOwn(before, key) || !isSameJson(old, value)) fields[key] = copyOf(value)
  }
  for (const key of Object.keys(before)) if (!Object.hasOwn(after, key)) delete fields[key]
}
