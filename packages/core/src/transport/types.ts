// @fluxstack/live - Transport Abstraction Layer
//
// These interfaces decouple Live Components from any specific WebSocket framework.
// Each adapter (Elysia, Express, Fastify, etc.) implements LiveTransport.

import type { LiveAuthContext } from '../auth/types'
import type { AnyLiveComponent } from '../component/LiveComponent'

// ===== Generic WebSocket (replaces FluxStackWebSocket) =====

/**
 * Minimal WebSocket interface that any server framework can implement.
 * Compatible with Bun ServerWebSocket, Elysia WS, `ws` package, etc.
 */
export interface GenericWebSocket {
  /** Send data to the client */
  send(data: string | ArrayBuffer | Uint8Array, compress?: boolean): void | number
  /** Close the connection */
  close(code?: number, reason?: string): void
  /** Connection data storage */
  data: LiveWSData
  /** Remote address of the client */
  readonly remoteAddress: string
  /** WebSocket ready state: 0=CONNECTING, 1=OPEN, 2=CLOSING, 3=CLOSED */
  readonly readyState: 0 | 1 | 2 | 3
  /**
   * As mensagens rodam uma por vez em cada componente, na ordem em que chegaram (SSE e HTTP).
   * No WebSocket as actions `async` do mesmo componente rodam juntas.
   */
  readonly ordered?: boolean
}

/**
 * Data stored on each WebSocket connection.
 * Attached to ws.data by the transport adapter on open.
 */
export interface LiveWSData {
  connectionId: string
  /** Componentes montados por esta conexão (inclui singletons compartilhados). */
  components: Map<string, AnyLiveComponent>
  subscriptions: Set<string>
  connectedAt: Date
  userId?: string | undefined
  /** Auth context for the connection */
  authContext?: LiveAuthContext | undefined
  /** Rooms joined by this connection (for per-connection limits) */
  rooms?: Set<string> | undefined
  /** Origin header from the WebSocket upgrade request (set by transport adapter) */
  origin?: string | undefined
  /** Quem é o visitante sem login. Continua o mesmo quando ele volta de uma queda. */
  visitorId?: string | undefined
  /** O cliente desta conexão entende listas enviadas como operações (`$list`). Dito no mount. */
  listOps?: boolean | undefined
}

// ===== Backward Compatibility Aliases =====

/** @deprecated Use GenericWebSocket instead */
export type FluxStackWebSocket = GenericWebSocket

/** @deprecated Use LiveWSData instead */
export type FluxStackWSData = LiveWSData

// ===== Transport Interface =====

/**
 * The transport layer that each server adapter must implement.
 * LiveServer calls these methods to register WS and HTTP handlers.
 */
export interface LiveTransport {
  /** Register the main WebSocket endpoint for Live Components */
  registerWebSocket(config: WebSocketConfig): void | Promise<void>
  /** Register HTTP monitoring/debug routes */
  registerHttpRoutes(routes: HttpRouteDefinition[]): void | Promise<void>
  /**
   * Registra rotas HTTP "cruas" com Request/Response padrão da web (Fetch API).
   * Necessário para transportes baseados em HTTP, como SSE (`LiveServer({ sse })`).
   * O corpo da request NÃO pode ter sido consumido pelo framework.
   */
  registerRawRoutes?(routes: RawHttpRoute[]): void | Promise<void>
  /** Optional startup hook */
  start?(): void | Promise<void>
  /** Optional shutdown hook */
  shutdown?(): void | Promise<void>
}

/**
 * Configuration for the Live Components WebSocket endpoint.
 * The transport adapter wires these callbacks to its own WS implementation.
 */
export interface WebSocketConfig {
  /** Path for the WebSocket endpoint (e.g., '/api/live/ws') */
  path: string
  /** Called when a new client connects */
  onOpen(ws: GenericWebSocket): void | Promise<void>
  /** Called when a message is received (JSON or binary) */
  onMessage(ws: GenericWebSocket, message: unknown, isBinary: boolean): void | Promise<void>
  /** Called when a client disconnects */
  onClose(ws: GenericWebSocket, code: number, reason: string): void | Promise<void>
  /** Called on WebSocket error */
  onError?(ws: GenericWebSocket, error: Error): void
}

// ===== Raw HTTP (Fetch API) =====

/** Rota HTTP com Request/Response padrão — usada por transportes HTTP (SSE). */
export interface RawHttpRoute {
  method: 'GET' | 'POST'
  path: string
  /** `remoteAddress`: IP do socket, que a Request padrão não traz. O adapter informa. */
  handler: (request: Request, remoteAddress?: string) => Response | Promise<Response>
  metadata?: RouteMetadata
}

/** Documentação da rota; o adapter do Elysia a mostra no Swagger. */
export interface RouteMetadata {
  summary?: string
  description?: string
  tags?: string[]
}

// ===== HTTP Route Abstraction =====

/**
 * Framework-agnostic HTTP route definition.
 * Each transport adapter maps these to its own router.
 */
export interface HttpRouteDefinition {
  method: 'GET' | 'POST' | 'PUT' | 'DELETE'
  path: string
  handler: (request: HttpRequest) => HttpResponse | Promise<HttpResponse>
  metadata?: RouteMetadata
}

/**
 * Normalized HTTP request object passed to route handlers.
 */
export interface HttpRequest {
  params: Record<string, string>
  query: Record<string, string | undefined>
  body: unknown
  headers: Record<string, string | undefined>
}

/**
 * Normalized HTTP response returned by route handlers.
 */
export interface HttpResponse {
  status?: number
  body: unknown
  headers?: Record<string, string>
}
