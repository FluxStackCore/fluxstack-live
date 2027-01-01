// @fluxstack/live-redis - Redis Room Adapter
//
// Implements IRoomPubSubAdapter for cross-instance room event propagation.
// Uses ioredis for Redis pub/sub and state storage.
//
// Usage:
//   import Redis from 'ioredis'
//   import { RedisRoomAdapter } from '@fluxstack/live-redis'
//
//   const redis = new Redis()
//   const adapter = new RedisRoomAdapter({ redis })
//   const server = new LiveServer({ transport, roomPubSub: adapter })

import type { IRoomPubSubAdapter, RoomStateWrite } from '@fluxstack/live'
import { generateId } from '@fluxstack/live'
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
    this.subscriber.on('message', (_channel: string, raw: string) => {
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

  // ===== Additional Utilities =====

  /**
   * Get persisted room state from Redis: what the last room with this id saved, or `null` if it never wrote.
   * Call it in `onCreate` to continue from there.
   */
  async getPersistedState<T = Record<string, unknown>>(roomId: string): Promise<T | null> {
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
    const [result] = await Promise.all([
      this.redis.del(this.stateKey(roomId)),
      this.redis.del(this.oldStateKey(roomId)),
    ])
    return result > 0
  }

  /**
   * Graceful shutdown: unsubscribe from all channels and disconnect subscriber.
   */
  async shutdown(): Promise<void> {
    const channels = [...this.listening.keys()].map((roomId) => this.channel(roomId))
    this.listening.clear()
    if (channels.length > 0) await this.subscriber.unsubscribe(...channels).catch(() => {})
    this.subscriber.disconnect()
  }
}
