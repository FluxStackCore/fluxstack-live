// Um cliente anônimo não pode derrubar o processo: os callbacks do transporte
// nunca lançam nem rejeitam, seja qual for o frame ou o número de conexões.
import { describe, it, expect, afterEach } from 'vitest'
import { LiveServer } from '../../server/LiveServer'
import type { GenericWebSocket, LiveTransport, WebSocketConfig } from '../../transport/types'

let server: LiveServer
let config: WebSocketConfig

async function start(options: Partial<ConstructorParameters<typeof LiveServer>[0]> = {}) {
  const transport: LiveTransport = {
    registerWebSocket(c) {
      config = c
    },
    registerHttpRoutes() {},
  }
  server = new LiveServer({ transport, ...options })
  await server.start()
}

function socket() {
  const sent: string[] = []
  const closed: number[] = []
  const ws = {
    readyState: 1,
    remoteAddress: '127.0.0.1',
    data: undefined,
    send: (d: string) => {
      sent.push(d)
    },
    close: (code: number) => {
      closed.push(code)
    },
  } as unknown as GenericWebSocket
  return { ws, sent, closed }
}

afterEach(async () => {
  await server.shutdown()
})

describe('conexões hostis', () => {
  it.each([1, true, null, undefined, { a: 1 }, Symbol('x')])('frame %s vira erro, não exceção', async (frame) => {
    await start()
    const { ws, sent } = socket()
    await config.onOpen(ws)
    await expect(Promise.resolve(config.onMessage(ws, frame, false))).resolves.toBeUndefined()
    expect(sent.at(-1)).toContain('INVALID_MESSAGE')
  })

  it('passar de maxConnections fecha a conexão com 1013 em vez de lançar', async () => {
    await start({ connection: { maxConnections: 1 } })
    await config.onOpen(socket().ws)
    const extra = socket()
    expect(() => config.onOpen(extra.ws)).not.toThrow()
    expect(extra.closed).toEqual([1013])
    expect(extra.sent).toEqual([])
  })

  it('send que lança (socket já morto) não vira rejeição sem tratamento', async () => {
    await start()
    const { ws } = socket()
    await config.onOpen(ws)
    ws.send = () => {
      throw new Error('socket morto')
    }
    await expect(Promise.resolve(config.onMessage(ws, 'não é json', false))).resolves.toBeUndefined()
  })
})
