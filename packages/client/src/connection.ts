// @fluxstack/live/client - Connection Manager
//
// Conexão agnóstica de framework E de transporte: auto-reconnect, heartbeat,
// request-response e roteamento por componente. O transporte (WebSocket, SSE
// ou custom) é plugável — ver ./transports.ts.

import type { WebSocketResponse } from '@fluxstack/live'
import { isLiveError, LiveError, responseError } from './errors'
import { generateId } from './generateId'
import {
  clientMessages,
  isRecord,
  readAuthPayload,
  readMountResult,
  readRehydrateResult,
  type LiveOutgoingMessage,
  type OutgoingMessageOf,
} from './protocol'
import {
  createClientTransport,
  resolveTransportEndpoints,
  WebSocketClientTransport,
  type ClientTransport,
  type ClientTransportEndpoints,
  type ClientTransportKind,
  type ClientTransportOption,
  type ClientTransportMode,
  type ClientTransportFactory,
  resolveTransportChain,
} from './transports'

/**
 * Deep-freeze a session mirror so client code cannot mutate fields locally.
 * The server-side `AuthenticatedContext` is already frozen — this mirrors
 * that guarantee on the client so accidental writes
 * (`proxy.$auth.session.plan = 'enterprise'`) throw in strict mode instead
 * of silently corrupting the shared reference.
 *
 * The deep walk is bounded (depth 8) — auth sessions are leaf-ish objects,
 * not arbitrary graphs, so this is cheap.
 */
function deepFreezeSession(s: unknown, depth = 0): unknown {
  if (s === null || typeof s !== 'object' || depth > 8) return s
  if (Object.isFrozen(s)) return s
  for (const key of Object.keys(s as Record<string, unknown>)) {
    deepFreezeSession((s as Record<string, unknown>)[key], depth + 1)
  }
  return Object.freeze(s)
}

/** Congela o espelho da sessão (a forma já foi validada por `readAuthPayload`). */
function freezeSession(session: Record<string, unknown> | null): Record<string, unknown> | null {
  deepFreezeSession(session)
  return session
}

/** Chave de correlação de upload de uma mensagem enviada (ver `uploadAliases`). */
function uploadAliasOf(message: unknown): string | undefined {
  if (!isRecord(message) || typeof message.uploadId !== 'string') return undefined
  if (message.type === 'FILE_UPLOAD_CHUNK' && typeof message.chunkIndex === 'number') {
    return `${message.uploadId}:${message.chunkIndex}`
  }
  if (message.type === 'FILE_UPLOAD_COMPLETE') return `${message.uploadId}:complete`
  return undefined
}

/** Header JSON de um chunk binário: `[u32 LE tamanho][JSON][dados]` (ver createBinaryChunkMessage). */
function readBinaryChunkHeader(data: ArrayBuffer): unknown {
  try {
    if (data.byteLength < 4) return undefined
    const len = new DataView(data).getUint32(0, true)
    if (4 + len > data.byteLength) return undefined
    return JSON.parse(new TextDecoder().decode(new Uint8Array(data, 4, len)))
  } catch {
    return undefined
  }
}

function toError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error))
}

/** Auth credentials to send during WebSocket connection */
export interface LiveAuthOptions {
  /** JWT or opaque token */
  token?: string
  /** Provider name (if multiple auth providers configured) */
  provider?: string
  /** Additional credentials (publicKey, signature, etc.) */
  [key: string]: unknown
}

/**
 * Função chamada a cada conexão para obter as credenciais. Necessária quando elas valem uma vez só
 * (assinatura com nonce) ou vencem: o mesmo objeto seria recusado depois de uma queda.
 */
export type LiveAuthFactory = () => LiveAuthOptions | undefined | Promise<LiveAuthOptions | undefined>

/** Credenciais fixas ou obtidas a cada conexão. */
export type LiveAuthSource = LiveAuthOptions | LiveAuthFactory

const hasAny = (auth: LiveAuthOptions | undefined): auth is LiveAuthOptions =>
  !!auth && Object.values(auth).some(Boolean)

/** Como `Required`, mas também remove o `| undefined` explícito (valores já com default aplicado). */
type Resolved<T> = { [K in keyof T]-?: Exclude<T[K], undefined> }

export interface LiveConnectionOptions {
  /** WebSocket URL. Auto-detected from window.location if omitted. */
  url?: string | undefined
  /**
   * Transporte: 'websocket' (padrão), 'sse' (Server-Sent Events + POST HTTP),
   * 'http' (long-polling + POST), 'auto' (= ['websocket', 'sse', 'http']),
   * uma lista em ordem de preferência (ex.: ['sse', 'http']) — desce para o
   * próximo se o atual nunca abrir — ou uma fábrica custom.
   */
  transport?: ClientTransportOption | undefined
  /** URL base do SSE. Default: derivada de `url` (`/api/live/ws` → `/api/live/sse`). */
  sseUrl?: string | undefined
  /** URL base do HTTP long-polling. Default: derivada de `url` (`/api/live/ws` → `/api/live/http`). */
  httpUrl?: string | undefined
  /** Credentials sent on every connection. Pass a function (sync or async) to create them each time. */
  auth?: LiveAuthSource | undefined
  /** Auto-connect on creation. Default: true */
  autoConnect?: boolean | undefined
  /** Reconnect interval in ms. Default: 1000 */
  reconnectInterval?: number | undefined
  /** Max reconnect attempts. Default: Infinity (keeps trying) */
  maxReconnectAttempts?: number | undefined
  /** Heartbeat interval in ms. Default: 30000 */
  heartbeatInterval?: number | undefined
  /** Enable debug logging. Default: false */
  debug?: boolean | undefined
  /**
   * Over HTTP/1.1 the browser opens at most 6 connections to a site, all tabs together, and each
   * tab on SSE or long-polling holds one: the 7th tab would never load. With this on, at most 4 tabs
   * of the site keep a streaming connection and the others use WebSocket, which does not count
   * against that limit. Nothing changes when the page came over HTTP/2 or 3, or with a custom
   * transport.
   * Default: true
   */
  http1TabLimit?: boolean | undefined
}

/** HTTP/1.1: das 6 conexões por site, 4 podem ficar presas em stream; sobram 2 para os pedidos. */
const STREAM_SLOTS = 4

/**
 * Pega uma das vagas de stream do site, pela Web Locks API: o navegador solta a vaga sozinho
 * quando a aba fecha, sem as abas conversarem. Devolve como soltar a vaga, ou `null` se não há.
 */
async function takeStreamSlot(): Promise<(() => void) | null> {
  for (let slot = 1; slot <= STREAM_SLOTS; slot++) {
    const release = await new Promise<(() => void) | null>((resolve, reject) => {
      navigator.locks
        .request(`fluxstack-live-stream-${slot}`, { ifAvailable: true }, (lock) => {
          if (!lock) return resolve(null)
          // A vaga fica presa enquanto esta promessa não resolver.
          return new Promise<void>((free) => resolve(free))
        })
        .catch(reject)
    })
    if (release) return release
  }
  return null
}

/**
 * Por qual protocolo a página veio: `http/1.1`, `h2`, `h3`, ou `''` quando o navegador não diz. Uma
 * página servida do cache do navegador (304, voltar) não diz; aí vale o de um arquivo do mesmo
 * endereço que tenha vindo da rede. Sem saber, conta como HTTP/1.1: errar para esse lado só troca
 * SSE por WebSocket numa aba; errar para o outro deixa a 7ª aba sem carregar.
 */
function pageProtocol(): string {
  const [navigation] = performance.getEntriesByType('navigation') as PerformanceNavigationTiming[]
  if (navigation?.nextHopProtocol) return navigation.nextHopProtocol
  const origin = `${location.protocol}//${location.host}/`
  const fromNetwork = (performance.getEntriesByType('resource') as PerformanceResourceTiming[]).find(
    (entry) => entry.nextHopProtocol && entry.name.startsWith(origin),
  )
  return fromNetwork?.nextHopProtocol ?? ''
}

/** Auth state exposed to the client */
export interface LiveClientAuth {
  authenticated: boolean
  /** Session data from the server. Shape defined by your LiveAuthProvider. */
  session: Record<string, unknown> | null
}

/**
 * O que decide o acesso de quem está logado: a conta, os papéis e as permissões. `null` = ninguém. Mudou? Vale pedir de
 * novo o que foi recusado por falta de acesso.
 */
export function accessOf(authenticated: boolean, session: LiveClientAuth['session']): string | null {
  return authenticated ? JSON.stringify([session?.id, session?.roles, session?.permissions]) : null
}

export interface LiveConnectionState {
  connected: boolean
  /** transporte em uso ('websocket' | 'sse' | custom) — null antes de conectar */
  transport: ClientTransportKind | null
  connecting: boolean
  error: string | null
  connectionId: string | null
  authenticated: boolean
  /** Auth context with session data */
  auth: LiveClientAuth
}

type StateChangeCallback = (state: LiveConnectionState) => void
type ComponentCallback = (message: WebSocketResponse) => void

/** Callbacks por componentId. Um id pode ter vários: singleton usado mais de uma vez na página. */
type CallbackMap<T> = Map<string, Set<{ callback: T }>>

function addCallback<T>(map: CallbackMap<T>, id: string, callback: T) {
  const entry = { callback }
  const entries = map.get(id) ?? new Set()
  entries.add(entry)
  map.set(id, entries)
  return {
    active: () => entries.has(entry) && map.get(id) === entries,
    remove: () => {
      entries.delete(entry)
      if (entries.size === 0 && map.get(id) === entries) map.delete(id)
    },
  }
}

/**
 * Mensagens para um componente que ainda não registrou callback ficam
 * guardadas por pouco tempo e são entregues no `registerComponent`.
 *
 * Por quê: o servidor envia (e dá flush) nos eventos do componente ANTES da
 * resposta do request — `STATE_REHYDRATED` chega antes de `COMPONENT_REHYDRATED`,
 * e deltas emitidos em `onMount` chegam antes da resposta do mount. O cliente
 * só conhece o componentId depois da resposta, então sem este buffer essas
 * mensagens eram descartadas ("No callback registered").
 */
const UNROUTED_MAX_PER_COMPONENT = 1000
const UNROUTED_MAX_COMPONENTS = 64

/** Quanto esperar pela montagem ou pela retomada do estado: inclui o `onMount()` do servidor. */
export const MOUNT_TIMEOUT_MS = 10_000
/** Quanto uma escrita numa sala espera a resposta. Em SSE e HTTP ela fica atrás da action em andamento. */
const ROOM_WRITE_TIMEOUT_MS = 30_000
/** Mais que o prazo da retomada: a primeira mensagem guardada é a que traz o estado inteiro. */
const UNROUTED_TTL_MS = MOUNT_TIMEOUT_MS + 5000

/** Um erro no código do app não pode descartar as mensagens seguintes nem as dos outros componentes. */
function deliver<T>(callback: (message: T) => void, message: T): void {
  try {
    callback(message)
  } catch (error) {
    console.error('[LiveConnection] a component callback threw:', error)
  }
}

/** Id criado por um mount ou por uma retomada bem-sucedidos. */
function mountedIdOf(response: WebSocketResponse): string | undefined {
  return readMountResult(response)?.componentId ?? readRehydrateResult(response)?.newComponentId
}

/**
 * Framework-agnostic WebSocket connection manager.
 * Handles reconnection, heartbeat, request-response pattern, and message routing.
 */
export class LiveConnection {
  private transport: ClientTransport | null = null
  private readonly endpoints: ClientTransportEndpoints
  /** modo efetivo (em 'auto' começa em websocket e pode cair para sse) */
  private activeMode: ClientTransportMode | ClientTransportFactory
  /** cadeia de fallback resolvida a partir de `options.transport` */
  private chain: ReadonlyArray<ClientTransportMode | ClientTransportFactory>
  /**
   * Vaga de stream em HTTP/1.1 (`http1TabLimit`): ainda não pedida, pedindo, com vaga (ou sem
   * precisar de uma), ou sem vaga (esta aba começa pelo WebSocket).
   */
  private streamSlot: 'unknown' | 'asking' | 'settled' | 'none' = 'unknown'
  private releaseStreamSlot: (() => void) | null = null
  /** falhas seguidas do transporte atual sem nunca abrir (modo 'auto') */
  private autoWsFailures = 0
  /** ordem de fallback do modo 'auto': do melhor para o que passa em qualquer rede */
  private static readonly AUTO_FALLBACK_AFTER = 2
  /** Transporte que já funcionou: a falha costuma ser o servidor reiniciando (~1 min de tentativas), não a rede. */
  private static readonly PROVEN_FALLBACK_AFTER = 7
  /** Transportes que já abriram nesta página. */
  private readonly proven = new Set<ClientTransportMode | ClientTransportFactory>()
  private options: Resolved<Omit<LiveConnectionOptions, 'url' | 'auth' | 'transport' | 'sseUrl' | 'httpUrl'>> & {
    url?: string | undefined
    auth?: LiveAuthSource | undefined
    transport: ClientTransportOption
    sseUrl?: string | undefined
    httpUrl?: string | undefined
  }
  private reconnectAttempts = 0
  private reconnectTimeout: ReturnType<typeof setTimeout> | null = null
  private manualReconnectTimeout: ReturnType<typeof setTimeout> | null = null
  private destroyed = false
  /** true quando disconnect() foi chamado de propósito — bloqueia auto-reconnect */
  private intentionalClose = false
  private heartbeatInterval: ReturnType<typeof setInterval> | null = null
  private componentCallbacks: CallbackMap<ComponentCallback> = new Map()
  private binaryCallbacks: CallbackMap<(payload: Uint8Array) => void> = new Map()
  private roomBinaryHandlers = new Set<(frame: Uint8Array) => void | boolean>()
  private _textDecoder = new TextDecoder()
  private pendingRequests = new Map<
    string,
    {
      resolve: (value: WebSocketResponse) => void
      reject: (error: Error) => void
      timeout: ReturnType<typeof setTimeout>
      /** chave de upload (ver uploadAliases) — removida junto com o request */
      uploadAlias?: string | undefined
    }
  >()
  /**
   * `uploadId:chunkIndex` / `uploadId:complete` → requestId.
   * O servidor responde FILE_UPLOAD_PROGRESS / FILE_UPLOAD_COMPLETE SEM ecoar o
   * `requestId`; sem esta correlação cada chunk esperava até o timeout e o
   * upload falhava. Quando a resposta trouxer `requestId`, o caminho normal vence.
   */
  private uploadAliases = new Map<string, string>()
  /** Escritas em salas ainda sem resposta: `requestId` → componente que escreveu. */
  private readonly roomWrites = new Map<string, { componentId: string; timeout: ReturnType<typeof setTimeout> }>()
  /** O servidor desta conexão responde a cada escrita numa sala. Até a 0.13.0, não responde. */
  private confirmsRoomWrites = false
  /** Mounts que passaram do prazo: se a resposta ainda vier, o componente é desmontado no servidor. */
  private readonly abandonedMounts = new Set<string>()
  /** componentId → mensagens que chegaram antes do registerComponent (ver UNROUTED_TTL_MS). */
  private unrouted = new Map<string, { at: number; messages: (WebSocketResponse | Uint8Array)[] }>()
  /** Usos já montados que ainda vão registrar o callback, na ordem das respostas do servidor. */
  private awaitingCallback = new Map<string, { at: number; messages: (WebSocketResponse | Uint8Array)[] }[]>()
  /** Quadro binário guardado -> quem já o recebeu, para não receber de novo na entrega. */
  private frameTakenBy = new WeakMap<Uint8Array, Set<(frame: Uint8Array) => void | boolean>>()
  private stateListeners = new Set<StateChangeCallback>()
  private _state: LiveConnectionState = {
    connected: false,
    transport: null,
    connecting: false,
    error: null,
    connectionId: null,
    authenticated: false,
    auth: { authenticated: false, session: null },
  }

  constructor(options: LiveConnectionOptions = {}) {
    this.options = {
      url: options.url,
      auth: options.auth,
      transport: options.transport ?? 'websocket',
      sseUrl: options.sseUrl,
      httpUrl: options.httpUrl,
      autoConnect: options.autoConnect ?? true,
      reconnectInterval: options.reconnectInterval ?? 1000,
      // Infinito por padrão: app tempo real não deve "morrer" após N falhas e
      // exigir F5. O backoff tem teto (16s), então retry infinito é barato.
      // 0 ou Infinity = infinito. Um número finito mantém o limite (compat).
      maxReconnectAttempts: options.maxReconnectAttempts ?? Infinity,
      heartbeatInterval: options.heartbeatInterval ?? 30000,
      debug: options.debug ?? false,
      http1TabLimit: options.http1TabLimit ?? true,
    }
    this.endpoints = resolveTransportEndpoints(this.options.url, this.options.sseUrl, this.options.httpUrl)
    this.chain = resolveTransportChain(this.options.transport)
    this.activeMode = this.chain[0]!

    // Reconexão guiada pela rede/visibilidade: quando o navegador volta a ficar
    // online ou a aba volta ao foco, tentamos reconectar IMEDIATAMENTE (sem
    // esperar o backoff). Essencial pra tempo real: fechou o laptop, reabriu →
    // reconecta na hora, sem o usuário precisar interagir.
    this.installNetworkListeners()

    if (this.options.autoConnect) {
      this.connect()
    }
  }

  private onlineHandler: (() => void) | null = null
  private visibilityHandler: (() => void) | null = null

  private installNetworkListeners(): void {
    if (typeof window === 'undefined') return

    // Reconexão imediata: cancela o backoff pendente e tenta já (resetando o
    // contador). Se ela parece aberta, confere: o celular guardado a perde sem aviso.
    const reconnectNow = () => {
      if (this.destroyed || this.intentionalClose) return
      if (this.reconnectTimeout) {
        clearTimeout(this.reconnectTimeout)
        this.reconnectTimeout = null
      }
      this.reconnectAttempts = 0
      if (this.transport?.isOpen) this.checkAlive()
      else this.connect()
    }
    this.onlineHandler = () => {
      this.log('Network back online — reconnecting')
      reconnectNow()
    }
    this.visibilityHandler = () => {
      if (document.visibilityState === 'visible') {
        this.log('Tab visible again — checking the connection')
        reconnectNow()
      }
    }
    window.addEventListener('online', this.onlineHandler)
    document.addEventListener('visibilitychange', this.visibilityHandler)
  }

  private removeNetworkListeners(): void {
    if (typeof window === 'undefined') return
    if (this.onlineHandler) window.removeEventListener('online', this.onlineHandler)
    if (this.visibilityHandler) document.removeEventListener('visibilitychange', this.visibilityHandler)
    this.onlineHandler = null
    this.visibilityHandler = null
  }

  get state(): LiveConnectionState {
    return { ...this._state }
  }

  /** Subscribe to connection state changes */
  onStateChange(callback: StateChangeCallback): () => void {
    this.stateListeners.add(callback)
    return () => {
      this.stateListeners.delete(callback)
    }
  }

  private setState(patch: Partial<LiveConnectionState>) {
    this._state = { ...this._state, ...patch }
    for (const cb of this.stateListeners) {
      cb(this._state)
    }
  }

  private log(message: string, data?: unknown) {
    if (this.options.debug) {
      console.log(`[LiveConnection] ${message}`, data || '')
    }
  }

  /** Generate unique request ID */
  generateRequestId(): string {
    return generateId()
  }

  /**
   * Opens the connection, now and with a new count of attempts: it also replaces a retry that is
   * waiting, and starts again after `maxReconnectAttempts`. Does nothing while connecting or connected.
   */
  connect(): void {
    if (this.transport?.isConnecting) {
      this.log('Already connecting, skipping...')
      return
    }
    if (this.transport?.isOpen) {
      this.log('Already connected, skipping...')
      return
    }
    this.cancelRetries()
    this.reconnectAttempts = 0
    this.openConnection()
  }

  /** O que `connect()` e cada tentativa automática fazem; só o primeiro recomeça a contagem. */
  private openConnection(): void {
    if (this.transport?.isConnecting || this.transport?.isOpen) return

    // Reconectar (manual, online, visibility, ou auto) limpa a flag de
    // fechamento intencional — a partir daqui quedas voltam a reconectar.
    this.intentionalClose = false
    // Já pedindo a vaga: a conexão abre quando a resposta chegar.
    if (this.streamSlot === 'asking') return
    this.setState({ connecting: true, error: null })

    if (this.needsStreamSlot()) {
      this.streamSlot = 'asking'
      takeStreamSlot()
        .then((release) => {
          if (this.destroyed || this.intentionalClose) {
            release?.()
            this.streamSlot = 'unknown'
            return
          }
          this.releaseStreamSlot = release
          this.streamSlot = release ? 'settled' : 'none'
          if (!release) {
            // 4 abas do site já seguram um stream. WebSocket primeiro; se não abrir, a lista configurada.
            this.log('HTTP/1.1 page and 4 tabs already streaming: this one starts on WebSocket')
            this.chain = ['websocket', ...this.chain.filter((mode) => mode !== 'websocket')]
            this.activeMode = 'websocket'
          }
          this.openTransport()
        })
        .catch(() => {
          // Sem como contar as abas: como antes.
          this.streamSlot = 'settled'
          if (!this.destroyed && !this.intentionalClose) this.openTransport()
        })
      return
    }
    this.openTransport()
  }

  /**
   * Só quando a conexão que vai abrir prende uma das 6 do site: SSE ou long-polling, numa página
   * que não veio por HTTP/2 ou 3, para o mesmo endereço da página. Web Locks pede contexto seguro: num site em
   * `http://` que não é `localhost` ela não existe, e nada muda.
   */
  private needsStreamSlot(): boolean {
    if (this.streamSlot !== 'unknown' || !this.options.http1TabLimit) return false
    if (this.activeMode !== 'sse' && this.activeMode !== 'http') return false
    if (typeof navigator === 'undefined' || typeof navigator.locks?.request !== 'function') return false
    if (typeof performance === 'undefined' || typeof location === 'undefined') return false
    try {
      // h2 e h3 não têm o limite de 6 conexões.
      if (/^h[23]/.test(pageProtocol())) return false
      const endpoint = this.activeMode === 'sse' ? this.endpoints.sseUrl : this.endpoints.httpUrl
      return new URL(endpoint, location.href).host === location.host
    } catch {
      return false
    }
  }

  private freeStreamSlot(): void {
    this.releaseStreamSlot?.()
    this.releaseStreamSlot = null
    // Quem ficou sem vaga continua pelo WebSocket; quem tinha pede de novo na próxima conexão.
    if (this.streamSlot === 'settled') this.streamSlot = 'unknown'
  }

  private openTransport(): void {
    try {
      const mode = this.activeMode
      const transport = createClientTransport(mode, this.endpoints)
      this.transport = transport
      let opened = false
      this.log('Connecting...', { transport: transport.kind, endpoints: this.endpoints })

      transport.open({
        onOpen: () => {
          if (this.transport !== transport) return
          opened = true
          // Voltou a um transporte que não prende conexão ('auto' que tinha descido): a vaga é de outra aba.
          if (mode !== 'sse' && mode !== 'http') this.freeStreamSlot()
          this.proven.add(mode)
          this.autoWsFailures = 0
          this.log('Connected', { transport: transport.kind })
          // Antes de tudo: sem isto a conexão que caiu ocuparia o lugar da pessoa nas salas.
          if (this.resumeToken) {
            this.sendMessage(clientMessages.replaceConnection(this.resumeToken)).catch(() => {})
            this.resumeToken = null
          }
          if (this.waitingLogins.length > 0 || this.hasCredentials()) this.beginAuthExchange()
          this.setState({ connected: true, connecting: false, transport: transport.kind })
          this.startHeartbeat()
        },
        onMessage: (data) => {
          if (this.transport !== transport) return
          this.heardFromServer = true
          this.stopChecking()
          this.handleIncoming(data)
        },
        onError: (error) => {
          if (this.transport !== transport) return
          this.log('Transport error', { transport: transport.kind, error: error.message })
          this.setState({ error: `${transport.kind} connection error`, connecting: false })
        },
        onSendFailed: (data, error) => {
          if (this.transport === transport) this.failRequest(data, error)
        },
        onClose: (code, reason) => {
          if (this.transport !== transport) return
          this.transport = null
          this.log('Disconnected', { code, reason })
          this.setState({
            connected: false,
            connecting: false,
            connectionId: null,
            authenticated: false,
            auth: { authenticated: false, session: null },
          })
          this.stopHeartbeat()
          this.endAuthExchange()
          // A resposta de um pedido em voo nunca chegará por uma conexão morta:
          // rejeita já, em vez de esperar o timeout (mount/rehydrate/action
          // ficavam parados até 5-10s antes de tentar na conexão nova).
          this.rejectPendingRequests(`Connection lost (${code}${reason ? `: ${reason}` : ''})`)

          // Server rejected connection due to CSRF origin validation — don't retry
          if (code === 4003) {
            this.setState({ error: 'Connection rejected: origin not allowed' })
            this.dropWaitingLogins()
            return
          }

          // 'auto': transporte que nunca abre (proxy/firewall) → desce um nível:
          // websocket → sse → http. HTTP puro é o piso e passa em qualquer rede.
          if (!opened) {
            const chain = this.chain
            const idx = chain.indexOf(this.activeMode)
            if (idx >= 0 && idx < chain.length - 1) {
              this.autoWsFailures++
              const limit = this.proven.has(this.activeMode)
                ? LiveConnection.PROVEN_FALLBACK_AFTER
                : LiveConnection.AUTO_FALLBACK_AFTER
              if (this.autoWsFailures >= limit) {
                const next = chain[idx + 1]!
                this.log(`${String(this.activeMode)} unavailable — falling back to ${String(next)}`)
                this.activeMode = next
                this.autoWsFailures = 0
                this.reconnectAttempts = 0
              }
            }
          } else {
            // Tinha descido: a próxima conexão tenta de novo o melhor que já funcionou.
            this.activeMode = this.chain.find((candidate) => this.proven.has(candidate)) ?? this.activeMode
          }

          this.attemptReconnect()
        },
      })
    } catch (error) {
      this.setState({
        connecting: false,
        error: error instanceof Error ? error.message : 'Connection failed',
      })
    }
  }

  /** Decodifica um frame recebido (texto JSON — possivelmente em lote — ou binário). */
  private handleIncoming(data: string | ArrayBuffer): void {
    if (typeof data !== 'string') {
      this.handleBinaryMessage(new Uint8Array(data))
      return
    }
    let parsed: WebSocketResponse | WebSocketResponse[]
    try {
      parsed = JSON.parse(data) as WebSocketResponse | WebSocketResponse[]
    } catch {
      this.log('Failed to parse message')
      this.setState({ error: 'Failed to parse message' })
      return
    }
    // Server may send batched messages as a JSON array
    for (const msg of Array.isArray(parsed) ? parsed : [parsed]) {
      this.log('Received', { type: msg.type, componentId: msg.componentId })
      this.handleMessage(msg)
    }
  }

  /** Disconnect from WebSocket server */
  disconnect(): void {
    // Marca fechamento INTENCIONAL: o onclose resultante NÃO deve disparar
    // reconexão automática (senão, com retry infinito, o disconnect manual
    // ficaria reconectando pra sempre). reconnect()/connect() limpam a flag.
    this.intentionalClose = true
    this.cancelRetries()
    this.stopHeartbeat()
    if (this.transport) {
      const t = this.transport
      this.transport = null
      t.close()
    }
    this.freeStreamSlot()
    this.setState({
      connected: false,
      connecting: false,
      connectionId: null,
      authenticated: false,
      auth: { authenticated: false, session: null },
    })
    this.endAuthExchange()
    this.rejectPendingRequests('Connection closed')
  }

  /** Manual reconnect */
  reconnect(): void {
    if (this.destroyed) return
    this.disconnect()
    this.manualReconnectTimeout = setTimeout(() => {
      this.manualReconnectTimeout = null
      if (this.destroyed) return
      this.connect()
    }, 100)
  }

  private cancelRetries(): void {
    if (this.reconnectTimeout) clearTimeout(this.reconnectTimeout)
    if (this.manualReconnectTimeout) clearTimeout(this.manualReconnectTimeout)
    this.reconnectTimeout = null
    this.manualReconnectTimeout = null
  }

  private attemptReconnect(): void {
    if (this.destroyed || this.intentionalClose) return
    // 0 ou Infinity = reconectar indefinidamente (default p/ tempo real).
    const max = this.options.maxReconnectAttempts
    const infinite = max === 0 || max === Infinity

    if (infinite || this.reconnectAttempts < max) {
      this.reconnectAttempts++
      // Backoff exponencial com teto de 16s — no modo infinito, fica tentando
      // a cada ~16s indefinidamente (barato) em vez de desistir. O sorteio (0,5 a 1,5) espalha
      // as voltas: quando o servidor reinicia, todos os clientes caem no mesmo instante.
      const backoff = Math.min(this.options.reconnectInterval * Math.pow(2, this.reconnectAttempts - 1), 16000)
      const delay = Math.round(backoff * (0.5 + Math.random()))
      const label = infinite ? `${this.reconnectAttempts}` : `${this.reconnectAttempts}/${max}`
      this.log(`Reconnecting in ${delay}ms... (${label})`)
      // Um ouvinte pode ter chamado connect() nesta mesma queda: nunca dois relógios ao mesmo tempo.
      this.cancelRetries()
      this.reconnectTimeout = setTimeout(() => this.openConnection(), delay)
    } else {
      this.setState({ error: 'Max reconnection attempts reached' })
      this.dropWaitingLogins()
    }
  }

  /**
   * O servidor respondeu: a próxima queda recomeça do primeiro intervalo. Abrir não basta, porque
   * com todo envio falhando a conexão abriria e cairia sem parar.
   */
  private connectionWorks(): void {
    this.reconnectAttempts = 0
  }

  /** Segredo da conexão atual, para encerrá-la no servidor ao voltar de uma queda (servidor 0.11+). */
  private resumeToken: string | null = null

  /** PINGs seguidos que não puderam ser enviados. */
  private failedBeats = 0
  /** Intervalos seguidos sem receber nada. */
  private silentBeats = 0
  private heardFromServer = false
  /** Já chegou um PONG nesta conexão. Servidores 0.10 não mandam: com eles, silêncio é normal. */
  private serverAnswersPing = false
  private static readonly MAX_HEARTBEAT_FAILURES = 3

  private startHeartbeat(): void {
    this.stopHeartbeat()
    this.failedBeats = 0
    this.silentBeats = 0
    this.heardFromServer = false
    this.serverAnswersPing = false
    // Já na abertura: sem o primeiro PONG, uma queda neste intervalo passaria despercebida.
    this.beat()
    this.heartbeatInterval = setInterval(() => {
      // Sem rede, o navegador pode deixar o WebSocket "fechando" por muito tempo, sem avisar.
      if (!this.transport?.isOpen) return this.heartbeatLost()
      // Servidores antigos não respondem ao PING: durar um intervalo inteiro também prova.
      this.connectionWorks()
      if (this.heardFromServer) this.silentBeats = 0
      else if (this.serverAnswersPing) this.silentBeats++
      this.heardFromServer = false
      if (this.silentBeats >= LiveConnection.MAX_HEARTBEAT_FAILURES) this.heartbeatLost()
      else this.beat()
    }, this.options.heartbeatInterval)
  }

  private aliveCheck: ReturnType<typeof setTimeout> | null = null
  /** Quanto esperar o PONG quando há motivo para desconfiar da conexão. */
  private static readonly CHECK_LIMIT_MS = 5000

  /** Pergunta já se a conexão vive, sem esperar os três batimentos. Qualquer mensagem responde. */
  private checkAlive(): void {
    // Servidores antigos não respondem ao PING: o silêncio deles não diz nada.
    if (this.aliveCheck || !this.serverAnswersPing || !this.transport?.isOpen) return
    this.aliveCheck = setTimeout(() => {
      this.aliveCheck = null
      this.heartbeatLost()
    }, LiveConnection.CHECK_LIMIT_MS)
    this.beat()
  }

  private stopChecking(): void {
    if (this.aliveCheck) clearTimeout(this.aliveCheck)
    this.aliveCheck = null
  }

  private beat(): void {
    this.sendMessage(clientMessages.ping(this.options.heartbeatInterval)).then(
      () => {
        this.failedBeats = 0
      },
      () => {
        this.failedBeats++
        this.log(`Heartbeat failed (${this.failedBeats}/${LiveConnection.MAX_HEARTBEAT_FAILURES})`)
        if (this.failedBeats >= LiveConnection.MAX_HEARTBEAT_FAILURES) this.heartbeatLost()
      },
    )
  }

  private heartbeatLost(): void {
    this.log('Heartbeat lost, reconnecting...')
    this.setState({ error: 'Heartbeat failed' })
    this.reconnect()
  }

  /** Logins pedidos sem conexão (ou que ela interrompeu), na ordem. */
  private waitingLogins: { source: LiveAuthSource; answer: (accepted: boolean) => void }[] = []
  /** Logins e logouts pedidos, e qual deles está em `options.auth`. */
  private logins = 0
  private rememberedLogin = 0
  private authExchange: Promise<void> = Promise.resolve()
  private endAuthExchange: () => void = () => {}
  /** Quanto esperar pelo login automático antes de seguir sem ele. */
  private static AUTH_SETTLE_LIMIT_MS = 5000

  private hasCredentials(): boolean {
    const { auth } = this.options
    return typeof auth === 'function' || hasAny(auth)
  }

  /** Devolve a função que encerra esta troca. */
  private beginAuthExchange(): () => void {
    let end = () => {}
    this.authExchange = new Promise((resolve) => {
      const limit = setTimeout(resolve, LiveConnection.AUTH_SETTLE_LIMIT_MS)
      end = () => {
        clearTimeout(limit)
        resolve()
      }
    })
    this.endAuthExchange = end
    return end
  }

  /**
   * @internal Espera o login em andamento, automático ou de `authenticate()` (ou a queda, ou o prazo).
   * Sem login, resolve logo. Quem monta antes seria visto como anônimo, e o estado assinado por um
   * usuário logado só é aceito depois.
   */
  async whenAuthSettled(): Promise<void> {
    let settled: Promise<void>
    do {
      settled = this.authExchange
      await settled
    } while (settled !== this.authExchange)
  }

  private stopHeartbeat(): void {
    this.stopChecking()
    if (this.heartbeatInterval) {
      clearInterval(this.heartbeatInterval)
      this.heartbeatInterval = null
    }
  }

  private handleMessage(response: WebSocketResponse): void {
    // Handle connection established
    if (response.type === 'CONNECTION_ESTABLISHED') {
      // `authenticated` vem no topo do CONNECTION_ESTABLISHED (fora do tipo WebSocketResponse).
      const established: unknown = response
      this.setState({
        connectionId: response.connectionId || null,
        authenticated: isRecord(established) && established.authenticated === true,
      })
      this.confirmsRoomWrites = isRecord(established) && established.confirmsRoomWrites === true
      if (isRecord(established) && typeof established.resumeToken === 'string')
        this.resumeToken = established.resumeToken

      // Send AUTH message if credentials provided (always via socket, never in URL)
      if (this.waitingLogins.length > 0) void this.runWaitingLogins().finally(this.endAuthExchange)
      else if (this.hasCredentials()) void this.exchangeAuth(this.options.auth, true).finally(this.endAuthExchange)
    }

    // Depois de uma retomada: a próxima queda também volta como a mesma pessoa.
    if (response.type === 'RESUME_TOKEN') {
      const renewed: unknown = response
      if (isRecord(renewed) && typeof renewed.resumeToken === 'string') this.resumeToken = renewed.resumeToken
      return
    }

    if (response.type === 'PONG') {
      this.serverAnswersPing = true
      this.connectionWorks()
    }

    // Handle auth response
    if (response.type === 'AUTH_RESPONSE') {
      const { authenticated, session } = readAuthPayload(response)
      this.setState({
        authenticated,
        auth: {
          authenticated,
          // Deep-freeze the mirror so consumer code cannot mutate locally
          // (mirrors the server-side AuthenticatedContext.freeze).
          session: authenticated ? freezeSession(session) : null,
        },
      })
    }

    // Handle pending requests (request-response pattern)
    const pendingId =
      response.requestId && this.pendingRequests.has(response.requestId)
        ? response.requestId
        : this.uploadRequestIdFor(response)
    if (pendingId) {
      const request = this.pendingRequests.get(pendingId)!
      this.settlePending(pendingId)
      this.connectionWorks()

      // Falha = `success: false` OU `type: 'ERROR'` (os erros de sala/posse do
      // servidor vêm como ERROR sem `success`; antes resolviam como se fosse ok).
      const failed = response.success === false || response.type === 'ERROR'
      if (!failed || response.error?.includes('COMPONENT_REHYDRATION_REQUIRED')) {
        request.resolve(response)
      } else {
        request.reject(responseError(response, 'Request failed'))
      }
      return
    }

    // Segue adiante, para o componente: é na ordem dos quadros que ela vale. As recusas feitas antes
    // de o servidor ler a mensagem não dizem de quem ela era.
    const writer = response.requestId && this.settleRoomWrite(response.requestId)
    if (writer) {
      this.connectionWorks()
      response = { ...response, componentId: writer }
    }

    if (response.requestId && this.abandonedMounts.delete(response.requestId)) {
      const id = mountedIdOf(response)
      if (id) this.sendMessage(clientMessages.unmount(id)).catch(() => {})
      return
    }

    // Broadcast messages go to ALL components (not just sender)
    if (response.type === 'BROADCAST') {
      this.componentCallbacks.forEach((entries, compId) => {
        if (compId === response.componentId) return
        for (const { callback } of entries) deliver(callback, response)
      })
      return
    }

    // Route message to specific component
    if (response.componentId) {
      const awaiting = this.keepForAwaiting(response.componentId, response)
      const entries = this.componentCallbacks.get(response.componentId)
      if (entries) {
        for (const { callback } of entries) deliver(callback, response)
      } else if (!awaiting) {
        this.bufferUnrouted(response.componentId, response)
      }
    }
  }

  /** Remove um request pendente (e seu alias de upload), cancelando o timeout. */
  private settlePending(requestId: string): void {
    const request = this.pendingRequests.get(requestId)
    if (!request) return
    clearTimeout(request.timeout)
    this.pendingRequests.delete(requestId)
    if (request.uploadAlias && this.uploadAliases.get(request.uploadAlias) === requestId) {
      this.uploadAliases.delete(request.uploadAlias)
    }
  }

  /** O transporte não conseguiu entregar: rejeita já o pedido, em vez de esperar o prazo. */
  private failRequest(data: string | ArrayBuffer, error: Error): void {
    let message: unknown
    try {
      message = typeof data === 'string' ? JSON.parse(data) : readBinaryChunkHeader(data)
    } catch {
      return
    }
    if (!isRecord(message) || typeof message.requestId !== 'string') return
    this.failRoomWrite(message.requestId, error)
    const request = this.pendingRequests.get(message.requestId)
    if (!request) return
    this.settlePending(message.requestId)
    request.reject(error)
  }

  /**
   * @internal Sends a ROOM_STATE_SET whose answer, a ROOM_STATE or an ERROR with the same `requestId`,
   * is delivered to the component like any other message. `false` if this server does not answer one:
   * nothing was sent.
   */
  sendRoomWrite(message: OutgoingMessageOf<'ROOM_STATE_SET'> & { requestId: string }): boolean {
    const transport = this.transport
    if (!this.confirmsRoomWrites || !transport?.isOpen) return false
    const { requestId, componentId } = message
    const timeout = setTimeout(() => {
      this.failRoomWrite(requestId, new LiveError('TIMEOUT', 'The server did not confirm a room write'))
      this.checkAlive()
    }, ROOM_WRITE_TIMEOUT_MS)
    this.roomWrites.set(requestId, { componentId, timeout })
    try {
      transport.send(JSON.stringify(message))
    } catch (error) {
      this.failRoomWrite(requestId, toError(error))
    }
    return true
  }

  /** Esquece a escrita e devolve o componente que a fez. */
  private settleRoomWrite(requestId: string): string | undefined {
    const write = this.roomWrites.get(requestId)
    if (!write) return undefined
    clearTimeout(write.timeout)
    this.roomWrites.delete(requestId)
    return write.componentId
  }

  /** Não chegou ao servidor, ou ele não respondeu: para o componente, é como uma recusa. */
  private failRoomWrite(requestId: string, error: Error): void {
    const componentId = this.settleRoomWrite(requestId)
    if (!componentId) return
    const code = isLiveError(error) ? error.code : 'UNKNOWN'
    this.handleMessage({ type: 'ERROR', componentId, requestId, error: error.message, code })
  }

  /** requestId pendente correspondente a uma resposta de upload sem requestId. */
  private uploadRequestIdFor(response: WebSocketResponse): string | undefined {
    if (typeof response.uploadId !== 'string') return undefined
    let key: string | undefined
    if (response.type === 'FILE_UPLOAD_PROGRESS' && typeof response.chunkIndex === 'number') {
      key = `${response.uploadId}:${response.chunkIndex}`
    } else if (response.type === 'FILE_UPLOAD_COMPLETE') {
      key = `${response.uploadId}:complete`
    }
    const requestId = key ? this.uploadAliases.get(key) : undefined
    return requestId && this.pendingRequests.has(requestId) ? requestId : undefined
  }

  /** Registra um request pendente (com alias de upload, quando houver). */
  private addPending(
    requestId: string,
    resolve: (value: WebSocketResponse) => void,
    reject: (error: Error) => void,
    timeoutMs: number,
    timeoutMessage: string,
    uploadAlias: string | undefined,
    onTimeout?: () => void,
  ): void {
    const timeout = setTimeout(() => {
      this.settlePending(requestId)
      onTimeout?.()
      reject(new LiveError('TIMEOUT', timeoutMessage))
      this.checkAlive()
    }, timeoutMs)
    this.pendingRequests.set(requestId, { resolve, reject, timeout, uploadAlias })
    if (uploadAlias) this.uploadAliases.set(uploadAlias, requestId)
  }

  /**
   * O servidor respondeu a um mount: o que chegar até o `registerComponent` desse uso é
   * guardado para ele. O id sozinho não basta: um singleton usado de novo na página já
   * tem o callback do primeiro uso, e a mensagem pareceria entregue.
   */
  private expectCallback(message: LiveOutgoingMessage, response: WebSocketResponse): void {
    if (message.type !== 'COMPONENT_MOUNT' && message.type !== 'COMPONENT_REHYDRATE') return
    const componentId = mountedIdOf(response)
    if (!componentId) return
    for (const id of this.awaitingCallback.keys()) this.usesAwaitingCallback(id)
    const awaiting = this.usesAwaitingCallback(componentId)
    awaiting.push({ at: Date.now(), messages: [] })
    this.awaitingCallback.set(componentId, awaiting)
  }

  /** Usos à espera de callback; esquece os que desistiram de registrar. */
  private usesAwaitingCallback(componentId: string): { at: number; messages: (WebSocketResponse | Uint8Array)[] }[] {
    const all = this.awaitingCallback.get(componentId)
    if (!all) return []
    const valid = all.filter((use) => Date.now() - use.at <= UNROUTED_TTL_MS)
    if (valid.length > 0) this.awaitingCallback.set(componentId, valid)
    else this.awaitingCallback.delete(componentId)
    return valid
  }

  /** Guarda para cada uso que ainda vai registrar o callback. `false` se não há nenhum. */
  private keepForAwaiting(componentId: string, message: WebSocketResponse | Uint8Array): boolean {
    const awaiting = this.usesAwaitingCallback(componentId)
    for (const { messages } of awaiting) {
      if (messages.length >= UNROUTED_MAX_PER_COMPONENT) messages.shift()
      messages.push(message)
    }
    return awaiting.length > 0
  }

  /** Guarda mensagem de componente ainda sem callback (entregue no registerComponent). */
  private bufferUnrouted(componentId: string, response: WebSocketResponse | Uint8Array): void {
    const now = Date.now()
    // Descarta entradas vencidas antes de crescer.
    for (const [id, entry] of this.unrouted) {
      if (now - entry.at > UNROUTED_TTL_MS) this.unrouted.delete(id)
    }
    let entry = this.unrouted.get(componentId)
    if (!entry) {
      if (this.unrouted.size >= UNROUTED_MAX_COMPONENTS) {
        const oldest = this.unrouted.keys().next().value
        if (oldest !== undefined) this.unrouted.delete(oldest)
      }
      entry = { at: now, messages: [] }
      this.unrouted.set(componentId, entry)
    }
    if (entry.messages.length >= UNROUTED_MAX_PER_COMPONENT) entry.messages.shift()
    entry.messages.push(response)
    this.log('No callback registered yet — buffered message for component:', componentId)
  }

  /** Send message without waiting for response */
  async sendMessage(message: LiveOutgoingMessage): Promise<void> {
    if (!this.transport?.isOpen) {
      throw new LiveError('NOT_CONNECTED', 'WebSocket is not connected')
    }
    this.transport.send(JSON.stringify(message))
    this.log('Sent', { type: message.type, componentId: 'componentId' in message ? message.componentId : undefined })
  }

  /** Send message and wait for response */
  async sendMessageAndWait(message: LiveOutgoingMessage, timeout = 10000): Promise<WebSocketResponse> {
    return new Promise((resolve, reject) => {
      const transport = this.transport
      if (!transport?.isOpen) {
        reject(new LiveError('NOT_CONNECTED', 'WebSocket is not connected'))
        return
      }

      const requestId = this.generateRequestId()
      const frame = JSON.stringify({ ...message, requestId, expectResponse: true })
      const onResponse = (response: WebSocketResponse) => {
        this.expectCallback(message, response)
        resolve(response)
      }
      this.addPending(
        requestId,
        onResponse,
        reject,
        timeout,
        `Request timeout after ${timeout}ms`,
        uploadAliasOf(message),
        () => {
          // Ainda na fila: quem recebe o TIMEOUT pode repetir sem que ela rode duas vezes.
          if (transport.cancel?.(frame)) return
          if (message.type === 'COMPONENT_MOUNT' || message.type === 'COMPONENT_REHYDRATE')
            this.abandonedMounts.add(requestId)
        },
      )

      try {
        transport.send(frame)
        this.log('Sent with requestId', { requestId, type: message.type })
      } catch (error) {
        this.settlePending(requestId)
        reject(toError(error))
      }
    })
  }

  /** Send binary data and wait for response (for file uploads) */
  async sendBinaryAndWait(data: ArrayBuffer, requestId: string, timeout = 10000): Promise<WebSocketResponse> {
    return new Promise((resolve, reject) => {
      const transport = this.transport
      if (!transport?.isOpen) {
        reject(new LiveError('NOT_CONNECTED', 'WebSocket is not connected'))
        return
      }

      this.addPending(
        requestId,
        resolve,
        reject,
        timeout,
        `Binary request timeout after ${timeout}ms`,
        uploadAliasOf(readBinaryChunkHeader(data)),
      )

      try {
        transport.send(data)
        this.log('Sent binary', { requestId, size: data.byteLength })
      } catch (error) {
        this.settlePending(requestId)
        reject(toError(error))
      }
    })
  }

  /** Parse and route binary frames (state delta, room events, room state) */
  private handleBinaryMessage(buffer: Uint8Array): void {
    if (buffer.length < 3) return

    // 0x01 (sendBinaryDelta), 0x02 (evento de sala) e 0x03 (estado de sala): [tipo][tamanho do id:u8][id][...]
    const frameType = buffer[0]
    const idLen = buffer[1]
    if (frameType === undefined || frameType < 0x01 || frameType > 0x03) return
    if (idLen === undefined || buffer.length < 2 + idLen) return
    const componentId = this._textDecoder.decode(buffer.subarray(2, 2 + idLen))
    const claimed = this.deliverFrame(buffer, componentId)
    // Guardado na mesma fila do JSON: a ordem entre os dois é a do servidor.
    const awaiting = this.keepForAwaiting(componentId, buffer)
    if (!claimed && !awaiting && !this.componentCallbacks.has(componentId)) this.bufferUnrouted(componentId, buffer)
  }

  /** `true` se o quadro é do componente de alguém que escuta. Quem já o recebeu não o recebe de novo. */
  private deliverFrame(frame: Uint8Array, componentId: string): boolean {
    const taken = this.frameTakenBy.get(frame) ?? new Set()
    this.frameTakenBy.set(frame, taken)
    if (frame[0] === 0x01) {
      const payload = frame.subarray(2 + (frame[1] ?? 0))
      for (const { callback } of this.binaryCallbacks.get(componentId) ?? []) {
        if (taken.has(callback)) continue
        taken.add(callback)
        deliver(callback, payload)
      }
      return taken.size > 0
    }
    let claimed = false
    for (const callback of this.roomBinaryHandlers) {
      if (taken.has(callback)) continue
      const result = callback(frame)
      if (result !== false) taken.add(callback)
      if (result === true) claimed = true
    }
    return claimed
  }

  /**
   * Register a handler for binary room frames (0x02 / 0x03). Returns unsubscribe.
   * Return `true` when the frame belongs to this handler's component; frames nobody
   * claims are kept briefly and redelivered when their component registers.
   */
  registerRoomBinaryHandler(callback: (frame: Uint8Array) => void | boolean): () => void {
    this.roomBinaryHandlers.add(callback)
    return () => {
      this.roomBinaryHandlers.delete(callback)
    }
  }

  /** Register a binary message handler for a component */
  registerBinaryHandler(componentId: string, callback: (payload: Uint8Array) => void): () => void {
    return addCallback(this.binaryCallbacks, componentId, callback).remove
  }

  /** Register a component message callback */
  registerComponent(componentId: string, callback: ComponentCallback): () => void {
    this.log('Registering component', componentId)
    const registration = addCallback(this.componentCallbacks, componentId, callback)
    // Entrega o que chegou antes do registro (ex.: STATE_REHYDRATED, deltas do onMount).
    const buffered = this.unrouted.get(componentId)
    if (buffered) {
      this.unrouted.delete(componentId)
      if (Date.now() - buffered.at <= UNROUTED_TTL_MS) {
        for (const msg of buffered.messages) {
          // O callback pode ter sido removido por uma mensagem anterior.
          if (!registration.active()) break
          if (msg instanceof Uint8Array) this.deliverFrame(msg, componentId)
          else deliver(callback, msg)
        }
      }
    }
    for (const msg of this.usesAwaitingCallback(componentId).shift()?.messages ?? []) {
      if (!registration.active()) break
      if (msg instanceof Uint8Array) this.deliverFrame(msg, componentId)
      else deliver(callback, msg)
    }
    return () => {
      registration.remove()
      this.log('Unregistered component', componentId)
    }
  }

  /** Unregister a component */
  unregisterComponent(componentId: string): void {
    this.componentCallbacks.delete(componentId)
  }

  /**
   * Authenticate (or re-authenticate) the connection. Accepted credentials are sent again after a
   * reconnection; empty ones (`{}`) log out. Pass a function if they can be used only once: it is
   * called now and on every new connection. Without a connection, the login waits for it: the promise
   * resolves with the server's answer, or `false` if the connection is destroyed first.
   */
  async authenticate(credentials: LiveAuthSource): Promise<boolean> {
    // Antes do envio: sem conexão agora, a próxima não pode entrar de novo com a credencial antiga.
    if (typeof credentials !== 'function' && !hasAny(credentials)) {
      this.rememberAuth(credentials, ++this.logins)
      this.dropWaitingLogins()
      return (await this.login(credentials)) ?? false
    }
    const accepted = this._state.connected ? await this.login(credentials) : undefined
    if (accepted !== undefined || this.destroyed) return accepted ?? false
    return new Promise((answer) => {
      this.waitingLogins.push({ source: credentials, answer })
    })
  }

  private async login(credentials: LiveAuthSource): Promise<boolean | undefined> {
    const end = this.beginAuthExchange()
    const order = ++this.logins
    try {
      const accepted = await this.exchangeAuth(credentials)
      if (accepted) this.rememberAuth(credentials, order)
      return accepted
    } finally {
      end()
    }
  }

  /** Credenciais da próxima conexão: as do último pedido, mesmo que um anterior seja aceito depois dele. */
  private rememberAuth(auth: LiveAuthSource | undefined, order: number): void {
    if (order < this.rememberedLogin) return
    this.rememberedLogin = order
    this.options.auth = auth
  }

  private async runWaitingLogins(): Promise<void> {
    for (let next = this.waitingLogins[0]; next; next = this.waitingLogins[0]) {
      const accepted = await this.exchangeAuth(next.source)
      // Caiu outra vez: continua esperando a próxima conexão.
      if (accepted === undefined) return
      if (this.waitingLogins[0] !== next) continue
      this.waitingLogins.shift()
      if (accepted) this.options.auth = next.source
      next.answer(accepted)
    }
  }

  private dropWaitingLogins(): void {
    for (const { answer } of this.waitingLogins.splice(0)) answer(false)
  }

  /**
   * As credenciais do app mudaram (token renovado, login, logout): valem já nesta conexão e em
   * todas as próximas, mesmo que o servidor as recuse. Sem credenciais = logout.
   */
  async setAuth(auth: LiveAuthSource | undefined): Promise<boolean> {
    this.rememberAuth(auth, ++this.logins)
    this.dropWaitingLogins()
    if (!this._state.connected) return false
    const end = this.beginAuthExchange()
    return (await this.exchangeAuth(auth).finally(end)) ?? false
  }

  /**
   * `undefined` se a conexão caiu antes da resposta. `automatic`: login refeito pela conexão, que ninguém
   * está esperando; a recusa vai para o console.
   */
  private async exchangeAuth(source: LiveAuthSource | undefined, automatic = false): Promise<boolean | undefined> {
    const { transport, options } = this
    const { auth } = options
    try {
      const credentials = typeof source === 'function' ? await source() : source
      // Enquanto a função respondia, a conexão caiu (a nova pede credenciais próprias) ou houve outro login.
      if (this.transport !== transport) return undefined
      if (options.auth !== auth) return false
      if (automatic && !hasAny(credentials)) return false
      // O estado é atualizado ao receber AUTH_RESPONSE (ver handleMessage).
      const response = await this.sendMessageAndWait(clientMessages.auth(credentials ?? {}), 10_000)
      const { authenticated } = readAuthPayload(response)
      if (automatic && !authenticated) this.warnLoginRefused('refused by the server')
      return authenticated
    } catch (error) {
      if (isLiveError(error, 'CONNECTION_LOST') || isLiveError(error, 'NOT_CONNECTED')) return undefined
      if (automatic) this.warnLoginRefused(error)
      return false
    }
  }

  private warnLoginRefused(reason: unknown): void {
    console.warn(
      '[LiveConnection] automatic login failed; this connection is anonymous. ' +
        'If the credentials can be used only once or expire, pass a function in `auth`.',
      reason,
    )
  }

  /** Rejeita todos os pedidos pendentes (conexão caiu ou foi destruída). */
  private rejectPendingRequests(message: string): void {
    for (const [, req] of this.pendingRequests) {
      clearTimeout(req.timeout)
      req.reject(new LiveError('CONNECTION_LOST', message))
    }
    this.pendingRequests.clear()
    this.abandonedMounts.clear()
    // Sem aviso: o componente também acabou, e o estado da sala vem inteiro quando ele entrar de novo.
    for (const { timeout } of this.roomWrites.values()) clearTimeout(timeout)
    this.roomWrites.clear()
  }

  /** WebSocket nativo quando o transporte ativo é WebSocket (null em SSE/custom). */
  getWebSocket(): WebSocket | null {
    return this.transport instanceof WebSocketClientTransport ? this.transport.socket : null
  }

  /** Transporte ativo (ou null quando desconectado). */
  getTransport(): ClientTransport | null {
    return this.transport
  }

  /** Destroy the connection and clean up all resources */
  destroy(): void {
    this.destroyed = true
    this.rejectPendingRequests('Connection destroyed')
    this.dropWaitingLogins()
    this.removeNetworkListeners()
    this.disconnect()
    this.componentCallbacks.clear()
    this.unrouted.clear()
    this.awaitingCallback.clear()
    this.binaryCallbacks.clear()
    this.roomBinaryHandlers.clear()
    this.uploadAliases.clear()
    this.stateListeners.clear()
  }
}
