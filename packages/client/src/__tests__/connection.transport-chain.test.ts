import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { LiveConnection } from '../connection'
import type { ClientTransport, ClientTransportHandlers } from '../transports'

// Servidor e rede simulados: diz quais transportes conseguem abrir agora.
const up = new Set<string>()
const live: { kind: string; handlers: ClientTransportHandlers }[] = []
vi.mock('../transports', async (original) => ({
  ...(await original<typeof import('../transports')>()),
  createClientTransport: (kind: string): ClientTransport => {
    let open = false
    return {
      kind,
      get isOpen() {
        return open
      },
      isConnecting: false,
      open(handlers) {
        queueMicrotask(() => {
          if (!up.has(kind)) return handlers.onClose(1006, 'refused')
          open = true
          live.push({ kind, handlers })
          handlers.onOpen()
        })
      },
      send() {},
      close() {
        open = false
      },
    }
  },
}))

const wait = (ms: number) => vi.advanceTimersByTimeAsync(ms)
const drop = () => live.at(-1)!.handlers.onClose(1006, 'server restart')
let conn: LiveConnection

beforeEach(async () => {
  vi.useFakeTimers()
  vi.spyOn(Math, 'random').mockReturnValue(0.5) // espera sem sorteio
  up.clear()
  live.length = 0
  conn = new LiveConnection({ url: 'ws://test/api/live/ws', transport: ['sse', 'http'], autoConnect: false })
})
afterEach(() => {
  conn.destroy()
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe('LiveConnection: escolha do transporte', () => {
  it('servidor reiniciando por 25 s não rebaixa um transporte que já funcionou', async () => {
    up.add('sse').add('http')
    conn.connect()
    await wait(0)
    up.clear()
    drop()
    await wait(25_000)
    up.add('sse').add('http')
    await wait(20_000)
    expect(conn.state).toMatchObject({ connected: true, transport: 'sse' })
  })

  it('transporte bloqueado desde o início desce rápido', async () => {
    up.add('http')
    conn.connect()
    await wait(5_000)
    expect(conn.state).toMatchObject({ connected: true, transport: 'http' })
  })

  it('mudou para uma rede que bloqueia o transporte: desce, e volta quando dá', async () => {
    up.add('sse').add('http')
    conn.connect()
    await wait(0)
    up.delete('sse')
    drop()
    await wait(120_000)
    expect(conn.state).toMatchObject({ connected: true, transport: 'http' })

    up.add('sse')
    drop()
    await wait(5_000)
    expect(conn.state).toMatchObject({ connected: true, transport: 'sse' })
  })
})
