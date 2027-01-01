// @fluxstack/live - LiveServer Orchestrator
//
// Main entry point: wire up transport, create singletons, expose public API.
// Usage:
//   const server = new LiveServer({ transport: new ElysiaTransport(app) })
//   await server.start()

import type {
  LiveTransport,
  GenericWebSocket,
  WebSocketConfig,
  HttpRequest,
  HttpRouteDefinition,
} from '../transport/types'
import type { ClientMessage, ClientMessageOf, FileUploadChunkMessage, WebSocketResponse } from '../protocol/messages'
import { isRecord, parseClientMessage } from '../protocol/validation'

/** O que pode ser respondido a uma mensagem que não chegou a rodar. */
type Envelope = Pick<ClientMessage, 'componentId' | 'requestId'>

/** Fila de cada mensagem numa conexão SSE/HTTP. */
function laneOf(message: ClientMessage): LaneKind {
  switch (message.type) {
    case 'AUTH':
      return 'global'
    // O componente ainda não existe; o id que vem aqui é provisório e se repete.
    case 'COMPONENT_MOUNT':
    case 'COMPONENT_REHYDRATE':
    // Não mexe no estado: esperar uma action longa só deixaria o cliente mais tempo sem a assinatura dele.
    case 'SIGNATURE_PATCHES':
      return 'free'
    case 'COMPONENT_UNMOUNT':
      return { lane: message.componentId, last: true }
    case 'FILE_UPLOAD_START':
    case 'FILE_UPLOAD_CHUNK':
    case 'FILE_UPLOAD_COMPLETE':
      return { lane: `upload:${String(message.uploadId)}` }
    default:
      return { lane: message.componentId }
  }
}

/**
 * No WebSocket as mensagens não esperam umas pelas outras, com duas exceções: o que chega durante a troca de conexão roda
 * depois dela, e as mensagens de um componente para uma sala seguem a ordem em que foram enviadas.
 */
function socketLaneOf(message: ClientMessage): LaneKind {
  switch (message.type) {
    case 'ROOM_JOIN':
    case 'ROOM_LEAVE':
    case 'ROOM_EMIT':
    case 'ROOM_STATE_SET':
    case 'ROOM_STATE_GET':
      return { lane: `${message.componentId} ${message.roomId}` }
    default:
      return 'free'
  }
}

/** Mensagens de sala já validadas (roomId normalizado). */
type RoomClientMessage = ClientMessageOf<'ROOM_JOIN' | 'ROOM_LEAVE' | 'ROOM_EMIT' | 'ROOM_STATE_SET' | 'ROOM_STATE_GET'>
import { MessageLanes, type LaneKind } from './MessageLanes'
import { RoomEventBus } from '../rooms/RoomEventBus'
import { LiveRoomManager } from '../rooms/LiveRoomManager'
import { LiveAuthManager } from '../auth/LiveAuthManager'
import { StateSignatureManager, type StateSignatureConfig } from '../security/StateSignature'
import { PerformanceMonitor, type PerformanceConfig } from '../monitoring/PerformanceMonitor'
import { FileUploadManager, type FileUploadConfig } from '../upload/FileUploadManager'
import { WebSocketConnectionManager, type ConnectionConfig } from '../connection/WebSocketConnectionManager'
import { ComponentRegistry, type LiveRefusal, type WrapAction } from '../component/ComponentRegistry'
import { setLiveComponentContext } from '../component/context'
import type { LiveComponentClass } from '../component/LiveComponent'
import { RateLimiterRegistry } from '../connection/RateLimiter'
import { liveLog, liveWarn } from '../debug/LiveLogger'
import { decodeBinaryChunk } from '../protocol/binary'
import { DEFAULT_WS_PATH, MAX_MESSAGE_SIZE, MAX_ROOMS_PER_CONNECTION, MAX_JSON_DEPTH } from '../protocol/constants'
import { sendImmediate, setResyncHandler } from '../transport/WsSendBatcher'
import { randomToken } from '../transport/http-common'
import { SseConnectionHub, type SseTransportOptions } from '../transport/sse'
import { HttpPollingHub, type HttpPollingTransportOptions } from '../transport/http-polling'
import { sanitizePayload } from '../security/sanitize'
import type { LiveAuthContext, LiveAuthProvider } from '../auth/types'
import type { IRoomPubSubAdapter } from '../rooms/adapters'
import type { IClusterAdapter } from '../cluster/types'
import { ANONYMOUS_CONTEXT } from '../auth/LiveAuthContext'
import { RoomRegistry } from '../rooms/RoomRegistry'
import type { LiveRoomClass } from '../rooms/LiveRoom'
import { generateLiveComponentsFile } from '../build/index'
import { generateId as defaultGenerateId } from '../utils/generateId'
import { errorMessage } from '../utils/errors'
import { LiveError, errorCode, type AnyLiveErrorCode } from '../protocol/errors'
import { logError, logWarn, setLogOutput, type LiveLogOutput } from '../debug/log'

/** Silêncio que encerra uma conexão com batimento. Abas em segundo plano só batem 1 vez por minuto. */
const MIN_SILENCE_MS = 120_000
const SILENCE_CHECK_MS = 15_000

/**
 * `requestId` de uma mensagem recusada antes de ser lida. Só olha o fim do JSON, onde o cliente o põe,
 * ou o cabeçalho do quadro binário: recusar tem de custar menos que atender.
 */
function refusedRequestId(raw: unknown): string | undefined {
  if (typeof raw === 'string') return /"requestId":"([^"\\]{1,200})"[^{}[\]]*\}\s*$/.exec(raw.slice(-400))?.[1]
  const bytes = raw instanceof ArrayBuffer ? new Uint8Array(raw) : raw
  if (!(bytes instanceof Uint8Array) || bytes.byteLength < 4) return undefined
  const headerLength = new DataView(bytes.buffer, bytes.byteOffset, 4).getUint32(0, true)
  if (headerLength > 1024) return undefined
  return /"requestId":"([^"\\]{1,200})"/.exec(new TextDecoder().decode(bytes.subarray(4, 4 + headerLength)))?.[1]
}

const USER_MESSAGES: ReadonlySet<ClientMessage['type']> = new Set([
  'CALL_ACTION',
  'PROPERTY_UPDATE',
  'ROOM_EMIT',
  'ROOM_STATE_SET',
  'FILE_UPLOAD_START',
] as const)

interface OpenConnection {
  ws: GenericWebSocket
  /** Segredo desta conexão: quem o apresenta numa conexão nova pode encerrar esta. */
  resumeToken: string
  lastSeen: number
  /** Última mensagem que a pessoa causou: batimento e montagem não contam. */
  usedAt: number
  /** Silêncio tolerado; 0 = cliente que não diz o intervalo do batimento (não é cobrado). */
  silenceLimit: number
  /** Por componente nas conexões que pedem ordem (`ws.ordered`); nas outras, ver `socketLaneOf`. */
  lanes: MessageLanes
}

export interface LiveServerOptions {
  /** Transport adapter (Elysia, Express, etc.) */
  transport: LiveTransport
  /** WebSocket endpoint path. Defaults to '/api/live/ws' */
  wsPath?: string | undefined
  /** Enable debug mode. Defaults to false. */
  debug?: boolean | undefined
  /** State signature configuration */
  stateSignature?: StateSignatureConfig | undefined
  /** Performance monitor configuration */
  performance?: PerformanceConfig | undefined
  /** File upload configuration */
  fileUpload?: FileUploadConfig | undefined
  /** Connection manager configuration */
  connection?: Partial<ConnectionConfig> | undefined
  /** Rate limiter: max tokens per connection */
  rateLimitMaxTokens?: number | undefined
  /** Rate limiter: tokens refilled per second */
  rateLimitRefillRate?: number | undefined
  /**
   * Maximum JSON nesting depth accepted on incoming WebSocket frames.
   * Defaults to MAX_JSON_DEPTH (32). Set to -1 to disable the check.
   *
   * Disabling the check is dangerous: a client can pin the JSON parser
   * with `'[' x 10_000` and exhaust CPU. Only opt out if you trust all
   * clients (e.g. internal tooling) and have an explicit reason.
   */
  maxJsonDepth?: number | undefined
  /**
   * Tamanho máximo de um frame recebido (JSON ou binário), em bytes.
   * Default: MAX_MESSAGE_SIZE (4MB).
   */
  maxMessageSize?: number | undefined
  /**
   * Habilita o transporte SSE (Server-Sent Events + POST HTTP) em paralelo ao
   * WebSocket. Clientes escolhem com `transport: 'sse' | 'auto'`.
   * Exige um adapter com `registerRawRoutes` (Elysia, Express, Fastify).
   * `true` usa os defaults (`/api/live/sse`).
   */
  sse?: boolean | SseTransportOptions | undefined
  /**
   * Habilita o transporte HTTP puro (long-polling + POST): o último recurso,
   * para redes onde nem WebSocket nem SSE passam. Clientes usam com
   * `transport: 'http' | 'auto'`. Exige `registerRawRoutes` no adapter.
   * `true` usa os defaults (`/api/live/http`).
   */
  http?: boolean | HttpPollingTransportOptions | undefined
  /** Components path for auto-discovery */
  componentsPath?: string | undefined
  /** HTTP monitoring routes prefix. Set to false to disable. Defaults to '/api/live' */
  httpPrefix?: string | false | undefined
  /**
   * Quem pode usar as rotas de `httpPrefix`: `/stats` e `/components` mostram nomes de
   * salas e ids, e `/rooms/:roomId/*` publica em qualquer sala, inclusive com senha.
   * Sem esta função elas respondem 403.
   *
   *   authorizeHttp: (req) => req.headers.authorization === `Bearer ${process.env.LIVE_TOKEN}`
   */
  authorizeHttp?: ((request: HttpRequest) => boolean | Promise<boolean>) | undefined
  /** Allowed origins for WebSocket connections (CSRF protection).
   *  When set, connections from unlisted origins are rejected.
   *  Example: ['https://myapp.com', 'http://localhost:3000'] */
  allowedOrigins?: string[] | undefined
  /** Optional cross-instance pub/sub adapter (e.g. Redis). When provided, servers share who is in each room
   *  (`static presence`). Room events, state changes and membership are published, but by themselves do not
   *  reach the members on other instances: see `relayRoomEvents` and `shareRoomState`. */
  roomPubSub?: IRoomPubSubAdapter | undefined
  /** With `roomPubSub`: `emit()` in a room also reaches the browsers and the `.on()` handlers on the other servers that
   *  have this option on. Default: false.
   *
   *  `onEvent` runs only where the event was emitted. Each component runs its own `.on()` handlers, on every server.
   *  Only events cross: for the room state, `memberCount` and `maxMembers` see `shareRoomState`. There is no order
   *  between events of different servers, and what is sent while the adapter reconnects may be lost. */
  relayRoomEvents?: boolean | undefined
  /** With `roomPubSub`: the state and the `meta` of each room are the same on all the servers that have this option on,
   *  and so are `memberCount`, `maxMembers` and the join and leave notices. Default: false.
   *
   *  `setState()` is still synchronous. Writes get their order from the adapter: in the same field the last one wins,
   *  and items added at the same time to a list are all kept. `onCreate` and `onDestroy` run on every server, but only
   *  what the first one to open and the last one to close write counts. Joining a room takes one or more round trips,
   *  and waits up to 2 seconds for an adapter that does not answer.
   *
   *  `serverTimeoutMs`: a server silent for this long is taken as dead, and its members stop counting. Default: 30000. */
  shareRoomState?: boolean | { serverTimeoutMs?: number | undefined } | undefined
  /** Optional cluster adapter for cross-instance component synchronization.
   *  When provided, singleton components are coordinated across instances,
   *  component state is mirrored to a shared store (Redis), and actions on
   *  remote singletons are forwarded to the owner instance. */
  cluster?: IClusterAdapter | undefined
  /** LiveRoom classes to register. These define typed rooms with lifecycle hooks. */
  rooms?: LiveRoomClass[] | undefined
  /** LiveComponent classes to register statically (e.g. from production bundles).
   *  Uses `static componentName` for the registry key, falling back to `class.name`. */
  components?: LiveComponentClass[] | undefined
  /** Custom ID generator function. When provided, all auto-generated IDs
   *  (component IDs, connection IDs, cluster singleton IDs) will use this function
   *  instead of the default generators. Must return a unique string each call. */
  generateId?: (() => string) | undefined
  /**
   * Envolve cada action, para medir, registrar erros ou criar um contexto (`AsyncLocalStorage`).
   *
   *   wrapAction: ({ component, action }, run) => measure(`${component}.${action}`, run)
   */
  wrapAction?: WrapAction | undefined
  /**
   * Avisa quando uma montagem, action ou gravação de campo do navegador falha ou é recusada, com o código do erro.
   * Para ferramentas de desenvolvimento: os textos vêm do navegador.
   */
  onRefused?: ((refusal: LiveRefusal) => void) | undefined
  /**
   * Para onde vai o log dos Live Components (padrão: `console`). Cada chamada é um registro, com o texto que veio do
   * navegador já em uma linha. Vale para o processo.
   */
  logger?: LiveLogOutput | undefined
}

export class LiveServer {
  // Public singletons (accessible for transport adapters & advanced usage)
  public readonly roomEvents: RoomEventBus
  public readonly roomManager: LiveRoomManager
  public readonly authManager: LiveAuthManager
  public readonly stateSignature: StateSignatureManager
  public readonly performanceMonitor: PerformanceMonitor
  public readonly fileUploadManager: FileUploadManager
  public readonly connectionManager: WebSocketConnectionManager
  public readonly registry: ComponentRegistry
  public readonly rateLimiter: RateLimiterRegistry
  public readonly roomRegistry: RoomRegistry

  private transport: LiveTransport
  private options: LiveServerOptions
  /** Hub SSE (quando `options.sse` está ligado). */
  public sseHub: SseConnectionHub | null = null
  /** Hub HTTP long-polling (quando `options.http` está ligado). */
  public httpPollingHub: HttpPollingHub | null = null
  /** Connections with a backpressure resync coalesced for the current microtask. */
  private _pendingResync = new Set<GenericWebSocket>()
  /** Conexões abertas, por `connectionId`. */
  private open = new Map<string, OpenConnection>()
  /** Troca de usuário ainda sendo aplicada, por conexão. */
  private identityChanges = new WeakMap<GenericWebSocket, Promise<void>>()
  /** No WebSocket um login lento pode terminar depois do logout pedido em seguida. */
  private authTurns = new WeakMap<GenericWebSocket, { asked: number; applied: number }>()
  private silenceTimer: ReturnType<typeof setInterval> | null = null

  constructor(options: LiveServerOptions) {
    this.options = options
    this.transport = options.transport
    if (options.logger) setLogOutput(options.logger)

    // Create all singletons
    this.roomEvents = new RoomEventBus()
    this.roomManager = new LiveRoomManager(this.roomEvents, options.roomPubSub, {
      relayEvents: options.relayRoomEvents,
      shareState: options.shareRoomState,
    })
    for (const option of ['relayRoomEvents', 'shareRoomState'] as const) {
      if (options[option] && !options.roomPubSub) {
        logWarn(`[live] ${option} does nothing without roomPubSub: pass an adapter, like RedisRoomAdapter.`)
      }
    }
    this.authManager = new LiveAuthManager()
    this.stateSignature = new StateSignatureManager(options.stateSignature)
    this.performanceMonitor = new PerformanceMonitor(options.performance)
    this.fileUploadManager = new FileUploadManager(options.fileUpload)
    this.connectionManager = new WebSocketConnectionManager(options.connection)
    this.rateLimiter = new RateLimiterRegistry(options.rateLimitMaxTokens, options.rateLimitRefillRate)

    // Room registry + wire to room manager
    this.roomRegistry = new RoomRegistry()
    this.roomManager.roomRegistry = this.roomRegistry
    this.roomManager.onEvicted = (componentId, roomId, reason) =>
      this.registry.getComponent(componentId)?._evictedFromRoom(roomId, reason)
    this.roomManager.connectionsOf = (componentId) => this.registry.singletonConnections(componentId)
    if (options.rooms) {
      for (const roomClass of options.rooms) {
        this.roomRegistry.register(roomClass)
      }
    }

    this.registry = new ComponentRegistry({
      authManager: this.authManager,
      stateSignature: this.stateSignature,
      performanceMonitor: this.performanceMonitor,
      cluster: options.cluster,
      generateId: options.generateId,
      wrapAction: options.wrapAction,
      onRefused: options.onRefused,
      maxMessageSize: options.maxMessageSize,
    })

    // Recover connections that dropped outgoing messages to backpressure: the
    // batcher calls this with the affected ws; we re-send a full signed snapshot
    // of every component on it. Coalesce per-ws within a microtask so a burst of
    // drops triggers a single resync.
    setResyncHandler((ws) => {
      if (this._pendingResync.has(ws)) return
      this._pendingResync.add(ws)
      queueMicrotask(() => {
        this._pendingResync.delete(ws)
        this.registry.resyncConnection(ws)
      })
    })

    // Register statically-provided component classes (used in production bundles)
    if (options.components) {
      for (const componentClass of options.components) {
        const name = componentClass.componentName || componentClass.name
        this.registry.registerComponentClass(name, componentClass)
      }
    }

    // Set global context for LiveComponent base class
    setLiveComponentContext({
      roomEvents: this.roomEvents,
      roomManager: this.roomManager,
      generateId: options.generateId,
    })
  }

  /**
   * Register an auth provider.
   */
  useAuth(provider: LiveAuthProvider): this {
    this.authManager.register(provider)
    return this
  }

  /**
   * Register a LiveRoom class.
   * Can be called before start() to register room types dynamically.
   */
  useRoom(roomClass: LiveRoomClass): this {
    this.roomManager.useRoomClass(roomClass)
    return this
  }

  /**
   * Start the LiveServer: register WS + HTTP handlers on the transport.
   */
  async start(): Promise<void> {
    // Auto-discover components if path provided
    if (this.options.componentsPath) {
      // Generate auto-generated-components.ts in the components dir (creates if missing)
      const count = generateLiveComponentsFile({ componentsDir: this.options.componentsPath })
      if (count >= 0) {
        liveLog(
          'lifecycle',
          null,
          `Generated auto-components file (${count} components) in ${this.options.componentsPath}`,
        )
      }

      // Runtime discovery — dynamically import and register all components
      await this.registry.autoDiscoverComponents(this.options.componentsPath)
    }

    const undeclared = process.env.NODE_ENV === 'production' ? [] : this.registry.undeclaredClientWrites()
    if (undeclared.length > 0) {
      logWarn(
        `[live] No 'static updatableFields' in: ${undeclared.join(', ')}. The browser cannot write any field of their state ` +
          `(before 0.13.0 it could write all of them). In each class, list the fields the screen writes ` +
          `(static updatableFields = ['name'] as const), or write 'static updatableFields = []' if it writes none. ` +
          `static updatableFields = '*' keeps the old behavior.`,
      )
    }

    this.silenceTimer = setInterval(() => this.closeSilent(), SILENCE_CHECK_MS)
    ;(this.silenceTimer as { unref?: () => void }).unref?.()

    // Register WebSocket handler
    const wsConfig: WebSocketConfig = {
      path: this.options.wsPath ?? DEFAULT_WS_PATH,
      onOpen: (ws) => this.handleOpen(ws),
      // Nunca rejeitam: os adapters não esperam a Promise, e no Node/Bun uma
      // rejeição sem tratamento encerra o processo.
      onMessage: (ws, message, isBinary) =>
        this.handleMessage(ws, message, isBinary).catch((error: unknown) =>
          logError('[LiveServer] message handler failed:', errorMessage(error)),
        ),
      onClose: (ws, code, reason) =>
        this.handleClose(ws, code, reason).catch((error: unknown) =>
          logError('[LiveServer] close handler failed:', errorMessage(error)),
        ),
      onError: (ws, error) => this.handleError(ws, error),
    }
    await this.transport.registerWebSocket(wsConfig)

    // Transporte SSE: as mesmas callbacks, outro meio físico.
    if (this.options.sse) {
      if (!this.transport.registerRawRoutes) {
        throw new Error(
          `[LiveServer] sse habilitado, mas o transporte ${this.transport.constructor?.name ?? ''} ` +
            `não implementa registerRawRoutes(). Atualize o adapter ou desligue { sse }.`,
        )
      }
      const sseOptions = this.options.sse === true ? {} : this.options.sse
      const { path: _wsPath, ...callbacks } = wsConfig
      this.sseHub = new SseConnectionHub(callbacks, {
        maxMessageSize: this.options.maxMessageSize ?? MAX_MESSAGE_SIZE,
        ...sseOptions,
      })
      await this.transport.registerRawRoutes(this.sseHub.routes())
      liveLog('lifecycle', null, `SSE transport enabled at ${this.sseHub.path}`)
    }

    // Transporte HTTP long-polling: mesmas callbacks, requisições comuns.
    if (this.options.http) {
      if (!this.transport.registerRawRoutes) {
        throw new Error(
          `[LiveServer] http habilitado, mas o transporte ${this.transport.constructor?.name ?? ''} ` +
            `não implementa registerRawRoutes(). Atualize o adapter ou desligue { http }.`,
        )
      }
      const httpOptions = this.options.http === true ? {} : this.options.http
      const { path: _p, ...pollCallbacks } = wsConfig
      this.httpPollingHub = new HttpPollingHub(pollCallbacks, {
        maxMessageSize: this.options.maxMessageSize ?? MAX_MESSAGE_SIZE,
        ...httpOptions,
      })
      await this.transport.registerRawRoutes(this.httpPollingHub.routes())
      liveLog('lifecycle', null, `HTTP polling transport enabled at ${this.httpPollingHub.path}`)
    }

    // Register HTTP routes
    if (this.options.httpPrefix !== false) {
      const prefix = this.options.httpPrefix ?? '/api/live'
      await this.transport.registerHttpRoutes(this.buildHttpRoutes(prefix).map((route) => this.protectRoute(route)))
    }

    // Cluster adapter startup
    if (this.options.cluster) {
      await this.options.cluster.start()
    }

    // Transport startup hook
    if (this.transport.start) {
      await this.transport.start()
    }

    liveLog(
      'lifecycle',
      null,
      `LiveServer started (ws: ${wsConfig.path}${this.options.cluster ? ', cluster: enabled' : ''})`,
    )
  }

  /**
   * End the SSE and long-polling sessions (close code 1001) and refuse new ones with 503.
   * `shutdown()` already does it. Call it before, when the HTTP server only runs its shutdown
   * hooks after the responses in progress have ended (Fastify's `onClose`).
   */
  closeHttpSessions(): void {
    this.sseHub?.closeAll()
    this.httpPollingHub?.closeAll()
  }

  /**
   * Graceful shutdown.
   */
  async shutdown(): Promise<void> {
    if (this.silenceTimer) clearInterval(this.silenceTimer)
    this.roomManager.closePresence()
    const closing = this.roomManager.closeSharedRooms()
    if (closing) await closing
    this.closeHttpSessions()
    this.registry.cleanup()
    this.connectionManager.shutdown()
    this.fileUploadManager.shutdown()
    this.stateSignature.shutdown()
    if (this.options.cluster) await this.options.cluster.shutdown()
    if (this.transport.shutdown) await this.transport.shutdown()
    liveLog('lifecycle', null, 'LiveServer shut down')
  }

  // ===== WebSocket Handlers =====

  private handleOpen(ws: GenericWebSocket): void {
    // Read origin before overwriting ws.data (adapter may have pre-set it)
    const origin = ws.data?.origin

    // Origin validation (CSRF protection)
    const allowedOrigins = this.options.allowedOrigins
    if (allowedOrigins && allowedOrigins.length > 0) {
      if (!origin || !allowedOrigins.includes(origin)) {
        liveLog('websocket', null, `Connection rejected: origin '${origin || 'none'}' not in allowedOrigins`)
        ws.close(4003, 'Origin not allowed')
        return
      }
    }

    const connectionId = this.options.generateId ? this.options.generateId() : defaultGenerateId()

    ws.data = {
      connectionId,
      components: new Map(),
      subscriptions: new Set(),
      connectedAt: new Date(),
      origin,
      visitorId: defaultGenerateId(),
    }

    try {
      this.connectionManager.registerConnection(ws, connectionId)
    } catch (error) {
      // Limite de conexões: recusa só esta. Lançar aqui derrubaria o processo no Express/Fastify.
      liveWarn('websocket', null, `Connection rejected: ${errorMessage(error)}`)
      ws.close(1013, 'Server is at capacity')
      return
    }

    const resumeToken = this.resumeTokenOf(ws)
    this.open.set(connectionId, {
      ws,
      resumeToken,
      lastSeen: Date.now(),
      usedAt: Date.now(),
      silenceLimit: 0,
      lanes: new MessageLanes(),
    })

    sendImmediate(
      ws,
      JSON.stringify({
        type: 'CONNECTION_ESTABLISHED',
        connectionId,
        resumeToken,
        // O cliente só espera a resposta a um ROOM_STATE_SET de um servidor que a manda.
        confirmsRoomWrites: true,
      }),
    )

    liveLog('websocket', null, `Connection opened: ${connectionId}`)
  }

  /** Encerra já, sem esperar o transporte notar que a rede do outro lado sumiu. */
  private async dropConnection({ ws }: OpenConnection, reason: string): Promise<void> {
    const cleaned = this.handleClose(ws, 4000, reason)
    try {
      ws.close(4000, reason)
    } catch {
      /* já caiu */
    }
    await cleaned
  }

  /** O cliente voltou de uma queda: a conexão anterior dele sai das salas na hora. */
  private async replaceConnection(ws: GenericWebSocket, token: unknown): Promise<void> {
    if (typeof token !== 'string') return
    this.resumeVisitor(ws, token)
    for (const previous of this.open.values()) {
      if (previous.resumeToken !== token || previous.ws === ws) continue
      return this.dropConnection(previous, 'Replaced by a newer connection')
    }
  }

  /** `<segredo>.<visitante>.<assinatura>`: a conexão nova prova quem era, também em outro servidor. */
  private resumeTokenOf(ws: GenericWebSocket): string {
    const text = `${randomToken()}.${ws.data.visitorId}`
    return `${text}.${this.stateSignature.signText(text)}`
  }

  /** O visitante sem login volta como a mesma pessoa. */
  private resumeVisitor(ws: GenericWebSocket, token: string): void {
    const [secret, visitorId, signature] = token.split('.')
    if (!visitorId || !signature || !this.stateSignature.verifyText(`${secret}.${visitorId}`, signature)) return
    ws.data.visitorId = visitorId
    const connection = this.open.get(ws.data.connectionId)
    if (!connection) return
    connection.resumeToken = this.resumeTokenOf(ws)
    sendImmediate(ws, JSON.stringify({ type: 'RESUME_TOKEN', resumeToken: connection.resumeToken }))
  }

  private closeSilent(): void {
    const now = Date.now()
    for (const connection of Array.from(this.open.values())) {
      const { silenceLimit, lastSeen } = connection
      if (silenceLimit === 0 || now - lastSeen <= silenceLimit) continue
      this.dropConnection(connection, 'No heartbeat').catch((error: unknown) =>
        logError('[LiveServer] close handler failed:', errorMessage(error)),
      )
    }
  }

  private async handleMessage(ws: GenericWebSocket, rawMessage: unknown, isBinary: boolean): Promise<void> {
    // Rate limit
    const connectionId = ws.data?.connectionId
    const connection = this.open.get(connectionId)
    if (connection) connection.lastSeen = Date.now()
    if (connectionId) {
      const limiter = this.rateLimiter.get(connectionId)
      if (!limiter.tryConsume()) {
        const requestId = refusedRequestId(rawMessage)
        sendImmediate(
          ws,
          JSON.stringify({ type: 'ERROR', error: 'Rate limit exceeded', code: 'RATE_LIMITED', requestId }),
        )
        return
      }
    }

    const maxSize = this.options.maxMessageSize ?? MAX_MESSAGE_SIZE

    // Binary protocol (file upload chunks)
    if (isBinary && (rawMessage instanceof ArrayBuffer || rawMessage instanceof Uint8Array)) {
      const buf =
        rawMessage instanceof Uint8Array
          ? (rawMessage.buffer.slice(
              rawMessage.byteOffset,
              rawMessage.byteOffset + rawMessage.byteLength,
            ) as ArrayBuffer)
          : rawMessage
      if (buf.byteLength > maxSize) {
        sendImmediate(ws, JSON.stringify({ type: 'ERROR', error: 'Message too large', code: 'INVALID_MESSAGE' }))
        return
      }
      try {
        const { header, data } = decodeBinaryChunk(buf)
        if (header.type === 'FILE_UPLOAD_CHUNK') {
          const chunkMessage: FileUploadChunkMessage = { ...header, data: '' }
          const progress = await this.fileUploadManager.receiveChunk(chunkMessage, data, ws.data?.connectionId)
          // ecoa o requestId: o client casa a resposta sem depender de heurística
          if (progress) sendImmediate(ws, JSON.stringify({ ...progress, requestId: header.requestId }))
        }
      } catch (error) {
        let requestId: string | undefined
        try {
          requestId = decodeBinaryChunk(buf).header.requestId
        } catch {
          /* header ilegível */
        }
        sendImmediate(
          ws,
          JSON.stringify({ type: 'ERROR', error: errorMessage(error), code: errorCode(error, 'INTERNAL'), requestId }),
        )
      }
      return
    }

    // JSON protocol — check size before parsing
    // Alguns adapters entregam frames já convertidos (`1`, `null`): só texto e bytes seguem.
    if (typeof rawMessage !== 'string' && !(rawMessage instanceof ArrayBuffer) && !ArrayBuffer.isView(rawMessage)) {
      sendImmediate(
        ws,
        JSON.stringify({
          type: 'ERROR',
          error: 'Invalid message: expected text or binary frame',
          code: 'INVALID_MESSAGE',
        }),
      )
      return
    }
    const str = typeof rawMessage === 'string' ? rawMessage : new TextDecoder().decode(rawMessage as ArrayBuffer)
    if (str.length > maxSize) {
      const requestId = refusedRequestId(str)
      sendImmediate(
        ws,
        JSON.stringify({ type: 'ERROR', error: 'Message too large', code: 'INVALID_MESSAGE', requestId }),
      )
      return
    }

    // Cheap pre-parse depth check — bail out before JSON.parse spends CPU on
    // a pathologically nested payload (10k '[' chars can pin the parser).
    // We count maximum opening-bracket nesting while ignoring brackets that
    // appear inside string literals. A negative limit disables the check.
    const depthLimit = this.options.maxJsonDepth ?? MAX_JSON_DEPTH
    if (depthLimit >= 0) {
      let depth = 0
      let max = 0
      let inString = false
      let escaped = false
      for (let i = 0; i < str.length; i++) {
        const ch = str.charCodeAt(i)
        if (escaped) {
          escaped = false
          continue
        }
        if (inString) {
          if (ch === 0x5c /* \\ */) escaped = true
          else if (ch === 0x22 /* " */) inString = false
          continue
        }
        if (ch === 0x22 /* " */) {
          inString = true
        } else if (ch === 0x7b /* { */ || ch === 0x5b /* [ */) {
          depth++
          if (depth > max) max = depth
          if (max > depthLimit) {
            sendImmediate(
              ws,
              JSON.stringify({
                type: 'ERROR',
                error: `JSON nesting too deep (max ${depthLimit})`,
                code: 'INVALID_MESSAGE',
                requestId: refusedRequestId(str),
              }),
            )
            return
          }
        } else if (ch === 0x7d /* } */ || ch === 0x5d /* ] */) {
          depth--
        }
      }
    }

    let parsed: unknown
    try {
      parsed = JSON.parse(str)
    } catch {
      sendImmediate(ws, JSON.stringify({ type: 'ERROR', error: 'Invalid JSON', code: 'INVALID_MESSAGE' }))
      return
    }

    // Reject non-object root values (null, numbers, strings, arrays, booleans).
    // Valid LiveMessages are always objects — a bare value cannot be dispatched
    // and reading `.payload` on it would throw.
    if (!isRecord(parsed)) {
      sendImmediate(
        ws,
        JSON.stringify({ type: 'ERROR', error: 'Invalid message: expected object', code: 'INVALID_MESSAGE' }),
      )
      return
    }

    // Strip prototype pollution keys from payload
    if (parsed.payload) {
      parsed.payload = sanitizePayload(parsed.payload)
    }

    // Validação de forma: cada tipo de mensagem precisa ter os campos que o
    // handler lê. Mensagem malformada → ERROR 'Invalid message' (nunca exceção).
    // Heartbeat do cliente: sem a resposta ele não distingue conexão ociosa de conexão morta.
    if (parsed.type === 'PING') {
      const requestId = typeof parsed.requestId === 'string' ? parsed.requestId : undefined
      const { every } = parsed
      if (connection && typeof every === 'number' && every > 0) {
        connection.silenceLimit = Math.max(every * 4, MIN_SILENCE_MS)
      }
      sendImmediate(ws, JSON.stringify({ type: 'PONG', requestId }))
      return
    }

    if (parsed.type === 'CONNECTION_REPLACE') {
      const replace = () => this.replaceConnection(ws, parsed.token)
      if (connection) await this.enqueue(ws, connection.lanes, 'global', 0, () => this.guard(ws, {}, replace))
      else await replace()
      return
    }

    const validation = parseClientMessage(parsed)
    if (!validation.ok) {
      if (validation.reason === 'unknown-type') {
        // Mesmo comportamento de antes: tipo desconhecido → MESSAGE_RESPONSE de falha.
        const response: WebSocketResponse = {
          type: 'MESSAGE_RESPONSE',
          componentId: validation.envelope.componentId,
          success: false,
          error: 'Unknown message type',
          code: 'INVALID_MESSAGE',
          requestId: validation.envelope.requestId,
        }
        sendImmediate(ws, JSON.stringify(response))
        return
      }
      sendImmediate(
        ws,
        JSON.stringify({
          type: 'ERROR',
          componentId: validation.envelope.componentId,
          success: false,
          error: `Invalid message: ${validation.error}`,
          code: 'INVALID_MESSAGE',
          requestId: validation.envelope.requestId,
        }),
      )
      return
    }
    const { message } = validation
    if (connection && USER_MESSAGES.has(message.type)) connection.usedAt = Date.now()
    const lanes = connection?.lanes
    if (!lanes) return this.dispatch(ws, message)

    const kind = ws.ordered ? laneOf(message) : socketLaneOf(message)
    if (!ws.ordered && kind === 'free' && !lanes.holding) return this.dispatch(ws, message)
    // A mensagem é de quem estava logado quando ela foi enviada, mesmo que rode depois de uma troca.
    // O que chega durante um AUTH já é do usuário novo: a identidade é lida quando a vez dele passa.
    let sender: string | undefined
    const accepted = await this.enqueue(
      ws,
      lanes,
      kind,
      str.length,
      () =>
        this.guard(ws, message, async () => {
          if (kind !== 'global' && sender !== undefined && sender !== ws.data.authContext?.session?.id) {
            throw new LiveError('AUTH_DENIED', 'AUTH_DENIED: the user changed before this message was processed')
          }
          await this.dispatch(ws, message)
        }),
      () => {
        sender = ws.data.authContext?.session?.id
      },
    )
    if (!accepted) this.refuse(ws, message, new LiveError('RATE_LIMITED', 'Too many messages waiting'))
  }

  /** `false` se a fila está cheia. Em SSE e HTTP responde ao aceitar a mensagem; no WebSocket, depois de atendê-la. */
  private enqueue(
    ws: GenericWebSocket,
    lanes: MessageLanes,
    kind: LaneKind,
    bytes: number,
    run: () => Promise<void>,
    enter?: () => void,
  ): Promise<boolean> {
    if (ws.ordered) return Promise.resolve(lanes.add(kind, bytes, run, enter))
    return new Promise((resolve) => {
      const accepted = lanes.add(kind, bytes, () => run().finally(() => resolve(true)), enter)
      if (!accepted) resolve(false)
    })
  }

  /** Nunca rejeita: o erro vira resposta. */
  private async guard(ws: GenericWebSocket, envelope: Envelope, run: () => Promise<void>): Promise<void> {
    try {
      await run()
    } catch (error) {
      this.refuse(ws, envelope, error)
    }
  }

  private refuse(ws: GenericWebSocket, { componentId, requestId }: Envelope, error: unknown): void {
    sendImmediate(
      ws,
      JSON.stringify({
        type: 'ERROR',
        componentId,
        error: errorMessage(error),
        code: errorCode(error, 'INTERNAL'),
        requestId,
      }),
    )
  }

  private async dispatch(ws: GenericWebSocket, message: ClientMessage): Promise<void> {
    try {
      // Só roda com o acesso já reavaliado.
      const identityChange = this.identityChanges.get(ws)
      if (identityChange) await identityChange
      switch (message.type) {
        // Auth message
        case 'AUTH': {
          const turn = (this.authTurns.get(ws)?.asked ?? 0) + 1
          this.authTurns.set(ws, { applied: 0, ...this.authTurns.get(ws), asked: turn })
          const authContext = await this.authManager.authenticate(message.payload || {})
          const turns = this.authTurns.get(ws)
          if (turns && turns.applied > turn) {
            // Um login ou logout pedido depois deste já valeu: a resposta é quem está na conexão.
            this.sendIdentity(ws, ws.data?.authContext ?? ANONYMOUS_CONTEXT, message.requestId)
            return
          }
          if (turns) turns.applied = turn
          const previous = ws.data?.authContext ?? ANONYMOUS_CONTEXT
          if (ws.data) {
            this.setIdentity(ws, authContext)
            if (authContext !== previous) await this.applyIdentity(ws)
          }
          this.sendIdentity(ws, authContext, message.requestId)
          return
        }

        // Room messages
        case 'ROOM_JOIN':
        case 'ROOM_LEAVE':
        case 'ROOM_EMIT':
        case 'ROOM_STATE_SET':
        case 'ROOM_STATE_GET':
          await this.handleRoomMessage(ws, message)
          return

        // File upload messages
        case 'FILE_UPLOAD_START': {
          const result = await this.startUpload(ws, message)
          sendImmediate(
            ws,
            JSON.stringify({
              type: 'FILE_UPLOAD_START_RESPONSE',
              componentId: message.componentId,
              uploadId: isRecord(message.payload) ? message.payload.uploadId : undefined,
              success: result.success,
              error: result.error,
              code: result.code,
              requestId: message.requestId,
            }),
          )
          return
        }

        case 'FILE_UPLOAD_CHUNK': {
          const progress = await this.fileUploadManager.receiveChunk(message, null, ws.data?.connectionId)
          if (progress) sendImmediate(ws, JSON.stringify({ ...progress, requestId: message.requestId }))
          return
        }

        case 'FILE_UPLOAD_COMPLETE': {
          const result = await this.fileUploadManager.completeUpload(message, ws.data?.connectionId)
          sendImmediate(ws, JSON.stringify({ ...result, requestId: message.requestId }))
          return
        }

        // Component rehydration
        case 'COMPONENT_REHYDRATE': {
          const identity = ws.data?.authContext
          if (message.payload.listOps && ws.data) ws.data.listOps = true
          if (this.needsRoomAccess(message.payload.room)) await this.assertRoomAccess(ws, message.payload.room)
          const result = await this.registry.rehydrateComponent(
            message.componentId,
            message.payload.component,
            message.payload.signedState,
            ws,
            {
              room: message.payload.room,
              // userId do cliente é ignorado — só o da autenticação da conexão.
              userId: ws.data?.authContext?.authenticated ? ws.data.authContext.session?.id : undefined,
            },
          )
          await this.recheckRooms(ws, identity)
          sendImmediate(
            ws,
            JSON.stringify({
              type: 'COMPONENT_REHYDRATED',
              componentId: message.componentId,
              success: result.success,
              result: result.success
                ? { newComponentId: result.newComponentId, initialState: result.initialState }
                : undefined,
              error: result.error,
              code: result.code,
              requestId: message.requestId,
            }),
          )
          return
        }

        // Delegate to registry (mount / unmount / action / property update)
        default: {
          const identity = ws.data?.authContext
          if (message.type === 'COMPONENT_MOUNT' && message.payload.listOps && ws.data) ws.data.listOps = true
          if (message.type === 'COMPONENT_MOUNT' && this.needsRoomAccess(message.payload.room)) {
            await this.assertRoomAccess(ws, message.payload.room)
          }
          const result = await this.registry.handleMessage(ws, message)
          if (message.type === 'COMPONENT_MOUNT') await this.recheckRooms(ws, identity)

          if (result !== null) {
            const response: WebSocketResponse = {
              type: message.type === 'CALL_ACTION' ? 'ACTION_RESPONSE' : 'MESSAGE_RESPONSE',
              componentId: message.componentId,
              success: result.success,
              result: result.result,
              error: result.error,
              code: result.code,
              requestId: message.requestId,
            }
            sendImmediate(ws, JSON.stringify(response))
          }
        }
      }
    } catch (error) {
      this.refuse(ws, message, error)
    }
  }

  private setIdentity(ws: GenericWebSocket, authContext: LiveAuthContext): void {
    ws.data.authContext = authContext
    // userId da conexão vem EXCLUSIVAMENTE da autenticação (quota de upload etc.)
    ws.data.userId = authContext.authenticated ? authContext.session?.id : undefined
  }

  private sendIdentity(ws: GenericWebSocket, { authenticated, session }: LiveAuthContext, requestId?: string): void {
    sendImmediate(
      ws,
      JSON.stringify({
        type: 'AUTH_RESPONSE',
        success: authenticated,
        payload: authenticated ? { authenticated, session } : { authenticated, error: 'Authentication failed' },
        requestId,
      }),
    )
  }

  /**
   * Confere de novo o login das conexões abertas, com `refresh()` do provider que o aceitou. Chame quando
   * uma sessão acabar ou os papéis de alguém mudarem: quem perdeu o acesso é desmontado, os demais passam a
   * ver o `$auth` novo. `where` escolhe os logins; sem ela, todos.
   *
   *   await liveServer.refreshAuth((auth) => auth.session?.id === userId)
   */
  async refreshAuth(where: (auth: LiveAuthContext) => boolean = () => true): Promise<void> {
    for (const { ws, usedAt } of Array.from(this.open.values())) {
      const auth = ws.data?.authContext
      if (!auth?.authenticated || !where(auth)) continue
      try {
        const current = await this.authManager.refresh(auth, usedAt)
        // Durante a espera ela pode ter caído ou entrado com outra conta.
        if (current === auth || ws.data.authContext !== auth || !this.open.has(ws.data.connectionId)) continue
        this.setIdentity(ws, current)
        await this.applyIdentity(ws)
        this.sendIdentity(ws, current)
      } catch (error) {
        logError('[LiveServer] refreshAuth failed:', errorMessage(error))
      }
    }
  }

  /** Reavalia os componentes da conexão com o usuário novo; as mensagens seguintes esperam. */
  private async applyIdentity(ws: GenericWebSocket): Promise<void> {
    const change = this.registry.reauthorizeConnection(ws).then((unmounted) => {
      for (const id of unmounted) this.fileUploadManager.cancelConnectionUploads(ws.data.connectionId, id)
      return this.reauthorizeRooms(ws)
    })
    this.identityChanges.set(ws, change)
    try {
      await change
    } finally {
      if (this.identityChanges.get(ws) === change) this.identityChanges.delete(ws)
    }
  }

  /** Só para um componente desta conexão (que já passou por `static auth`) que declare `static upload`. */
  private async startUpload(
    ws: GenericWebSocket,
    message: ClientMessageOf<'FILE_UPLOAD_START'>,
  ): Promise<{ success: boolean; error?: string; code?: AnyLiveErrorCode }> {
    const { componentId } = message
    const component = componentId ? ws.data?.components?.get(componentId) : undefined
    if (!component) {
      return {
        success: false,
        error: 'Component not found for upload: send the componentId of a component mounted on this connection',
        code: 'COMPONENT_NOT_FOUND',
      }
    }
    const { upload, componentName, name } = component.constructor as LiveComponentClass
    if (!upload) {
      return {
        success: false,
        error:
          `'${componentName || name}' does not accept uploads. ` +
          `Declare 'static upload = true' (or '{ maxSize, types }') in the component class to allow them.`,
        code: 'UPLOAD_DENIED',
      }
    }
    const { connectionId, userId } = ws.data
    const result = await this.fileUploadManager.startUpload(message, userId, connectionId, {
      ...(upload === true ? {} : upload),
      remoteAddress: ws.remoteAddress ?? '',
    })
    // Caiu durante o await: os uploads dela já tinham sido cancelados.
    if (!this.open.has(connectionId)) this.fileUploadManager.cancelConnectionUploads(connectionId)
    return result
  }

  private async handleClose(ws: GenericWebSocket, _code: number, _reason: string): Promise<void> {
    const connectionId = ws.data?.connectionId
    // Já encerrada por `dropConnection`: este é o aviso atrasado do transporte.
    if (connectionId) {
      const connection = this.open.get(connectionId)
      if (!connection) return
      this.open.delete(connectionId)
      connection.lanes.close()
    }
    const componentCount = ws.data?.components?.size || 0

    // Clean up rooms for each componentId (NOT connectionId — rooms are keyed by componentId)
    const shared: string[] = []
    if (ws.data?.components) {
      for (const componentId of ws.data.components.keys()) {
        if (this.registry.isSharedBeyond(componentId, ws)) shared.push(componentId)
        else await this.roomManager.cleanupComponent(componentId as string)
      }
    }
    this.registry.cleanupConnection(ws)
    // As outras conexões podem ter caído durante os awaits acima.
    for (const componentId of shared) {
      if (!this.registry.getComponent(componentId)) await this.roomManager.cleanupComponent(componentId)
    }
    if (connectionId) {
      this.connectionManager.cleanupConnection(connectionId)
      this.rateLimiter.remove(connectionId)
      // Uploads em andamento desta conexão liberam memória imediatamente.
      this.fileUploadManager.cancelConnectionUploads(connectionId)
    }

    liveLog('websocket', null, `Connection closed: ${connectionId} (${componentCount} components)`)
  }

  private handleError(_ws: GenericWebSocket, error: Error): void {
    logError(`[LiveServer] WebSocket error:`, errorMessage(error))
  }

  // ===== Room Message Router =====

  /**
   * `payload.room` do mount entra na sala sozinho, então vale a regra de `ROOM_JOIN`.
   * Sala com classe fica de fora: nela só se entra pelo servidor.
   */
  private needsRoomAccess(roomId: string | undefined): roomId is string {
    return !!roomId && this.authManager.hasProviders() && !this.roomManager.isTypedRoom(roomId)
  }

  /**
   * Repete `authorizeRoom` para as salas que o cliente pediu (ROOM_JOIN ou `room` do mount).
   * As que o servidor escolheu com `$room().join()`, com ou sem classe, são decisão da action.
   * Sai das negadas; na do mount, volta se o usuário anterior não podia e este pode.
   */
  private async reauthorizeRooms(ws: GenericWebSocket): Promise<void> {
    if (!this.authManager.hasProviders()) return
    const auth = ws.data.authContext ?? ANONYMOUS_CONTEXT
    const checks: Promise<void>[] = []
    for (const [id, component] of ws.data.components) {
      const asked = this.roomManager
        .getComponentRooms(id)
        .filter((roomId) => ws.data.rooms?.has(roomId) && component._wasRoomAsked(roomId))
      if (component.room) asked.push(component.room)
      for (const roomId of new Set(asked)) {
        if (!this.needsRoomAccess(roomId)) continue
        checks.push(
          this.authManager.authorizeRoom(auth, roomId).then(async ({ allowed }) => {
            // Mudou outra vez durante a resposta: essa mudança confere de novo.
            if ((ws.data.authContext ?? ANONYMOUS_CONTEXT) !== auth) return
            if (allowed) await component._readmitRoom(roomId, ws)
            else await component._refuseRoom(roomId, ws)
          }),
        )
      }
    }
    await Promise.all(checks)
  }

  /** O usuário mudou enquanto a entrada (`before`) era processada: a conferência da troca ainda não a via. */
  private async recheckRooms(ws: GenericWebSocket, before: LiveAuthContext | undefined): Promise<void> {
    if (ws.data?.authContext !== before) await this.reauthorizeRooms(ws)
  }

  private async assertRoomAccess(ws: GenericWebSocket, roomId: string): Promise<void> {
    const access = await this.authManager.authorizeRoom(ws.data?.authContext || ANONYMOUS_CONTEXT, roomId)
    // AUTH_DENIED: é o código que faz os clientes tentarem de novo depois do login.
    if (!access.allowed) throw new LiveError('AUTH_DENIED', access.reason || 'Room access denied')
  }

  private async handleRoomMessage(ws: GenericWebSocket, message: RoomClientMessage): Promise<void> {
    const { componentId, roomId } = message

    // Posse: toda operação de sala age EM NOME de um componente — ele precisa
    // ser desta conexão. Sem isso, um cliente emitia/saía da sala como outro
    // (componentIds vazam em broadcasts).
    if (!componentId || !ws.data?.components?.has(componentId)) {
      sendImmediate(
        ws,
        JSON.stringify({
          type: 'ERROR',
          componentId,
          error: 'Component not found',
          code: 'COMPONENT_NOT_FOUND',
          requestId: message.requestId,
        }),
      )
      return
    }

    switch (message.type) {
      case 'ROOM_JOIN': {
        // Block client join for LiveRoom-backed rooms (must use server-side $room().join())
        if (this.roomRegistry.resolveFromId(roomId)) {
          sendImmediate(
            ws,
            JSON.stringify({
              type: 'ERROR',
              componentId,
              error: 'Room requires server-side join via component action',
              code: 'ROOM_DENIED',
              requestId: message.requestId,
            }),
          )
          break
        }

        const identity = ws.data.authContext
        // Per-connection room limit
        const connRooms = ws.data?.rooms
        if (connRooms && connRooms.size >= MAX_ROOMS_PER_CONNECTION) {
          sendImmediate(
            ws,
            JSON.stringify({
              type: 'ERROR',
              componentId,
              error: 'Room limit exceeded',
              code: 'ROOM_DENIED',
              requestId: message.requestId,
            }),
          )
          break
        }

        // Auth: check if auth provider allows joining this room
        if (this.authManager.hasProviders()) {
          const authContext = ws.data?.authContext
          const authResult = await this.authManager.authorizeRoom(authContext || ANONYMOUS_CONTEXT, roomId)
          if (!authResult.allowed) {
            sendImmediate(
              ws,
              JSON.stringify({
                type: 'ERROR',
                componentId,
                error: authResult.reason || 'Room access denied',
                code: 'ROOM_DENIED',
                requestId: message.requestId,
              }),
            )
            break
          }
          // O componente pode ter sido desmontado durante o await: entrar agora deixaria um membro fantasma.
          if (!ws.data.components.has(componentId)) {
            sendImmediate(
              ws,
              JSON.stringify({
                type: 'ERROR',
                componentId,
                error: 'Component not found',
                code: 'COMPONENT_NOT_FOUND',
                requestId: message.requestId,
              }),
            )
            break
          }
        }

        const result = await this.roomManager.joinRoom(componentId, roomId, ws, message.payload?.initialState)

        if ('rejected' in result && result.rejected) {
          sendImmediate(
            ws,
            JSON.stringify({
              type: 'ERROR',
              componentId,
              error: result.reason,
              code: 'ROOM_DENIED',
              requestId: message.requestId,
            }),
          )
          break
        }

        // Track rooms per connection (ws.data existe: a posse do componente foi checada acima)
        if (ws.data) {
          if (!ws.data.rooms) ws.data.rooms = new Set<string>()
          ws.data.rooms.add(roomId)
        }

        sendImmediate(
          ws,
          JSON.stringify({
            type: 'ROOM_JOINED',
            componentId,
            payload: { roomId, state: result.state },
            requestId: message.requestId,
          }),
        )
        this.registry.getComponent(componentId)?._roomChanged(roomId, true)
        await this.recheckRooms(ws, identity)
        break
      }
      case 'ROOM_LEAVE':
        // A sala só sai de `ws.data.rooms` com o último componente da conexão: os outros ainda são conferidos no logout.
        await this.roomManager.leaveRoom(componentId, roomId)
        sendImmediate(
          ws,
          JSON.stringify({
            type: 'ROOM_LEFT',
            componentId,
            payload: { roomId },
            requestId: message.requestId,
          }),
        )
        this.registry.getComponent(componentId)?._roomChanged(roomId, false)
        break
      case 'ROOM_EMIT': {
        // Security: must be a member of the room to emit
        if (!this.roomManager.isInRoom(componentId, roomId)) {
          sendImmediate(
            ws,
            JSON.stringify({
              type: 'ERROR',
              componentId,
              error: 'Not a member of this room',
              code: 'ROOM_DENIED',
              requestId: message.requestId,
            }),
          )
          break
        }
        if (!this.roomManager.canClientEmit(roomId, message.payload.event)) {
          sendImmediate(
            ws,
            JSON.stringify({
              type: 'ERROR',
              componentId,
              error: message.payload.event.startsWith('$')
                ? `Clients cannot emit '${message.payload.event}': names that start with $ belong to the framework`
                : `Clients cannot emit '${message.payload.event}' in this room (not in clientEvents)`,
              code: 'ROOM_DENIED',
              requestId: message.requestId,
            }),
          )
          break
        }
        this.roomManager.emitToRoom(roomId, message.payload.event, message.payload.data, componentId, ws)
        break
      }
      case 'ROOM_STATE_SET': {
        // Security: must be a member of the room
        if (!this.roomManager.isInRoom(componentId, roomId)) {
          sendImmediate(
            ws,
            JSON.stringify({
              type: 'ERROR',
              componentId,
              error: 'Not a member of this room',
              code: 'ROOM_DENIED',
              requestId: message.requestId,
            }),
          )
          break
        }
        // Security: block client writes when serverOnlyState is enabled
        if (this.roomManager.isServerOnlyState(roomId)) {
          sendImmediate(
            ws,
            JSON.stringify({
              type: 'ERROR',
              componentId,
              error: 'Room state is server-only',
              code: 'ROOM_DENIED',
              requestId: message.requestId,
            }),
          )
          break
        }
        // Use the client-facing variant: filters $-prefix + prototype-pollution
        // keys so the client can't inject server-only fields into shared room state.
        const changes = this.roomManager.setRoomStateFromClient(roomId, message.payload.state, componentId, ws)
        // Confirma a quem escreveu (o aviso da sala não vai para ele). Sem `await` no meio: o lugar da
        // resposta na fila da conexão diz quais escritas dos outros vieram antes e quais vieram depois.
        // Clientes até a 0.13.0 não mandam `requestId` aqui, e não recebem nada.
        if (message.requestId) {
          sendImmediate(
            ws,
            JSON.stringify({
              type: 'ROOM_STATE',
              componentId,
              roomId,
              event: '$state:update',
              data: { state: changes ?? {} },
              timestamp: Date.now(),
              requestId: message.requestId,
            }),
          )
        }
        break
      }
      case 'ROOM_STATE_GET': {
        // Security: must be a member of the room to read state
        if (!this.roomManager.isInRoom(componentId, roomId)) {
          sendImmediate(
            ws,
            JSON.stringify({
              type: 'ERROR',
              componentId,
              error: 'Not a member of this room',
              code: 'ROOM_DENIED',
              requestId: message.requestId,
            }),
          )
          break
        }
        const state = this.roomManager.getRoomState(roomId)
        sendImmediate(
          ws,
          JSON.stringify({
            type: 'ROOM_STATE',
            componentId,
            payload: { roomId, state },
            requestId: message.requestId,
          }),
        )
        break
      }
    }
  }

  // ===== HTTP Monitoring Routes =====

  private protectRoute(route: HttpRouteDefinition): HttpRouteDefinition {
    const { authorizeHttp } = this.options
    return {
      ...route,
      handler: async (request) => {
        if (await authorizeHttp?.(request)) return route.handler(request)
        const error = authorizeHttp
          ? 'Not authorized.'
          : 'Disabled. Pass `authorizeHttp` to LiveServer to choose who can use this route.'
        return { status: 403, body: { success: false, error } }
      },
    }
  }

  private buildHttpRoutes(prefix: string): HttpRouteDefinition[] {
    return [
      {
        method: 'GET',
        path: `${prefix}/stats`,
        handler: () => ({
          body: {
            components: this.registry.getStats(),
            rooms: this.roomManager.getStats(),
            connections: this.connectionManager.getSystemStats(),
            uploads: this.fileUploadManager.getStats(),
            performance: this.performanceMonitor.getStats(),
          },
        }),
        metadata: {
          tags: ['Live'],
          summary: 'Estatísticas do servidor Live',
          description:
            'Componentes montados, salas com seus membros, conexões, uploads e desempenho. Só responde a quem `authorizeHttp` aceitar.',
        },
      },
      {
        method: 'GET',
        path: `${prefix}/components`,
        handler: () => ({
          body: { names: this.registry.getRegisteredComponentNames() },
        }),
        metadata: {
          tags: ['Live'],
          summary: 'Listar componentes registrados',
          description: 'Nomes dos Live Components que o servidor conhece. Só responde a quem `authorizeHttp` aceitar.',
        },
      },
      {
        method: 'POST',
        path: `${prefix}/rooms/:roomId/messages`,
        handler: (req) => {
          const roomId = req.params.roomId!
          this.roomManager.emitToRoom(roomId, 'message:new', req.body)
          return { body: { success: true, roomId } }
        },
        metadata: {
          tags: ['Live'],
          summary: 'Publicar mensagem na sala',
          description:
            'Emite o corpo como evento `message:new` para todos na sala. Só responde a quem `authorizeHttp` aceitar.',
        },
      },
      {
        method: 'POST',
        path: `${prefix}/rooms/:roomId/emit`,
        handler: (req) => {
          const roomId = req.params.roomId!
          const body: Record<string, unknown> = isRecord(req.body) ? req.body : {}
          if (typeof body.event !== 'string') {
            return { status: 400, body: { success: false, error: 'event must be a string' } }
          }
          const event = body.event
          this.roomManager.emitToRoom(roomId, event, body.data)
          return { body: { success: true, roomId, event } }
        },
        metadata: {
          tags: ['Live'],
          summary: 'Emitir evento na sala',
          description: 'Corpo: `{ "event": "nome", "data": ... }`. Só responde a quem `authorizeHttp` aceitar.',
        },
      },
    ]
  }
}
