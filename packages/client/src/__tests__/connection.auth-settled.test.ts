// whenAuthSettled: quem espera o login automático nunca pode ficar preso nele.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { LiveConnection, type LiveAuthOptions } from '../connection'
import type { ClientTransport, ClientTransportHandlers } from '../transports'

let handlers: ClientTransportHandlers
let sent: { type: string; requestId?: string }[]
let conn: LiveConnection

function connect(auth?: LiveAuthOptions) {
  sent = []
  const transport: ClientTransport = {
    kind: 'fake',
    isOpen: true,
    isConnecting: false,
    open(h) {
      handlers = h
    },
    send: (data) => void sent.push(JSON.parse(String(data))),
    close() {},
  }
  conn = new LiveConnection({ transport: () => transport, auth })
  handlers.onOpen()
  const waiting = { over: false }
  void conn.whenAuthSettled().then(() => {
    waiting.over = true
  })
  return waiting
}
const server = (msg: object) => handlers.onMessage(JSON.stringify(msg))

beforeEach(() => {
  vi.useFakeTimers()
})
afterEach(() => {
  conn.destroy()
  vi.useRealTimers()
})

describe('whenAuthSettled', () => {
  it('sem credenciais não espera nada', async () => {
    const waiting = connect()
    await vi.advanceTimersByTimeAsync(0)
    expect(waiting.over).toBe(true)
  })

  it.each([true, false])('espera a resposta do login (aceito: %s)', async (authenticated) => {
    const waiting = connect({ token: 't' })
    server({ type: 'CONNECTION_ESTABLISHED', connectionId: 'c' })
    await vi.advanceTimersByTimeAsync(100)
    expect(waiting.over).toBe(false)
    const { requestId } = sent.find((m) => m.type === 'AUTH')!
    server({ type: 'AUTH_RESPONSE', requestId, success: authenticated, payload: { authenticated } })
    await vi.advanceTimersByTimeAsync(0)
    expect(waiting.over).toBe(true)
  })

  it('termina quando a conexão cai', async () => {
    const waiting = connect({ token: 't' })
    handlers.onClose(1006, '')
    await vi.advanceTimersByTimeAsync(0)
    expect(waiting.over).toBe(true)
  })

  it.each([true, false])('tem prazo quando o login não responde (conexão confirmada: %s)', async (established) => {
    const waiting = connect({ token: 't' })
    if (established) server({ type: 'CONNECTION_ESTABLISHED', connectionId: 'c' })
    await vi.advanceTimersByTimeAsync(4900)
    expect(waiting.over).toBe(false)
    await vi.advanceTimersByTimeAsync(200)
    expect(waiting.over).toBe(true)
  })
})
