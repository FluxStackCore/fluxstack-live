// @fluxstack/live/express - Express Transport Adapter
//
// Bridges @fluxstack/live with Express HTTP + ws WebSocket library.
//
// Easiest (middleware):
//   import express from 'express'
//   import { live } from '@fluxstack/live/express'
//
//   const app = express()
//   app.use(live({ componentsPath: './components' }))
//   app.listen(3000)
//
// Factory (when you need httpServer/liveServer refs):
//   import { expressLive } from '@fluxstack/live/express'
//   const app = express()
//   const { httpServer, liveServer } = await expressLive(app, { componentsPath: './components' })
//   httpServer.listen(3000)
//
// Advanced (manual wiring):
//   import { ExpressTransport } from '@fluxstack/live/express'
//   const transport = new ExpressTransport(app, httpServer)
//   const liveServer = new LiveServer({ transport, componentsPath: '...' })
//   await liveServer.start()

import { Router, type Express, type IRouter, type NextFunction, type Request, type Response } from 'express'
import type { Server as HttpServer, IncomingMessage } from 'http'
import type { Duplex } from 'stream'
import { readFileSync, existsSync } from 'fs'
import { createRequire } from 'module'
import { WebSocketServer, WebSocket as WsWebSocket } from 'ws'
import type {
  LiveTransport,
  WebSocketConfig,
  HttpRouteDefinition,
  RawHttpRoute,
  GenericWebSocket,
  LiveWSData,
} from '@fluxstack/live'
import {
  DEFAULT_HTTP_POLLING_PATH,
  DEFAULT_SSE_PATH,
  handleNodeWithFetch,
  MAX_WS_BUFFERED_BYTES,
} from '@fluxstack/live'

export interface ExpressTransportOptions {
  /** Maximum payload size for WebSocket messages. Defaults to 10MB. */
  maxPayload?: number
  /** Enable per-message deflate compression. Defaults to false. */
  perMessageDeflate?: boolean
}

export class ExpressTransport implements LiveTransport {
  private app: IRouter
  private httpServer: HttpServer
  private wss?: WebSocketServer
  private options: ExpressTransportOptions
  private onUpgrade?: (req: IncomingMessage, socket: Duplex, head: Buffer) => void

  constructor(app: IRouter, httpServer: HttpServer, options: ExpressTransportOptions = {}) {
    this.app = app
    this.httpServer = httpServer
    this.options = options
  }

  registerWebSocket(config: WebSocketConfig): void {
    // `noServer`: com `server`, o ws reemite o 'error' do servidor HTTP (ex.: EADDRINUSE) no
    // WebSocketServer, onde ninguém escuta, e o processo cai mesmo que o app o trate.
    const wss = new WebSocketServer({
      noServer: true,
      path: config.path,
      maxPayload: this.options.maxPayload ?? 10 * 1024 * 1024,
      perMessageDeflate: this.options.perMessageDeflate ?? false,
    })

    this.wss = wss
    // Outros caminhos também passam pelo handleUpgrade, que responde 400, igual ao modo `server`.
    this.onUpgrade = (req, socket, head) => {
      wss.handleUpgrade(req, socket, head, (client) => wss.emit('connection', client, req))
    }
    this.httpServer.on('upgrade', this.onUpgrade)

    wss.on('connection', (rawWs: WsWebSocket, req) => {
      const ws = wrapNodeWs(rawWs, req)

      // Extract origin from upgrade request for CSRF validation
      const origin = req?.headers?.origin
      if (origin) {
        // Pré-preenchimento parcial: handleOpen() lê `origin` e depois
        // sobrescreve ws.data com o LiveWSData completo.
        const partial: Partial<LiveWSData> = { origin }
        ws.data = partial as LiveWSData
      }

      config.onOpen(ws)

      rawWs.on('message', (data, isBinary) => {
        let message: unknown
        if (isBinary) {
          // Binary data as ArrayBuffer
          if (data instanceof Buffer) {
            message = data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength)
          } else if (data instanceof ArrayBuffer) {
            message = data
          } else {
            // Array of Buffers
            message = Buffer.concat(data as Buffer[])
          }
        } else {
          // Text message
          message = data.toString('utf-8')
        }
        config.onMessage(ws, message, !!isBinary)
      })

      rawWs.on('close', (code, reason) => {
        config.onClose(ws, code, reason.toString('utf-8'))
      })

      rawWs.on('error', (error) => {
        if (config.onError) config.onError(ws, error)
      })
    })
  }

  /** Rotas Fetch (Request/Response) — usadas pelo transporte SSE. */
  registerRawRoutes(routes: RawHttpRoute[]): void {
    for (const route of routes) {
      const handler = (req: Request, res: Response) => {
        handleNodeWithFetch(req, res, (request) => route.handler(request, req.ip)).catch((error: unknown) => {
          if (!res.headersSent) res.status(500).json({ error: error instanceof Error ? error.message : String(error) })
        })
      }
      if (route.method === 'GET') this.app.get(route.path, handler)
      else this.app.post(route.path, handler)
    }
  }

  registerHttpRoutes(routes: HttpRouteDefinition[]): void {
    for (const route of routes) {
      const handler = async (req: Request, res: Response) => {
        try {
          const request = {
            params: (req.params || {}) as Record<string, string>,
            query: (req.query || {}) as Record<string, string | undefined>,
            body: req.body,
            headers: req.headers as Record<string, string | undefined>,
          }

          const response = await route.handler(request)
          res.status(response.status ?? 200)
          if (response.headers) {
            for (const [key, value] of Object.entries(response.headers)) {
              res.setHeader(key, value)
            }
          }
          res.json(response.body)
        } catch (error: unknown) {
          res.status(500).json({ error: (error as { message?: string } | null | undefined)?.message })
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
    if (this.wss) {
      for (const client of this.wss.clients) {
        client.close(1001, 'Server shutting down')
      }
      // No modo `noServer`, o close() do ws não tira o nosso listener.
      if (this.onUpgrade) this.httpServer.off('upgrade', this.onUpgrade)
      this.wss.close()
    }
  }
}

/**
 * Wrap a `ws` WebSocket into GenericWebSocket.
 */
function wrapNodeWs(rawWs: WsWebSocket, req?: IncomingMessage): GenericWebSocket {
  // LiveWSData fica numa closure; só existe depois do handleOpen()
  const dataStore: { value?: LiveWSData } = {}

  const ws: GenericWebSocket = {
    send(data: string | ArrayBuffer | Uint8Array, compress?: boolean) {
      if (rawWs.readyState !== WsWebSocket.OPEN) return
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
      return req?.socket?.remoteAddress || ''
    },
    get readyState(): 0 | 1 | 2 | 3 {
      return rawWs.readyState as 0 | 1 | 2 | 3
    },
  }

  return ws
}

// ── Plug-and-play helper ──

export interface ExpressLiveOptions extends ExpressTransportOptions {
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
 * Reads the IIFE bundle once and caches it in memory.
 */
function registerClientBundle(app: Express, clientPath: string | false | undefined): void {
  if (clientPath === false) return
  const route = clientPath || '/live-client.js'

  const bundlePath = resolveClientBundlePath()
  if (!bundlePath || !existsSync(bundlePath)) return

  const bundle = readFileSync(bundlePath, 'utf-8')

  app.get(route, (_req: Request, res: Response) => {
    res.setHeader('Content-Type', 'application/javascript')
    res.setHeader('Cache-Control', 'public, max-age=86400')
    res.send(bundle)
  })
}

export interface ExpressLiveResult {
  /** The HTTP server wrapping the Express app (needed for .listen()) */
  httpServer: HttpServer
  /** The LiveServer instance (rooms, registry, etc.) */
  liveServer: import('@fluxstack/live').LiveServer
}

/**
 * Plug-and-play: wire up @fluxstack/live on an Express app in one call.
 *
 * @example
 * ```ts
 * import express from 'express'
 * import { expressLive } from '@fluxstack/live/express'
 *
 * const app = express()
 * const { httpServer, liveServer } = await expressLive(app, {
 *   componentsPath: './components',
 * })
 * httpServer.listen(3000)
 * ```
 */
export async function expressLive(app: Express, options: ExpressLiveOptions = {}): Promise<ExpressLiveResult> {
  const { LiveServer } = await import('@fluxstack/live')
  const { createServer } = await import('http')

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

  const httpServer = createServer(app)
  const transport = new ExpressTransport(app, httpServer, transportOpts)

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

  return { httpServer, liveServer }
}

// ── Middleware (.use) helper ──

/** App Express com o handler de shutdown que o `live()` guarda para não acumular listeners. */
type PatchableExpress = Express & { __liveShutdownHandler?: () => Promise<void> }

export interface LiveMiddlewareResult {
  /** The middleware function to pass to app.use() */
  (req: Request, res: Response, next: NextFunction): void
  /** The LiveServer instance (available after app.listen() resolves) */
  liveServer: import('@fluxstack/live').LiveServer | null
}

/**
 * Express middleware that wires up @fluxstack/live automatically.
 * Hooks into `app.listen()` to capture the httpServer and attach WebSocket.
 * The routes answer from where `app.use(live(app))` is: what comes before it (CORS, sessions,
 * `express.json()`) runs first, and a 404 handler or an SPA fallback after it does not take them.
 *
 * @example
 * ```ts
 * import express from 'express'
 * import { live } from '@fluxstack/live/express'
 *
 * const app = express()
 * app.use(live(app, { componentsPath: './components' }))
 * app.listen(3000)
 * ```
 */
export function live(app: Express, options: ExpressLiveOptions = {}): LiveMiddlewareResult {
  let liveServer: import('@fluxstack/live').LiveServer | null = null
  /** Rotas do último `listen()`: um novo troca o router, e nada mais chega ao LiveServer antigo. */
  let routes: Router | null = null
  /** Pendente entre o `listen()` e o fim do `start()`, quando o router ainda está vazio. Nunca rejeita. */
  let starting: Promise<void> | null = null

  const pathOf = (option: boolean | { path?: string } | undefined, fallback: string) =>
    option ? [(option === true ? undefined : option.path) ?? fallback] : []
  const livePaths = [
    ...(options.httpPrefix === false ? [] : [options.httpPrefix ?? '/api/live']),
    ...pathOf(options.sse, DEFAULT_SSE_PATH),
    ...pathOf(options.http, DEFAULT_HTTP_POLLING_PATH),
  ].map((path) => path.toLowerCase())
  const isLivePath = (path: string) => {
    const requested = path.toLowerCase()
    return livePaths.some((live) => requested === live || requested.startsWith(`${live}/`))
  }

  // Serve the client bundle automatically
  registerClientBundle(app, options.clientPath)

  // Hook app.listen() immediately to capture the httpServer
  const originalListen = app.listen.bind(app)

  // `listen` tem vários overloads; a versão patcheada repassa os args intactos.
  type ListenFn = (...args: unknown[]) => HttpServer
  const patchable = app as PatchableExpress
  ;(patchable as { listen: ListenFn }).listen = function patchedListen(...args: unknown[]) {
    const httpServer = (originalListen as ListenFn)(...args)

    // Attach live system to the server (async, WS can attach to a running server)
    const {
      componentsPath,
      wsPath,
      httpPrefix,
      authorizeHttp,
      sse,
      http,
      fileUpload,
      debug,
      clientPath: _,
      roomPubSub,
      relayRoomEvents,
      shareRoomState,
      cluster,
      ...transportOpts
    } = options
    if (!routes) app.use(answerLive) // `live(app)` sem app.use(), ou montado num prefixo: no fim do app
    const router = Router({
      caseSensitive: app.enabled('case sensitive routing'),
      strict: app.enabled('strict routing'),
    })
    routes = router
    const transport = new ExpressTransport(router, httpServer, transportOpts)

    const started = import('@fluxstack/live').then(({ LiveServer }) => {
      liveServer = new LiveServer({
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
      middleware.liveServer = liveServer
      return liveServer.start()
    })
    const settled = () => {
      if (routes === router) starting = null
    }
    starting = started.then(settled, settled)
    // Sem catch: um start() que falha segue sendo uma rejeição sem tratamento, mesmo com requests à espera dele.
    void started.then(() => {
      if (debug) {
        console.log(`[live] Components: ${liveServer!.registry.getRegisteredComponentNames().join(', ')}`)
      }
    })

    // Handle graceful shutdown (remove previous handlers to avoid accumulation)
    if (patchable.__liveShutdownHandler) {
      process.removeListener('SIGINT', patchable.__liveShutdownHandler)
      process.removeListener('SIGTERM', patchable.__liveShutdownHandler)
    }
    const onShutdown = async () => {
      if (liveServer) await liveServer.shutdown()
      httpServer.close()
      process.exit(0)
    }
    patchable.__liveShutdownHandler = onShutdown
    process.on('SIGINT', onShutdown)
    process.on('SIGTERM', onShutdown)

    return httpServer
  }

  function answerLive(req: Request, res: Response, next: NextFunction) {
    if (!routes) {
      next()
      return
    }
    // Só as rotas do live esperam o start(); um start() lento não segura o resto do app.
    if (starting && isLivePath(req.path)) {
      void starting.then(() => answerLive(req, res, next))
      return
    }
    routes(req, res, next)
  }

  const middleware: LiveMiddlewareResult = Object.assign(
    function liveMiddleware(req: Request, res: Response, next: NextFunction) {
      // Num prefixo (`app.use('/x', live(app))`) os caminhos do live não mudam: responde o do fim do app.
      if (req.baseUrl) return next()
      answerLive(req, res, next)
    },
    { liveServer: null as import('@fluxstack/live').LiveServer | null },
  )

  return middleware
}

export { ExpressTransport as default }
