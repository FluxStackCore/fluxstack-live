// @fluxstack/live/fastify - Fastify Transport Adapter
//
// Bridges @fluxstack/live with Fastify + @fastify/websocket.
//
// Plugin (recommended):
//   import Fastify from 'fastify'
//   import { live } from '@fluxstack/live/fastify'
//
//   const app = Fastify()
//   await app.register(live, { componentsPath: './components' })
//   await app.listen({ port: 3000 })
//
// Factory (when you need liveServer ref):
//   import { fastifyLive } from '@fluxstack/live/fastify'
//   const app = Fastify()
//   const { liveServer } = await fastifyLive(app, { componentsPath: './components' })
//   await app.listen({ port: 3000 })
//
// Advanced (manual wiring):
//   import { FastifyTransport } from '@fluxstack/live/fastify'
//   const transport = new FastifyTransport(app)
//   const liveServer = new LiveServer({ transport, componentsPath: '...' })
//   await liveServer.start()

import type { FastifyInstance, FastifyPluginAsync, FastifyRequest, FastifyReply } from 'fastify'
import type { WebSocket as WsWebSocket } from 'ws'
import { nodeToFetchRequest, MAX_WS_BUFFERED_BYTES } from '@fluxstack/live'
import { readFileSync, existsSync } from 'fs'
import { Readable } from 'stream'
import type { ReadableStream as NodeReadableStream } from 'stream/web'
import { createRequire } from 'module'
import type {
  LiveTransport,
  WebSocketConfig,
  HttpRouteDefinition,
  RawHttpRoute,
  GenericWebSocket,
  LiveWSData,
} from '@fluxstack/live'

export interface FastifyTransportOptions {
  /** Maximum payload size for WebSocket messages. Defaults to 10MB. */
  maxPayload?: number
  /** Enable per-message deflate compression. Defaults to false. */
  perMessageDeflate?: boolean
}

/** Quanto um cliente que parou de ler pode segurar o `app.close()`. */
const CLOSE_GRACE_MS = 2000

export class FastifyTransport implements LiveTransport {
  private app: FastifyInstance
  /** Respostas das rotas cruas em andamento: streams SSE e polls em espera, sobretudo. */
  private readonly responses = new Set<FastifyReply['raw']>()
  private watchingClose = false
  private closing = false

  constructor(app: FastifyInstance, _options: FastifyTransportOptions = {}) {
    this.app = app
  }

  registerWebSocket(config: WebSocketConfig): void {
    this.app.get(config.path, { websocket: true }, (socket: WsWebSocket, req: FastifyRequest) => {
      const ws = wrapFastifyWs(socket, req)

      // Extract origin from upgrade request for CSRF validation
      const origin = req?.headers?.origin
      if (origin) {
        // Pré-preenchimento parcial: handleOpen() lê `origin` e depois
        // sobrescreve ws.data com o LiveWSData completo.
        const partial: Partial<LiveWSData> = { origin }
        ws.data = partial as LiveWSData
      }

      config.onOpen(ws)

      socket.on('message', (data: Buffer | ArrayBuffer | Buffer[], isBinary?: boolean) => {
        let message: unknown
        const binary = isBinary ?? false

        if (binary) {
          if (data instanceof Buffer) {
            message = data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength)
          } else if (data instanceof ArrayBuffer) {
            message = data
          } else {
            message = Buffer.concat(data as Buffer[])
          }
        } else {
          message = typeof data === 'string' ? data : data.toString('utf-8')
        }

        config.onMessage(ws, message, binary)
      })

      socket.on('close', (code: number, reason: Buffer) => {
        config.onClose(ws, code, reason?.toString('utf-8') ?? '')
      })

      socket.on('error', (error: Error) => {
        if (config.onError) config.onError(ws, error)
      })
    })
  }

  /**
   * Rotas Fetch (Request/Response) — usadas pelo transporte SSE.
   * Registradas num escopo encapsulado cujo parser de corpo NÃO consome o
   * stream: a ponte lê o corpo cru (JSON ou binário) direto de `req.raw`.
   *
   * Quem responde é o Fastify, e não `reply.raw`: assim valem os headers que os hooks põem no
   * reply (CORS, cookies), inclusive em `onSend`.
   */
  registerRawRoutes(routes: RawHttpRoute[]): void {
    this.watchClose()
    this.app.register(async (scope: FastifyInstance) => {
      scope.removeAllContentTypeParsers()
      scope.addContentTypeParser(
        '*',
        (_req: unknown, _payload: unknown, done: (err: Error | null, body?: unknown) => void) => done(null),
      )
      const own = new WeakMap<FastifyReply, Headers>()
      // O onSend da rota é o último a rodar: um padrão posto num hook (ex.: Cache-Control) não troca
      // os headers de que o stream depende.
      const onSend = async (_req: FastifyRequest, reply: FastifyReply) => {
        const headers = own.get(reply)
        if (headers) setHeaders(reply, headers)
        if (this.closing) reply.header('connection', 'close')
      }
      for (const route of routes) {
        const handler = async (req: FastifyRequest, reply: FastifyReply) => {
          this.track(reply.raw)
          let response: Response
          try {
            response = await route.handler(await nodeToFetchRequest(req.raw), req.ip)
          } catch (error: unknown) {
            return reply
              .code(500)
              .header('Content-Type', 'application/json')
              .send(JSON.stringify({ error: error instanceof Error ? error.message : String(error) }))
          }
          if (reply.raw.destroyed) {
            // O cliente saiu enquanto um hook ou o handler esperava: o 'close' já passou.
            await response.body?.cancel()
            return reply.hijack()
          }
          own.set(reply, response.headers)
          reply.code(response.status)
          setHeaders(reply, response.headers)
          if (!response.body) return reply.send()

          const body = Readable.fromWeb(response.body as NodeReadableStream)
          // O Fastify só encerra o stream que ele próprio escreve. Num HEAD, que descarta o corpo,
          // a sessão SSE ficaria aberta sem ninguém do outro lado.
          reply.raw.once('close', () => body.destroy())
          return reply.send(body)
        }
        if (route.method === 'GET') scope.get(route.path, { onSend }, handler)
        else scope.post(route.path, { onSend }, handler)
      }
    })
  }

  /**
   * O Fastify só roda `onClose` depois que o servidor HTTP fechou, e ele espera estas respostas.
   * Terminar o stream não basta: a conexão keep-alive seguraria o close() até o `keepAliveTimeout`,
   * e um cliente que parou de ler nunca deixa a resposta terminar.
   */
  private watchClose(): void {
    if (this.watchingClose) return
    this.watchingClose = true
    this.app.addHook('preClose', async () => {
      this.closing = true
      for (const res of this.responses) this.release(res)
    })
  }

  private track(res: FastifyReply['raw']): void {
    if (res.destroyed) return // o cliente saiu antes do handler: o 'close' já passou
    this.responses.add(res)
    res.once('close', () => this.responses.delete(res))
    // Passou pela checagem do Fastify antes do close() (ex.: esperava um hook assíncrono).
    if (this.closing) this.release(res)
  }

  private release(res: FastifyReply['raw']): void {
    const giveUp = setTimeout(() => res.destroy(), CLOSE_GRACE_MS)
    giveUp.unref()
    res.once('close', () => clearTimeout(giveUp))
    // No HTTP/2 a conexão é de várias respostas, e quem a fecha é o Fastify. O socket do `app.inject()`
    // não tem destroySoon().
    if (res.req.httpVersionMajor === 1) res.once('finish', () => res.req.socket.destroySoon?.())
  }

  registerHttpRoutes(routes: HttpRouteDefinition[]): void {
    for (const route of routes) {
      const handler = async (req: FastifyRequest, reply: FastifyReply) => {
        try {
          const request = {
            params: (req.params || {}) as Record<string, string>,
            query: (req.query || {}) as Record<string, string | undefined>,
            body: req.body,
            headers: req.headers as Record<string, string | undefined>,
          }

          const response = await route.handler(request)
          reply.status(response.status ?? 200)
          if (response.headers) {
            for (const [key, value] of Object.entries(response.headers)) {
              reply.header(key, value)
            }
          }
          return reply.send(response.body)
        } catch (error: unknown) {
          return reply.status(500).send({ error: (error as { message?: string } | null | undefined)?.message })
        }
      }

      switch (route.method) {
        case 'GET':
          this.app.get(route.path, handler)
          break
        case 'POST':
          this.app.post(route.path, handler)
          break
        case 'PUT':
          this.app.put(route.path, handler)
          break
        case 'DELETE':
          this.app.delete(route.path, handler)
          break
      }
    }
  }

  async shutdown(): Promise<void> {
    // Fastify handles WebSocket cleanup via @fastify/websocket on close
  }
}

function setHeaders(reply: FastifyReply, headers: Headers): void {
  headers.forEach((value, name) => void reply.header(name, value))
}

/**
 * Wrap a raw `ws` WebSocket (from @fastify/websocket v11+) into GenericWebSocket.
 */
function wrapFastifyWs(rawWs: WsWebSocket, req?: FastifyRequest): GenericWebSocket {
  // LiveWSData fica numa closure; só existe depois do handleOpen()
  const dataStore: { value?: LiveWSData } = {}

  const ws: GenericWebSocket = {
    send(data: string | ArrayBuffer | Uint8Array, compress?: boolean) {
      if (rawWs.readyState !== rawWs.OPEN) return
      if (rawWs.bufferedAmount > MAX_WS_BUFFERED_BYTES) {
        rawWs.close(1008, 'WebSocket backpressure: client too slow')
        return
      }
      rawWs.send(data, { compress: compress ?? false })
    },
    close(code?: number, reason?: string) {
      rawWs.close(code, reason)
    },
    get data(): LiveWSData {
      return dataStore.value as LiveWSData
    },
    set data(value: LiveWSData) {
      dataStore.value = value
    },
    get remoteAddress(): string {
      return req?.ip || req?.socket?.remoteAddress || ''
    },
    get readyState(): 0 | 1 | 2 | 3 {
      return (rawWs.readyState ?? 3) as 0 | 1 | 2 | 3
    },
  }

  return ws
}

// -- Plug-and-play helpers --

export interface FastifyLiveOptions extends FastifyTransportOptions {
  /** Components path for auto-discovery */
  componentsPath?: string
  /** WebSocket endpoint path. Defaults to '/api/live/ws' */
  wsPath?: string
  /** HTTP monitoring routes prefix. Defaults to '/api/live'. Set to false to disable. */
  httpPrefix?: string | false
  /** Who may use the `httpPrefix` routes. Without it they answer 403. */
  authorizeHttp?: import('@fluxstack/live').LiveServerOptions['authorizeHttp']
  /** Also accept Server-Sent Events, next to WebSocket. */
  sse?: import('@fluxstack/live').LiveServerOptions['sse']
  /** Also accept HTTP long-polling. */
  http?: import('@fluxstack/live').LiveServerOptions['http']
  /** Upload limits, folder and public path. */
  fileUpload?: import('@fluxstack/live').LiveServerOptions['fileUpload']
  /** Enable debug mode. Defaults to false. */
  debug?: boolean
  /** URL path to serve the browser client bundle. Defaults to '/live-client.js'. Set to false to disable. */
  clientPath?: string | false
  /** Optional cross-instance pub/sub adapter for horizontal room scaling (e.g. RedisRoomAdapter). */
  roomPubSub?: import('@fluxstack/live').LiveServerOptions['roomPubSub']
  /** With `roomPubSub`: room events reach the members on other servers. Defaults to false. */
  relayRoomEvents?: import('@fluxstack/live').LiveServerOptions['relayRoomEvents']
  /** With `roomPubSub`: room state and member count are the same on all servers. Defaults to false. */
  shareRoomState?: import('@fluxstack/live').LiveServerOptions['shareRoomState']
  /** Optional cluster adapter for cross-instance singleton coordination (e.g. RedisClusterAdapter). */
  cluster?: import('@fluxstack/live').LiveServerOptions['cluster']
}

/**
 * Resolve the filesystem path to the @fluxstack/live/client IIFE browser bundle.
 */
function resolveClientBundlePath(): string | null {
  try {
    // No dist/index.cjs o bundler troca `import.meta` por um objeto vazio; lá existe o `__filename`.
    return createRequire(import.meta.url ?? __filename).resolve('@fluxstack/live/client/browser')
  } catch {
    // @fluxstack/live/client not installed
    return null
  }
}

/**
 * Register a route that serves the @fluxstack/live/client browser bundle.
 */
function registerClientBundle(app: FastifyInstance, clientPath: string | false | undefined): void {
  if (clientPath === false) return
  const route = clientPath || '/live-client.js'

  const bundlePath = resolveClientBundlePath()
  if (!bundlePath || !existsSync(bundlePath)) return

  const bundle = readFileSync(bundlePath, 'utf-8')

  app.get(route, (_req: FastifyRequest, reply: FastifyReply) => {
    reply.header('Content-Type', 'application/javascript').header('Cache-Control', 'public, max-age=86400').send(bundle)
  })
}

export interface FastifyLiveResult {
  /** The LiveServer instance (rooms, registry, etc.) */
  liveServer: import('@fluxstack/live').LiveServer
}

/**
 * Plug-and-play: wire up @fluxstack/live on a Fastify app in one call.
 *
 * @example
 * ```ts
 * import Fastify from 'fastify'
 * import { fastifyLive } from '@fluxstack/live/fastify'
 *
 * const app = Fastify()
 * const { liveServer } = await fastifyLive(app, {
 *   componentsPath: './components',
 * })
 * await app.listen({ port: 3000 })
 * ```
 */
export async function fastifyLive(app: FastifyInstance, options: FastifyLiveOptions = {}): Promise<FastifyLiveResult> {
  const { LiveServer } = await import('@fluxstack/live')
  const fastifyWebsocket = await import('@fastify/websocket')

  // Register @fastify/websocket if not already registered
  if (!app.hasDecorator('websocketServer')) {
    await app.register(fastifyWebsocket.default, {
      options: {
        maxPayload: options.maxPayload ?? 10 * 1024 * 1024,
        perMessageDeflate: options.perMessageDeflate ?? false,
      },
    })
  }

  const {
    componentsPath,
    wsPath,
    httpPrefix,
    authorizeHttp,
    sse,
    http,
    fileUpload,
    debug,
    clientPath,
    roomPubSub,
    relayRoomEvents,
    shareRoomState,
    cluster,
    ...transportOpts
  } = options

  registerClientBundle(app, clientPath)

  const transport = new FastifyTransport(app, transportOpts)

  const liveServer = new LiveServer({
    transport,
    componentsPath,
    wsPath,
    httpPrefix,
    authorizeHttp,
    sse,
    http,
    fileUpload,
    debug,
    roomPubSub,
    relayRoomEvents,
    shareRoomState,
    cluster,
  })

  await liveServer.start()

  app.addHook('preClose', async () => liveServer.closeHttpSessions())

  // Graceful shutdown
  app.addHook('onClose', async () => {
    await liveServer.shutdown()
  })

  return { liveServer }
}

// -- Fastify Plugin (.register) helper --

/**
 * Fastify plugin that wires up @fluxstack/live automatically.
 *
 * @example
 * ```ts
 * import Fastify from 'fastify'
 * import { live } from '@fluxstack/live/fastify'
 *
 * const app = Fastify()
 * await app.register(live, { componentsPath: './components', debug: true })
 * await app.listen({ port: 3000 })
 * ```
 */
export const live: FastifyPluginAsync<FastifyLiveOptions> = Object.assign(
  async (app: FastifyInstance, options: FastifyLiveOptions) => {
    const result = await fastifyLive(app, options)

    // Decorate the Fastify instance with the liveServer reference
    app.decorate('liveServer', result.liveServer)
  },
  // What `fastify-plugin` writes. Without the first one, `app.liveServer` would exist only inside the plugin.
  {
    [Symbol.for('skip-override')]: true,
    [Symbol.for('fastify.display-name')]: '@fluxstack/live/fastify',
    [Symbol.for('plugin-meta')]: { name: '@fluxstack/live/fastify', fastify: '>=4.16.0' },
  },
)

// Augment Fastify types so app.liveServer is typed
declare module 'fastify' {
  interface FastifyInstance {
    liveServer: import('@fluxstack/live').LiveServer
  }
}

export { FastifyTransport as default }
