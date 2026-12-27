// Conexão morta sem close (rede que some, proxy que engole): só o silêncio a denuncia.
// Mas servidor 0.10 não manda PONG, e uma conexão ociosa com ele é saudável.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { LiveConnection } from '../connection'
import type { ClientTransport, ClientTransportHandlers } from '../transports'

const BEAT = 1000
type Server = 'responde' | 'mudo'

class FakeTransport implements ClientTransport {
  readonly kind = 'fake'
  isOpen = false
  isConnecting = false
  sent: { type: string }[] = []
  handlers!: ClientTransportHandlers
  constructor(
    public server: Server,
    public failing = false,
  ) {}
  open(h: ClientTransportHandlers) {
    this.handlers = h
    this.isOpen = true
    queueMicrotask(() => h.onOpen())
  }
  send(data: string | ArrayBuffer) {
    if (this.failing) throw new Error('sem rede')
    const msg = JSON.parse(String(data))
    this.sent.push(msg)
    if (msg.type === 'PING' && this.server === 'responde') this.push({ type: 'PONG' })
  }
  push(msg: object) {
    this.handlers.onMessage(JSON.stringify(msg))
  }
  close() {
    this.isOpen = false
  }
}

let created: FakeTransport[]
let conn: LiveConnection
function connect(server: Server, failing = false, next = server) {
  created = []
  conn = new LiveConnection({
    transport: () => {
      const t = new FakeTransport(created.length ? next : server, failing)
      created.push(t)
      return t
    },
    heartbeatInterval: BEAT,
  })
}

beforeEach(() => {
  vi.useFakeTimers()
})
afterEach(() => {
  conn.destroy()
  vi.useRealTimers()
})

describe('batimento', () => {
  it('servidor que respondia e silenciou: reconecta e solta os pedidos em voo', async () => {
    connect('responde')
    await vi.advanceTimersByTimeAsync(BEAT * 2)
    created[0]!.server = 'mudo'
    const pending = conn.sendMessageAndWait({ type: 'CALL_ACTION', componentId: 'c', action: 'a' }, 60 * BEAT)
    const outcome = pending.catch((e: { code: string }) => e.code)

    await vi.advanceTimersByTimeAsync(BEAT * 5)
    expect(created).toHaveLength(2)
    expect(conn.state.connected).toBe(true)
    expect(await outcome).toBe('CONNECTION_LOST')
  })

  it('conexão presa fechando (sem o aviso de fechamento) é trocada no batimento seguinte', async () => {
    connect('responde')
    await vi.advanceTimersByTimeAsync(BEAT / 2)
    created[0]!.isOpen = false
    await vi.advanceTimersByTimeAsync(BEAT * 2)
    expect(created).toHaveLength(2)
    expect(conn.state.connected).toBe(true)
  })

  it('conexão que morre antes do primeiro intervalo também é percebida', async () => {
    connect('responde')
    await vi.advanceTimersByTimeAsync(0)
    created[0]!.server = 'mudo'
    await vi.advanceTimersByTimeAsync(BEAT * 5)
    expect(created).toHaveLength(2)
  })

  it('servidor 0.10 (sem PONG): conexão ociosa não é derrubada', async () => {
    connect('mudo')
    await vi.advanceTimersByTimeAsync(BEAT * 50)
    expect(created).toHaveLength(1)
    expect(conn.state.connected).toBe(true)
  })

  it('a prova vale por conexão: cair num servidor 0.10 depois não herda a exigência', async () => {
    connect('responde', false, 'mudo')
    await vi.advanceTimersByTimeAsync(BEAT)
    conn.reconnect()
    await vi.advanceTimersByTimeAsync(BEAT * 50)
    expect(created).toHaveLength(2)
  })

  it('qualquer mensagem conta como sinal de vida', async () => {
    connect('responde')
    await vi.advanceTimersByTimeAsync(0)
    created[0]!.server = 'mudo'
    for (let i = 0; i < 20; i++) {
      created[0]!.push({ type: 'STATE_DELTA', componentId: 'x', payload: { delta: {} } })
      await vi.advanceTimersByTimeAsync(BEAT)
    }
    expect(created).toHaveLength(1)
  })

  it('envios que falham seguidos também reconectam', async () => {
    connect('mudo', true)
    await vi.advanceTimersByTimeAsync(BEAT * 5)
    expect(created.length).toBeGreaterThan(1)
  })
})
