// @fluxstack/live - Live Room Manager
//
// Manages rooms for Live Components. Uses RoomEventBus for server-side pub/sub.

import { AsyncLocalStorage } from 'async_hooks'
import type { RoomEventBus } from './RoomEventBus'
import type { GenericWebSocket } from '../transport/types'
import { queuePreSerialized, sendBinaryImmediate } from '../transport/WsSendBatcher'
import { liveLog } from '../debug/LiveLogger'
import { MAX_ROOM_STATE_SIZE, ROOM_NAME_REGEX } from '../protocol/constants'
import type { IRoomPubSubAdapter } from './adapters'
import { assignOwned, computeDeepDiff, isSameValue, toOwned } from '../utils/deepDiff'
import { LiveRoom, type AnyLiveRoom, type LiveRoomClass, type LiveRoomOptions, type RoomLeaveContext } from './LiveRoom'
import type { LiveRoomManagerInterface, RoomJoinExtra, RoomJoinOptions, RoomJoinOutcome } from '../component/context'
import { RoomRegistry } from './RoomRegistry'
import { RoomPresence, type PresencePerson } from './RoomPresence'
import { RoomEventRelay } from './RoomEventRelay'
import { SharedRoom, sharedRoomStore, type SharedRoomHost, type SharedRoomStore } from './SharedRoom'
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
import { generateId } from '../utils/generateId'
import { outsideRequests } from '../utils/outsideRequests'
import { logWarn } from '../debug/log'

/**
 * Cheap JSON byte-size estimate. Walks the value once without allocating
 * the string. Accurate enough to keep the running room.stateSize estimate
 * within ~20% of reality between the 1-in-10 precise recounts.
 *
 * Rooms without a class accept state from the browser, so below depth 8 the
 * real size is used: a fixed guess would let any amount of data through.
 */
function estimateJsonSize(v: unknown, depth = 0): number {
  if (depth > 8) return JSON.stringify(v)?.length ?? 4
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

/** Objeto plano (não null, não array). */
function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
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
  /** Muda a cada abertura: separa o que esta sala salva do que ficou de uma anterior com o mesmo id. */
  life: string
  /** State público da sala (em salas tipadas, é o mesmo objeto de `instance.state`). */
  state: Record<string, unknown>
  members: Map<string, RoomMember>
  createdAt: number
  lastActivity: number
  /** Estimated serialized state size in bytes (for size limit checks) */
  stateSize?: number | undefined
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
  /** `onCreate` em andamento: ninguém passa pelo `onJoin` antes dele. */
  ready?: Promise<void> | undefined
  /** `onDestroy` em andamento: quem chega espera para não entrar numa sala que vai sumir. */
  destroying?: Promise<void> | undefined
  /** Motivo pelo qual a sala não abriu (`onCreate` falhou ou travou). */
  failure?: string | undefined
  /** Entradas em andamento: impedem apagar a sala e, com `holdsSlot`, contam em `maxMembers`. */
  entering: Map<string, PendingEntry>
  /** Quem está na sala, quando a classe tem `static presence`. */
  presence?: RoomPresence
  /** Eventos de e para os outros servidores, com `relayEvents`. */
  relay?: RoomEventRelay
  /** Estado, `meta` e contagem de membros comuns a todos os servidores, com `shareState`. */
  shared?: SharedRoom
  /** Alguém pediu estado só do servidor, com este estado inicial: vale também depois de conhecer a sala dos outros. */
  protectWith?: { state: unknown }
  /** Entraram sem o Redis responder: as regras podem ter mudado em outro servidor. */
  unchecked?: Map<string, RoomJoinExtra | undefined>
  /** Já teve algum membro (senão, some assim que a última entrada é recusada). */
  used?: boolean
  /** O estado atual tem dados gravados pelo cliente. */
  clientState?: boolean
}

interface PendingEntry {
  holdsSlot: boolean
  /** A pessoa saiu enquanto o `onJoin` ainda não tinha terminado. */
  cancelled: boolean
  /** As regras que o `onJoin` leu, sem o Redis, mudaram antes de ele terminar. */
  outdated?: boolean
  member?: RoomMember
}

/** Hook de sala em execução, para reconhecer chamadas que ele faz à própria sala. */
interface HookFrame {
  roomId: string
  componentId: string | undefined
  running: boolean
  parent: HookFrame | undefined
  /** O que este hook grava no estado não vale: a sala já existe, ou continua, em outro servidor. */
  muted: boolean
}

/** Quem a conexão é agora: o login pode ter mudado durante o `onJoin`. */
function personOf({ ws, session, componentId }: RoomMember): PresencePerson {
  const auth = ws?.data?.authContext
  const id = (auth ? auth.session : session)?.id
  if (id !== undefined) return { key: `u:${id}`, id: String(id) }
  const visitor = ws?.data?.visitorId ?? componentId
  return { key: `a:${visitor}`, id: visitor }
}

const connectionOf = ({ ws, componentId }: RoomMember): string => ws?.data?.connectionId ?? componentId

/** Prazo para esperar um hook de sala. Depois dele a sala segue sem o hook, com aviso. */
const HOOK_WAIT_MS = 30_000

/** Ao desligar: prazo de cada passo de `closeSharedRooms`. */
const SHUTDOWN_WAIT_MS = 2000

/** Erro em código de sala: sempre visível, porque para o cliente só chega "recusado". */
function warnRoom(message: string): void {
  logWarn(`[LiveRoom] ${message}`)
}

/** `false` se `work` não terminou no prazo. `work` nunca rejeita. */
function waitForHook(work: Promise<unknown>): Promise<boolean> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(false), HOOK_WAIT_MS)
    void work.then(() => {
      clearTimeout(timer)
      resolve(true)
    })
  })
}

export class LiveRoomManager implements LiveRoomManagerInterface {
  private rooms = new Map<string, Room>()
  private componentRooms = new Map<string, Set<string>>() // componentId -> roomIds
  /** Última entrada/saída em andamento: componentId -> roomId -> fim dela. */
  private pendingOps = new Map<string, Map<string, Promise<void>>>()
  private hookStack = new AsyncLocalStorage<HookFrame>()

  /** Room registry for LiveRoom class lookup. Set by LiveServer. */
  public roomRegistry?: RoomRegistry
  /** Avisa o componente tirado de uma sala: a comum que passou a ter classe, ou a que o recusou depois. Set by LiveServer. */
  /** As conexões que dividem um componente (singleton). `undefined`: o membro é de uma conexão só. */
  public connectionsOf?: (componentId: string) => ReadonlyMap<string, GenericWebSocket> | undefined
  public onEvicted?: (componentId: string, roomId: string, reason?: string) => void

  /**
   * @param roomEvents - Local server-side event bus
   * @param pubsub - Optional cross-instance pub/sub adapter (e.g. Redis).
   *                 When provided, room events/state/membership are propagated
   *                 to other server instances in the background.
   * @param options.relayEvents - Deliver here the events emitted in the same room on other servers.
   * @param options.shareState - Keep the state, `meta` and member count of each room equal on all servers.
   */
  constructor(
    private roomEvents: RoomEventBus,
    private pubsub?: IRoomPubSubAdapter,
    private options: {
      relayEvents?: boolean | undefined
      shareState?: boolean | { serverTimeoutMs?: number | undefined } | undefined
    } = {},
  ) {
    if (!options.shareState || !pubsub) return
    this.sharedStore = sharedRoomStore(pubsub)
    if (!this.sharedStore) {
      logWarn(
        '[live] shareRoomState is off: this roomPubSub adapter has no syncSharedRoom() and subscribeSharedRoom(). ' +
          'Each server keeps its own room state.',
      )
    }
  }
  private sharedStore: SharedRoomStore | undefined
  /** Salas fechadas que ainda avisam os outros servidores. */
  private leaving = new Map<string, Promise<void>>()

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

    // A limpeza da conexão já passou: ninguém tiraria este membro da sala.
    if (ws?.readyState === 3) return { rejected: true, reason: 'Connection is closed' }

    // Síncrono: componentes leem `room.state` logo depois de join() sem await.
    const room = this.openRoom(componentId, roomId, initialState, options)
    return this.inOrder(componentId, roomId, () =>
      this.enterRoom(room, componentId, ws, initialState, options, joinContext),
    )
  }

  /** Sala existente ou uma nova, já com o `onCreate` iniciado. */
  private openRoom(componentId: string, roomId: string, initialState: unknown, options?: RoomJoinOptions): Room {
    const existing = this.rooms.get(roomId)
    if (existing) {
      if (options?.serverOnlyState && !existing.serverOnlyState) this.protectState(existing, initialState)
      return existing
    }

    const now = Date.now()
    let room: Room

    // Check if a LiveRoom class is registered for this room type
    const roomClass = this.roomRegistry?.resolveFromId(roomId)

    if (roomClass) {
      const instance = new roomClass(roomId, this)
      const opts = roomClass.$options ?? {}

      room = {
        id: roomId,
        life: generateId(),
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
        entering: new Map(),
      }
      if (roomClass.presence) room.presence = this.createPresence(roomId, roomClass.presence)
    } else {
      // Legacy untyped room — no binary codec (JSON text mode)
      // Só ROOM_JOIN entra sem `options`; `$room().join()` sempre as passa.
      const fromClient = options === undefined && isPlainRecord(initialState)
      const state = fromClient ? this.filterClientRoomStateKeys(initialState) : initialState
      room = {
        id: roomId,
        life: generateId(),
        // initialState vem de ROOM_JOIN (payload do cliente) ou do servidor
        state: isPlainRecord(state) ? toOwned(undefined, state) : {},
        members: new Map(),
        createdAt: now,
        lastActivity: now,
        deepDiff: options?.deepDiff ?? true,
        deepDiffDepth: options?.deepDiffDepth ?? 3,
        serverOnlyState: options?.serverOnlyState ?? false,
        codec: null,
        entering: new Map(),
        clientState: fromClient,
        ...(options?.serverOnlyState ? { protectWith: { state: initialState } } : {}),
      }
    }

    this.rooms.set(roomId, room)
    if (this.pubsub && this.options.relayEvents) room.relay = this.createRelay(room, this.pubsub)
    if (this.sharedStore) room.shared = this.createShared(room, this.sharedStore)
    liveLog('rooms', componentId, `Room '${roomId}' created`)

    // onCreate runs BEFORE the first onJoin so the first member sees any state
    // the room seeds during creation (#5 H7). A broken onCreate tears the room
    // down and rejects the join instead of leaking an exception out of joinRoom.
    const { instance, shared } = room
    if (shared) {
      room.ready = this.openShared(room, shared).then(() => {
        room.ready = undefined
      })
    } else if (instance) {
      const fail = (err: unknown) => {
        warnRoom(`Room '${roomId}' onCreate threw: ${errorMessage(err)}`)
        room.failure ??= 'Room initialization failed'
        this.dropRoom(room)
      }
      try {
        const created = this.runHook(roomId, undefined, () => instance.onCreate())
        if (created instanceof Promise) {
          room.ready = created.catch(fail).then(() => {
            room.ready = undefined
          })
        }
      } catch (err) {
        fail(err)
      }
    }
    return room
  }

  private createPresence(roomId: string, options: NonNullable<LiveRoomClass['presence']>): RoomPresence {
    return new RoomPresence(
      roomId,
      typeof options === 'object' ? options : {},
      ($presence) =>
        this.broadcastToRoom(roomId, {
          type: 'ROOM_STATE',
          componentId: '',
          roomId,
          event: '$state:update',
          data: { state: { $presence } },
          timestamp: Date.now(),
        }),
      this.pubsub,
    )
  }

  /**
   * O que foi emitido em outro servidor chega aos navegadores e aos `.on()` daqui. `onEvent` não roda de novo: costuma
   * gravar alguma coisa, e já rodou onde o evento foi emitido.
   */
  private createRelay(room: Room, pubsub: IRoomPubSubAdapter): RoomEventRelay {
    const roomId = room.id
    const deliver = (event: string, data: unknown) => {
      const now = Date.now()
      room.lastActivity = now
      this.roomEvents.emit('room', roomId, event, data)
      this.broadcastToRoom(roomId, { type: 'ROOM_EVENT', componentId: '', roomId, event, data, timestamp: now })
    }
    return new RoomEventRelay(
      roomId,
      room.instance !== undefined,
      pubsub,
      // A conexão do adapter pode ter sido aberta no pedido de alguém.
      (event, data) => {
        const run = () => outsideRequests(() => deliver(event, data))
        // O que é dos outros não chega a quem ainda não passou pelas regras atuais.
        if (room.shared) room.shared.afterReading(run, !!room.unchecked?.size)
        else run()
      },
      (problem) => {
        // Com o Redis fora do ar, todas as salas falham juntas: um aviso só.
        if (problem && !this.relayDown) {
          warnRoom(`Room '${roomId}' gets no events from other servers for now: ${problem}. It will keep trying.`)
        }
        this.relayDown = problem !== undefined
      },
    )
  }
  private relayDown = false

  private sharedKey(room: Room): string {
    // Sala com classe e sala comum não se misturam: na comum, qualquer um entra e escreve.
    return `${room.instance ? 'class' : 'plain'}:${room.id}`
  }

  private createShared(room: Room, store: SharedRoomStore): SharedRoom {
    const { instance, id: roomId } = room
    const options = this.options.shareState
    const key = this.sharedKey(room)
    const system = (event: string, componentId: string) =>
      this.broadcastToRoom(roomId, {
        type: 'ROOM_SYSTEM',
        componentId,
        roomId,
        event,
        data: { subscriberId: componentId, count: this.getMemberCount(roomId) },
        timestamp: Date.now(),
      })
    const host: SharedRoomHost = {
      state: () => room.state,
      meta: () => instance?.meta as Record<string, unknown> | undefined,
      counts: () => {
        let slots = room.members.size
        for (const entry of room.entering.values()) if (entry.holdsSlot) slots++
        return { members: room.members.size, slots, max: this.maxMembersOf(room) }
      },
      beforeOthers: () => this.recheckMembers(room),
      changed: (delta) => {
        if (delta) {
          room.lastActivity = Date.now()
          if (room.stateSize !== undefined) room.stateSize += estimateJsonSize(delta)
          outsideRequests(() => this.broadcastState(room, delta))
        }
        if (room.protectWith) this.protectShared(room)
        room.serverOnlyState = room.shared?.serverOnly ?? room.serverOnlyState
      },
      joinedElsewhere: (componentId) => outsideRequests(() => system('$sub:join', componentId)),
      leftElsewhere: (componentId) => outsideRequests(() => system('$sub:leave', componentId)),
      answered: (granted) => {
        if (granted < room.members.size) this.recheckMembers(room)
        else room.unchecked?.clear()
      },
      status: (problem) => {
        if (problem && !this.sharedDown) {
          warnRoom(`Room '${roomId}' does not follow the other servers for now: ${problem}. It will keep trying.`)
        }
        this.sharedDown = problem !== undefined
      },
      localMeta: (field) => {
        const name = `${instance?.constructor.name}.${field}`
        if (this.warnedMeta.has(name)) return
        this.warnedMeta.add(name)
        warnRoom(
          `meta.${field} of ${instance?.constructor.name} stays on each server: only plain objects, lists, strings, ` +
            'numbers, booleans and null are shared. A rule in onJoin that depends on it is not the same everywhere.',
        )
      },
    }
    return new SharedRoom(
      key,
      store,
      {
        state: room.state,
        meta: (instance?.meta as Record<string, unknown> | undefined) ?? {},
        serverOnly: room.serverOnlyState,
        client: room.clientState === true,
        hasCreate: instance !== undefined && instance.onCreate !== LiveRoom.prototype.onCreate,
      },
      host,
      typeof options === 'object' ? options.serverTimeoutMs : undefined,
      this.leaving.get(key),
    )
  }
  private sharedDown = false
  private warnedMeta = new Set<string>()

  /**
   * Carrega a sala e só então roda o `onCreate`. Ele roda em cada servidor, porque prepara a instância (timers, campos);
   * o que grava no estado e em `meta` só vale no que abriu a sala primeiro.
   */
  private async openShared(room: Room, shared: SharedRoom): Promise<void> {
    await shared.open()
    if (room.failure) return
    try {
      shared.holdMeta()
      await this.runHook(room.id, undefined, () => room.instance?.onCreate())
      shared.created()
    } catch (err) {
      warnRoom(`Room '${room.id}' onCreate threw: ${errorMessage(err)}`)
      room.failure ??= 'Room initialization failed'
      this.dropRoom(room)
    }
  }

  private protectShared(room: Room): void {
    const initialState = room.protectWith?.state
    const changes = room.shared?.protect(isPlainRecord(initialState) ? initialState : {})
    if (!changes) return
    room.stateSize = undefined
    this.broadcastState(room, changes)
  }

  private broadcastState(
    room: Room,
    state: Record<string, unknown>,
    exclude?: string,
    only?: string,
    from?: GenericWebSocket,
  ): void {
    this.broadcastToRoom(
      room.id,
      {
        type: 'ROOM_STATE',
        componentId: '',
        roomId: room.id,
        event: '$state:update',
        data: { state },
        timestamp: Date.now(),
      },
      exclude,
      only,
      from,
    )
  }

  /**
   * Entrega a quem está atrás de um membro: a conexão dele ou, num singleton, todas as que o dividem, menos `except`.
   * Devolve se chegou a alguém.
   */
  private deliver(member: RoomMember, send: (ws: GenericWebSocket) => void, except?: GenericWebSocket): boolean {
    const shared = this.connectionsOf?.(member.componentId)
    let reached = false
    for (const ws of shared?.size ? shared.values() : [member.ws]) {
      if (ws === except || ws.readyState !== 1) continue
      send(ws)
      reached = true
    }
    return reached
  }

  /**
   * Quem entrou sem o Redis responder passou pelas regras que este servidor conhecia. Antes de receber o que é dos
   * outros, sai e entra de novo, com as regras atuais (`meta`, estado e `maxMembers`).
   */
  private recheckMembers(room: Room): void {
    const { shared, unchecked } = room
    if (!unchecked?.size || !shared) return
    const seen = shared.seen
    for (const [componentId, extra] of unchecked) {
      const member = room.members.get(componentId)
      const entry = room.entering.get(componentId)
      if (entry) entry.outdated = true
      if (!member) continue
      room.members.delete(componentId)
      const again = async () => {
        room.presence?.leave(componentId, true)
        await this.runOnLeave(room, member, 'cleanup')
        const result = await this.enterRoom(room, componentId, member.ws, undefined, undefined, extra)
        if (!result.rejected) {
          const missed = shared.since(seen)
          if (missed) this.broadcastState(room, missed, undefined, componentId)
          return
        }
        warnRoom(`'${componentId}' had joined '${room.id}' without an answer from Redis, and left: ${result.reason}`)
        const rooms = this.componentRooms.get(componentId)
        rooms?.delete(room.id)
        if (rooms?.size === 0) this.componentRooms.delete(componentId)
        this.releaseConnectionRoom(room, member.ws)
        this.onEvicted?.(componentId, room.id, result.reason)
      }
      // Depois do que está sendo aplicado agora.
      void this.inOrder(componentId, room.id, () => Promise.resolve().then(() => outsideRequests(again)))
    }
    unchecked.clear()
  }

  private maxMembersOf({ instance }: Room): number {
    return (instance?.constructor as { $options?: LiveRoomOptions } | undefined)?.$options?.maxMembers ?? 0
  }

  /**
   * As regras de entrada leem `meta` e o estado: antes delas, vem o que os outros servidores já gravaram. `false` se a
   * sala está cheia, contando todos os servidores.
   */
  private async catchUp(
    room: Room,
    shared: SharedRoom,
    entry: PendingEntry,
    extra: RoomJoinExtra | undefined,
  ): Promise<boolean> {
    const { instance } = room
    const max = this.maxMembersOf(room)
    if (!instance || (!max && instance.onJoin === LiveRoom.prototype.onJoin)) return true
    if (!(await shared.sync())) {
      if (entry.member) (room.unchecked ??= new Map()).set(entry.member.componentId, extra)
      return true
    }
    if (!max) return true
    let ahead = room.members.size
    for (const other of room.entering.values()) {
      if (other === entry) break
      if (other.holdsSlot) ahead++
    }
    return ahead < shared.places
  }

  /** O que um membro recebe ao entrar: o estado e, se a sala tem, quem está nela. */
  joinedState(componentId: string, roomId: string): Record<string, unknown> {
    const room = this.rooms.get(roomId)
    if (!room) return {}
    return room.presence ? { ...room.state, ...room.presence.snapshotFor(componentId) } : room.state
  }

  getPresence(roomId: string): RoomPresence | undefined {
    return this.rooms.get(roomId)?.presence
  }

  /** O usuário da conexão mudou. Devolve as salas em que o componente passou a ser outra pessoa. */
  refreshPresence(componentId: string): string[] {
    return this.getComponentRooms(componentId).filter((roomId) => {
      const room = this.rooms.get(roomId)
      const member = room?.members.get(componentId)
      return !!member && !!room?.presence?.identify(componentId, personOf(member), connectionOf(member))
    })
  }

  /** O servidor vai desligar: avisa os outros, que esperam a volta de quem estava aqui, e para de escutá-los. */
  closePresence(): void {
    for (const room of this.rooms.values()) {
      room.presence?.close()
      if (!room.shared) room.relay?.close()
    }
  }

  /**
   * O servidor vai desligar, com salas compartilhadas: quem está aqui sai delas (o `onLeave` tira do estado o que é
   * seu) e os outros servidores recebem o que falta. Não espera para sempre por um Redis fora do ar.
   */
  closeSharedRooms(): Promise<void> | undefined {
    const rooms = [...this.rooms.values()].filter(({ shared }) => shared)
    return rooms.length > 0 ? this.closeShares(rooms) : undefined
  }

  private async closeShares(rooms: Room[]): Promise<void> {
    const within = (work: Promise<unknown>) => {
      let timer: ReturnType<typeof setTimeout> | undefined
      const limit = new Promise((resolve) => (timer = setTimeout(resolve, SHUTDOWN_WAIT_MS)))
      return Promise.race([work, limit]).finally(() => clearTimeout(timer))
    }
    await within(
      Promise.all(
        rooms.flatMap(({ id, members }) =>
          [...members.keys()].map((componentId) => this.leaveRoom(componentId, id, 'disconnect')),
        ),
      ),
    )
    for (const room of rooms) {
      clearTimeout(room.emptyTimer)
      this.closeShared(room)
      room.relay?.close()
    }
    await within(Promise.all(this.leaving.values()))
  }

  private closeShared(room: Room): void {
    if (!room.shared) return
    const key = this.sharedKey(room)
    const left = room.shared.close().then(() => {
      if (this.leaving.get(key) === left) this.leaving.delete(key)
    })
    this.leaving.set(key, left)
  }

  /**
   * Um componente exigiu estado só do servidor numa sala já aberta (o cliente
   * pode ter dado ROOM_JOIN antes): protege daqui em diante e descarta o que
   * veio do cliente.
   */
  private protectState(room: Room, initialState: unknown): void {
    room.serverOnlyState = true
    if (room.shared) {
      room.protectWith = { state: initialState }
      this.protectShared(room)
      return
    }
    if (!room.clientState) return
    room.clientState = false
    const state = isPlainRecord(initialState) ? toOwned(undefined, initialState) : {}
    const changes: Record<string, unknown> = { ...state }
    for (const key of Object.keys(room.state)) if (!(key in state)) changes[key] = null
    room.state = state
    room.stateSize = undefined
    this.publishState(room, changes, Object.keys(changes))
    this.broadcastToRoom(room.id, {
      type: 'ROOM_STATE',
      componentId: '',
      roomId: room.id,
      event: '$state:update',
      data: { state: changes },
      timestamp: Date.now(),
    })
  }

  private async enterRoom<TState>(
    room: Room,
    componentId: string,
    ws: GenericWebSocket,
    initialState?: TState,
    options?: RoomJoinOptions,
    joinContext?: RoomJoinExtra,
  ): Promise<RoomJoinOutcome<TState>> {
    const roomId = room.id
    // Um hook da própria sala não pode esperar por ela: esperaria por si mesmo.
    const waits = !this.isInsideHook(roomId)

    if (waits && room.destroying && !(await waitForHook(room.destroying))) {
      warnRoom(`Room '${roomId}' onDestroy did not finish in ${HOOK_WAIT_MS}ms. Joining the existing room.`)
    }
    // A sala pode ter sido destruída enquanto esta entrada esperava a vez.
    if (!room.failure && this.rooms.get(roomId) !== room) {
      room = this.openRoom(componentId, roomId, initialState, options)
    }

    const current = room.members.get(componentId)
    if (current) {
      current.ws = ws
      return { state: this.joinedState(componentId, roomId) as TState }
    }

    const entry: PendingEntry = { holdsSlot: false, cancelled: false }
    const stale = room.entering.get(componentId)
    if (stale) stale.cancelled = true
    room.entering.set(componentId, entry)
    const reject = (reason: string): RoomJoinOutcome<TState> => {
      if (room.entering.get(componentId) === entry) {
        room.entering.delete(componentId)
        room.unchecked?.delete(componentId)
        if (entry.holdsSlot) room.shared?.touch()
      }
      this.releaseIfEmpty(room)
      return { rejected: true, reason }
    }

    if (waits && room.ready && !(await waitForHook(room.ready)) && !room.failure) {
      warnRoom(`Room '${roomId}' onCreate did not finish in ${HOOK_WAIT_MS}ms. Rejecting pending joins.`)
      room.failure = 'Room initialization timed out'
      this.dropRoom(room)
    }
    if (waits && room.relay?.ready) await room.relay.ready
    if (room.failure) return reject(room.failure)
    if (entry.cancelled) return reject('Left the room before the join finished')

    // Membership bag: threaded into onJoin and attached to the RoomMember, so
    // onLeave gets it back even on abrupt disconnects (#36).
    const membership: Record<string, unknown> = {}
    // Resolve session: prefer explicit joinContext.session, fall back to
    // ws.data.authContext.session for callers that haven't been updated yet.
    const session: LiveAuthSession | undefined = joinContext?.session ?? ws?.data?.authContext?.session
    const member: RoomMember = {
      componentId,
      ws,
      joinedAt: Date.now(),
      session,
      userId: joinContext?.userId ?? session?.id,
      membership,
    }

    entry.member = member

    const { instance } = room
    if (instance) {
      const { maxMembers } = (instance.constructor as typeof LiveRoom & { $options?: LiveRoomOptions }).$options ?? {}
      if (maxMembers) {
        let taken = room.members.size
        for (const other of room.entering.values()) if (other.holdsSlot) taken++
        if (taken >= maxMembers) return reject('Room is full')
      }
      entry.holdsSlot = true
      if (waits && room.shared && !(await this.catchUp(room, room.shared, entry, joinContext))) {
        room.unchecked?.delete(componentId)
        return reject('Room is full')
      }
      if (entry.cancelled) return reject('Left the room before the join finished')

      // A throw is an implicit rejection (same path as `return false`).
      try {
        const joining = this.runHook(roomId, componentId, () =>
          instance.onJoin({ componentId, session, userId: member.userId, payload: joinContext?.payload, membership }),
        )
        const accepted = joining instanceof Promise ? await joining : joining
        if (accepted === false) return reject('Join rejected by room')
      } catch (err) {
        warnRoom(`Room '${roomId}' onJoin threw: ${errorMessage(err)}`)
        return reject('Join rejected by room')
      }
      if (entry.cancelled) {
        // O onJoin já contou a pessoa: o onLeave desfaz.
        await this.runOnLeave(room, member, 'leave')
        return reject('Left the room before the join finished')
      }
      if (entry.outdated) {
        await this.runOnLeave(room, member, 'cleanup')
        return this.enterRoom(room, componentId, ws, initialState, options, joinContext)
      }
    }

    room.entering.delete(componentId)
    clearTimeout(room.emptyTimer)
    room.emptyTimer = undefined

    room.members.set(componentId, member)
    if (!joinContext?.shared) room.presence?.enter(componentId, personOf(member), connectionOf(member))
    room.used = true
    const now = Date.now()
    room.lastActivity = now

    // Track component rooms
    let compRooms = this.componentRooms.get(componentId)
    if (!compRooms) {
      compRooms = new Set()
      this.componentRooms.set(componentId, compRooms)
    }
    compRooms.add(roomId)

    const memberCount = this.getMemberCount(roomId)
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
    room.shared?.joined(componentId)

    // O chamador escolhe TState (é o state que ele mesmo semeou/espera).
    return { state: this.joinedState(componentId, roomId) as TState }
  }

  /**
   * Entradas e saídas do MESMO componente na MESMA sala rodam na ordem em que
   * foram pedidas. Não é uma fila por sala: um `onJoin` lento de uma pessoa não
   * atrasa as outras.
   */
  private inOrder<T>(componentId: string, roomId: string, run: () => Promise<T>): Promise<T> {
    if (this.isInsideHook(roomId, componentId)) return run()

    let ops = this.pendingOps.get(componentId)
    if (!ops) {
      ops = new Map()
      this.pendingOps.set(componentId, ops)
    }
    const previous = ops.get(roomId)
    const result = previous
      ? waitForHook(previous).then((finished) => {
          if (!finished) {
            warnRoom(`Room '${roomId}': a hook for '${componentId}' did not finish in ${HOOK_WAIT_MS}ms. Moving on.`)
          }
          return run()
        })
      : run()

    const done = result.then(
      () => {},
      () => {},
    )
    ops.set(roomId, done)
    void done.then(() => {
      if (ops.get(roomId) === done) ops.delete(roomId)
      if (ops.size === 0 && this.pendingOps.get(componentId) === ops) this.pendingOps.delete(componentId)
    })
    return result
  }

  private runHook<T>(roomId: string, componentId: string | undefined, hook: () => T, muted = false): T {
    let parent = this.hookStack.getStore()
    while (parent && !parent.running) parent = parent.parent
    const frame: HookFrame = { roomId, componentId, running: true, parent, muted }
    const finish = () => {
      frame.running = false
      this.rooms.get(roomId)?.shared?.touch()
    }
    try {
      const result = this.hookStack.run(frame, hook)
      if (result instanceof Promise) result.then(finish, finish)
      else finish()
      return result
    } catch (err) {
      finish()
      throw err
    }
  }

  /** A chamada atual vem de um hook ainda em execução desta sala (e deste componente)? */
  private isInsideHook(roomId: string, componentId?: string): boolean {
    for (let frame = this.hookStack.getStore(); frame; frame = frame.parent) {
      if (!frame.running || frame.roomId !== roomId) continue
      if (componentId === undefined || frame.componentId === componentId) return true
    }
    return false
  }

  /** A chamada atual vem de um hook cujas gravações não valem (`HookFrame.muted`)? */
  private isMuted(roomId: string): boolean {
    for (let frame = this.hookStack.getStore(); frame; frame = frame.parent) {
      if (frame.running && frame.roomId === roomId && frame.muted) return true
    }
    return false
  }

  private dropRoom(room: Room): void {
    clearTimeout(room.emptyTimer)
    room.presence?.close()
    this.closeShared(room)
    room.relay?.close()
    if (this.rooms.get(room.id) === room) this.rooms.delete(room.id)
    this.pubsub?.closeRoom?.(room.id, room.life)?.catch(() => {})
  }

  /** Sem membros nem entradas em andamento: some já se nunca foi usada, ou após o prazo. */
  private releaseIfEmpty(room: Room): void {
    if (room.members.size > 0 || room.entering.size > 0 || this.rooms.get(room.id) !== room) return
    if (!room.used) this.dropRoom(room)
    else if (!room.emptyTimer && !room.destroying) this.scheduleEmptyRoomDestruction(room)
  }

  /**
   * Component leaves a room
   * @param leaveReason - Why the component is leaving. Default: 'leave'
   */
  async leaveRoom(
    componentId: string,
    roomId: string,
    leaveReason: RoomLeaveContext['reason'] = 'leave',
  ): Promise<void> {
    await this.inOrder(componentId, roomId, () => this.exitRoom(componentId, roomId, leaveReason))
  }

  private async exitRoom(componentId: string, roomId: string, reason: RoomLeaveContext['reason']): Promise<void> {
    const room = this.rooms.get(roomId)
    if (!room) return

    // Com a ordem garantida por inOrder, só há entrada pendente aqui se o onJoin
    // passou do prazo: se um dia terminar, não vira membro.
    const entry = room.entering.get(componentId)
    if (entry && !this.isInsideHook(roomId, componentId)) {
      entry.cancelled = true
      room.entering.delete(componentId)
      this.releaseIfEmpty(room)
    }

    // Sai cedo se não for membro (nunca entrou, ou outro caminho já o removeu) e
    // remove ANTES do hook: fechar a aba passa por cleanupComponent e pelo
    // destroy(), e onLeave não pode rodar duas vezes para a mesma pessoa.
    const member = room.members.get(componentId)
    if (!member) return
    room.members.delete(componentId)
    room.unchecked?.delete(componentId)
    room.presence?.leave(componentId, reason === 'disconnect')
    const compRooms = this.componentRooms.get(componentId)
    compRooms?.delete(roomId)
    if (compRooms?.size === 0) this.componentRooms.delete(componentId)
    this.releaseConnectionRoom(room, member.ws)

    await this.runOnLeave(room, member, reason)

    const now = Date.now()
    room.lastActivity = now

    const memberCount = this.getMemberCount(roomId)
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
    room.shared?.left(componentId)

    this.releaseIfEmpty(room)
  }

  /** Isolated so a broken hook cannot prevent the cleanup that follows (#5 H6). */
  private async runOnLeave(room: Room, member: RoomMember, reason: RoomLeaveContext['reason']): Promise<void> {
    const { instance } = room
    if (!instance) return
    const { componentId, session, userId, membership } = member
    try {
      const leaving = this.runHook(room.id, componentId, () =>
        instance.onLeave({ componentId, session, userId, reason, membership }),
      )
      if (leaving instanceof Promise) await leaving
    } catch (err) {
      warnRoom(`Room '${room.id}' onLeave threw: ${errorMessage(err)}. Continuing with cleanup.`)
    }
  }

  /** Singleton cuja conexão saiu: as salas dele passam a usar outra. */
  replaceConnection(componentId: string, ws: GenericWebSocket): void {
    for (const roomId of this.roomsOf(componentId)) {
      const room = this.rooms.get(roomId)
      const member = room?.members.get(componentId) ?? room?.entering.get(componentId)?.member
      if (!room || !member) continue
      const previous = member.ws
      member.ws = ws
      this.releaseConnectionRoom(room, previous)
    }
  }

  /** Salas em que o componente está ou está entrando. */
  private roomsOf(componentId: string): Set<string> {
    return new Set([
      ...(this.componentRooms.get(componentId) ?? []),
      ...(this.pendingOps.get(componentId)?.keys() ?? []),
    ])
  }

  /** Salas de ROOM_JOIN contam no limite da conexão: libera quando nenhum componente dela segue dentro. */
  private releaseConnectionRoom(room: Room, ws: GenericWebSocket): void {
    if (!ws.data?.rooms?.has(room.id)) return
    for (const member of room.members.values()) if (member.ws === ws) return
    ws.data.rooms.delete(room.id)
  }

  /**
   * Schedule destruction of a now-empty room after a 5-minute grace period.
   * When the timer fires, the room is only destroyed if it is still empty
   * AND onDestroy did not cancel (returning `false` or `Promise<false>`, #5 H5).
   */
  private scheduleEmptyRoomDestruction(room: Room): void {
    room.emptyTimer = setTimeout(
      () => {
        room.emptyTimer = undefined
        if (this.rooms.get(room.id) !== room || room.members.size > 0 || room.entering.size > 0) return
        outsideRequests(() => this.destroyRoom(room))
      },
      5 * 60 * 1000,
    )
  }

  private destroyRoom(room: Room): void {
    const finish = (keep: unknown) => {
      room.destroying = undefined
      room.shared?.releaseMeta()
      if (keep === false || room.members.size > 0 || room.entering.size > 0) return
      this.dropRoom(room)
      liveLog('rooms', null, `Room '${room.id}' destroyed (empty)`)
    }
    const fail = (err: unknown) => {
      warnRoom(`Room '${room.id}' onDestroy threw: ${errorMessage(err)}. Destroying anyway.`)
    }
    try {
      const inUse = room.shared !== undefined && !room.shared.alone
      if (inUse) room.shared?.holdMeta()
      const destroying = this.runHook(room.id, undefined, () => room.instance?.onDestroy(), inUse)
      if (destroying instanceof Promise) room.destroying = destroying.catch(fail).then(finish)
      else finish(destroying)
    } catch (err) {
      fail(err)
      finish(undefined)
    }
  }

  /**
   * Component disconnects - leave all rooms, including the ones it is still
   * joining (otherwise it would become a member after the connection is gone).
   */
  async cleanupComponent(componentId: string): Promise<void> {
    await Promise.all([...this.roomsOf(componentId)].map((roomId) => this.leaveRoom(componentId, roomId, 'disconnect')))
  }

  /**
   * Emit event to all members in a room.
   * For LiveRoom-backed rooms, calls onEvent() hook before broadcasting.
   */
  emitToRoom(
    roomId: string,
    event: string,
    data: unknown,
    excludeComponentId?: string,
    /** O navegador que mandou: num singleton, as outras telas do mesmo componente recebem. */
    from?: GenericWebSocket,
  ): number {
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
        const emitter = excludeComponentId ? room.members.get(excludeComponentId) : undefined
        // A da conexão, que acompanha login e logout feitos depois de entrar.
        const auth = emitter?.ws.data?.authContext
        const session = auth ? auth.session : emitter?.session
        const res = room.instance.onEvent(event, data, {
          componentId: excludeComponentId ?? 'server',
          session,
          userId: session?.id,
        })
        if (res instanceof Promise) {
          res.catch((err: unknown) => {
            warnRoom(`Room '${roomId}' onEvent('${event}') async rejection: ${errorMessage(err)}`)
          })
        }
      } catch (err) {
        warnRoom(`Room '${roomId}' onEvent('${event}') threw: ${errorMessage(err)}`)
      }
    }

    // 1. Emit on RoomEventBus for server-side handlers
    this.roomEvents.emit('room', roomId, event, data, excludeComponentId)

    // 2. Propagate to other instances (fire-and-forget)
    this.pubsub?.publish(roomId, event, data)?.catch(() => {})
    if (room.relay) this.relayEvent(room, room.relay, event, data)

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
      undefined,
      from,
    )
  }

  private relayEvent({ shared }: Room, relay: RoomEventRelay, event: string, data: unknown): void {
    if (!shared) {
      relay.publish(event, data)
      return
    }
    // Quem emitiu pode mudar o objeto enquanto o estado ainda não saiu.
    const copy: unknown = data === undefined ? undefined : JSON.parse(JSON.stringify(data) ?? 'null')
    shared.afterWriting(() => relay.publish(event, copy))
  }

  /**
   * Emit an event to a SUBSET of room members (filtered by componentId).
   *
   * Used by interest-management plugins (e.g. @fluxstack/live/spatial) to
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
        if (!member) continue
        const frame = prependMemberHeader(BINARY_ROOM_EVENT, cid, tail)
        if (this.deliver(member, (ws) => sendBinaryImmediate(ws, frame))) sent++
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
        if (!member) continue
        const text = prefix + cid + suffix
        if (this.deliver(member, (ws) => queuePreSerialized(ws, text))) sent++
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
   *
   * Returns what really changed (`null`: nothing), to confirm the write to who made it.
   */
  setRoomStateFromClient(
    roomId: string,
    updates: unknown,
    excludeComponentId?: string,
    from?: GenericWebSocket,
  ): Record<string, unknown> | null {
    const safe = this.filterClientRoomStateKeys(updates)
    const room = this.rooms.get(roomId)
    if (room) room.clientState = true
    if (room?.shared) return this.writeShared(room, room.shared, safe, excludeComponentId, true, from)
    return this.setRoomState(roomId, safe, excludeComponentId, from)
  }

  /** A cópia visível muda já; o lugar desta escrita entre as dos outros servidores vem depois, do Redis. */
  private writeShared(
    room: Room,
    shared: SharedRoom,
    updates: object,
    excludeComponentId?: string,
    client = false,
    from?: GenericWebSocket,
  ): Record<string, unknown> | null {
    if (this.isMuted(room.id)) return null
    // No `onCreate`: o estado é semeado uma vez só, pelo servidor que abriu a sala primeiro.
    const seed = room.ready !== undefined && this.isInsideHook(room.id)
    if (seed && !shared.isCreator) return null
    const changes = shared.write(updates, { client, seed }, (delta) => this.assertStateFits(room, delta))
    if (!changes) return null
    room.lastActivity = Date.now()
    this.broadcastState(room, changes, excludeComponentId, undefined, from)
    return changes
  }

  private applyChanges(room: Room, state: Record<string, unknown>, owned: Record<string, unknown>): void {
    if (room.deepDiff) assignOwned(state, owned)
    else Object.assign(state, owned)
  }

  /**
   * Antes de gravar: uma alteração recusada que ficasse no estado faria todas as seguintes serem recusadas.
   * Entre duas contagens exatas (1 a cada 10) o tamanho é estimado; perto do limite, a conta é exata.
   */
  private assertStateFits(room: Room, changes: Record<string, unknown>): void {
    const count = room._updateCount ?? 0
    room._updateCount = count + 1
    if (room.stateSize === undefined || count % 10 === 0) room.stateSize = JSON.stringify(room.state).length
    const estimate = room.stateSize + estimateJsonSize(changes)
    if (estimate <= MAX_ROOM_STATE_SIZE) {
      room.stateSize = estimate
      return
    }

    const next = toOwned(undefined, room.state)
    this.applyChanges(room, next, changes)
    const size = JSON.stringify(next).length
    room.stateSize = JSON.stringify(room.state).length
    // Uma alteração que diminui o estado sempre passa.
    if (size > MAX_ROOM_STATE_SIZE && size > room.stateSize) throw new Error('Room state exceeds maximum size limit')
    room.stateSize = size
  }

  /**
   * Update room state.
   * When deepDiff is enabled (default), deep-diffs plain objects to send only changed fields.
   * When disabled, uses shallow diff (reference equality) like classic behavior.
   * Returns what changed, as sent to the members, or `null`.
   */
  setRoomState(
    roomId: string,
    updates: object,
    excludeComponentId?: string,
    from?: GenericWebSocket,
  ): Record<string, unknown> | null {
    const room = this.rooms.get(roomId)
    if (!room) return null
    if (room.shared) return this.writeShared(room, room.shared, updates, excludeComponentId)
    const patch = updates as Record<string, unknown>

    let actualChanges: Record<string, unknown>

    if (room.deepDiff) {
      // Deep diff: only send fields that actually changed
      const diff = computeDeepDiff(room.state, patch, 0, room.deepDiffDepth)
      if (diff === null) return null // nothing changed
      actualChanges = diff
    } else {
      // Shallow diff: reference equality
      actualChanges = {}
      let hasChanges = false
      for (const key of Object.keys(patch)) {
        if (!isSameValue(room.state[key], patch[key])) {
          actualChanges[key] = patch[key]
          hasChanges = true
        }
      }
      if (!hasChanges) return null
    }

    const owned = toOwned(room.state, actualChanges)
    this.assertStateFits(room, owned)
    this.applyChanges(room, room.state, owned)

    const now = Date.now()
    room.lastActivity = now

    // Propagate state change to other instances (fire-and-forget)
    this.publishState(room, actualChanges, Object.keys(owned))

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
      undefined,
      from,
    )
    return actualChanges
  }

  /** A diferença vai para quem escuta; para guardar, vai cada campo alterado inteiro. */
  private publishState(room: Room, updates: Record<string, unknown>, fields: string[]): void {
    if (!this.pubsub) return
    const values: Record<string, unknown> = {}
    for (const field of fields) values[field] = room.state[field]
    const { id, state, life } = room
    this.pubsub.publishStateChange(id, updates, { values, state, life })?.catch(() => {})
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
  private broadcastToRoom(
    roomId: string,
    message: RoomBroadcastFrame,
    excludeComponentId?: string,
    onlyComponentId?: string,
    from?: GenericWebSocket,
  ): number {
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
        const isSender = memberComponentId === excludeComponentId
        if (isSender && !from) continue
        if (onlyComponentId !== undefined && memberComponentId !== onlyComponentId) continue
        const frame = prependMemberHeader(frameType, memberComponentId, tail)
        if (this.deliver(member, (ws) => sendBinaryImmediate(ws, frame), isSender ? from : undefined)) sent++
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
        const isSender = memberComponentId === excludeComponentId
        if (isSender && !from) continue
        if (onlyComponentId !== undefined && memberComponentId !== onlyComponentId) continue
        const text = prefix + memberComponentId + suffix
        if (this.deliver(member, (ws) => queuePreSerialized(ws, text), isSender ? from : undefined)) sent++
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

  /** Sala com classe: só o que está em `clientEvents`. Sala sem classe: qualquer evento. */
  canClientEmit(roomId: string, event: string): boolean {
    // São os avisos do framework (`$sub:join`, `$state:update`): quem escuta os toma por verdadeiros.
    if (event.startsWith('$')) return false
    const roomClass = this.roomRegistry?.resolveFromId(roomId)
    if (!roomClass) return true
    const allowed = roomClass.$options?.clientEvents
    if (allowed === '*' || allowed?.includes(event)) return true
    if (!allowed && !this.warnedClientEvents.has(roomClass)) {
      this.warnedClientEvents.add(roomClass)
      logWarn(
        `[LiveRoom] '${roomClass.roomName}' refused an event emitted by a browser. ` +
          `List the ones browsers may emit: static $options = { clientEvents: ['name'] }`,
      )
    }
    return false
  }
  /** Classes sem `clientEvents` já avisadas. */
  private warnedClientEvents = new WeakSet<object>()

  /**
   * Garante que as regras da classe valem para as salas dela. As que já estavam abertas com o mesmo id são
   * comuns: qualquer navegador entrou sem passar pelo `onJoin`. Fecham, e a próxima entrada cria a certa.
   */
  useRoomClass(roomClass: LiveRoomClass): void {
    this.roomRegistry ??= new RoomRegistry()
    if (!this.roomRegistry.adopt(roomClass)) return
    for (const room of [...this.rooms.values()]) {
      if (!room.instance && this.isTypedRoom(room.id)) this.evictAll(room)
    }
  }

  private evictAll(room: Room): void {
    // Recusa também a entrada que ainda espera a vez.
    room.failure = 'Room was reopened with a LiveRoom class'
    this.dropRoom(room)
    const members = [...room.members.values()]
    room.members.clear()
    for (const { componentId, ws } of members) {
      const rooms = this.componentRooms.get(componentId)
      rooms?.delete(room.id)
      if (rooms?.size === 0) this.componentRooms.delete(componentId)
      this.releaseConnectionRoom(room, ws)
      this.pubsub?.publishMembership(room.id, 'leave', componentId)?.catch(() => {})
      this.onEvicted?.(componentId, room.id)
    }
  }

  /** Sala com classe LiveRoom registrada: só se entra pelo servidor, com `$room(Classe, id).join()`. */
  isTypedRoom(roomId: string): boolean {
    return this.roomRegistry?.resolveFromId(roomId) !== undefined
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
    const room = this.rooms.get(roomId)
    return room ? room.members.size + (room.shared?.membersElsewhere ?? 0) : 0
  }

  /**
   * Get the LiveRoom instance for a room (if backed by a typed room class).
   * Used by ComponentRoomProxy to expose custom methods.
   */
  getRoomInstance(roomId: string): AnyLiveRoom | undefined {
    const room = this.rooms.get(roomId)
    // Quem pede a instância costuma mudar `meta`, aqui ou em um método da sala.
    room?.shared?.touch()
    return room?.instance
  }

  watchRoomMethod(roomId: string, method: (...args: unknown[]) => unknown): typeof method {
    const { shared } = this.rooms.get(roomId) ?? {}
    if (!shared) return method
    const touch = () => shared.touch()
    return (...args) => {
      const result = method(...args)
      touch()
      if (result instanceof Promise) result.then(touch, touch)
      return result
    }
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
