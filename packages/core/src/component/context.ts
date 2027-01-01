// @fluxstack/live - Dependency Injection via Module-Level Setter
//
// The public API of LiveComponent does NOT change.
// Internally, singletons (roomEvents, roomManager, etc.) are injected once at boot
// via setLiveComponentContext(), called by LiveServer.start().

import type { RoomEventBus } from '../rooms/RoomEventBus'
import type { AnyLiveRoom, LiveRoomClass } from '../rooms/LiveRoom'
import type { RoomPresence } from '../rooms/RoomPresence'
import type { GenericWebSocket } from '../transport/types'
import type { LiveAuthSession } from '../auth/types'

// ===== Room Manager Interface =====
// Extracted to avoid circular dependency with LiveRoomManager

/** Opções de sala definidas por quem entra primeiro (salas legadas). */
export interface RoomJoinOptions {
  deepDiff?: boolean | undefined
  deepDiffDepth?: number | undefined
  serverOnlyState?: boolean | undefined
}

/** Contexto repassado ao `onJoin` de uma LiveRoom. */
export interface RoomJoinExtra {
  userId?: string | undefined
  session?: LiveAuthSession | undefined
  /** Payload de `$room(Classe, id).join(payload)` — a sala valida. */
  payload?: unknown
  /** Singleton: é de todos os conectados, e não conta como uma pessoa na presença. */
  shared?: boolean | undefined
}

/** Resultado de `joinRoom`: state atual da sala ou recusa do `onJoin`. */
export type RoomJoinOutcome<TState> = { state: TState; rejected?: false } | { rejected: true; reason: string }

export interface LiveRoomManagerInterface {
  joinRoom<TState = Record<string, unknown>>(
    componentId: string,
    roomId: string,
    ws: GenericWebSocket,
    initialState?: TState,
    options?: RoomJoinOptions,
    joinContext?: RoomJoinExtra,
  ): Promise<RoomJoinOutcome<TState>>
  leaveRoom(componentId: string, roomId: string, leaveReason?: 'leave' | 'disconnect' | 'cleanup'): void | Promise<void>
  cleanupComponent(componentId: string): void | Promise<void>
  replaceConnection?(componentId: string, ws: GenericWebSocket): void
  connectionsOf?(componentId: string): ReadonlyMap<string, GenericWebSocket> | undefined
  emitToRoom(roomId: string, event: string, data: unknown, excludeComponentId?: string): number
  /** Emit to a specific subset of room members. Used by interest-management plugins. */
  emitToRoomMembers?(roomId: string, members: Iterable<string>, event: string, data: unknown): number
  setRoomState(roomId: string, updates: object, excludeComponentId?: string): void
  /** O chamador escolhe TState (salas legadas não carregam tipo em runtime). */
  getRoomState<TState = Record<string, unknown>>(roomId: string): TState
  isInRoom(componentId: string, roomId: string): boolean
  getComponentRooms(componentId: string): string[]
  getMemberCount?(roomId: string): number
  getRoomInstance?(roomId: string): AnyLiveRoom | undefined
  /** Com estado compartilhado entre servidores, o método que também procura o que ele mudou em `meta`. */
  watchRoomMethod?(roomId: string, method: (...args: unknown[]) => unknown): typeof method
  getPresence?(roomId: string): RoomPresence | undefined
  joinedState?(componentId: string, roomId: string): Record<string, unknown>
  refreshPresence?(componentId: string): string[]
  /** O id pertence a uma classe LiveRoom registrada. */
  isTypedRoom?(roomId: string): boolean
  /** Registra a classe, se ainda não estava, e fecha as salas comuns abertas com ids dela. */
  useRoomClass?(roomClass: LiveRoomClass): void
  getStats(): unknown
}

// ===== Logger Interface =====

export interface LiveLoggerInterface {
  log(category: string, componentId: string | null, message: string, ...args: unknown[]): void
  warn(category: string, componentId: string | null, message: string, ...args: unknown[]): void
}

// ===== Context =====

export interface LiveComponentContext {
  roomEvents: RoomEventBus
  roomManager: LiveRoomManagerInterface
  /** Custom ID generator. When set, used instead of default crypto.randomUUID(). */
  generateId?: (() => string) | undefined
}

let _ctx: LiveComponentContext | null = null

let _reserved: { componentClass: Function; id: string } | null = null

/**
 * @internal O componente criado por `create` (síncrono) já nasce com este id, que assim é o mesmo para tudo o
 * que o construtor e os campos da classe fizerem. Não vai em `options`: uma classe pode não as repassar.
 */
export function withReservedId<T>(componentClass: Function, id: string, create: () => T): T {
  const previous = _reserved
  _reserved = { componentClass, id }
  try {
    return create()
  } finally {
    _reserved = previous
  }
}

/** @internal Vale uma vez, e só para a classe pedida: o construtor pode criar outros componentes. */
export function takeReservedId(componentClass: Function): string | null {
  if (_reserved?.componentClass !== componentClass) return null
  const { id } = _reserved
  _reserved = null
  return id
}

/**
 * Set the global Live Component context.
 * Called once by LiveServer.start() before any components are mounted.
 */
export function setLiveComponentContext(ctx: LiveComponentContext): void {
  _ctx = ctx
}

/**
 * Get the global Live Component context.
 * Throws if LiveServer.start() hasn't been called yet.
 */
export function getLiveComponentContext(): LiveComponentContext {
  if (!_ctx) throw new Error('@fluxstack/live: LiveServer.start() must be called before using LiveComponents')
  return _ctx
}

/**
 * Check if context has been initialized (for internal use).
 */
export function hasLiveComponentContext(): boolean {
  return _ctx !== null
}
