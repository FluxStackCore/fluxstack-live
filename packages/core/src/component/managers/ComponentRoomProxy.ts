// @fluxstack/live - Component Room Proxy Manager
//
// Handles $room proxy, $rooms, room event pub/sub, join/leave lifecycle.
// Extracted from LiveComponent for single-responsibility.
//
// The context getter is lazy — getLiveComponentContext() is only called when
// room features are actually used, not at construction time. This preserves
// backward compatibility with tests that construct LiveComponent without a
// running LiveServer.

import type { GenericWebSocket } from '../../transport/types'
import type { LiveComponentContext, RoomJoinExtra, RoomJoinOptions } from '../context'
import type { RoomEmitOptions, ServerRoomHandle, ServerRoomProxy } from '../../protocol/messages'
import type { AnyLiveRoom, InferRoomEvents, InferRoomPresence, LiveRoomClass } from '../../rooms/LiveRoom'
import type { RoomPerson, RoomPresenceHandle } from '../../rooms/RoomPresence'
import { liveLog, liveWarn } from '../../debug/LiveLogger'
import { sendImmediate } from '../../transport/WsSendBatcher'
import { errorMessage } from '../../utils/errors'
import { LiveError } from '../../protocol/errors'
import { logWarn } from '../../debug/log'

export interface RoomProxyContext {
  componentId: string
  ws: GenericWebSocket
  defaultRoom?: string | undefined
  /** Lazy getter — only called when room features are used */
  getCtx: () => LiveComponentContext
  setStateFn: (updates: Record<string, unknown>) => void
  /** Deep diff setting for rooms (from component $options). Default: true */
  deepDiff?: boolean | undefined
  /** Max recursion depth for deep diff. Default: 3 */
  deepDiffDepth?: number | undefined
  /** When true, only server-side code can set room state. Default: false */
  serverOnlyState?: boolean | undefined
  /** Nome do componente, para os avisos. */
  componentName?: string | undefined
  /** Singleton: não é uma pessoa na presença das salas. */
  shared?: boolean | undefined
  /** O componente entrou ou saiu de uma sala. */
  onMembershipFn?: (() => void) | undefined
  /** Hooks do desenvolvedor: uma vez por entrada e uma por saída. */
  onJoinFn?: ((roomId: string) => void) | undefined
  onLeaveFn?: ((roomId: string) => void) | undefined
}

interface RoomListener {
  roomId: string
  event: string
  /** Quantas vezes o componente já tinha saído da sala quando registrou. */
  stay: number
  /** Registrado com a entrada feita ou em andamento. */
  inside: boolean
  off: () => void
}

/** Resultado de `join()` numa sala tipada. */
export type RoomJoinResult = { rejected?: false } | { rejected: true; reason: string }

/**
 * Handle de sala tipada: `this.$room(ChatRoom, 'lobby')`.
 * Métodos customizados da LiveRoom (ex.: `addMessage`) ficam acessíveis via `R`.
 */
export type TypedRoomHandle<R extends AnyLiveRoom> = R & {
  readonly id: string
  /** Assíncrono: aguarde (`await`) para saber se o `onJoin` da sala recusou. */
  join: (payload?: unknown) => Promise<RoomJoinResult>
  leave: () => Promise<void>
  // Issue #15: mantém o par evento/dado tipado + terceiro argumento opcional.
  emit: <K extends keyof InferRoomEvents<R> & string>(
    event: K,
    data: InferRoomEvents<R>[K],
    options?: RoomEmitOptions,
  ) => number
  on: <K extends keyof InferRoomEvents<R> & string>(
    event: K,
    handler: (data: InferRoomEvents<R>[K]) => void,
  ) => () => void
  setState: (updates: Partial<R['state']>) => void
  readonly memberCount: number
  /** Quem está na sala. Só em salas com `static presence`. */
  readonly presence: RoomPresenceHandle<InferRoomPresence<R>>
}

/** Tipo de `this.$room`: handle da sala padrão + chamadas `$room(id)` e `$room(Classe, id)`. */
export type LiveComponentRoomAccessor = ServerRoomProxy & {
  <R extends AnyLiveRoom>(roomClass: LiveRoomClass<R>, instanceId: string): TypedRoomHandle<R>
}

/** Keys that belong to the handle/proxy itself — never fall through to state */
const RESERVED_KEYS = new Set<string | symbol>([
  'id',
  'state',
  'join',
  'leave',
  'emit',
  'on',
  'setState',
  // Function internals (proxy wraps a function)
  'call',
  'apply',
  'bind',
  'prototype',
  'length',
  'name',
  'arguments',
  'caller',
  // Symbol keys
  Symbol.toPrimitive,
  Symbol.toStringTag,
  Symbol.hasInstance,
])

/** Keys reserved on the typed LiveRoom handle — framework API keys */
const TYPED_RESERVED_KEYS = new Set<string | symbol>([
  'id',
  'state',
  'meta',
  'join',
  'leave',
  'emit',
  'on',
  'setState',
  'memberCount',
  // Proxy internals
  'then',
  'toJSON',
  'valueOf',
  'toString',
  Symbol.toPrimitive,
  Symbol.toStringTag,
  Symbol.hasInstance,
])

/** Handles e avisos guardados por componente: um singleton que fala com uma sala por usuário não pode guardar todas. */
const MAX_REMEMBERED_ROOMS = 500

/** Wrap a handle/proxy so unknown property access falls through to state */
function wrapWithStateProxy<T extends object>(
  target: T,
  getState: () => Record<string, unknown> | undefined,
  setState: (updates: Record<string, unknown>) => void,
): T {
  return new Proxy(target, {
    get(obj, prop, receiver) {
      // Reserved keys → delegate to the original object
      if (RESERVED_KEYS.has(prop) || typeof prop === 'symbol') {
        return Reflect.get(obj, prop, receiver)
      }
      // Check if prop exists on the target itself first (defined properties)
      const desc = Object.getOwnPropertyDescriptor(obj, prop)
      if (desc) return Reflect.get(obj, prop, receiver)
      // Prototype methods (e.g. toString)
      if (prop in obj) return Reflect.get(obj, prop, receiver)
      // Fall through → read from room state
      const st = getState()
      return st?.[prop]
    },
    set(_obj, prop, value) {
      if (typeof prop === 'symbol') return false
      // Write to room state via setState
      setState({ [prop]: value })
      return true
    },
  })
}

export class ComponentRoomProxy {
  private roomEventUnsubscribers: (() => void)[] = []
  private roomListeners = new Set<RoomListener>()
  private joinedRooms: Set<string> = new Set()
  private readonly onMembershipFn: (() => void) | undefined
  /** Entradas em andamento por sala. */
  private joining = new Map<string, number>()
  /** Salas de onde saiu ou foi recusado (e o motivo): os ouvintes ficam mudos até entrar. */
  private outside = new Map<string, string>()
  private stays = new Map<string, number>()
  private warnedRooms = new Set<string>()
  /** Salas pedidas pelo cliente em que ele não pode estar. Valem de novo se o servidor puser o componente nelas. */
  private refused = new Set<string>()
  /** Salas pedidas pelo navegador (ROOM_JOIN ou `room` do mount). As outras são decisão de uma action. */
  private asked = new Set<string>()
  /** Salas de onde a troca de usuário o tirou: volta se o próximo usuário puder estar nelas. */
  private expelled = new Set<string>()
  /** `payload.room` do mount: só um nome que o navegador mandou. Não vale para sala com classe. */
  private mountRoom: string | undefined
  private destroyed = false
  /** Salas cujo `onRoomJoin` já rodou e o `onRoomLeave` ainda não. */
  private announced = new Set<string>()
  private readonly onJoinFn: ((roomId: string) => void) | undefined
  private readonly onLeaveFn: ((roomId: string) => void) | undefined
  private roomHandles: Map<string, ServerRoomHandle> = new Map()
  /** Separado de `roomHandles`: `$room('chat:1')` não pode fazer `$room(ChatRoom, '1')` perder os métodos da sala. */
  private typedHandles: Map<string, TypedRoomHandle<AnyLiveRoom>> = new Map()
  private _roomProxy: LiveComponentRoomAccessor | null = null
  private _roomsCache: string[] | null = null
  private _cachedCtx: LiveComponentContext | null = null

  public roomType: string = 'default'
  public room?: string | undefined

  private componentId: string
  private ws: GenericWebSocket
  private getCtx: () => LiveComponentContext
  private setStateFn: (updates: Record<string, unknown>) => void
  private _deepDiff: boolean
  private _deepDiffDepth: number | undefined
  private _serverOnlyState: boolean
  private componentName: string
  private readonly shared: boolean

  constructor(rctx: RoomProxyContext) {
    this.componentId = rctx.componentId
    this.ws = rctx.ws
    this.room = rctx.defaultRoom
    this.getCtx = rctx.getCtx
    this.setStateFn = rctx.setStateFn
    this._deepDiff = rctx.deepDiff ?? true
    this._deepDiffDepth = rctx.deepDiffDepth
    this._serverOnlyState = rctx.serverOnlyState ?? false
    this.componentName = rctx.componentName ?? rctx.componentId
    this.shared = rctx.shared ?? false
    this.onMembershipFn = rctx.onMembershipFn
    this.onJoinFn = rctx.onJoinFn
    this.onLeaveFn = rctx.onLeaveFn

    // Auto-join default room if specified
    const { room } = this
    this.mountRoom = room
    if (room && this.isTyped(room)) {
      // `room` vem do cliente (payload.room do mount): entrar por aqui pularia a
      // regra de que salas com classe só aceitam entrada decidida pelo servidor.
      this.warn(
        `did not auto-join '${room}': it is a LiveRoom. Join it from the server: this.$room(RoomClass, id).join()`,
      )
    } else if (room) {
      this.asked.add(room)
      void this.enterAsked(room, false)
    }
  }

  /** Entrada que nenhuma action espera: a recusa vai para o log. */
  private async enterAsked(roomId: string, notify: boolean): Promise<void> {
    try {
      const result = await this.enter(roomId, undefined, this.untypedOptions(), undefined, notify)
      if (result.rejected) this.warn(`could not join default room '${roomId}': ${result.reason}`)
    } catch (err) {
      this.warn(`could not join default room ${JSON.stringify(roomId)}: ${errorMessage(err)}`)
    }
  }

  /** `false` se o componente só tem o nome da sala (`payload.room`), sem o direito de estar nela. */
  canUse(roomId: string): boolean {
    const isNameOnly = this.refused.has(roomId) || (roomId === this.mountRoom && this.isTyped(roomId))
    return !isNameOnly || this.ctx.roomManager.isInRoom(this.componentId, roomId)
  }

  private isTyped(roomId: string): boolean {
    return this.ctx.roomManager.isTypedRoom?.(roomId) === true
  }

  /** A sala comum em que ele estava fechou (o id passou a ser de uma classe), ou a sala o recusou depois de entrar. */
  evicted(roomId: string, reason = 'it was reopened with a LiveRoom class'): void {
    if (this.destroyed) return
    this.forget(roomId, reason)
    this.announceLeave(roomId)
    this.onMembershipFn?.()
    this.notifyClient('ROOM_LEFT', roomId, {})
  }

  private forget(roomId: string, reason: string): void {
    this.asked.delete(roomId)
    this.expelled.delete(roomId)
    this.joinedRooms.delete(roomId)
    this._roomsCache = null
    this.outside.set(roomId, reason)
    this.stays.set(roomId, (this.stays.get(roomId) ?? 0) + 1)
  }

  /** O cliente perdeu o direito de estar na sala que pediu (logout, troca de usuário). */
  async refuse(roomId: string): Promise<void> {
    const wasInside = this.isInsideOrJoining(roomId) || this.expelled.has(roomId)
    this.refused.add(roomId)
    const leaving = this.exit(roomId)
    // Só a sala padrão volta sozinha: a de ROOM_JOIN, quem pede de novo é o navegador.
    if (wasInside && roomId === this.room) this.expelled.add(roomId)
    await leaving
  }

  /** `authorizeRoom` aceitou o usuário atual: desfaz o `refuse` de um anterior. */
  async readmit(roomId: string): Promise<void> {
    this.refused.delete(roomId)
    if (!this.expelled.delete(roomId)) return
    this.asked.add(roomId)
    await this.enterAsked(roomId, true)
  }

  /** O navegador pediu esta sala para este componente? */
  wasAsked(roomId: string): boolean {
    return this.asked.has(roomId)
  }

  /** O navegador entrou na sala, já autorizado, ou saiu dela. */
  changedByClient(roomId: string, joined: boolean): void {
    this.expelled.delete(roomId)
    if (joined) {
      this.refused.delete(roomId)
      this.asked.add(roomId)
      this.announceJoin(roomId)
    } else {
      this.asked.delete(roomId)
      this.announceLeave(roomId)
    }
  }

  /** Lazy context resolution — cached after first access */
  private get ctx(): LiveComponentContext {
    if (!this._cachedCtx) {
      this._cachedCtx = this.getCtx()
    }
    return this._cachedCtx
  }

  /** Componentes também são criados sem LiveServer (testes): aí não há sala de onde sair. */
  private contextIfAny(): LiveComponentContext | null {
    try {
      return this.ctx
    } catch {
      return null
    }
  }

  private untypedOptions(): RoomJoinOptions {
    return {
      deepDiff: this._deepDiff,
      deepDiffDepth: this._deepDiffDepth,
      serverOnlyState: this._serverOnlyState,
    }
  }

  private warn(message: string): void {
    logWarn(`[LiveRoom] ${this.componentName}: ${message}`)
  }

  /** `$rooms` segue o gerenciador, que é quem decide se a entrada valeu. */
  private syncMembership(roomId: string): boolean {
    const inside = this.ctx.roomManager.isInRoom(this.componentId, roomId)
    if (inside) {
      this.joinedRooms.add(roomId)
      this.outside.delete(roomId)
    } else {
      this.joinedRooms.delete(roomId)
    }
    this._roomsCache = null
    return inside
  }

  private notifyClient(
    type: 'ROOM_JOINED' | 'ROOM_LEFT',
    roomId: string,
    data: Record<string, unknown>,
    only?: GenericWebSocket,
  ): void {
    const event = type === 'ROOM_JOINED' ? '$room:joined' : '$room:left'
    const text = JSON.stringify({ type, componentId: this.componentId, roomId, event, data, timestamp: Date.now() })
    const shared = this.contextIfAny()?.roomManager.connectionsOf?.(this.componentId)
    for (const ws of only ? [only] : shared?.size ? shared.values() : [this.ws]) sendImmediate(ws, text)
  }

  /** Para quem chega a um singleton que já está em salas. */
  showRoomsTo(ws: GenericWebSocket): void {
    const roomManager = this.contextIfAny()?.roomManager
    for (const roomId of this.joinedRooms) {
      if (!roomManager?.isInRoom(this.componentId, roomId)) continue
      const state = roomManager.joinedState?.(this.componentId, roomId)
      this.notifyClient('ROOM_JOINED', roomId, { state }, ws)
    }
  }

  private async enter(
    roomId: string,
    initialState: Record<string, unknown> | undefined,
    options: RoomJoinOptions | undefined,
    extra: RoomJoinExtra | undefined,
    notify = true,
  ): Promise<RoomJoinResult> {
    // Uma action pode seguir rodando depois do unmount: entrar agora deixaria um membro fantasma.
    if (this.destroyed) return { rejected: true, reason: 'Component was destroyed' }
    const { roomManager } = this.ctx
    if (this.joinedRooms.has(roomId) && roomManager.isInRoom(this.componentId, roomId)) return {}

    this.outside.delete(roomId)
    this.joining.set(roomId, (this.joining.get(roomId) ?? 0) + 1)
    try {
      const joining = roomManager.joinRoom(this.componentId, roomId, this.ws, initialState, options, extra)
      // Sem hooks assíncronos a entrada já valeu aqui, antes do await.
      this.syncMembership(roomId)
      const result = await joining
      if (this.destroyed) return result.rejected ? result : {}

      const inside = this.syncMembership(roomId)
      if (result.rejected) {
        if (!inside) this.outside.set(roomId, `join was refused: ${result.reason}`)
        return result
      }
      if (inside) this.onMembershipFn?.()
      if (notify && inside) this.notifyClient('ROOM_JOINED', roomId, { state: result.state })
      if (inside) this.announceJoin(roomId)
      return {}
    } finally {
      const pending = (this.joining.get(roomId) ?? 1) - 1
      if (pending > 0) this.joining.set(roomId, pending)
      else this.joining.delete(roomId)
    }
  }

  private async exit(roomId: string): Promise<void> {
    if (this.destroyed) return
    this.asked.delete(roomId)
    this.expelled.delete(roomId)
    const { roomManager } = this.ctx
    if (!this.isInsideOrJoining(roomId) && !roomManager.isInRoom(this.componentId, roomId)) return
    this.onMembershipFn?.()
    this.forget(roomId, 'it left the room')

    await roomManager.leaveRoom(this.componentId, roomId, 'leave')
    if (!this.destroyed) this.announceLeave(roomId)
    this.onMembershipFn?.()
    // Pode ter entrado de novo enquanto o onLeave rodava.
    if (this.destroyed || this.syncMembership(roomId)) return
    if (!this.joining.has(roomId)) this.outside.set(roomId, 'it left the room')
    this.notifyClient('ROOM_LEFT', roomId, {})
  }

  /** O usuário da conexão mudou: o navegador fica sabendo quem ele é agora em cada sala com presença. */
  identityChanged(): void {
    const roomManager = this.contextIfAny()?.roomManager
    for (const roomId of roomManager?.refreshPresence?.(this.componentId) ?? []) {
      this.notifyClient('ROOM_JOINED', roomId, { state: roomManager?.joinedState?.(this.componentId, roomId) })
    }
  }

  private presenceOf(roomId: string): RoomPresenceHandle {
    const self = this
    return {
      set(info) {
        self.warnIfOutside(roomId, 'presence.set()')
        self.ctx.roomManager.getPresence?.(roomId)?.set(self.componentId, info)
      },
      get list(): RoomPerson[] {
        return self.ctx.roomManager.getPresence?.(roomId)?.list(self.componentId) ?? []
      },
    }
  }

  private announceJoin(roomId: string): void {
    if (this.destroyed || this.announced.has(roomId)) return
    this.announced.add(roomId)
    this.onJoinFn?.(roomId)
  }

  private announceLeave(roomId: string): void {
    if (this.announced.delete(roomId)) this.onLeaveFn?.(roomId)
  }

  /** O componente vai ser destruído, ou a conexão dele caiu. */
  announceLeaveAll(): void {
    for (const roomId of [...this.announced]) this.announceLeave(roomId)
  }

  private isInsideOrJoining(roomId: string): boolean {
    return this.joinedRooms.has(roomId) || this.joining.has(roomId)
  }

  private listen(roomId: string, event: string, handler: (data: unknown) => void): () => void {
    const stay = this.stays.get(roomId) ?? 0
    const inside = this.isInsideOrJoining(roomId)
    // Quem entra, escuta, sai, volta e escuta de novo troca o ouvinte da estadia
    // anterior, em vez de receber cada evento duas vezes.
    if (inside) {
      for (const old of this.roomListeners) {
        if (old.roomId === roomId && old.event === event && old.inside && old.stay < stay) old.off()
      }
    }
    const unsubscribe = this.ctx.roomEvents.on('room', roomId, event, this.componentId, (data: unknown) => {
      if (!this.outside.has(roomId)) handler(data)
    })
    const listener: RoomListener = {
      roomId,
      event,
      stay,
      inside,
      off: () => {
        unsubscribe()
        this.roomListeners.delete(listener)
      },
    }
    this.roomListeners.add(listener)
    return listener.off
  }

  /** Emitir ou gravar numa sala em que não se está funciona, mas quase sempre é um join esquecido. */
  private warnIfOutside(roomId: string, operation: string): void {
    if (typeof process !== 'undefined' && process.env?.NODE_ENV === 'production') return
    if (this.warnedRooms.has(roomId) || this.ctx.roomManager.isInRoom(this.componentId, roomId)) return
    if (this.warnedRooms.size >= MAX_REMEMBERED_ROOMS) return
    this.warnedRooms.add(roomId)
    const reason = this.joining.has(roomId)
      ? 'its join has not finished yet'
      : (this.outside.get(roomId) ?? 'it never joined')
    this.warn(`${operation} on room '${roomId}' without being a member (${reason}). Await $room(...).join() first.`)
  }

  private emitTo(roomId: string, event: string, data: unknown, options?: RoomEmitOptions): number {
    this.warnIfOutside(roomId, `emit('${event}')`)
    // Issue #15: by default exclude the caller so `room.emit` means
    // "broadcast to everyone else", matching the historical behaviour.
    // Callers that want their own `room.on` handler to fire too
    // (e.g. a state-rebuild trigger) can opt in via { includeSelf: true }.
    const excludeId = options?.includeSelf ? undefined : this.componentId
    return this.ctx.roomManager.emitToRoom(roomId, event, data, excludeId)
  }

  private setStateOf(roomId: string, updates: object): void {
    this.warnIfOutside(roomId, 'setState()')
    this.ctx.roomManager.setRoomState(roomId, updates)
  }

  get $room(): LiveComponentRoomAccessor {
    if (this._roomProxy) return this._roomProxy

    const self = this

    const createHandle = (roomId: string): ServerRoomHandle => {
      if (this.roomHandles.has(roomId)) {
        return this.roomHandles.get(roomId)!
      }

      const handle: ServerRoomHandle = {
        get id() {
          return roomId
        },
        get state() {
          return self.ctx.roomManager.getRoomState(roomId)
        },

        join: async (initialState?: Record<string, unknown>) => {
          const result = await self.enter(roomId, initialState, self.untypedOptions(), undefined)
          // Este handle não devolve o resultado (o tipado sim): a recusa não pode passar em branco.
          if (result.rejected) self.warn(`could not join room '${roomId}': ${result.reason}`)
        },

        leave: () => self.exit(roomId),

        emit: (event: string, data: unknown, options?: RoomEmitOptions): number =>
          self.emitTo(roomId, event, data, options),

        on: (event: string, handler: (data: unknown) => void): (() => void) => self.listen(roomId, event, handler),

        setState: (updates: Partial<Record<string, unknown>>) => self.setStateOf(roomId, updates),
      }

      const proxied = wrapWithStateProxy(
        handle,
        () => self.ctx.roomManager.getRoomState(roomId),
        (updates) => self.setStateOf(roomId, updates),
      )
      this.rememberHandle(this.roomHandles, roomId, proxied)
      return proxied
    }

    // Overloaded: $room('roomId') → untyped handle, $room(ChatRoom, 'lobby') → typed handle
    // Os membros de ServerRoomProxy (id/state/join/...) são definidos logo abaixo
    // via defineProperties — por isso o cast da função crua.
    const proxyFn = ((roomIdOrClass: string | LiveRoomClass, instanceId?: string) => {
      if (typeof roomIdOrClass === 'function') {
        if (instanceId !== undefined) return self.$typedRoom(roomIdOrClass, instanceId)
        // Classe sem instanceId: comportamento antigo (usa a classe como id)
        return createHandle(String(roomIdOrClass))
      }
      return createHandle(roomIdOrClass)
    }) as LiveComponentRoomAccessor

    const { room } = this
    const defaultRoom = room !== undefined && this.isTyped(room) ? undefined : room
    const handle = defaultRoom ? createHandle(defaultRoom) : null
    // A cada uso, e não aqui: o acesso muda com o usuário, e `$room` fica guardado.
    const isDenied = () => defaultRoom !== undefined && !self.canUse(defaultRoom)
    const defaultHandle = (leaving = false) => {
      if (room !== undefined && self.isTyped(room)) {
        throw new Error(
          `Room '${room}' is a LiveRoom and cannot be the default room. Use this.$room(RoomClass, id).join()`,
        )
      }
      if (!handle) throw new Error('No default room set')
      if (isDenied() && !leaving) throw new LiveError('ROOM_DENIED', `The current user has no access to room '${room}'`)
      return handle
    }
    const defaultState = () => (isDenied() ? {} : (handle?.state ?? {}))

    Object.defineProperties(proxyFn, {
      id: { get: () => self.room },
      state: { get: defaultState },
      join: {
        value: (initialState?: Record<string, unknown>) => defaultHandle().join(initialState),
      },
      leave: {
        value: () => defaultHandle(true).leave(),
      },
      emit: {
        value: (event: string, data: unknown, options?: RoomEmitOptions) => defaultHandle().emit(event, data, options),
      },
      on: {
        value: (event: string, handler: (data: unknown) => void) => defaultHandle().on(event, handler),
      },
      setState: {
        value: (updates: Record<string, unknown>) => defaultHandle().setState(updates),
      },
    })

    // Wrap the top-level proxy so $room.players reads from default room state
    const wrapped = defaultRoom
      ? wrapWithStateProxy(proxyFn, defaultState, (updates) => defaultHandle().setState(updates))
      : proxyFn

    this._roomProxy = wrapped
    return wrapped
  }

  /**
   * Get a typed room handle backed by a LiveRoom class.
   *
   * Usage: `this.$room(ChatRoom, 'lobby')` → typed handle with custom methods
   *
   * The returned handle exposes:
   * - `.id`, `.state`, `.meta`, `.memberCount` — framework properties
   * - `.join(payload?)`, `.leave()`, `.emit()`, `.on()`, `.setState()` — framework API
   * - Any custom method defined on the LiveRoom subclass (e.g. `.addMessage()`, `.ban()`)
   *
   * The compound room ID is `${roomClass.roomName}:${instanceId}`.
   */
  $typedRoom<R extends AnyLiveRoom>(roomClass: LiveRoomClass<R>, instanceId: string): TypedRoomHandle<R> {
    this.useRoomClass(roomClass)
    const roomId = `${roomClass.roomName}:${instanceId}`
    const self = this

    const cached = this.typedHandles.get(roomId)
    if (cached) return cached as unknown as TypedRoomHandle<R>

    const handle = {
      get id() {
        return roomId
      },

      get state(): R['state'] {
        const instance = self.ctx.roomManager.getRoomInstance?.(roomId)
        return instance ? instance.state : self.ctx.roomManager.getRoomState(roomId)
      },

      get meta(): R['meta'] {
        const instance = self.ctx.roomManager.getRoomInstance?.(roomId)
        if (!instance) throw new Error(`Room '${roomId}' not found or not backed by a LiveRoom class`)
        return instance.meta
      },

      get memberCount(): number {
        return self.ctx.roomManager.getMemberCount?.(roomId) ?? 0
      },

      join: (payload?: unknown): Promise<RoomJoinResult> =>
        self.enter(roomId, undefined, undefined, { userId: undefined, payload, shared: self.shared }),

      leave: () => self.exit(roomId),

      emit: (event: string, data: unknown, options?: RoomEmitOptions): number =>
        self.emitTo(roomId, event, data, options),

      on: (event: string, handler: (data: unknown) => void): (() => void) => self.listen(roomId, event, handler),

      setState: (updates: Partial<R['state']>) => self.setStateOf(roomId, updates),
    }

    const presence = this.presenceOf(roomId)

    // Create a Proxy that falls through to the LiveRoom instance for custom methods
    const proxied = new Proxy(handle, {
      get(obj, prop, receiver) {
        // Reserved framework keys → handle
        if (TYPED_RESERVED_KEYS.has(prop) || typeof prop === 'symbol') {
          return Reflect.get(obj, prop, receiver)
        }
        // Check handle own properties first
        if (prop in obj) return Reflect.get(obj, prop, receiver)
        if (prop === 'presence' && roomClass.presence) return presence
        // Fall through to LiveRoom instance (custom methods like addMessage, ban, etc.)
        const instance = self.ctx.roomManager.getRoomInstance?.(roomId)
        if (instance && prop in instance) {
          const val: unknown = Reflect.get(instance, prop)
          // Bind methods to the instance
          if (typeof val !== 'function') return val
          const method = val.bind(instance) as (...args: unknown[]) => unknown
          return self.ctx.roomManager.watchRoomMethod?.(roomId, method) ?? method
        }
        if (prop === 'presence') {
          throw new Error(`${roomClass.name} does not keep presence. Add 'static presence = true' to the class.`)
        }
        // Issue #30: when no instance exists, silently returning `undefined`
        // makes the caller crash later with an opaque "X is not a function"
        // at the call site — usually minified and hard to trace. Throw a
        // descriptive error instead so the failure is discoverable and the
        // fix path is obvious.
        throw new Error(
          `Room '${roomId}' has no live instance — call .join() (and await it) ` +
            `before accessing '${String(prop)}' on $room(${roomClass.roomName}, '${instanceId}'), ` +
            `or ensure at least one client has joined the room.`,
        )
      },
    })

    // O Proxy acima cai para os métodos da instância R em runtime; o TS não
    // enxerga isso, daí o cast para o handle tipado.
    const typed = proxied as TypedRoomHandle<R>
    // Coleção heterogênea: o R de cada sala é apagado no Map.
    this.rememberHandle(this.typedHandles, roomId, typed as unknown as TypedRoomHandle<AnyLiveRoom>)
    return typed
  }

  /** O handle só tem o id da sala: o mais antigo pode sair, e é refeito no próximo `$room(id)`. */
  private rememberHandle<T>(handles: Map<string, T>, roomId: string, handle: T): void {
    if (handles.size >= MAX_REMEMBERED_ROOMS) {
      const [oldest] = handles.keys()
      if (oldest !== undefined) handles.delete(oldest)
    }
    handles.set(roomId, handle)
  }

  /** Sem isto, uma classe fora de `LiveServer({ rooms })` viraria sala comum, sem `onJoin`. */
  private useRoomClass(roomClass: LiveRoomClass): void {
    const { roomManager } = this.ctx
    const isNew = !roomManager.isTypedRoom?.(`${roomClass.roomName}:`)
    roomManager.useRoomClass?.(roomClass)
    if (!isNew) return
    this.warn(
      `'${roomClass.roomName}' was registered on first use. List it in LiveServer({ rooms: [${roomClass.name}] }): ` +
        'until then its rooms are open to any browser, and stay so in the other servers of a cluster.',
    )
  }

  get $rooms(): string[] {
    if (this._roomsCache) return this._roomsCache
    this._roomsCache = Array.from(this.joinedRooms)
    return this._roomsCache
  }

  getJoinedRooms(): Set<string> {
    return this.joinedRooms
  }

  emitRoomEvent(event: string, data: unknown, notifySelf = false): number {
    if (!this.room) {
      liveWarn('rooms', this.componentId, `[${this.componentId}] Cannot emit room event '${event}' - no room set`)
      return 0
    }
    if (!this.canUse(this.room)) {
      this.warn(`refused to emit '${event}' to '${this.room}': the component is not in the room`)
      return 0
    }

    const excludeId = notifySelf ? undefined : this.componentId
    const notified = this.ctx.roomEvents.emit(this.roomType, this.room, event, data, excludeId)

    liveLog('rooms', this.componentId, `[${this.componentId}] Room event '${event}' -> ${notified} components`)

    return notified
  }

  onRoomEvent<T = unknown>(event: string, handler: (data: T) => void): void {
    if (!this.room) {
      liveWarn(
        'rooms',
        this.componentId,
        `[${this.componentId}] Cannot subscribe to room event '${event}' - no room set`,
      )
      return
    }

    const { room } = this
    const unsubscribe = this.ctx.roomEvents.on<T>(this.roomType, room, event, this.componentId, (data) => {
      if (this.canUse(room)) handler(data)
    })

    this.roomEventUnsubscribers.push(unsubscribe)

    liveLog('rooms', this.componentId, `[${this.componentId}] Subscribed to room event '${event}'`)
  }

  emitRoomEventWithState(event: string, data: unknown, stateUpdates: Record<string, unknown>): number {
    this.setStateFn(stateUpdates)
    return this.emitRoomEvent(event, data, false)
  }

  subscribeToRoom(roomId: string): void {
    // Decisão do servidor.
    this.refused.delete(roomId)
    if (this.mountRoom === roomId) this.mountRoom = undefined
    this.room = roomId
  }

  unsubscribeFromRoom(): void {
    this.room = undefined
  }

  useConnection(ws: GenericWebSocket): void {
    this.ws = ws
    this.contextIfAny()?.roomManager.replaceConnection?.(this.componentId, ws)
  }

  destroy(): void {
    for (const unsubscribe of this.roomEventUnsubscribers) {
      unsubscribe()
    }
    this.roomEventUnsubscribers = []
    for (const listener of this.roomListeners) listener.off()
    this.destroyed = true

    // Sai de tudo: das salas do servidor, das entradas em andamento e das que o
    // cliente abriu por ROOM_JOIN, que só o gerenciador conhece.
    const roomManager = this.contextIfAny()?.roomManager
    if (roomManager) {
      const roomIds = new Set([
        ...this.joinedRooms,
        ...this.joining.keys(),
        ...roomManager.getComponentRooms(this.componentId),
      ])
      for (const roomId of roomIds) {
        // leaveRoom is async but destroy() is sync — fire-and-forget during cleanup
        const result = roomManager.leaveRoom(this.componentId, roomId)
        if (result instanceof Promise) result.catch(() => {})
      }
    }
    this.joinedRooms.clear()
    this.roomHandles.clear()
    this.typedHandles.clear()
    this._roomProxy = null
    this._roomsCache = null
  }
}
