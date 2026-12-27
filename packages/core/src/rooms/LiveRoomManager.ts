// @fluxstack/live - Live Room Manager
//
// Manages rooms for Live Components. Uses RoomEventBus for server-side pub/sub.

import type { RoomEventBus } from './RoomEventBus'
import type { GenericWebSocket } from '../transport/types'
import { queuePreSerialized, sendBinaryImmediate } from '../transport/WsSendBatcher'
import { liveLog, liveWarn } from '../debug/LiveLogger'
import { MAX_ROOM_STATE_SIZE, ROOM_NAME_REGEX } from '../protocol/constants'
import type { IRoomPubSubAdapter } from './adapters'
import { computeDeepDiff, deepAssign } from '../utils/deepDiff'
import type { AnyLiveRoom, LiveRoom } from './LiveRoom'
import type { LiveRoomManagerInterface, RoomJoinExtra, RoomJoinOptions, RoomJoinOutcome } from '../component/context'
import type { RoomRegistry } from './RoomRegistry'
import type { LiveAuthSession } from '../auth/types'
import {
  resolveCodec,
  buildRoomFrameTail,
  prependMemberHeader,
  BINARY_ROOM_EVENT,
  BINARY_ROOM_STATE,
  type RoomCodec,
} from './RoomCodec'
import { errorMessage } from '../utils/errors'

/**
 * Cheap JSON byte-size estimate. Walks the value once without allocating
 * the string. Accurate enough to keep the running room.stateSize estimate
 * within ~20% of reality between the 1-in-10 precise recounts.
 *
 * Bounded recursion (depth 8) so a pathological cyclic input cannot hang
 * — but room state is set by the server, not the client, so this is just
 * defense in depth.
 */
/** Objeto plano (não null, não array). */
function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function estimateJsonSize(v: unknown, depth = 0): number {
  if (depth > 8) return 2 // worst-case placeholder
  if (v === null || v === undefined) return 4 // "null"
  const t = typeof v
  if (t === 'boolean') return v ? 4 : 5
  if (t === 'number') return 8 // average; JSON length varies
  if (t === 'string') return (v as string).length + 2 // quotes
  if (Array.isArray(v)) {
    let sum = 2 // []
    for (let i = 0; i < v.length; i++) {
      if (i > 0) sum += 1
      sum += estimateJsonSize(v[i], depth + 1)
    }
    return sum
  }
  if (t === 'object') {
    let sum = 2 // {}
    let first = true
    for (const k of Object.keys(v as object)) {
      if (!first) sum += 1
      first = false
      sum += k.length + 3 // "key":
      sum += estimateJsonSize((v as Record<string, unknown>)[k], depth + 1)
    }
    return sum
  }
  return 8
}

export interface RoomMessage {
  type: 'ROOM_JOIN' | 'ROOM_LEAVE' | 'ROOM_EMIT' | 'ROOM_STATE_SET' | 'ROOM_STATE_GET'
  componentId: string
  roomId: string
  event?: string
  data?: unknown
  requestId?: string
  timestamp: number
}

/** Frame de sala enviado aos membros (JSON ou binário, conforme o codec). */
interface RoomBroadcastFrame {
  type: 'ROOM_EVENT' | 'ROOM_STATE' | 'ROOM_SYSTEM'
  componentId: string
  roomId: string
  event?: string
  data?: unknown
  timestamp: number
}

interface RoomMember {
  componentId: string
  ws: GenericWebSocket
  joinedAt: number
  /**
   * Full auth session captured at join time. Surfaced back in onLeave so
   * room cleanup can read any provider-defined field (user/bot/device id,
   * roles, etc.) even on abrupt disconnect.
   */
  session?: LiveAuthSession | undefined
  /**
   * Resolved id used for onLeave's deprecated `userId` field. Preferred
   * source is `session.id`; falls back to an explicit `joinContext.userId`
   * when callers haven't migrated to passing session yet.
   */
  userId?: string | undefined
  /**
   * Per-member, server-only metadata. Populated by `LiveRoom.onJoin` and
   * passed back to `onLeave` so domain code can clean up `room.state`
   * entries keyed by app-specific ids (#36).
   */
  membership: Record<string, unknown>
}

interface Room {
  id: string
  /** State público da sala (em salas tipadas, é o mesmo objeto de `instance.state`). */
  state: Record<string, unknown>
  members: Map<string, RoomMember>
  createdAt: number
  lastActivity: number
  /** Estimated serialized state size in bytes (for size limit checks) */
  stateSize?: number
  /** Whether deep diff is enabled for this room's state. Default: true */
  deepDiff: boolean
  /** Max recursion depth for deep diff. Default: 3 */
  deepDiffDepth: number
  /** When true, only server-side code can set room state. Client ROOM_STATE_SET is rejected. Default: false */
  serverOnlyState: boolean
  /** Update counter for periodic size recalculation */
  _updateCount?: number
  /** LiveRoom instance when backed by a typed room class */
  instance?: AnyLiveRoom
  /** Resolved binary codec for this room. null = JSON text mode (legacy rooms). */
  codec: RoomCodec | null
  /** Destruição agendada enquanto a sala está vazia (cancelada quando alguém entra). */
  emptyTimer?: ReturnType<typeof setTimeout> | undefined
}

export class LiveRoomManager implements LiveRoomManagerInterface {
  private rooms = new Map<string, Room>()
  private componentRooms = new Map<string, Set<string>>() // componentId -> roomIds

  /** Room registry for LiveRoom class lookup. Set by LiveServer. */
  public roomRegistry?: RoomRegistry

  /**
   * @param roomEvents - Local server-side event bus
   * @param pubsub - Optional cross-instance pub/sub adapter (e.g. Redis).
   *                 When provided, room events/state/membership are propagated
   *                 to other server instances in the background.
   */
  constructor(
    private roomEvents: RoomEventBus,
    private pubsub?: IRoomPubSubAdapter,
  ) {}

  /**
   * Component joins a room.
   * @param options.deepDiff - Enable/disable deep diff for this room's state. Default: true
   * @param joinContext - Optional context for LiveRoom lifecycle hooks (userId, payload)
   */
  async joinRoom<TState = Record<string, unknown>>(
    componentId: string,
    roomId: string,
    ws: GenericWebSocket,
    initialState?: TState,
    options?: RoomJoinOptions,
    joinContext?: RoomJoinExtra,
  ): Promise<RoomJoinOutcome<TState>> {
    // Validate room name format (uses pre-compiled regex from constants)
    if (!roomId || !ROOM_NAME_REGEX.test(roomId)) {
      throw new Error('Invalid room name. Must be 1-64 alphanumeric characters, hyphens, underscores, dots, or colons.')
    }

    const now = Date.now()

    // Create room if it doesn't exist
    let room = this.rooms.get(roomId)
    let isNewRoom = false

    if (!room) {
      isNewRoom = true

      // Check if a LiveRoom class is registered for this room type
      const roomClass = this.roomRegistry?.resolveFromId(roomId)

      if (roomClass) {
        const instance = new roomClass(roomId, this)
        const opts = roomClass.$options ?? {}

        room = {
          id: roomId,
          // LiveRoom.state é um objeto plano (TState extends object)
          state: instance.state as Record<string, unknown>,
          members: new Map(),
          createdAt: now,
          lastActivity: now,
          deepDiff: opts.deepDiff ?? true,
          deepDiffDepth: opts.deepDiffDepth ?? 3,
          serverOnlyState: true, // LiveRoom-backed rooms are always server-only
          instance,
          codec: resolveCodec(opts.codec),
        }
      } else {
        // Legacy untyped room — no binary codec (JSON text mode)
        room = {
          id: roomId,
          // initialState vem de ROOM_JOIN (payload do cliente) ou do servidor
          state: isPlainRecord(initialState) ? initialState : {},
          members: new Map(),
          createdAt: now,
          lastActivity: now,
          deepDiff: options?.deepDiff ?? true,
          deepDiffDepth: options?.deepDiffDepth ?? 3,
          serverOnlyState: options?.serverOnlyState ?? false,
          codec: null,
        }
      }

      this.rooms.set(roomId, room)
      liveLog('rooms', componentId, `Room '${roomId}' created`)
    }

    // Check maxMembers limit for LiveRoom-backed rooms
    if (room.instance) {
      const ctor = room.instance.constructor as typeof LiveRoom & { $options?: { maxMembers?: number } }
      const maxMembers = ctor.$options?.maxMembers
      if (maxMembers && room.members.size >= maxMembers) {
        return { rejected: true, reason: 'Room is full' }
      }
    }

    // Call onCreate BEFORE the first onJoin so the first member sees
    // any state the room seeds during creation. Fixes #5 H7: the old order
    // ran onJoin first and contradicted LiveRoom.ts:148 which documents
    // onCreate as "called once when the room is first created (first
    // member joins)". We isolate throws/rejections so a broken onCreate
    // cannot leak an exception out of joinRoom — the room is torn down
    // and the join is rejected cleanly.
    if (isNewRoom && room.instance) {
      try {
        await room.instance.onCreate()
      } catch (err) {
        liveWarn('rooms', componentId, `Room '${roomId}' onCreate threw: ${errorMessage(err)}`)
        this.rooms.delete(roomId)
        return { rejected: true, reason: 'Room initialization failed' }
      }
    }

    // Call onJoin lifecycle hook for LiveRoom-backed rooms. Isolated so a
    // broken onJoin cannot leak an exception out of joinRoom either — we
    // treat throws as an implicit rejection (same path as result === false).
    //
    // The `membership` bag is created here, threaded into the hook, and
    // attached to the RoomMember entry below — so onLeave gets it back even
    // on abrupt disconnects when only `componentId` is known (#36).
    const membership: Record<string, unknown> = {}
    // Resolve session: prefer explicit joinContext.session, fall back to
    // ws.data.authContext.session for callers that haven't been updated yet.
    const session: LiveAuthSession | undefined = joinContext?.session ?? ws?.data?.authContext?.session
    const resolvedUserId = joinContext?.userId ?? session?.id
    if (room.instance) {
      let joinResult: void | false
      try {
        joinResult = await room.instance.onJoin({
          componentId,
          session,
          userId: resolvedUserId,
          payload: joinContext?.payload,
          membership,
        })
      } catch (err) {
        liveWarn('rooms', componentId, `Room '${roomId}' onJoin threw: ${errorMessage(err)}`)
        if (isNewRoom) {
          this.rooms.delete(roomId)
        }
        return { rejected: true, reason: 'Join rejected by room' }
      }

      // Handle rejection (sync or async)
      if (joinResult === false) {
        // If this was a new room and join was rejected, clean up
        if (isNewRoom) {
          this.rooms.delete(roomId)
        }
        return { rejected: true, reason: 'Join rejected by room' }
      }
    }

    clearTimeout(room.emptyTimer)
    room.emptyTimer = undefined

    // Add member (carry the onJoin-populated membership bag for onLeave).
    room.members.set(componentId, {
      componentId,
      ws,
      joinedAt: now,
      session,
      userId: resolvedUserId,
      membership,
    })
    room.lastActivity = now

    // Track component rooms
    let compRooms = this.componentRooms.get(componentId)
    if (!compRooms) {
      compRooms = new Set()
      this.componentRooms.set(componentId, compRooms)
    }
    compRooms.add(roomId)

    const memberCount = room.members.size
    liveLog('rooms', componentId, `Component '${componentId}' joined room '${roomId}' (${memberCount} members)`)

    // Notify other members
    this.broadcastToRoom(
      roomId,
      {
        type: 'ROOM_SYSTEM',
        componentId,
        roomId,
        event: '$sub:join',
        data: {
          subscriberId: componentId,
          count: memberCount,
        },
        timestamp: now,
      },
      componentId,
    )

    // Propagate to other instances (fire-and-forget)
    this.pubsub?.publishMembership(roomId, 'join', componentId)?.catch(() => {})

    // O chamador escolhe TState (é o state que ele mesmo semeou/espera).
    return { state: room.state as TState }
  }

  /**
   * Component leaves a room
   * @param leaveReason - Why the component is leaving. Default: 'leave'
   */
  async leaveRoom(
    componentId: string,
    roomId: string,
    leaveReason: 'leave' | 'disconnect' | 'cleanup' = 'leave',
  ): Promise<void> {
    const room = this.rooms.get(roomId)
    if (!room) return

    // Sai cedo se não for membro (nunca entrou, ou outro caminho já o removeu) e
    // remove ANTES do hook: fechar a aba passa por cleanupComponent e pelo
    // destroy(), e onLeave não pode rodar duas vezes para a mesma pessoa.
    const memberEntry = room.members.get(componentId)
    if (!memberEntry) return
    room.members.delete(componentId)
    this.componentRooms.get(componentId)?.delete(roomId)

    // Call onLeave lifecycle hook for LiveRoom-backed rooms (await async cleanup).
    // Fixes #5 H6: isolate throws so a broken hook cannot prevent
    // the downstream broadcasts below.
    if (room.instance) {
      try {
        await room.instance.onLeave({
          componentId,
          session: memberEntry.session,
          userId: memberEntry.userId,
          reason: leaveReason,
          membership: memberEntry.membership,
        })
      } catch (err) {
        liveWarn('rooms', componentId, `Room '${roomId}' onLeave threw: ${errorMessage(err)}. Continuing with cleanup.`)
      }
    }

    const now = Date.now()
    room.lastActivity = now

    const memberCount = room.members.size
    liveLog('rooms', componentId, `Component '${componentId}' left room '${roomId}' (${memberCount} members)`)

    // Notify other members
    this.broadcastToRoom(roomId, {
      type: 'ROOM_SYSTEM',
      componentId,
      roomId,
      event: '$sub:leave',
      data: {
        subscriberId: componentId,
        count: memberCount,
      },
      timestamp: now,
    })

    // Propagate to other instances (fire-and-forget)
    this.pubsub?.publishMembership(roomId, 'leave', componentId)?.catch(() => {})

    // Cleanup empty room after delay
    if (memberCount === 0) {
      this.scheduleEmptyRoomDestruction(roomId)
    }
  }

  /**
   * Schedule destruction of a now-empty room after a 5-minute grace period.
   * When the timer fires, the room is only destroyed if it is still empty
   * AND onDestroy did not cancel (returning `false` or `Promise<false>`).
   *
   * Fixes #5 H5: previously the code called `currentRoom.instance.onDestroy()`
   * without awaiting and compared the returned Promise to `false` — which is
   * always `false` for a Promise, so `async onDestroy() { return false }`
   * (documented in LiveRoom.ts:155 as a supported cancel signal) was silently
   * ignored and the room was always destroyed.
   */
  private scheduleEmptyRoomDestruction(roomId: string): void {
    const room = this.rooms.get(roomId)
    if (!room) return
    clearTimeout(room.emptyTimer)
    room.emptyTimer = setTimeout(
      async () => {
        const currentRoom = this.rooms.get(roomId)
        if (currentRoom !== room || currentRoom.members.size !== 0) return

        // Call onDestroy for LiveRoom-backed rooms. Await the result so
        // Promise<false> is properly honoured, and isolate throws so a
        // broken onDestroy cannot leave the room in a half-destroyed state.
        if (currentRoom.instance) {
          try {
            const result = await currentRoom.instance.onDestroy()
            if (result === false) return // Room wants to stay alive
          } catch (err) {
            liveWarn('rooms', null, `Room '${roomId}' onDestroy threw: ${errorMessage(err)}. Destroying anyway.`)
          }
        }

        this.rooms.delete(roomId)
        liveLog('rooms', null, `Room '${roomId}' destroyed (empty)`)
      },
      5 * 60 * 1000,
    )
  }

  /**
   * Component disconnects - leave all rooms.
   * Batches removals: calls onLeave hooks, removes member from all rooms,
   * then sends leave notifications in bulk.
   */
  async cleanupComponent(componentId: string): Promise<void> {
    const roomIds = this.componentRooms.get(componentId)
    if (!roomIds || roomIds.size === 0) return

    // Solta o rastreio já: uma entrada feita durante um onLeave assíncrono cria o seu.
    this.componentRooms.delete(componentId)

    const now = Date.now()
    const notifications: { roomId: string; count: number }[] = []

    // Phase 1: Call onLeave hooks + remove member from all rooms (no broadcasts yet)
    for (const roomId of roomIds) {
      const room = this.rooms.get(roomId)
      const memberEntry = room?.members.get(componentId)
      if (!room || !memberEntry) continue
      room.members.delete(componentId)

      // Call onLeave lifecycle hook for LiveRoom-backed rooms (await async cleanup).
      // Fixes #5 H6: a single broken onLeave must not interrupt the loop —
      // otherwise the component would remain a member of every subsequent
      // room, leaking memory and missing leave notifications.
      if (room.instance) {
        try {
          await room.instance.onLeave({
            componentId,
            session: memberEntry.session,
            userId: memberEntry.userId,
            reason: 'disconnect',
            membership: memberEntry.membership,
          })
        } catch (err) {
          liveWarn(
            'rooms',
            componentId,
            `Room '${roomId}' onLeave threw during cleanup: ${errorMessage(err)}. Continuing with remaining rooms.`,
          )
        }
      }

      room.lastActivity = now
      const memberCount = room.members.size

      // Collect notification data
      if (memberCount > 0) {
        notifications.push({ roomId, count: memberCount })
      } else {
        // Schedule empty room cleanup (awaits onDestroy properly — see #5 H5)
        this.scheduleEmptyRoomDestruction(roomId)
      }
    }

    // Phase 2: Send leave notifications in batch
    for (const { roomId, count } of notifications) {
      this.broadcastToRoom(roomId, {
        type: 'ROOM_SYSTEM',
        componentId,
        roomId,
        event: '$sub:leave',
        data: {
          subscriberId: componentId,
          count,
        },
        timestamp: now,
      })
    }
  }

  /**
   * Emit event to all members in a room.
   * For LiveRoom-backed rooms, calls onEvent() hook before broadcasting.
   */
  emitToRoom(roomId: string, event: string, data: unknown, excludeComponentId?: string): number {
    const room = this.rooms.get(roomId)
    if (!room) return 0

    const now = Date.now()
    room.lastActivity = now

    // 0. Call onEvent lifecycle hook for LiveRoom-backed rooms.
    //
    // Contract (fixes #5 H3/H4): onEvent is an *observer*, not an interceptor.
    // `emitToRoom` is synchronous and the broadcast below cannot be cancelled
    // or modified by the hook's return value. We still accept Promise-returning
    // hooks to keep the existing signature compatible, but they run
    // fire-and-forget and their rejection is logged rather than propagated.
    // Synchronous throws are also isolated so a single broken handler cannot
    // block the RoomEventBus emit, the cluster pubsub publish, or the
    // WebSocket broadcast below.
    if (room.instance) {
      try {
        const res = room.instance.onEvent(event, data, {
          componentId: excludeComponentId ?? 'server',
        })
        if (res instanceof Promise) {
          res.catch((err: unknown) => {
            liveWarn('rooms', null, `Room '${roomId}' onEvent('${event}') async rejection: ${errorMessage(err)}`)
          })
        }
      } catch (err) {
        liveWarn('rooms', null, `Room '${roomId}' onEvent('${event}') threw: ${errorMessage(err)}`)
      }
    }

    // 1. Emit on RoomEventBus for server-side handlers
    this.roomEvents.emit('room', roomId, event, data, excludeComponentId)

    // 2. Propagate to other instances (fire-and-forget)
    this.pubsub?.publish(roomId, event, data)?.catch(() => {})

    // 3. Broadcast via WebSocket to frontends
    return this.broadcastToRoom(
      roomId,
      {
        type: 'ROOM_EVENT',
        componentId: '',
        roomId,
        event,
        data,
        timestamp: now,
      },
      excludeComponentId,
    )
  }

  /**
   * Emit an event to a SUBSET of room members (filtered by componentId).
   *
   * Used by interest-management plugins (e.g. @fluxstack/spatial-room) to
   * deliver an event only to nearby members. The set must contain valid
   * componentIds already joined to the room; unknown ids are skipped.
   *
   * Skips `onEvent` lifecycle, the server-side RoomEventBus, and cluster
   * pubsub — those are global signals and would defeat the filter.
   *
   * @returns number of members the event was sent to
   */
  emitToRoomMembers(roomId: string, members: Iterable<string>, event: string, data: unknown): number {
    const room = this.rooms.get(roomId)
    if (!room) return 0
    const now = Date.now()
    room.lastActivity = now

    let sent = 0
    if (room.codec) {
      // Binary path: encode payload once, build shared tail, prepend per-member header.
      const payload = room.codec.encode(data)
      const tail = buildRoomFrameTail(roomId, event, payload)
      for (const cid of members) {
        const member = room.members.get(cid)
        if (member?.ws.readyState !== 1) continue
        const frame = prependMemberHeader(BINARY_ROOM_EVENT, cid, tail)
        sendBinaryImmediate(member.ws, frame)
        sent++
      }
    } else {
      // JSON path: build template once, splice componentId per member.
      const message = { type: 'ROOM_EVENT', componentId: '', roomId, event, data, timestamp: now }
      const { componentId: _, ...rest } = message
      const jsonBody = JSON.stringify(rest)
      const prefix = '{"componentId":"'
      const suffix = '",' + jsonBody.slice(1)
      for (const cid of members) {
        const member = room.members.get(cid)
        if (member?.ws.readyState !== 1) continue
        queuePreSerialized(member.ws, prefix + cid + suffix)
        sent++
      }
    }
    return sent
  }

  /**
   * Strip keys that the client is never allowed to set on room state:
   *   - prototype-pollution keys (`__proto__`, `constructor`, `prototype`)
   *   - `$`-prefixed keys (server-only convention, mirrors PROPERTY_UPDATE rule)
   *
   * Returns a NEW shallow object so the original payload is untouched.
   * Server-side callers bypass this filter by calling setRoomState directly.
   */
  private filterClientRoomStateKeys(updates: unknown): Record<string, unknown> {
    if (!isPlainRecord(updates)) return {}
    const safe: Record<string, unknown> = {}
    for (const key of Object.keys(updates)) {
      if (key === '__proto__' || key === 'constructor' || key === 'prototype') continue
      if (key.startsWith('$')) continue
      safe[key] = updates[key]
    }
    return safe
  }

  /**
   * Client-driven variant of setRoomState. Filters out keys the client must
   * never write (prototype-pollution + `$`-prefix) before delegating to the
   * normal setRoomState. Use this on the path that processes ROOM_STATE_SET
   * messages — server-internal callers should keep using setRoomState
   * directly so they retain full authority over the state shape.
   */
  setRoomStateFromClient(roomId: string, updates: unknown, excludeComponentId?: string): void {
    const safe = this.filterClientRoomStateKeys(updates)
    this.setRoomState(roomId, safe, excludeComponentId)
  }

  /**
   * Update room state.
   * When deepDiff is enabled (default), deep-diffs plain objects to send only changed fields.
   * When disabled, uses shallow diff (reference equality) like classic behavior.
   */
  setRoomState(roomId: string, updates: object, excludeComponentId?: string): void {
    const room = this.rooms.get(roomId)
    if (!room) return
    const patch = updates as Record<string, unknown>

    let actualChanges: Record<string, unknown>

    if (room.deepDiff) {
      // Deep diff: only send fields that actually changed
      const diff = computeDeepDiff(room.state, patch, 0, room.deepDiffDepth)
      if (diff === null) return // nothing changed
      actualChanges = diff

      // Mutate in-place with recursive merge
      deepAssign(room.state, actualChanges)
    } else {
      // Shallow diff: reference equality
      actualChanges = {}
      let hasChanges = false
      for (const key of Object.keys(patch)) {
        if (room.state[key] !== patch[key]) {
          actualChanges[key] = patch[key]
          hasChanges = true
        }
      }
      if (!hasChanges) return

      Object.assign(room.state, actualChanges)
    }

    // Size check: recalculate actual size every 10 updates to prevent drift,
    // and always on first update or when approaching the limit.
    if (!room._updateCount) room._updateCount = 0
    room._updateCount++

    const shouldRecalculate = room.stateSize === undefined || room._updateCount % 10 === 0
    if (shouldRecalculate) {
      room.stateSize = JSON.stringify(room.state).length
    } else {
      // Rough estimate between recalculations. We previously called
      // JSON.stringify(actualChanges).length on every update — pure waste
      // since we never used the string itself. Cheap byte-count estimate
      // (sum of key + ~16 bytes per primitive, plus a recursive walk for
      // nested objects/arrays) avoids the allocation and is good enough
      // for the "approaching the limit" check; the precise recount runs
      // every 10 updates anyway.
      room.stateSize = (room.stateSize ?? 0) + estimateJsonSize(actualChanges)
    }

    if ((room.stateSize ?? 0) > MAX_ROOM_STATE_SIZE) {
      // Always re-check precisely before rejecting
      const precise = JSON.stringify(room.state).length
      room.stateSize = precise
      if (precise > MAX_ROOM_STATE_SIZE) {
        throw new Error('Room state exceeds maximum size limit')
      }
    }

    const now = Date.now()
    room.lastActivity = now

    // Propagate state change to other instances (fire-and-forget)
    this.pubsub?.publishStateChange(roomId, actualChanges)?.catch(() => {})

    this.broadcastToRoom(
      roomId,
      {
        type: 'ROOM_STATE',
        componentId: '',
        roomId,
        event: '$state:update',
        data: { state: actualChanges },
        timestamp: now,
      },
      excludeComponentId,
    )
  }

  /**
   * Get room state
   */
  getRoomState<TState = Record<string, unknown>>(roomId: string): TState {
    // O chamador escolhe TState (salas legadas não têm tipo em runtime).
    return (this.rooms.get(roomId)?.state || {}) as TState
  }

  /**
   * Broadcast to all members in a room.
   *
   * When the room has a binary codec (LiveRoom-backed), builds a binary frame
   * once (encode payload + frame tail), then prepends per-member componentId header.
   *
   * When no codec (legacy rooms), uses JSON with serialize-once optimization:
   * builds the JSON string template once, then inserts each member's componentId.
   */
  private broadcastToRoom(roomId: string, message: RoomBroadcastFrame, excludeComponentId?: string): number {
    const room = this.rooms.get(roomId)
    if (!room || room.members.size === 0) return 0

    let sent = 0

    if (room.codec) {
      // Binary path: encode payload once, build shared tail, prepend per-member header
      const frameType =
        message.type === 'ROOM_EVENT' || message.type === 'ROOM_SYSTEM' ? BINARY_ROOM_EVENT : BINARY_ROOM_STATE
      const event = message.event ?? ''
      const payload = room.codec.encode(message.data)
      const tail = buildRoomFrameTail(roomId, event, payload)

      for (const [memberComponentId, member] of room.members) {
        if (memberComponentId === excludeComponentId) continue
        if (member.ws.readyState !== 1) continue
        const frame = prependMemberHeader(frameType, memberComponentId, tail)
        sendBinaryImmediate(member.ws, frame)
        sent++
      }
    } else {
      // JSON text path: serialize once without componentId, then splice per member
      // Build template: {"type":"...","componentId":"","roomId":"...","event":"...","data":...,"timestamp":...}
      const { componentId: _, ...rest } = message
      const jsonBody = JSON.stringify(rest)
      // Insert componentId field after the opening brace
      // Template: '{"componentId":"<PLACEHOLDER>",...rest}'
      const prefix = '{"componentId":"'
      const suffix = '",' + jsonBody.slice(1) // skip the opening brace of rest

      for (const [memberComponentId, member] of room.members) {
        if (memberComponentId === excludeComponentId) continue
        if (member.ws.readyState !== 1) continue
        queuePreSerialized(member.ws, prefix + memberComponentId + suffix)
        sent++
      }
    }

    return sent
  }

  /**
   * Check if component is in a room
   */
  isInRoom(componentId: string, roomId: string): boolean {
    return this.rooms.get(roomId)?.members.has(componentId) ?? false
  }

  /**
   * Check if room state is server-only (no client writes)
   */
  isServerOnlyState(roomId: string): boolean {
    return this.rooms.get(roomId)?.serverOnlyState ?? false
  }

  /**
   * Get rooms for a component
   */
  getComponentRooms(componentId: string): string[] {
    return Array.from(this.componentRooms.get(componentId) || [])
  }

  /**
   * Get member count for a room
   */
  getMemberCount(roomId: string): number {
    return this.rooms.get(roomId)?.members.size ?? 0
  }

  /**
   * Get the LiveRoom instance for a room (if backed by a typed room class).
   * Used by ComponentRoomProxy to expose custom methods.
   */
  getRoomInstance(roomId: string): AnyLiveRoom | undefined {
    return this.rooms.get(roomId)?.instance
  }

  /**
   * Get statistics
   */
  getStats(): {
    totalRooms: number
    rooms: Record<string, { members: number; createdAt: number; lastActivity: number }>
  } {
    const rooms: Record<string, { members: number; createdAt: number; lastActivity: number }> = {}

    for (const [id, room] of this.rooms) {
      rooms[id] = {
        members: room.members.size,
        createdAt: room.createdAt,
        lastActivity: room.lastActivity,
      }
    }

    return {
      totalRooms: this.rooms.size,
      rooms,
    }
  }
}

export type { Room, RoomMember }
