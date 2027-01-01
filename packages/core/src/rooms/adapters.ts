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
}
