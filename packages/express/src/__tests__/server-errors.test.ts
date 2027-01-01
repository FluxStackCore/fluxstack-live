// O 'error' do servidor HTTP é do app: o WebSocket do adapter não pode reemiti-lo nem engoli-lo.
import { createServer, type Server } from 'node:http'
import net, { type AddressInfo } from 'node:net'
import express from 'express'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { LiveServer } from '@fluxstack/live'
import { WebSocketServer } from 'ws'
import { ExpressTransport, expressLive, live } from '../index'

const listen = (server: Server) => new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
const portOf = (server: Server) => (server.address() as AddressInfo).port

let stops: Array<() => unknown> = []
afterEach(async () => {
  for (const stop of stops.reverse()) await stop()
  stops = []
})

describe('porta em uso', () => {
  let busyPort = 0
  beforeEach(async () => {
    const other = createServer()
    await listen(other)
    busyPort = portOf(other)
    stops.push(() => other.close())
  })

  async function manual(onServer?: (server: Server) => void) {
    const app = express()
    const httpServer = createServer(app)
    onServer?.(httpServer)
    const liveServer = new LiveServer({ transport: new ExpressTransport(app, httpServer) })
    await liveServer.start()
    stops.push(() => liveServer.shutdown())
    return httpServer
  }

  const collect = (errors: string[]) => (server: Server) => {
    server.on('error', (error: NodeJS.ErrnoException) => errors.push(error.code ?? error.message))
  }

  it.each([
    ['handler depois do start()', false],
    ['handler antes do start()', true],
  ])('ExpressTransport: o app recebe o erro uma vez (%s)', async (_name, before) => {
    const errors: string[] = []
    const server = await manual(before ? collect(errors) : undefined)
    if (!before) collect(errors)(server)
    server.listen(busyPort, '127.0.0.1')
    await expect.poll(() => errors).toEqual(['EADDRINUSE'])

    // tratado o erro, o mesmo servidor ainda serve em outra porta
    await listen(server)
    expect(await handshake(portOf(server), '/api/live/ws')).toMatch(/^HTTP\/1.1 101 /)
    expect(errors).toEqual(['EADDRINUSE'])
  })

  it('expressLive(): o app recebe o erro uma vez', async () => {
    const errors: string[] = []
    const { httpServer, liveServer } = await expressLive(express())
    stops.push(() => liveServer.shutdown())
    collect(errors)(httpServer)
    httpServer.listen(busyPort, '127.0.0.1')
    await expect.poll(() => errors).toEqual(['EADDRINUSE'])
  })

  it('live(): o app recebe o erro uma vez, antes ou depois de o WebSocket entrar', async () => {
    const errors: string[] = []
    const app = express()
    const middleware = live(app)
    app.use(middleware)
    const httpServer = app.listen(busyPort, '127.0.0.1')
    stops.push(() => middleware.liveServer?.shutdown())
    collect(errors)(httpServer)
    await expect.poll(() => httpServer.listenerCount('upgrade')).toBe(1)
    await expect.poll(() => errors).toEqual(['EADDRINUSE'])
    httpServer.emit('error', new Error('outro'))
    expect(errors).toEqual(['EADDRINUSE', 'outro'])
  })

  it('sem handler o erro continua fatal, e é o original', async () => {
    const server = await manual()
    expect(server.listenerCount('error')).toBe(0)
    const error = new Error('EADDRINUSE')
    expect(() => server.emit('error', error)).toThrow(error)
  })
})

/** Handshake na mão: devolve tudo o que o servidor escreveu até fechar, ou até parar de escrever. */
function handshake(port: number, path: string): Promise<string> {
  return new Promise((resolve) => {
    const socket = net.connect(port, '127.0.0.1')
    let received = ''
    let quiet: ReturnType<typeof setTimeout> | undefined
    socket.on('error', () => {})
    socket.on('data', (chunk) => {
      received += chunk.toString('latin1')
      clearTimeout(quiet)
      quiet = setTimeout(() => socket.destroy(), 50)
    })
    socket.on('close', () => resolve(received))
    socket.write(
      `GET ${path} HTTP/1.1\r\nHost: x\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n`,
    )
  })
}

describe('upgrade no mesmo servidor HTTP', () => {
  // Os comportamentos do `new WebSocketServer({ server })`, que o adapter usava.
  it('o nosso caminho abre ao lado do listener de outra biblioteca; os outros caminhos recebem 400', async () => {
    const app = express()
    const httpServer = createServer(app)
    const transport = new ExpressTransport(app, httpServer)
    await transport.registerWebSocket({
      path: '/ws',
      onOpen: (ws) => void ws.send('nosso'),
      onMessage() {},
      onClose() {},
    })
    // como o HMR do Vite: só atende o que é dele
    const seen: string[] = []
    httpServer.on('upgrade', (req) => seen.push(req.url ?? ''))
    await listen(httpServer)
    stops.push(() => httpServer.close())

    expect(await handshake(portOf(httpServer), '/ws?x=1')).toMatch(/^HTTP\/1.1 101 [\s\S]*nosso$/)
    expect(await handshake(portOf(httpServer), '/hmr')).toMatch(/^HTTP\/1.1 400 /)
    expect(seen).toEqual(['/ws?x=1', '/hmr'])
  })

  it('shutdown() tira só o listener do adapter', async () => {
    const app = express()
    const httpServer = createServer(app)
    const other = new WebSocketServer({ server: httpServer, path: '/other' })
    other.on('connection', (client) => client.send('outro'))
    const transport = new ExpressTransport(app, httpServer)
    await transport.registerWebSocket({ path: '/ws', onOpen() {}, onMessage() {}, onClose() {} })
    await listen(httpServer)
    stops.push(() => httpServer.close())
    expect(httpServer.listenerCount('upgrade')).toBe(2)

    await transport.shutdown()
    expect(httpServer.listenerCount('upgrade')).toBe(1)
    expect(await handshake(portOf(httpServer), '/other')).toMatch(/^HTTP\/1.1 101 [\s\S]*outro$/)
  })
})
