// @fluxstack/live/client - Room Manager (Client-side)
//
// Framework-agnostic room system for managing multi-room WebSocket communication.
// Used by framework-specific adapters (React, Vue, etc.).

import type { RoomPerson, WebSocketResponse } from '@fluxstack/live'
import {
  clientMessages,
  isRecord,
  readRoomJoinResponse,
  type LiveOutgoingMessage,
  type OutgoingMessageOf,
} from './protocol'
import { applyDelta } from './state'
import { generateId } from './generateId'

/**
 * Handler de evento de sala. Parâmetro bivariante (truque do método) para que
 * handlers já tipados — `(d: { n: number }) => void` — caibam em
 * `EventHandler<unknown>` (ex.: `onSystem`) sem precisar de `any`.
 */
type EventHandler<T = unknown> = { bivarianceHack(data: T): void }['bivarianceHack']
type Unsubscribe = () => void

// ===== Binary Room Frame Constants =====

const BINARY_ROOM_EVENT = 0x02
const BINARY_ROOM_STATE = 0x03

// ===== Lightweight msgpack decoder (client-side, decode-only) =====

const _decoder = new TextDecoder()
/** Max nesting depth — guards against stack overflow on malicious/corrupt frames. */
const _MSGPACK_MAX_DEPTH = 100

function msgpackDecode(buf: Uint8Array): unknown {
  return _decodeAt(buf, 0, 0).value
}

/**
 * O frame não diz o codec da sala. Texto JSON começa num byte que em msgpack é
 * um inteiro de 1 byte: se sobrou conteúdo depois dele, o payload é JSON
 * (`codec: 'json'`). Lança se não for nenhum dos dois.
 */
function decodeRoomPayload(buf: Uint8Array): unknown {
  const first = buf[0]
  if (first === undefined || first >= 0x80 || buf.length === 1) return msgpackDecode(buf)
  return JSON.parse(_decoder.decode(buf))
}

function _decodeAt(buf: Uint8Array, offset: number, depth: number): { value: unknown; offset: number } {
  if (depth > _MSGPACK_MAX_DEPTH) {
    throw new RangeError(`msgpack: max nesting depth ${_MSGPACK_MAX_DEPTH} exceeded (corrupt frame)`)
  }
  if (offset >= buf.length) return { value: null, offset }
  const byte = buf[offset]
  if (byte === undefined) return { value: null, offset }
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength)

  if (byte < 0x80) return { value: byte, offset: offset + 1 }
  if (byte >= 0x80 && byte <= 0x8f) return _decodeMap(buf, offset + 1, byte & 0x0f, depth)
  if (byte >= 0x90 && byte <= 0x9f) return _decodeArr(buf, offset + 1, byte & 0x0f, depth)
  if (byte >= 0xa0 && byte <= 0xbf) {
    const len = byte & 0x1f
    return { value: _decoder.decode(buf.subarray(offset + 1, offset + 1 + len)), offset: offset + 1 + len }
  }
  if (byte >= 0xe0) return { value: byte - 256, offset: offset + 1 }

  switch (byte) {
    case 0xc0:
      return { value: null, offset: offset + 1 }
    case 0xc2:
      return { value: false, offset: offset + 1 }
    case 0xc3:
      return { value: true, offset: offset + 1 }
    case 0xc4: {
      const l = view.getUint8(offset + 1)
      return { value: buf.slice(offset + 2, offset + 2 + l), offset: offset + 2 + l }
    }
    case 0xc5: {
      const l = view.getUint16(offset + 1, false)
      return { value: buf.slice(offset + 3, offset + 3 + l), offset: offset + 3 + l }
    }
    case 0xc6: {
      const l = view.getUint32(offset + 1, false)
      return { value: buf.slice(offset + 5, offset + 5 + l), offset: offset + 5 + l }
    }
    case 0xcb:
      return { value: view.getFloat64(offset + 1, false), offset: offset + 9 }
    case 0xcc:
      return { value: view.getUint8(offset + 1), offset: offset + 2 }
    case 0xcd:
      return { value: view.getUint16(offset + 1, false), offset: offset + 3 }
    case 0xce:
      return { value: view.getUint32(offset + 1, false), offset: offset + 5 }
    case 0xd0:
      return { value: view.getInt8(offset + 1), offset: offset + 2 }
    case 0xd1:
      return { value: view.getInt16(offset + 1, false), offset: offset + 3 }
    case 0xd2:
      return { value: view.getInt32(offset + 1, false), offset: offset + 5 }
    case 0xd9: {
      const l = view.getUint8(offset + 1)
      return { value: _decoder.decode(buf.subarray(offset + 2, offset + 2 + l)), offset: offset + 2 + l }
    }
    case 0xda: {
      const l = view.getUint16(offset + 1, false)
      return { value: _decoder.decode(buf.subarray(offset + 3, offset + 3 + l)), offset: offset + 3 + l }
    }
    case 0xdb: {
      const l = view.getUint32(offset + 1, false)
      return { value: _decoder.decode(buf.subarray(offset + 5, offset + 5 + l)), offset: offset + 5 + l }
    }
    case 0xdc:
      return _decodeArr(buf, offset + 3, view.getUint16(offset + 1, false), depth)
    case 0xdd:
      return _decodeArr(buf, offset + 5, view.getUint32(offset + 1, false), depth)
    case 0xde:
      return _decodeMap(buf, offset + 3, view.getUint16(offset + 1, false), depth)
    case 0xdf:
      return _decodeMap(buf, offset + 5, view.getUint32(offset + 1, false), depth)
  }
  return { value: null, offset: offset + 1 }
}

function _decodeArr(
  buf: Uint8Array,
  offset: number,
  count: number,
  depth: number,
): { value: unknown[]; offset: number } {
  const arr: unknown[] = new Array(count)
  for (let i = 0; i < count; i++) {
    const r = _decodeAt(buf, offset, depth + 1)
    arr[i] = r.value
    offset = r.offset
  }
  return { value: arr, offset }
}

function _decodeMap(
  buf: Uint8Array,
  offset: number,
  count: number,
  depth: number,
): { value: Record<string, unknown>; offset: number } {
  const obj: Record<string, unknown> = {}
  for (let i = 0; i < count; i++) {
    const k = _decodeAt(buf, offset, depth + 1)
    offset = k.offset
    const v = _decodeAt(buf, offset, depth + 1)
    offset = v.offset
    obj[String(k.value)] = v.value
  }
  return { value: obj, offset }
}

/** Parse a binary room frame: [frameType][compIdLen][compId][roomIdLen][roomId][eventLen:u16][event][payload] */
function parseRoomFrame(buf: Uint8Array): {
  frameType: number
  componentId: string
  roomId: string
  event: string
  payload: Uint8Array
} | null {
  if (buf.length < 6) return null
  let offset = 0
  const frameType = buf[offset++]
  const compIdLen = buf[offset++]
  if (frameType === undefined || compIdLen === undefined) return null
  if (offset + compIdLen > buf.length) return null
  const componentId = _decoder.decode(buf.subarray(offset, offset + compIdLen))
  offset += compIdLen
  const roomIdLen = buf[offset++]
  if (roomIdLen === undefined) return null
  if (offset + roomIdLen > buf.length) return null
  const roomId = _decoder.decode(buf.subarray(offset, offset + roomIdLen))
  offset += roomIdLen
  if (offset + 2 > buf.length) return null
  const eventHi = buf[offset]
  const eventLo = buf[offset + 1]
  if (eventHi === undefined || eventLo === undefined) return null
  const eventLen = (eventHi << 8) | eventLo
  offset += 2
  if (offset + eventLen > buf.length) return null
  const event = _decoder.decode(buf.subarray(offset, offset + eventLen))
  offset += eventLen
  return { frameType, componentId, roomId, event, payload: buf.subarray(offset) }
}

/** Reserved property names on RoomHandle/RoomProxy (never fall through to state) */
const ROOM_RESERVED_KEYS = new Set<string | symbol>([
  'id',
  'joined',
  'state',
  'join',
  'leave',
  'emit',
  'on',
  'onSystem',
  'setState',
  'removeAllListeners',
  'call',
  'apply',
  'bind',
  'prototype',
  'length',
  'name',
  'arguments',
  'caller',
  Symbol.toPrimitive,
  Symbol.toStringTag,
  Symbol.hasInstance,
])

/** Wrap a handle/proxy so unknown property access falls through to state */
function wrapWithStateProxy<T extends object>(
  target: T,
  getState: () => unknown,
  setStateFn: (updates: Record<string, unknown>) => void,
): T {
  return new Proxy(target, {
    get(obj, prop, receiver) {
      if (ROOM_RESERVED_KEYS.has(prop) || typeof prop === 'symbol') {
        return Reflect.get(obj, prop, receiver)
      }
      const desc = Object.getOwnPropertyDescriptor(obj, prop)
      if (desc) return Reflect.get(obj, prop, receiver)
      if (prop in obj) return Reflect.get(obj, prop, receiver)
      const st = getState()
      return isRecord(st) ? st[prop] : undefined
    },
    set(_obj, prop, value) {
      if (typeof prop === 'symbol') return false
      setStateFn({ [prop]: value })
      return true
    },
  })
}

/** Reserved keys on RoomHandle/RoomProxy — cannot be state fields */
type RoomReservedKeys =
  | 'id'
  | 'joined'
  | 'state'
  | 'presence'
  | 'onPresence'
  | 'join'
  | 'leave'
  | 'emit'
  | 'on'
  | 'onSystem'
  | 'setState'
  | 'removeAllListeners'

/** State fields accessible directly on handle/proxy (excludes reserved method names) */
type RoomStateFields<TState> = TState extends object
  ? { readonly [K in Exclude<keyof TState, RoomReservedKeys>]: TState[K] }
  : unknown

/**
 * Mensagens de sala cliente → servidor, na forma que o servidor valida:
 * `roomId` no topo, dados em `payload` (`payload.event`/`payload.data`,
 * `payload.state`, `payload.initialState`). Gere com `clientMessages.room*`.
 */
export type RoomClientMessage = OutgoingMessageOf<
  'ROOM_JOIN' | 'ROOM_LEAVE' | 'ROOM_EMIT' | 'ROOM_STATE_GET' | 'ROOM_STATE_SET'
>

/** Message from server to client */
export interface RoomServerMessage {
  type: 'ROOM_EVENT' | 'ROOM_STATE' | 'ROOM_SYSTEM' | 'ROOM_JOINED' | 'ROOM_LEFT' | 'ERROR'
  /** Of the write this message confirms (`ROOM_STATE`) or refuses (`ERROR`). */
  requestId?: string | undefined
  componentId: string
  roomId: string
  event: string
  data: unknown
  timestamp: number
}

/** Infer what `presence.set()` accepts from a LiveRoom class; otherwise a generic record. */
export type InferRoomPresence<T> = T extends { $presence: infer P extends object } ? P : Record<string, unknown>

/** Mapa de eventos genérico (nome → payload). */
type AnyEventMap = Record<string, unknown>

/** Interface of an individual room handle */
export type RoomHandle<
  TState = Record<string, unknown>,
  TEvents extends object = AnyEventMap,
  TPresence extends object = Record<string, unknown>,
> = {
  readonly id: string
  readonly joined: boolean
  readonly state: TState
  /**
   * Who is in the room, for a room with `static presence`: one entry per person. Empty while this
   * component is not in it. The array is the same until someone changes.
   */
  readonly presence: readonly RoomPerson<TPresence>[]
  /** Runs when `presence` changes. */
  onPresence: (handler: (people: readonly RoomPerson<TPresence>[]) => void) => Unsubscribe
  join: (initialState?: TState) => Promise<void>
  leave: () => Promise<void>
  emit: <K extends keyof TEvents>(event: K, data: TEvents[K]) => void
  on: <K extends keyof TEvents>(event: K, handler: EventHandler<TEvents[K]>) => Unsubscribe
  onSystem: (event: string, handler: EventHandler) => Unsubscribe
  setState: (updates: Partial<TState>) => void
  /** Remove all handlers for an event, or all handlers across all events if no event is given. */
  removeAllListeners: (event?: keyof TEvents | string) => void
} & RoomStateFields<TState>

/** Infer TEvents from a LiveRoom class (via $events brand) or use T directly as events map */
export type InferRoomEvents<T> = T extends { $events: infer E extends object } ? E : T extends object ? T : AnyEventMap

/** Infer room state from a LiveRoom class (via `state`); otherwise a generic record. */
export type InferRoomState<T> = T extends { $events: object; state: infer S } ? S : Record<string, unknown>

/** Proxy interface for $room - callable as function or object */
export type RoomProxy<TState = Record<string, unknown>, TEvents extends object = AnyEventMap> = {
  /** Get a typed room handle. Pass the Room class or events interface as generic:
   * `$room<CounterRoom>('counter:global').on('counter:updated', data => ...)` */
  <T = TEvents>(roomId: string): RoomHandle<InferRoomState<T>, InferRoomEvents<T>, InferRoomPresence<T>>
  readonly id: string | null
  readonly joined: boolean
  readonly state: TState
  join: (initialState?: TState) => Promise<void>
  leave: () => Promise<void>
  emit: <K extends keyof TEvents>(event: K, data: TEvents[K]) => void
  on: <K extends keyof TEvents>(event: K, handler: EventHandler<TEvents[K]>) => Unsubscribe
  onSystem: (event: string, handler: EventHandler) => Unsubscribe
  setState: (updates: Partial<TState>) => void
  /**
   * Remove all handlers for an event, or all handlers across all events if no event is given.
   * For system events, you may pass either the plain name ('state:change') or the prefixed name ('$state:change').
   */
  removeAllListeners: (event?: keyof TEvents | string) => void
} & RoomStateFields<TState>

export interface RoomManagerOptions {
  componentId: string | null
  defaultRoom?: string | undefined
  /** Fire-and-forget (pode devolver Promise; a rejeição é descartada aqui). */
  sendMessage: (msg: LiveOutgoingMessage) => void | Promise<void>
  sendMessageAndWait: (msg: LiveOutgoingMessage, timeout?: number) => Promise<WebSocketResponse>
  /**
   * Sends a write the server answers through `onMessage`, with the same `requestId`: a `ROOM_STATE` with
   * what it applied, or an `ERROR`. Return `false`, sending nothing, when the server does not answer
   * writes (0.13.0 and older). Without this option, a write is never confirmed nor undone.
   */
  sendWrite?: ((msg: OutgoingMessageOf<'ROOM_STATE_SET'> & { requestId: string }) => boolean) | undefined
  onMessage: (handler: (msg: RoomServerMessage) => void) => Unsubscribe
  /** Optional: register for binary room frames (0x02 ROOM_EVENT, 0x03 ROOM_STATE) */
  onBinaryMessage?: ((handler: (frame: Uint8Array) => void) => Unsubscribe) | undefined
  /** Sees every event that reaches this component, from any room, with or without a handler. */
  onEvent?: ((roomId: string, event: string, data: unknown) => void) | undefined
  /** The people of a room whose `presence` was read changed: time to render again. */
  onPresence?: ((roomId: string) => void) | undefined
  /** `presence` is being read, for frameworks that track what a render uses. */
  onPresenceRead?: ((roomId: string) => void) | undefined
  /** `state` or `joined` of a room where one of them was read changed: time to render again. */
  onState?: ((roomId: string) => void) | undefined
  /** `state` or `joined` is being read, for frameworks that track what a render uses. */
  onStateRead?: ((roomId: string) => void) | undefined
}

/** People of a room, by the key the server gives them. */
interface People {
  byKey: Record<string, unknown>
  me: unknown
  /** Built on the first read after a change. */
  list?: readonly RoomPerson[]
}

/** Escrita daqui que o servidor ainda não confirmou nem recusou. */
interface RoomWrite {
  id: string
  changes: Record<string, unknown>
}

const NOBODY: readonly RoomPerson[] = Object.freeze([])

/** Client-side room manager. Framework-agnostic. */
export class RoomManager<TState = Record<string, unknown>, TEvents extends object = AnyEventMap> {
  private componentId: string | null
  private defaultRoom: string | null
  // Room lifecycle state (driven by the server). Can be cleared/recreated
  // without affecting consumer-registered handlers.
  private rooms = new Map<
    string,
    {
      joined: boolean
      /** O que a tela mostra: `base` com as `writes` por cima, na ordem. */
      state: TState
      /** O que o servidor tem, até a última mensagem dele. */
      base: TState
      writes: RoomWrite[]
      /** Um ROOM_JOIN ficou sem resposta: o servidor pode ter aceitado. */
      unsure?: boolean
      /** Com um ROOM_JOIN em andamento: o que chegou desde o pedido. */
      arrived?: { changes: Record<string, unknown>[]; left: boolean } | undefined
    }
  >()
  // Salas que o consumidor abriu com join() (e não fechou): um componente novo,
  // depois de queda ou restart do servidor, precisa entrar nelas de novo.
  private wantedRooms = new Map<string, { initialState?: TState | undefined }>()
  // Último join/leave em andamento por sala: o seguinte espera por ele.
  private pendingOps = new Map<string, Promise<void>>()
  private warnedRooms = new Set<string>()
  // Event handlers — decoupled from `this.rooms` so they survive unmount/remount
  // cycles, leave/rejoin, and transport reconnection. Only cleared explicitly
  // via the returned Unsubscribe, removeAllListeners(), or disposeRoom().
  private roomHandlers = new Map<string, Map<string, Set<EventHandler>>>()
  private people = new Map<string, People>()
  private presenceHandlers = new Map<string, Set<(people: readonly RoomPerson[]) => void>>()
  private presenceRead = new Set<string>()
  private stateRead = new Set<string>()
  private handles = new Map<string, RoomHandle<TState, TEvents>>()
  private sendMessage: (msg: LiveOutgoingMessage) => void | Promise<void>
  private sendMessageAndWait: (msg: LiveOutgoingMessage, timeout?: number) => Promise<WebSocketResponse>
  private sendWrite: RoomManagerOptions['sendWrite']
  private globalUnsubscribe: Unsubscribe | null = null
  private binaryUnsubscribe: Unsubscribe | null = null
  private onBinaryMessage: ((handler: (frame: Uint8Array) => void) => Unsubscribe) | null = null
  private onMessageFactory: ((handler: (msg: RoomServerMessage) => void) => Unsubscribe) | null = null
  private onEvent: ((roomId: string, event: string, data: unknown) => void) | null = null
  private onPresence: ((roomId: string) => void) | undefined
  private onPresenceRead: ((roomId: string) => void) | undefined
  private onState: ((roomId: string) => void) | undefined
  private onStateRead: ((roomId: string) => void) | undefined

  constructor(options: RoomManagerOptions) {
    this.componentId = options.componentId
    this.defaultRoom = options.defaultRoom || null
    this.sendMessage = options.sendMessage
    this.sendMessageAndWait = options.sendMessageAndWait
    this.sendWrite = options.sendWrite
    this.onBinaryMessage = options.onBinaryMessage ?? null
    this.onMessageFactory = options.onMessage
    this.onEvent = options.onEvent ?? null
    this.onPresence = options.onPresence
    this.onPresenceRead = options.onPresenceRead
    this.onState = options.onState
    this.onStateRead = options.onStateRead
    this.globalUnsubscribe = options.onMessage((msg) => this.handleServerMessage(msg))
    if (options.onBinaryMessage) {
      this.binaryUnsubscribe = options.onBinaryMessage((frame) => this.handleBinaryFrame(frame))
    }
  }

  /** Re-subscribe message and binary handlers (needed after destroy/remount in React Strict Mode) */
  resubscribe(): void {
    if (!this.globalUnsubscribe && this.onMessageFactory) {
      this.globalUnsubscribe = this.onMessageFactory((msg) => this.handleServerMessage(msg))
    }
    if (!this.binaryUnsubscribe && this.onBinaryMessage) {
      this.binaryUnsubscribe = this.onBinaryMessage((frame) => this.handleBinaryFrame(frame))
    }
  }

  private handleServerMessage(msg: RoomServerMessage): void {
    if (msg.componentId !== this.componentId) return

    switch (msg.type) {
      case 'ROOM_EVENT':
      case 'ROOM_SYSTEM':
        // Dispatch directly — handlers live in this.roomHandlers (persistent)
        // and do not require an entry in this.rooms. This survives the window
        // between destroy() and the consumer calling $room(id) again.
        this.dispatchToHandlers(msg.roomId, msg.event, msg.data)
        break

      case 'ROOM_STATE': {
        // Server sends data: { state: actualChanges } — extract the actual changes
        // Com `requestId`, é a resposta a uma escrita: daqui, ou de outro uso do mesmo singleton na página.
        const confirmed = this.takeWrite(msg.requestId) !== undefined
        this.applyStateChanges(msg.roomId, extractStateChanges(msg.data), confirmed)
        break
      }

      case 'ERROR': {
        const roomId = this.takeWrite(msg.requestId)
        if (roomId !== undefined) this.changeBase(roomId, this.getOrCreateRoom(roomId).base)
        break
      }

      case 'ROOM_JOINED': {
        const room = this.getOrCreateRoom(msg.roomId)
        room.joined = true
        // Estado vindo do servidor; a forma é a declarada pelo consumidor (TState).
        if (isRecord(msg.data) && isRecord(msg.data.state)) {
          const { $presence, $me, ...state } = msg.data.state
          this.setBase(room, state as TState)
          if (isRecord($presence)) this.setPeople(msg.roomId, { byKey: $presence, me: $me })
        }
        this.stateChanged(msg.roomId)
        break
      }

      case 'ROOM_LEFT': {
        const room = this.rooms.get(msg.roomId)
        if (room) {
          room.joined = false
          room.unsure = false
          if (room.arrived) room.arrived.left = true
        }
        this.wantedRooms.delete(msg.roomId)
        this.forgetPeople(msg.roomId)
        this.stateChanged(msg.roomId)
        break
      }
    }
  }

  /** Tira da lista a escrita que o servidor respondeu e devolve a sala dela. */
  private takeWrite(id: string | undefined): string | undefined {
    if (id === undefined) return undefined
    for (const [roomId, { writes }] of this.rooms) {
      const index = writes.findIndex((write) => write.id === id)
      if (index === -1) continue
      writes.splice(index, 1)
      return roomId
    }
    return undefined
  }

  private setBase(room: { base: TState; state: TState; writes: RoomWrite[] }, base: TState): void {
    room.base = base
    room.state = room.writes.reduce((state, { changes }) => applyWrite(state, changes), base)
  }

  /** `setBase`, avisando do que mudou na tela: uma mudança escondida por uma escrita daqui não mudou nada. */
  private changeBase(roomId: string, base: TState): void {
    const room = this.getOrCreateRoom(roomId)
    const before = room.state
    this.setBase(room, base)
    const changes = difference(before, room.state)
    if (!changes) {
      room.state = before
      return
    }
    this.stateChanged(roomId)
    this.dispatchToHandlers(roomId, '$state:change', changes)
  }

  /** `confirmed`: é a resposta a uma escrita que já está na tela. */
  private applyStateChanges(roomId: string, received: Record<string, unknown>, confirmed = false): void {
    const { $presence, ...changes } = received
    if (isRecord($presence)) {
      const people = this.people.get(roomId)
      const { byKey } = applyDelta({ byKey: people?.byKey ?? {} }, { byKey: $presence })
      this.setPeople(roomId, { byKey, me: people?.me })
      if (Object.keys(changes).length === 0) return
    }
    const room = this.getOrCreateRoom(roomId)
    room.arrived?.changes.push(changes)
    const base = applyDelta(room.base, changes)
    if (confirmed || room.writes.length > 0) {
      this.changeBase(roomId, base)
      return
    }
    this.setBase(room, base)
    this.stateChanged(roomId)
    this.dispatchToHandlers(roomId, '$state:change', changes)
  }

  /** `state` ou `joined` mudou: só interessa à tela que leu um dos dois. */
  private stateChanged(roomId: string): void {
    if (this.stateRead.has(roomId)) this.onState?.(roomId)
  }

  /** A sala, para quem vai mostrar o estado dela. */
  private readRoom(roomId: string) {
    this.stateRead.add(roomId)
    this.onStateRead?.(roomId)
    return this.getOrCreateRoom(roomId)
  }

  private setPeople(roomId: string, people: People): void {
    this.people.set(roomId, people)
    this.peopleChanged(roomId)
  }

  private forgetPeople(roomId: string): void {
    if (this.people.delete(roomId)) this.peopleChanged(roomId)
  }

  private peopleChanged(roomId: string): void {
    if (this.presenceRead.has(roomId)) this.onPresence?.(roomId)
    for (const handler of this.presenceHandlers.get(roomId) ?? []) {
      try {
        handler(this.peopleOf(roomId))
      } catch (error) {
        console.error(`[Room:${roomId}] presence handler error:`, error)
      }
    }
  }

  private peopleOf(roomId: string): readonly RoomPerson[] {
    const people = this.people.get(roomId)
    if (!people) return NOBODY
    people.list ??= Object.entries(people.byKey).map(
      ([key, person]) => ({ ...(isRecord(person) ? person : {}), me: key === people.me }) as RoomPerson,
    )
    return people.list
  }

  /** Handle binary room frames (0x02 ROOM_EVENT, 0x03 ROOM_STATE) */
  /** `true` quando o frame é deste componente (mesmo que ilegível). */
  private handleBinaryFrame(frame: Uint8Array): boolean {
    const parsed = parseRoomFrame(frame)
    if (!parsed) {
      return false
    }
    if (parsed.componentId !== this.componentId) {
      return false
    }

    // Decode defensively: a corrupt/truncated/deeply-nested frame must not crash
    // the client. Fail loud in the console, drop the frame gracefully.
    let data: unknown
    try {
      data = decodeRoomPayload(parsed.payload)
    } catch (err) {
      console.warn(
        `[Room:${parsed.roomId}] dropped a binary frame that is neither msgpack nor JSON (custom codec or corrupt frame):`,
        err,
      )
      return true
    }

    if (parsed.frameType === BINARY_ROOM_EVENT) {
      // Dispatch directly — handlers live in this.roomHandlers (persistent)
      // and do not require an entry in this.rooms. This survives the window
      // between destroy() and the consumer calling $room(id) again.
      this.dispatchToHandlers(parsed.roomId, parsed.event, data)
    } else if (parsed.frameType === BINARY_ROOM_STATE) {
      // State update: data is { state: changes } or just changes
      this.applyStateChanges(parsed.roomId, extractStateChanges(data))
    }
    return true
  }

  /** Dispatch to handlers registered in this.roomHandlers (decoupled from this.rooms). */
  private dispatchToHandlers(roomId: string, event: string, data: unknown): void {
    this.onEvent?.(roomId, event, data)
    const handlers = this.roomHandlers.get(roomId)?.get(event)
    if (!handlers) return
    for (const handler of handlers) {
      try {
        handler(data)
      } catch (error) {
        console.error(`[Room:${roomId}] Handler error for '${event}':`, error)
      }
    }
  }

  private getOrCreateRoom(roomId: string) {
    if (!this.rooms.has(roomId)) {
      this.rooms.set(roomId, {
        joined: false,
        state: {} as TState,
        base: {} as TState,
        writes: [],
      })
    }
    return this.rooms.get(roomId)!
  }

  private getOrCreateHandlers(roomId: string): Map<string, Set<EventHandler>> {
    let map = this.roomHandlers.get(roomId)
    if (!map) {
      map = new Map()
      this.roomHandlers.set(roomId, map)
    }
    return map
  }

  /** Um join e um leave seguidos valem na ordem em que foram chamados. */
  private inOrder(roomId: string, run: () => Promise<void>): Promise<void> {
    const previous = this.pendingOps.get(roomId)
    const result = previous ? previous.then(run) : run()
    const done = result.catch(() => {})
    this.pendingOps.set(roomId, done)
    void done.then(() => {
      if (this.pendingOps.get(roomId) === done) this.pendingOps.delete(roomId)
    })
    return result
  }

  private async requestJoin(roomId: string, initialState?: TState): Promise<void> {
    const componentId = this.componentId
    if (!componentId) throw new Error('Component not mounted')
    const room = this.getOrCreateRoom(roomId)
    if (room.joined) return

    if (initialState) {
      this.setBase(room, initialState)
      this.stateChanged(roomId)
    }

    // Em SSE e HTTP vários quadros chegam de uma vez: os que vêm depois da resposta são tratados
    // antes de o código abaixo continuar, e o estado dela apagaria as mudanças deles.
    const arrived: { changes: Record<string, unknown>[]; left: boolean } = { changes: [], left: false }
    room.arrived = arrived
    let response: WebSocketResponse
    try {
      // initialState vai em payload.initialState (antes ia em `data` e era ignorado).
      response = await this.sendMessageAndWait(clientMessages.roomJoin(componentId, roomId, initialState), 5000)
    } catch (error) {
      if (this.componentId === componentId) this.getOrCreateRoom(roomId).unsure = true
      throw error
    } finally {
      if (room.arrived === arrived) room.arrived = undefined
    }
    // A conexão caiu no meio: a resposta é do componente antigo.
    if (this.componentId !== componentId) return

    // O servidor responde ROOM_JOINED com payload { roomId, state } (sem `success`).
    const joinResult = readRoomJoinResponse(response)
    if (!joinResult.joined || arrived.left) return
    // Re-resolve: the room could have been recreated while we awaited.
    const current = this.getOrCreateRoom(roomId)
    current.joined = true
    current.unsure = false
    // Estado vindo do servidor; a forma é a declarada pelo consumidor (TState).
    if (joinResult.state) {
      // Repetir uma mudança que o estado já traz não o altera.
      let state = joinResult.state
      for (const changes of arrived.changes) state = applyDelta(state, changes)
      this.setBase(current, state as TState)
    }
    this.stateChanged(roomId)
  }

  private async requestLeave(roomId: string): Promise<void> {
    const componentId = this.componentId
    const room = this.getOrCreateRoom(roomId)
    if (!componentId || (!room.joined && !room.unsure)) return

    await this.sendMessageAndWait(clientMessages.roomLeave(componentId, roomId), 5000)
    if (this.componentId !== componentId) return
    const current = this.getOrCreateRoom(roomId)
    current.joined = false
    current.unsure = false
    this.forgetPeople(roomId)
    this.stateChanged(roomId)
  }

  /** O servidor recusa eventos de quem não é membro: dizer qual sala e o que falta. */
  private warnIfOutside(roomId: string, operation: string): void {
    if (this.warnedRooms.has(roomId)) return
    let reason: string
    if (!this.componentId) {
      reason = 'was dropped because the component is not mounted yet. Wait for $ready'
    } else if (
      // Na sala padrão o servidor entra sozinho, sem avisar o cliente.
      roomId === this.defaultRoom ||
      this.getOrCreateRoom(roomId).joined ||
      this.pendingOps.has(roomId)
    ) {
      return
    } else {
      reason = 'will be refused by the server because this component is not in the room. Await join() first'
    }
    this.warnedRooms.add(roomId)
    console.warn(`[Room:${roomId}] ${operation} ${reason}.`)
  }

  /** Create handle for a specific room (cached) */
  createHandle(roomId: string): RoomHandle<TState, TEvents> {
    const manager = this
    if (this.handles.has(roomId)) return this.handles.get(roomId)!

    // Always resolve the room lazily at call time — never capture the object.
    // destroy() clears this.rooms, so a captured reference would become orphaned
    // while handleBinaryFrame/handleServerMessage look up a fresh object in the
    // Map (see issue #27).
    const getRoom = () => this.getOrCreateRoom(roomId)
    // Eagerly create the room entry so incoming JSON/binary messages find it
    // in this.rooms even before the first handle method is called.
    getRoom()

    // RoomStateFields are fulfilled at runtime by the Proxy wrapper
    const handle = {
      get id() {
        return roomId
      },
      get joined() {
        return manager.readRoom(roomId).joined
      },
      get state() {
        return manager.readRoom(roomId).state
      },
      get presence(): readonly RoomPerson[] {
        manager.presenceRead.add(roomId)
        manager.onPresenceRead?.(roomId)
        const { state } = getRoom()
        // A room that does not keep presence may have a state field with this name.
        if (!manager.people.has(roomId) && isRecord(state) && 'presence' in state) {
          return state.presence as readonly RoomPerson[]
        }
        return manager.peopleOf(roomId)
      },
      onPresence: (handler: (people: readonly RoomPerson[]) => void): Unsubscribe => {
        const handlers = manager.presenceHandlers.get(roomId) ?? new Set()
        manager.presenceHandlers.set(roomId, handlers)
        handlers.add(handler)
        return () => handlers.delete(handler)
      },

      join: async (initialState?: TState) => {
        if (!this.componentId) throw new Error('Component not mounted')
        const wanted = { initialState }
        this.wantedRooms.set(roomId, wanted)
        try {
          await this.inOrder(roomId, () => this.requestJoin(roomId, initialState))
        } catch (error) {
          if (this.wantedRooms.get(roomId) === wanted) this.wantedRooms.delete(roomId)
          throw error
        }
      },

      leave: async () => {
        this.wantedRooms.delete(roomId)
        // Handlers live in this.roomHandlers and must survive leave/rejoin
        // cycles — the consumer controls their lifetime via the returned
        // Unsubscribe, removeAllListeners(), or disposeRoom().
        await this.inOrder(roomId, () => this.requestLeave(roomId))
      },

      emit: <K extends keyof TEvents>(event: K, data: TEvents[K]) => {
        this.warnIfOutside(roomId, `emit('${String(event)}')`)
        if (!this.componentId) return
        // O servidor lê payload.event / payload.data (antes iam no topo e eram recusados).
        fireAndForget(this.sendMessage(clientMessages.roomEmit(this.componentId, roomId, String(event), data)))
      },

      on: <K extends keyof TEvents>(event: K, handler: EventHandler<TEvents[K]>): Unsubscribe => {
        const eventKey = event as string
        const map = this.getOrCreateHandlers(roomId)
        if (!map.has(eventKey)) map.set(eventKey, new Set())
        map.get(eventKey)!.add(handler)
        return () => {
          this.roomHandlers.get(roomId)?.get(eventKey)?.delete(handler)
        }
      },

      onSystem: (event: string, handler: EventHandler): Unsubscribe => {
        const eventKey = `$${event}`
        const map = this.getOrCreateHandlers(roomId)
        if (!map.has(eventKey)) map.set(eventKey, new Set())
        map.get(eventKey)!.add(handler)
        return () => {
          this.roomHandlers.get(roomId)?.get(eventKey)?.delete(handler)
        }
      },

      setState: (updates: Partial<TState>) => {
        this.warnIfOutside(roomId, 'setState()')
        if (!this.componentId) return
        const room = getRoom()
        // Cópia, com o que atravessa o fio: a escrita é refeita por cima do que chegar até a resposta.
        const changes: Record<string, unknown> = isRecord(updates) ? JSON.parse(JSON.stringify(updates)) : {}
        const write = { id: generateId(), changes }
        room.writes.push(write)
        // O servidor lê payload.state (antes ia em `data` no topo e era recusado).
        const message = clientMessages.roomStateSet(this.componentId, roomId, changes)
        if (!this.sendWrite?.({ ...message, requestId: write.id })) {
          // Sem resposta a esperar, a escrita esconderia para sempre o que os outros mudassem nesses campos.
          this.takeWrite(write.id)
          room.base = applyWrite(room.base, changes)
          fireAndForget(this.sendMessage(message))
        }
        this.setBase(room, room.base)
        this.stateChanged(roomId)
      },

      removeAllListeners: (event?: keyof TEvents | string) => {
        const map = this.roomHandlers.get(roomId)
        if (!map) return
        if (event === undefined) {
          map.clear()
          return
        }
        const key = event as string
        // Try as plain event first, then as a system event (with $ prefix) if
        // the caller passed e.g. 'state:change' instead of '$state:change'.
        map.get(key)?.clear()
        if (!key.startsWith('$')) map.get(`$${key}`)?.clear()
      },
    }

    const proxied = wrapWithStateProxy(
      handle,
      () => this.readRoom(roomId).state,
      // Escrita via proxy (`room.campo = x`): as chaves são campos do estado da sala.
      (updates) => handle.setState(updates as Partial<TState>),
    )
    this.handles.set(roomId, proxied as RoomHandle<TState, TEvents>)
    return proxied as RoomHandle<TState, TEvents>
  }

  /** Create the $room proxy */
  createProxy(): RoomProxy<TState, TEvents> {
    const proxyFn = ((roomId: string): RoomHandle<TState, TEvents> => this.createHandle(roomId)) as RoomProxy<
      TState,
      TEvents
    >

    const defaultHandle = this.defaultRoom ? this.createHandle(this.defaultRoom) : null

    Object.defineProperties(proxyFn, {
      id: { get: () => this.defaultRoom },
      joined: { get: () => defaultHandle?.joined ?? false },
      state: { get: () => defaultHandle?.state ?? ({} as TState) },
      join: {
        value: async (initialState?: TState) => {
          if (!defaultHandle) throw new Error('No default room set')
          return defaultHandle.join(initialState)
        },
      },
      leave: {
        value: async () => {
          if (!defaultHandle) throw new Error('No default room set')
          return defaultHandle.leave()
        },
      },
      emit: {
        value: <K extends keyof TEvents>(event: K, data: TEvents[K]) => {
          if (!defaultHandle) throw new Error('No default room set')
          return defaultHandle.emit(event, data)
        },
      },
      on: {
        value: <K extends keyof TEvents>(event: K, handler: EventHandler<TEvents[K]>): Unsubscribe => {
          if (!defaultHandle) throw new Error('No default room set')
          return defaultHandle.on(event, handler)
        },
      },
      onSystem: {
        value: (event: string, handler: EventHandler): Unsubscribe => {
          if (!defaultHandle) throw new Error('No default room set')
          return defaultHandle.onSystem(event, handler)
        },
      },
      setState: {
        value: (updates: Partial<TState>) => {
          if (!defaultHandle) throw new Error('No default room set')
          return defaultHandle.setState(updates)
        },
      },
      removeAllListeners: {
        value: (event?: keyof TEvents | string) => {
          if (!defaultHandle) throw new Error('No default room set')
          return defaultHandle.removeAllListeners(event)
        },
      },
    })

    // Wrap top-level proxy so $room.players reads from default room state.
    // Resolve the room lazily — capturing it here would go stale after destroy()
    // (see issue #27).
    if (this.defaultRoom && defaultHandle) {
      const defaultRoomId = this.defaultRoom
      return wrapWithStateProxy(
        proxyFn,
        () => this.readRoom(defaultRoomId).state,
        (updates) => defaultHandle.setState(updates as Partial<TState>),
      )
    }

    return proxyFn
  }

  /** List of rooms currently joined */
  getJoinedRooms(): string[] {
    const joined: string[] = []
    for (const [id, room] of this.rooms) {
      if (room.joined) joined.push(id)
    }
    return joined
  }

  /** Troca a sala padrão (a prop `room` mudou). Vale para os próximos `createProxy()`. */
  setDefaultRoom(roomId: string | undefined): void {
    this.defaultRoom = roomId || null
  }

  /** Update componentId (when component mounts) */
  setComponentId(id: string | null): void {
    if (id === this.componentId) return
    this.componentId = id
    // Outro componente no servidor: ele não herda as salas do anterior.
    const left: string[] = []
    for (const [roomId, room] of this.rooms) {
      if (room.joined) left.push(roomId)
      room.joined = false
      room.unsure = false
      // As respostas iam para o anterior. O valor fica na tela até o estado que vem ao entrar de novo.
      room.writes = []
      room.base = room.state
    }
    // Fora das salas não se sabe quem está nelas; quem entrar de novo recebe a lista inteira.
    const stale = [...this.people.keys()]
    this.people.clear()
    if (id === null && stale.length === 0 && left.length === 0) return
    // Fora da pilha atual: o hook do React chama isto durante o render.
    void Promise.resolve().then(() => {
      for (const roomId of stale) this.peopleChanged(roomId)
      for (const roomId of left) this.stateChanged(roomId)
      if (id !== null && this.componentId === id) this.rejoinWantedRooms()
    })
  }

  private rejoinWantedRooms(): void {
    for (const [roomId, { initialState }] of this.wantedRooms) {
      this.inOrder(roomId, async () => {
        if (this.wantedRooms.has(roomId)) await this.requestJoin(roomId, initialState)
      }).catch((error: unknown) => {
        console.warn(`[Room:${roomId}] could not rejoin after reconnecting:`, error)
      })
    }
  }

  /**
   * Transport cleanup for unmount/remount cycles (e.g. React Strict Mode).
   *
   * Unsubscribes from the transport and clears the handle cache, but PRESERVES
   * room state (Fast Refresh runs this cycle with the component still mounted on
   * the server; `setComponentId` is what invalidates `joined`) and
   * consumer-registered handlers (this.roomHandlers). This matches
   * the natural React pattern where handlers are registered inside useEffect
   * and cleaned up via the effect's return function — not by the framework.
   *
   * Call `resubscribe()` on remount to re-wire the transport. Call
   * `disposeRoom(roomId)` or `removeAllListeners()` on a handle to explicitly
   * drop handlers when the consumer is truly done with a room.
   *
   * Breaking change in v0.9.0 (issue #28): prior versions wiped handlers here,
   * which silently dropped callbacks across unmount/remount cycles.
   */
  destroy(): void {
    this.globalUnsubscribe?.()
    this.globalUnsubscribe = null
    this.binaryUnsubscribe?.()
    this.binaryUnsubscribe = null
    this.handles.clear()
    // Intentionally NOT clearing this.roomHandlers — see doc above.
  }

  /**
   * Explicitly drop all state and handlers for a single room. Use this when
   * the consumer is truly finished with a room (not just unmounting).
   */
  disposeRoom(roomId: string): void {
    this.rooms.delete(roomId)
    this.wantedRooms.delete(roomId)
    this.handles.delete(roomId)
    this.roomHandlers.delete(roomId)
    this.people.delete(roomId)
    this.presenceHandlers.delete(roomId)
    this.presenceRead.delete(roomId)
    this.stateRead.delete(roomId)
  }

  /**
   * Drop everything — transport, rooms, handles, handlers. Terminal; the
   * manager becomes unusable after this.
   */
  disposeAll(): void {
    this.destroy()
    this.rooms.clear()
    this.wantedRooms.clear()
    this.roomHandlers.clear()
    this.people.clear()
    this.presenceHandlers.clear()
    this.presenceRead.clear()
    this.stateRead.clear()
  }
}

/** Frames de estado chegam como `{ state: mudanças }` ou só `mudanças`. */
function extractStateChanges(data: unknown): Record<string, unknown> {
  if (isRecord(data)) return isRecord(data.state) ? data.state : data
  return {}
}

/**
 * O que o servidor faz com uma escrita: cada campo escrito é trocado inteiro, e um `null` dentro de um
 * objeto que já existia tira a chave. Um delta (`applyDelta`) é outra coisa: só diz o que mudou.
 */
function applyWrite<T>(state: T, changes: Record<string, unknown>): T {
  const result: Record<string, unknown> = isRecord(state) ? { ...state } : {}
  for (const [key, value] of Object.entries(changes)) result[key] = writtenOver(result[key], value)
  // As chaves escritas são as do próprio estado.
  return result as T
}

function writtenOver(current: unknown, value: unknown): unknown {
  if (!isRecord(current) || !isRecord(value)) return value
  const result: Record<string, unknown> = {}
  for (const [key, inner] of Object.entries(value)) {
    if (inner !== null) result[key] = writtenOver(current[key], inner)
  }
  return result
}

/** O que mudou na tela, como um delta: `null` no lugar do que saiu. */
function difference(before: unknown, after: unknown): Record<string, unknown> | null {
  const old = isRecord(before) ? before : {}
  const now = isRecord(after) ? after : {}
  const changes: Record<string, unknown> = {}
  for (const key of new Set([...Object.keys(old), ...Object.keys(now)])) {
    const was = old[key]
    const is = now[key]
    if (was === is) continue
    if (isRecord(was) && isRecord(is)) {
      const inner = difference(was, is)
      if (inner) changes[key] = inner
    } else if (JSON.stringify(was) !== JSON.stringify(is)) changes[key] = is ?? null
  }
  return Object.keys(changes).length > 0 ? changes : null
}

/** Envio sem espera: falha de rede aqui não deve virar unhandled rejection. */
function fireAndForget(result: void | Promise<void>): void {
  if (result instanceof Promise) result.catch(() => {})
}

export type { EventHandler, Unsubscribe }
