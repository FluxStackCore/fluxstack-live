// @fluxstack/live - Room Adapter Interfaces
//
// Pluggable interfaces for room storage and cross-instance pub/sub.
// Default: InMemoryRoomAdapter (single-instance, no external dependencies).
// Optional: RedisRoomAdapter via @fluxstack/live-redis (horizontal scaling).

/**
 * Adapter for room state storage.
 *
 * All methods return Promises to support async backends (Redis, DB, etc.).
 * The InMemoryRoomAdapter resolves immediately for zero-overhead in single-instance mode.
 */
/** Estatística de uma sala no storage. */
export interface RoomStorageStats {
  createdAt: number
  lastUpdate: number
  stateKeys: string[]
}

export interface IRoomStorageAdapter {
  /** Create or get a room. Returns current state and whether it was newly created. */
  getOrCreateRoom(
    roomId: string,
    initialState?: Record<string, unknown>,
  ): Promise<{ state: Record<string, unknown>; created: boolean }>

  /** Get the state of a room. Returns empty object if room doesn't exist. */
  getState(roomId: string): Promise<Record<string, unknown>>

  /** Update room state (merge partial updates). */
  updateState(roomId: string, updates: Record<string, unknown>): Promise<void>

  /** Check if a room exists. */
  hasRoom(roomId: string): Promise<boolean>

  /** Delete a room. Returns true if the room existed. */
  deleteRoom(roomId: string): Promise<boolean>

  /** Get storage statistics. */
  getStats(): Promise<{ totalRooms: number; rooms: Record<string, RoomStorageStats> }>
}

/** What an adapter that stores the state of the rooms needs, besides the difference sent to the members. */
export interface RoomStateWrite {
  /**
   * The top-level fields that changed, each one whole, after the change. `undefined`: the field was removed.
   * These are the live objects of the room: serialize them before the first `await`.
   */
  values: Record<string, unknown>
  /** The whole state of the room, also live. */
  state: Record<string, unknown>
  /** Changes each time the room opens on this server: what an earlier one stored is not part of this one. */
  life: string
}

/** One request of a server about one shared room. Everything in it is applied at once, or not at all. */
export interface SharedRoomRequest {
  /** Who asks. Changes each time the room opens on a server. */
  writer: string
  /** The shared room the writer knows. With another one in the store, nothing is applied: see `SharedRoomReply.lost`. */
  life?: string | undefined
  /**
   * Instead of `life`: enter the shared room or, when no server that is running has it, start another.
   * The same request may arrive twice: the one that started a room with this `id` must find it, and not start again.
   */
  open?: { id: string; snapshot: string; seqs: Record<string, number> } | undefined
  /** The last version the writer has. */
  after: number
  /** Changes, as JSON, to add to the log in this order. Each one gets the next version. */
  entries: string[]
  /** Number of `entries[0]` among the ones of this writer. Those the log already has are skipped. */
  seq: number
  /** Some of the entries, or what was written before `open.snapshot`, changed the state. */
  wrote: boolean
  /** Members on this server, and places taken: the members and who is entering. */
  members: number
  slots: number
  /** Limit of places for all the servers together. 0: none. */
  max: number
  /** The state at a version the log already has: what comes before it in the log is not needed anymore. */
  snapshot?: { version: number; state: string } | undefined
  /** Without another request in this time, in ms, the writer is taken as dead. */
  timeoutMs: number
  /** The room closed on this server. With no other server in it, the next `open` starts another one. */
  close: boolean
}

export interface SharedRoomReply {
  /** The store has another room, or none, in the place of `life`. The other fields mean nothing. */
  lost?: boolean | undefined
  /**
   * The shared room this answer is about: with `open`, the one the writer entered or started. Made by the store, and
   * different each time it starts one: after losing its data, a repeated `open` must not look like the same room.
   */
  life: string
  version: number
  /** Present when `open` was asked or the log no longer goes back to `after`. */
  snapshot?: { version: number; state: string } | undefined
  /** What the log has after `after`, or after the snapshot, without the last `added`. */
  entries: string[]
  /** How many of the entries sent were new. They are the last ones of the log. */
  added: number
  /** Places this writer may use, out of `slots`. */
  granted: number
  /** By writer. `members` is `null` for the ones taken as dead: what they wrote still counts in `seq`. */
  writers: Record<string, { members: number | null; seq: number }>
  /** The log is long: send a `snapshot` in the next request. */
  compact: boolean
}

/**
 * Adapter for cross-instance pub/sub (horizontal scaling).
 *
 * When running multiple server instances, this adapter propagates room events
 * between instances. In single-instance mode (InMemoryRoomAdapter), all pub/sub
 * operations are no-ops since events are already local.
 */
export interface IRoomPubSubAdapter {
  /** Publish an event to all server instances subscribed to this room. */
  publish(roomId: string, event: string, data: unknown): Promise<void>

  /** Subscribe to events for a room (from other server instances). */
  subscribe(roomId: string, handler: (event: string, data: unknown) => void): Promise<() => void>

  /** Publish a membership change (join/leave) to other instances. */
  publishMembership(roomId: string, action: 'join' | 'leave', componentId: string): Promise<void>

  /**
   * Publish a state change to other instances.
   *
   * @param updates - The difference, as sent to the members. With `deepDiff` (the default) it has only the nested
   *   fields that changed, and `null` for a nested key that was removed: it is not enough to rebuild a field.
   * @param write - What to store, for adapters that keep the state. Absent when the caller is not the core.
   */
  publishStateChange(roomId: string, updates: unknown, write?: RoomStateWrite): Promise<void>

  /** Optional. The room closed on this server; `life` is the one of its state writes. */
  closeRoom?(roomId: string, life: string): Promise<void>

  /**
   * Optional, needed by `shareRoomState` together with `subscribeSharedRoom`: an ordered log of changes per room.
   * It must run atomically. When it adds entries or changes `members`, it publishes to the subscribers of `key`, in the
   * order of the versions:
   *
   *   `${writer} ${JSON.stringify({ life, version, entries, members })}`
   *
   * `version` is the one of the first entry, or the next one when there are none; `entries` go as they came, as JSON and
   * not as text; `members` is `null` when the writer closed.
   */
  syncSharedRoom?(key: string, request: SharedRoomRequest): Promise<SharedRoomReply>

  /** Optional. `handler()` with no message: some may have been lost, as when the connection came back. */
  subscribeSharedRoom?(key: string, handler: (message?: string) => void): Promise<() => void>
}
