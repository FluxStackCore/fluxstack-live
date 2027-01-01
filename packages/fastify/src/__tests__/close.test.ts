// app.close() com clientes de SSE e long-polling: eles são avisados e não seguram o servidor.
import http from 'node:http'
import net, { type AddressInfo } from 'node:net'
import Fastify, { type FastifyInstance } from 'fastify'
import websocket from '@fastify/websocket'
import { afterEach, expect, it } from 'vitest'
import { LiveServer } from '@fluxstack/live'
import { fastifyLive, FastifyTransport, type FastifyLiveOptions } from '../index'

const SHUTDOWN = { code: 1001, reason: 'server shutdown' }

// Um agente com keep-alive: a conexão do cliente continua aberta depois da resposta, como num navegador.
const agent = new http.Agent({ keepAlive: true })
let app: FastifyInstance | null = null

afterEach(async () => {
  app?.server.closeAllConnections()
  await app?.close()
  app = null
})

async function start(options: FastifyLiveOptions = { sse: true, http: true }, setup?: (a: FastifyInstance) => void) {
  const instance = Fastify()
  app = instance
  setup?.(instance)
  const { liveServer } = await fastifyLive(instance, options)
  const url = await instance.listen({ port: 0, host: '127.0.0.1' })
  return { app: instance, liveServer, url }
}

/** A falha é o close() não terminar: melhor um erro logo do que o tempo limite do teste. */
async function closeWithin(instance: FastifyInstance, ms: number): Promise<void> {
  const closed = instance.close()
  let timer: ReturnType<typeof setTimeout> | undefined
  const late = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error(`app.close() não terminou em ${ms} ms`)), ms)
  })
  await Promise.race([closed, late]).finally(() => clearTimeout(timer))
}

/** Abre a request e devolve a resposta inteira quando ela acabar; `started` resolve no primeiro byte. */
function request(url: string, headers: Record<string, string> = {}) {
  let first = () => {}
  const started = new Promise<void>((resolve) => (first = resolve))
  const done = new Promise<{ status: number; connection: string | undefined; text: string }>((resolve, reject) => {
    http
      .get(url, { agent, headers }, (res) => {
        let text = ''
        res.on('data', (chunk) => {
          text += String(chunk)
          first()
        })
        res.on('end', () => resolve({ status: res.statusCode ?? 0, connection: res.headers.connection, text }))
        res.on('error', reject)
      })
      .on('error', reject)
  })
  done.catch(() => {})
  return { started, done }
}

it('stream SSE: recebe `event: close` com 1001 e o close() termina', async () => {
  const { app, url } = await start()
  const stream = request(`${url}/api/live/sse`)
  await stream.started
  await closeWithin(app, 1000)
  expect((await stream.done).text).toContain(`event: close\ndata: ${JSON.stringify(SHUTDOWN)}`)
})

it('long-poll em espera: responde com o encerramento e o close() termina', async () => {
  const { app, liveServer, url } = await start()
  const { token } = JSON.parse((await request(`${url}/api/live/http`).done).text) as { token: string }
  const headers = { 'x-live-session': token }
  await request(`${url}/api/live/http/poll`, headers).done // leva o CONNECTION_ESTABLISHED
  const poll = request(`${url}/api/live/http/poll`, headers)
  const sessions = (liveServer.httpPollingHub as unknown as { sockets: Map<string, { isWaiting: boolean }> }).sockets
  await expect.poll(() => sessions.get(token)?.isWaiting).toBe(true)
  await closeWithin(app, 1000)
  expect(JSON.parse((await poll.done).text)).toEqual({ frames: [], closed: SHUTDOWN })
})

it('um cliente que parou de ler segura o close() por pouco tempo', async () => {
  const { app, liveServer } = await start({ sse: { heartbeatMs: 0 } })
  const client = net.connect((app.server.address() as AddressInfo).port, '127.0.0.1')
  client.on('error', () => {})
  client.write('GET /api/live/sse HTTP/1.1\r\nHost: x\r\n\r\n')
  await new Promise((resolve) => client.once('data', resolve))
  client.pause()
  const hub = liveServer.sseHub as unknown as { sockets: Map<string, { send(data: string): void; readyState: number }> }
  const [session] = hub.sockets.values()
  while (session?.readyState === 1) {
    session.send('x'.repeat(64 * 1024))
    await new Promise((resolve) => setImmediate(resolve))
  }
  await closeWithin(app, 4000)
  client.destroy()
})

it.each(['/api/live/sse', '/api/live/http'])(
  '%s que esperava um hook quando o close() começou recebe 503, e não abre outra sessão',
  async (path) => {
    let release: (() => void) | undefined
    const { app, url } = await start({ sse: true, http: true }, (a) => {
      a.addHook('onRequest', async (req) => {
        if (req.headers['x-slow']) await new Promise<void>((resolve) => (release = resolve))
      })
    })
    const late = request(url + path, { 'x-slow': '1' })
    await expect.poll(() => release).toBeTypeOf('function')
    setTimeout(() => release?.(), 50) // com o close() já em andamento
    await closeWithin(app, 1000)
    expect(await late.done).toMatchObject({ status: 503, connection: 'close' })
  },
)

it('uma request comum em andamento termina, e o onClose do app ainda usa o LiveServer', async () => {
  const instance = Fastify()
  app = instance
  let arrived = () => {}
  const slowStarted = new Promise<void>((resolve) => (arrived = resolve))
  instance.get('/lenta', async () => {
    arrived()
    await new Promise((resolve) => setTimeout(resolve, 150))
    return 'pronta'
  })
  const { liveServer } = await fastifyLive(instance, { sse: true })
  const order: string[] = []
  const shutdown = liveServer.shutdown.bind(liveServer)
  liveServer.shutdown = async () => {
    order.push('shutdown')
    await shutdown()
  }
  // os onClose rodam do último para o primeiro: este vem antes do shutdown() do adapter
  instance.addHook('onClose', async () => {
    order.push('app')
  })
  const url = await instance.listen({ port: 0, host: '127.0.0.1' })
  const stream = request(`${url}/api/live/sse`)
  const slow = request(`${url}/lenta`, { connection: 'close' })
  await stream.started
  await slowStarted
  await closeWithin(instance, 2000)
  expect(await slow.done).toMatchObject({ status: 200, text: 'pronta' })
  expect(order).toEqual(['app', 'shutdown'])
})

it('shutdown() chamado pelo app antes do close() não atrapalha', async () => {
  const { app, liveServer, url } = await start()
  const stream = request(`${url}/api/live/sse`)
  await stream.started
  await liveServer.shutdown()
  await closeWithin(app, 1000)
  expect((await stream.done).text).toContain('event: close')
})

it('montado à mão: closeHttpSessions() num preClose avisa os clientes', async () => {
  const instance = Fastify()
  app = instance
  await instance.register(websocket)
  const liveServer = new LiveServer({ transport: new FastifyTransport(instance), sse: true })
  await liveServer.start()
  instance.addHook('preClose', async () => liveServer.closeHttpSessions())
  instance.addHook('onClose', () => liveServer.shutdown())
  const url = await instance.listen({ port: 0, host: '127.0.0.1' })
  const stream = request(`${url}/api/live/sse`)
  await stream.started
  await closeWithin(instance, 1000)
  expect((await stream.done).text).toContain(JSON.stringify(SHUTDOWN))
})

it('app.inject(): um poll em espera também termina', async () => {
  const { app } = await start({ http: true })
  const { token } = (await app.inject('/api/live/http')).json<{ token: string }>()
  const poll = () => app.inject({ url: '/api/live/http/poll', headers: { 'x-live-session': token } })
  await poll()
  const waiting = poll()
  await new Promise((resolve) => setTimeout(resolve, 20))
  await closeWithin(app, 1000)
  expect((await waiting).json()).toEqual({ frames: [], closed: SHUTDOWN })
})
