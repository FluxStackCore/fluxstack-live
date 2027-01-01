// @fluxstack/live/redis - Redis Room Adapter
//
// Implements IRoomPubSubAdapter for cross-instance room event propagation.
// Uses ioredis for Redis pub/sub and state storage.
//
// Usage:
//   import Redis from 'ioredis'
//   import { RedisRoomAdapter } from '@fluxstack/live/redis'
//
//   const redis = new Redis()
//   const adapter = new RedisRoomAdapter({ redis })
//   const server = new LiveServer({ transport, roomPubSub: adapter })

import { createHash } from 'node:crypto'
import type { IRoomPubSubAdapter, RoomStateWrite, SharedRoomReply, SharedRoomRequest } from '@fluxstack/live'
import { generateId, readSharedRoom } from '@fluxstack/live'
import type Redis from 'ioredis'

/**
 * Saves top-level fields of a room, each one as JSON made in Node (cjson writes `[]` as `{}` and rounds integers).
 *
 * KEYS[1] = hash of the room: `f:<field>` is a field, `w:<server>` a server that writes to it, with its `life`.
 * ARGV = server, channel prefix of the servers, TTL secs (0 = none), mode, life, number of changed arguments, then
 * pairs of field and JSON ('' removes it): first the changed ones, then the rest of the state (only in mode 'open').
 *
 * 'open': the first write of a room that opened. With no other server writing to it, what is there belongs to an
 * earlier room with the same id: it goes away, and the whole state is saved. Otherwise only the changes are.
 * 'room': returns 0, saving nothing, when this room is no longer in the hash (it expired or was deleted).
 * 'fields': saves the changes as they are.
 */
const SAVE_FIELDS_LUA = `
local key, server, life, last = KEYS[1], ARGV[1], ARGV[5], 6 + tonumber(ARGV[6])
if ARGV[4] == 'open' then
  local shared = false
  for _, name in ipairs(redis.call('HKEYS', key)) do
    local other = string.match(name, '^w:(.*)$')
    if other and other ~= server and redis.call('PUBSUB', 'NUMSUB', ARGV[2] .. other)[2] > 0 then shared = true end
  end
  if not shared then
    redis.call('DEL', key)
    last = #ARGV
  end
  redis.call('HSET', key, 'w:' .. server, life)
elseif ARGV[4] == 'room' and redis.call('HGET', key, 'w:' .. server) ~= life then
  return 0
end
for i = 7, last, 2 do
  if ARGV[i + 1] == '' then redis.call('HDEL', key, ARGV[i]) else redis.call('HSET', key, ARGV[i], ARGV[i + 1]) end
end
local ttl = tonumber(ARGV[3])
if ttl > 0 then redis.call('EXPIRE', key, ttl) else redis.call('PERSIST', key) end
return 1
`

/**
 * One request about a shared room (see `SharedRoomRequest`). The changes are opaque text: only the servers know how to
 * apply them, and cjson would change them (`[]` into `{}`).
 *
 * KEYS[1] = hash of the room: `life`, `v` (version), `e:<version>` the changes, `snap` the state at version `sv`,
 * `bytes` of the changes after it, `writers` as `{ writer: [alive until, members, places, last change] }`, `wrote` when
 * the state changed, and `psnap`/`plog` what the room before this one left.
 * ARGV = channel, request without the texts, snapshot to open with, `seqs`, snapshot to compact with, changes...
 */
const SYNC_ROOM_LUA = `
local key, channel, req = KEYS[1], ARGV[1], cjson.decode(ARGV[2])
local time = redis.call('TIME')
local now = time[1] * 1000 + math.floor(time[2] / 1000)
local saved = redis.call('HMGET', key, 'life', 'v', 'sv', 'writers', 'wrote')
local life, v, sv = saved[1], tonumber(saved[2] or 0), tonumber(saved[3] or 0)
local writers = cjson.decode(saved[4] or '{}')

local function changes(from, to)
  local list = {}
  for first = from, to, 1000 do
    local names = {}
    for i = first, math.min(first + 999, to) do names[#names + 1] = 'e:' .. i end
    for _, text in ipairs(redis.call('HMGET', key, unpack(names))) do list[#list + 1] = text end
  end
  return list
end

local whole = false
if req.open then
  whole = true
  local found = life and string.sub(life, 1, #req.open + 1) == req.open .. ':'
  for id, other in pairs(writers) do
    if id ~= req.writer and other[1] > now then found = found or life end
  end
  if not found then
    local snap, log
    if saved[5] then
      snap, log = redis.call('HGET', key, 'snap'), '[' .. table.concat(changes(sv + 1, v), ',') .. ']'
    else
      local previous = redis.call('HMGET', key, 'psnap', 'plog')
      snap, log = previous[1], previous[2]
    end
    redis.call('DEL', key)
    life, v, sv, writers = req.open .. ':' .. time[1] .. '.' .. time[2], 0, 0, {}
    for id, seq in pairs(cjson.decode(ARGV[4])) do writers[id] = { 0, 0, 0, seq } end
    redis.call('HSET', key, 'life', life, 'sv', 0, 'snap', ARGV[3], 'bytes', 0)
    if snap then redis.call('HSET', key, 'psnap', snap, 'plog', log) end
  end
elseif not life or life ~= req.life then
  return { 'lost' }
end

local me = writers[req.writer] or { 0, -1, 0, 0 }
local before, bytes, new = v, 0, {}
for i = 6, #ARGV do
  local seq = req.seq + i - 6
  if seq > me[4] then
    me[4] = seq
    v = v + 1
    bytes = bytes + #ARGV[i]
    new[#new + 1] = ARGV[i]
    redis.call('HSET', key, 'e:' .. v, ARGV[i])
  end
end
redis.call('HSET', key, 'v', v)
if #new > 0 then bytes = redis.call('HINCRBY', key, 'bytes', bytes) end
if req.wrote then redis.call('HSET', key, 'wrote', 1) end

local taken = 0
for id, other in pairs(writers) do
  if other[1] <= now then
    other[1], other[2], other[3] = 0, 0, 0
  elseif id ~= req.writer then
    taken = taken + other[3]
  end
end
local granted = req.slots
if req.max > 0 then granted = math.min(granted, math.max(0, req.max - taken)) end
local counted = me[2]
me[1], me[2], me[3] = now + req.timeoutMs, req.members, math.max(granted, req.members)
writers[req.writer] = me
if req.close then
  writers[req.writer] = nil
  local open = false
  for _, other in pairs(writers) do open = open or other[1] > now end
  if not open then redis.call('HDEL', key, 'life') end
end
local who = cjson.encode(writers)
redis.call('HSET', key, 'writers', who)

if #new > 0 or req.close or counted ~= req.members then
  redis.call('PUBLISH', channel, req.writer .. ' {"life":' .. cjson.encode(life) .. ',"version":' .. (before + 1)
    .. ',"entries":[' .. table.concat(new, ',') .. '],"members":' .. (req.close and 'null' or req.members) .. '}')
end

if req.snapshot and req.snapshot > sv and req.snapshot <= before then
  for first = sv + 1, req.snapshot, 1000 do
    local names = {}
    for i = first, math.min(first + 999, req.snapshot) do names[#names + 1] = 'e:' .. i end
    redis.call('HDEL', key, unpack(names))
  end
  sv, bytes = req.snapshot, 0
  redis.call('HSET', key, 'snap', ARGV[5], 'sv', sv, 'bytes', 0)
end
if req.ttl > 0 then redis.call('EXPIRE', key, req.ttl) else redis.call('PERSIST', key) end

local after, snap = req.after, false
if whole or after < sv then after, snap = sv, redis.call('HGET', key, 'snap') end
local log = v - sv
local compact = #new > 0 and (log >= 2000 or (log >= 200 and bytes >= redis.call('HSTRLEN', key, 'snap')))
return { 'ok', life, v, sv, snap, changes(after + 1, before), #new, granted, who, compact and 1 or 0 }
`
const SYNC_ROOM_SHA = createHash('sha1').update(SYNC_ROOM_LUA).digest('hex')
type SyncRoomAnswer =
  | ['lost']
  | [
      'ok',
      life: string,
      version: number,
      snapshotVersion: number,
      snapshot: string | null,
      entries: string[],
      added: number,
      granted: number,
      writers: string,
      compact: number,
    ]

const FIELD = 'f:'

/** Pairs of hash field and JSON. What JSON cannot hold (`undefined`) is skipped or, with `remove`, erased. */
function toPairs(fields: object, remove: boolean): string[] {
  const pairs: string[] = []
  for (const [field, value] of Object.entries(fields)) {
    const json = JSON.stringify(value) as string | undefined
    if (json !== undefined || remove) pairs.push(FIELD + field, json ?? '')
  }
  return pairs
}

export interface RedisRoomAdapterOptions {
  /** ioredis client instance for commands (publish, get, set, etc.) */
  redis: Redis
  /** Optional separate ioredis client for subscriptions.
   *  If not provided, a duplicate of `redis` will be created.
   *  ioredis requires separate connections for subscribe mode. */
  subscriber?: Redis
  /** Key prefix for all Redis keys. Defaults to 'fluxstack:room:' */
  prefix?: string
  /** Room state TTL in seconds, counted from the last change. Defaults to 86400 (24h).
   *  Set to 0 to disable expiration. */
  stateTtl?: number
}

interface PubSubMessage {
  type: 'event' | 'state' | 'membership'
  roomId: string
  event?: string
  data?: unknown
  action?: 'join' | 'leave'
  componentId?: string
  updates?: unknown
  /** Instance ID to prevent echo (processing own messages) */
  origin: string
}

export class RedisRoomAdapter implements IRoomPubSubAdapter {
  private redis: Redis
  private subscriber: Redis
  private prefix: string
  private stateTtl: number
  private instanceId: string
  /** By room. `ready` is the answer of Redis to the subscription. */
  private listening = new Map<
    string,
    { handlers: Set<(event: string, data: unknown) => void>; ready: Promise<unknown> }
  >()
  private started = false
  /** Rooms of this server that have something saved. `saved` is false when a write failed. */
  private openRooms = new Map<string, { life: string; saved: boolean }>()
  private announced: Promise<unknown> | undefined
  /** By channel, who follows a shared room. */
  private sharing = new Map<string, Set<(message?: string) => void>>()
  /** This process uses `shareRoomState`. */
  private shares = false

  constructor(options: RedisRoomAdapterOptions) {
    this.redis = options.redis
    this.subscriber = options.subscriber ?? options.redis.duplicate()
    this.prefix = options.prefix ?? 'fluxstack:room:'
    this.stateTtl = options.stateTtl ?? 86400
    this.instanceId = generateId()

    this.setupSubscriber()
  }

  private setupSubscriber(): void {
    if (this.started) return
    this.started = true

    // Handle incoming pub/sub messages
    this.subscriber.on('message', (channel: string, raw: string) => {
      const sharing = this.sharing.get(channel)
      if (sharing) {
        for (const handler of sharing) handler(raw)
        return
      }
      try {
        const msg: PubSubMessage = JSON.parse(raw)

        // Skip messages from this instance (prevent echo)
        if (msg.origin === this.instanceId) return

        const roomId = msg.roomId
        const roomHandlers = this.listening.get(roomId)?.handlers
        if (!roomHandlers || roomHandlers.size === 0) return

        switch (msg.type) {
          case 'event':
            for (const handler of roomHandlers) {
              handler(msg.event!, msg.data)
            }
            break
          case 'state':
            for (const handler of roomHandlers) {
              handler('$state:update', { state: msg.updates })
            }
            break
          case 'membership':
            for (const handler of roomHandlers) {
              handler(`$sub:${msg.action}`, {
                subscriberId: msg.componentId,
              })
            }
            break
        }
      } catch {
        // Silently ignore malformed messages
      }
    })
    // The connection came back: what was published in the meantime is not sent again.
    this.subscriber.on('ready', () => {
      if (this.sharing.size > 0) void this.resumeSharing()
    })
  }

  /**
   * Get the Redis channel name for a room.
   */
  private channel(roomId: string): string {
    return `${this.prefix}ch:${roomId}`
  }

  /**
   * Get the Redis key for room state: a hash with one JSON per top-level field.
   */
  private stateKey(roomId: string): string {
    return `${this.prefix}fields:${roomId}`
  }

  /** Where versions up to 0.13.0 kept the state. What is there may be incomplete, so it is never read. */
  private oldStateKey(roomId: string): string {
    return `${this.prefix}state:${roomId}`
  }

  /**
   * While this process lives it listens to a channel of its own. That is how the others know that the rooms it
   * wrote to are still open, also after a crash: Redis drops the subscription with the connection.
   */
  private announce(): Promise<unknown> {
    return (this.announced ??= this.subscriber.subscribe(`${this.prefix}server:${this.instanceId}`).catch(() => {
      this.announced = undefined
    }))
  }

  // ===== IRoomPubSubAdapter =====

  async publish(roomId: string, event: string, data: unknown): Promise<void> {
    const msg: PubSubMessage = {
      type: 'event',
      roomId,
      event,
      data,
      origin: this.instanceId,
    }
    await this.redis.publish(this.channel(roomId), JSON.stringify(msg))
  }

  async subscribe(roomId: string, handler: (event: string, data: unknown) => void): Promise<() => void> {
    const ch = this.channel(roomId)
    let room = this.listening.get(roomId)
    if (!room) {
      room = { handlers: new Set(), ready: this.subscriber.subscribe(ch) }
      this.listening.set(roomId, room)
    }
    const { handlers, ready } = room
    handlers.add(handler)

    // Forget the room with its last handler. Another `subscribe()` may already have replaced it.
    const remove = (): boolean => {
      handlers.delete(handler)
      if (handlers.size > 0 || this.listening.get(roomId)?.handlers !== handlers) return false
      return this.listening.delete(roomId)
    }
    try {
      await ready
    } catch (err) {
      // The next call tries again.
      remove()
      throw err
    }
    return () => {
      if (remove()) this.subscriber.unsubscribe(ch).catch(() => {})
    }
  }

  async publishMembership(roomId: string, action: 'join' | 'leave', componentId: string): Promise<void> {
    const msg: PubSubMessage = {
      type: 'membership',
      roomId,
      action,
      componentId,
      origin: this.instanceId,
    }
    await this.redis.publish(this.channel(roomId), JSON.stringify(msg))
  }

  /**
   * Saves each changed top-level field whole and publishes the difference. Servers that change different fields do
   * not erase each other; in the same field, the last one wins.
   *
   * Without `write` (a direct call), `updates` are taken as whole fields.
   */
  async publishStateChange(roomId: string, updates: unknown, write?: RoomStateWrite): Promise<void> {
    const msg: PubSubMessage = {
      type: 'state',
      roomId,
      updates,
      origin: this.instanceId,
    }
    // Everything becomes text before the first await: these are live objects.
    const message = JSON.stringify(msg)
    if (!write) {
      await this.save(roomId, 'fields', '', [toPairs(updates as object, false), []], message)
      return
    }

    const { life } = write
    const known = this.openRooms.get(roomId)
    const mode = known?.life === life && known.saved ? 'room' : 'open'
    const room = { life, saved: true }
    this.openRooms.set(roomId, room)
    const args = this.fieldsOf(write, mode)
    try {
      await this.announce()
      if ((await this.save(roomId, mode, life, args, message)) === 1 || this.openRooms.get(roomId)?.life !== life)
        return
      await this.save(roomId, 'open', life, this.fieldsOf(write, 'open'))
    } catch (err) {
      // The next write saves the whole state (only its changes, if another server also writes to this room).
      const current = this.openRooms.get(roomId)
      if (current?.life === life) current.saved = false
      throw err
    }
  }

  /** What changed and, when the room opens, the rest of the state. */
  private fieldsOf({ values, state }: RoomStateWrite, mode: 'open' | 'room'): [changed: string[], rest: string[]] {
    const rest = mode === 'open' ? Object.entries(state).filter(([field]) => !Object.hasOwn(values, field)) : []
    return [toPairs(values, true), toPairs(Object.fromEntries(rest), false)]
  }

  private async save(
    roomId: string,
    mode: 'open' | 'room' | 'fields',
    life: string,
    [changed, rest]: [changed: string[], rest: string[]],
    message?: string,
  ): Promise<unknown> {
    const saved = this.redis.eval(
      SAVE_FIELDS_LUA,
      1, // numKeys
      this.stateKey(roomId),
      this.instanceId,
      `${this.prefix}server:`,
      String(Math.max(this.stateTtl, 0)),
      mode,
      life,
      String(changed.length),
      ...changed,
      ...rest,
    )
    // Same connection: whoever hears about the change already finds it saved.
    const published = message === undefined ? undefined : this.redis.publish(this.channel(roomId), message)
    const [result] = await Promise.all([saved, published])
    return result
  }

  async closeRoom(roomId: string, life: string): Promise<void> {
    if (this.openRooms.get(roomId)?.life !== life) return
    this.openRooms.delete(roomId)
    // After the writes that are still waiting for it.
    await this.announce()
    await this.redis.hdel(this.stateKey(roomId), `w:${this.instanceId}`)
  }

  // ===== Shared rooms (`shareRoomState`) =====

  private sharedKey(key: string): string {
    return `${this.prefix}shared:${key}`
  }

  private async resumeSharing(): Promise<void> {
    try {
      await this.subscriber.subscribe(...this.sharing.keys())
      for (const handlers of this.sharing.values()) for (const handler of handlers) handler()
    } catch {
      // Dropped again: the next `ready` does it.
    }
  }

  async subscribeSharedRoom(key: string, handler: (message?: string) => void): Promise<() => void> {
    // `$` is not allowed in a room name: no room has this channel.
    const channel = this.channel(`$shared:${key}`)
    const handlers = this.sharing.get(channel) ?? new Set()
    this.sharing.set(channel, handlers.add(handler))
    const remove = () => {
      if (!handlers.delete(handler) || handlers.size > 0 || this.sharing.get(channel) !== handlers) return
      this.sharing.delete(channel)
      this.subscriber.unsubscribe(channel).catch(() => {})
    }
    try {
      await this.subscriber.subscribe(channel)
    } catch (err) {
      remove()
      throw err
    }
    return remove
  }

  async syncSharedRoom(key: string, request: SharedRoomRequest): Promise<SharedRoomReply> {
    this.shares = true
    const { writer, life, open, after, entries, seq, wrote, members, slots, max, snapshot, timeoutMs, close } = request
    const ttl = Math.max(this.stateTtl, 0)
    const header = JSON.stringify({
      ...{ writer, life, open: open?.id, after, seq, wrote, members, slots, max, timeoutMs, close, ttl },
      snapshot: snapshot?.version,
    })
    const args = [
      this.sharedKey(key),
      this.channel(`$shared:${key}`),
      header,
      open?.snapshot ?? '',
      JSON.stringify(open?.seqs ?? {}),
      snapshot?.state ?? '',
      ...entries,
    ]
    const answer = (await this.redis.evalsha(SYNC_ROOM_SHA, 1, ...args).catch((err: unknown) => {
      if (!String(err).includes('NOSCRIPT')) throw err
      return this.redis.eval(SYNC_ROOM_LUA, 1, ...args)
    })) as SyncRoomAnswer
    if (answer[0] === 'lost') {
      return { lost: true, life: '', version: 0, entries: [], added: 0, granted: 0, writers: {}, compact: false }
    }
    const [, room, version, snapshotVersion, state, log, added, granted, who, compact] = answer
    const writers: SharedRoomReply['writers'] = {}
    for (const [id, [until, count, , last]] of Object.entries(JSON.parse(who) as Record<string, number[]>)) {
      writers[id] = { members: until ? (count ?? 0) : null, seq: last ?? 0 }
    }
    return {
      life: room,
      version,
      snapshot: state === null ? undefined : { version: snapshotVersion, state },
      entries: log,
      added,
      granted,
      writers,
      compact: compact === 1,
    }
  }

  /** What a shared room has or, if nobody wrote in it yet, what the one before it left. */
  private async readShared(key: string): Promise<Record<string, unknown> | null> {
    const saved = await this.redis.hgetall(this.sharedKey(key))
    const { snap, psnap, plog, sv, v } = saved
    if (snap !== undefined) {
      const log: string[] = []
      for (let i = Number(sv) + 1; i <= Number(v); i++) log.push(saved[`e:${i}`] ?? '{}')
      const { state, written } = readSharedRoom(snap, log)
      if (written) return state
    }
    if (psnap === undefined) return null
    const log = (JSON.parse(plog ?? '[]') as unknown[]).map((change) => JSON.stringify(change))
    return readSharedRoom(psnap, log).state
  }

  // ===== Additional Utilities =====

  /**
   * Get persisted room state from Redis: what the last room with this id saved, or `null` if it never wrote.
   * Call it in `onCreate` to continue from there. With `shareRoomState`, the state all the servers have.
   */
  async getPersistedState<T = Record<string, unknown>>(roomId: string): Promise<T | null> {
    if (this.shares) {
      const shared = (await this.readShared(`class:${roomId}`)) ?? (await this.readShared(`plain:${roomId}`))
      if (shared) return shared as T
    }
    const saved = await this.redis.hgetall(this.stateKey(roomId))
    const fields = Object.entries(saved).filter(([name]) => name.startsWith(FIELD))
    if (fields.length === 0) return null
    try {
      return Object.fromEntries(fields.map(([name, json]) => [name.slice(FIELD.length), JSON.parse(json)])) as T
    } catch {
      return null
    }
  }

  /**
   * Delete persisted room state from Redis. A room that is still open saves its whole state on the next change.
   */
  async deletePersistedState(roomId: string): Promise<boolean> {
    const shared = this.shares ? [`class:${roomId}`, `plain:${roomId}`].map((key) => this.sharedKey(key)) : []
    const [result, , ...others] = await Promise.all([
      this.redis.del(this.stateKey(roomId)),
      this.redis.del(this.oldStateKey(roomId)),
      ...shared.map((key) => this.redis.del(key)),
    ])
    return result + others.reduce((sum, n) => sum + n, 0) > 0
  }

  /**
   * Graceful shutdown: unsubscribe from all channels and disconnect subscriber.
   */
  async shutdown(): Promise<void> {
    const channels = [...[...this.listening.keys()].map((roomId) => this.channel(roomId)), ...this.sharing.keys()]
    this.listening.clear()
    this.sharing.clear()
    if (channels.length > 0) await this.subscriber.unsubscribe(...channels).catch(() => {})
    this.subscriber.disconnect()
  }
}
