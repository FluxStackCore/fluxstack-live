import type { Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { LiveServer } from '@fluxstack/live'
import { LiveConnection } from '@fluxstack/live/client'
import express from 'express'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { expressLive, live, type ExpressLiveOptions } from '../index'

let server: Server | undefined
afterEach(() => {
  server?.closeAllConnections()
  server?.close()
})

/** Endereço do SSE sem `authorizeHttp`: 404 = transporte desligado. */
async function check(httpServer: Server) {
  server = httpServer
  if (!httpServer.listening) await new Promise<void>((resolve) => httpServer.listen(0, '127.0.0.1', resolve))
  const base = `http://127.0.0.1:${(httpServer.address() as AddressInfo).port}`
  const status = async (path: string) => {
    const response = await fetch(base + path)
    await response.body?.cancel()
    return response.status
  }
  await expect.poll(() => status('/api/live/sse')).toBe(200)
  expect(await status('/api/live/http')).toBe(200)
  expect(await status('/live-client.js')).toBe(200)
}

describe('atalhos do Express', () => {
  it('expressLive aceita sse e http, e serve o cliente do navegador', async () => {
    const { httpServer } = await expressLive(express(), { sse: true, http: true })
    await check(httpServer)
  })

  it.each(['expressLive', 'live'] as const)(
    '%s repassa as opções do LiveServer: origem de fora é recusada',
    async (kind) => {
      const options: ExpressLiveOptions = { sse: true, allowedOrigins: ['https://meusite.com'] }
      const app = express()
      if (kind === 'expressLive') {
        server = (await expressLive(app, options)).httpServer
        await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve))
      } else {
        app.use(live(app, options))
        server = app.listen(0, '127.0.0.1')
        await new Promise((resolve) => server!.once('listening', resolve))
      }
      const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/live/sse`
      const response = await fetch(url, { headers: { origin: 'https://mau.example' } })
      await response.body?.cancel()
      expect(response.status).toBe(403)
    },
  )

  it('live() aceita sse e http, e serve o cliente do navegador', async () => {
    const app = express()
    app.use(live(app, { sse: true, http: true }))
    const httpServer = app.listen(0, '127.0.0.1')
    await new Promise((resolve) => httpServer.once('listening', resolve))
    await check(httpServer)
  })
})

describe('live(): as rotas respondem de onde está o app.use()', () => {
  const stops: Array<() => unknown> = []
  afterEach(async () => {
    vi.restoreAllMocks()
    for (const stop of stops.splice(0)) await stop()
  })

  const allowed: ExpressLiveOptions = { sse: true, http: true, authorizeHttp: () => true }

  /** Espera só o 'listening': as rotas do live ainda podem não existir. */
  async function open(app: express.Express) {
    const httpServer = app.listen(0, '127.0.0.1')
    stops.push(() => {
      httpServer.closeAllConnections()
      httpServer.close()
    })
    await new Promise((resolve) => httpServer.once('listening', resolve))
    const url = `http://127.0.0.1:${(httpServer.address() as AddressInfo).port}`
    const get = async (path: string) => {
      const response = await fetch(url + path)
      await response.body?.cancel()
      return { status: response.status, type: response.headers.get('content-type') ?? '', headers: response.headers }
    }
    return { url, get }
  }

  it.each([
    ['404', (_req: express.Request, res: express.Response) => void res.status(404).send('not found')],
    ['fallback de SPA', (_req: express.Request, res: express.Response) => void res.send('<html></html>')],
  ])('um %s no fim do app não toma as rotas, nem logo após o listen()', async (_name, last) => {
    const app = express()
    app.use(live(app, allowed))
    app.get('/', (_req, res) => void res.send('home'))
    app.use(last)
    const { get } = await open(app)

    for (let round = 0; round < 2; round++) {
      expect(await get('/api/live/sse')).toMatchObject({ status: 200, type: expect.stringContaining('event-stream') })
      expect(await get('/api/live/http')).toMatchObject({ status: 200, type: 'application/json' })
      expect(await get('/api/live/stats')).toMatchObject({ status: 200, type: expect.stringContaining('json') })
    }
    expect((await get('/')).status).toBe(200)
    expect((await get('/outra')).type).toContain('text/html')
  })

  it('o que vem antes do live() roda antes, e a última sessão é do último listen()', async () => {
    const app = express()
    app.use((_req, res, next) => {
      res.setHeader('Access-Control-Allow-Origin', '*')
      next()
    })
    const middleware = live(app, allowed)
    app.use(middleware)
    app.use((_req, res) => void res.status(404).send('not found'))
    const first = await open(app)
    expect((await first.get('/api/live/http')).headers.get('access-control-allow-origin')).toBe('*')
    const oldServer = middleware.liveServer

    const { url } = await open(app)
    const connection = new LiveConnection({ url: `${url.replace('http', 'ws')}/api/live/ws`, transport: 'sse' })
    stops.unshift(() => connection.destroy())
    await expect.poll(() => connection.state.connected).toBe(true)
    expect(middleware.liveServer).not.toBe(oldServer)
    expect(middleware.liveServer?.sseHub?.size).toBe(1)
    expect(oldServer?.sseHub?.size).toBe(0)
  })

  it('caminhos próprios e httpPrefix: false valem, e o padrão fica com o app', async () => {
    const app = express()
    app.use(live(app, { httpPrefix: false, sse: { path: '/eventos' }, http: { path: '/poll' } }))
    app.use((_req, res) => void res.status(404).send('not found'))
    const { get } = await open(app)
    expect((await get('/eventos')).status).toBe(200)
    expect((await get('/poll')).status).toBe(200)
    for (const path of ['/api/live/sse', '/api/live/http', '/api/live/stats']) {
      expect((await get(path)).status).toBe(404)
    }
  })

  it('sem app.use(), ou montado num prefixo, as rotas seguem no caminho configurado', async () => {
    for (const mount of [
      (app: express.Express) => void live(app, allowed),
      (app: express.Express) => void app.use('/x', live(app, allowed)),
    ]) {
      const app = express()
      mount(app)
      const { get } = await open(app)
      expect((await get('/api/live/http')).status).toBe(200)
      expect((await get('/x/api/live/http')).status).toBe(404)
    }
  })

  it('enquanto o start() não termina, só as rotas do live esperam', async () => {
    let finish = () => {}
    const start = LiveServer.prototype.start
    const starting = vi.spyOn(LiveServer.prototype, 'start').mockImplementation(async function (this: LiveServer) {
      await new Promise<void>((resolve) => (finish = resolve))
      await start.call(this)
    })
    const app = express()
    app.use(live(app, allowed))
    app.use((_req, res) => void res.send('app'))
    const { get } = await open(app)
    await expect.poll(() => starting.mock.calls.length).toBe(1)

    let answered = false
    const waiting = get('/api/live/stats').finally(() => (answered = true))
    expect((await get('/')).status).toBe(200)
    expect((await get('/api/live-chat')).status).toBe(200)
    expect(answered).toBe(false)
    finish()
    expect((await waiting).type).toContain('json')
  })

  it('um start() que falha não é engolido, mesmo com uma request à espera dele', async () => {
    let fail = () => {}
    const failure = new Error('falhou ao iniciar')
    const starting = vi
      .spyOn(LiveServer.prototype, 'start')
      .mockImplementation(() => new Promise<void>((_resolve, reject) => (fail = () => reject(failure))))
    // No lugar dos ouvintes do vitest, que marcariam o teste como falho.
    const listeners = process.rawListeners('unhandledRejection') as NodeJS.UnhandledRejectionListener[]
    const unhandled: unknown[] = []
    process.removeAllListeners('unhandledRejection')
    process.on('unhandledRejection', (reason) => unhandled.push(reason))
    stops.push(() => {
      process.removeAllListeners('unhandledRejection')
      for (const listener of listeners) process.on('unhandledRejection', listener)
    })

    const app = express()
    app.use(live(app, allowed))
    app.use((_req, res) => void res.status(404).send('not found'))
    const { get } = await open(app)
    await expect.poll(() => starting.mock.calls.length).toBe(1)
    const waiting = get('/api/live/http')
    await get('/')
    fail()
    expect((await waiting).status).toBe(404)
    await expect.poll(() => unhandled).toEqual([failure])
  })
})
