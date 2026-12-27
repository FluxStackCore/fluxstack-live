// Falhas de pedido chegam ao cliente como LiveError, com o `code` do servidor.
import { describe, it, expect } from 'vitest'
import { LiveConnection, LiveError, isLiveError } from '../index'
import type { ClientTransport, ClientTransportHandlers } from '../transports'

class ScriptedTransport implements ClientTransport {
  readonly kind = 'fake'
  isOpen = false
  isConnecting = false
  handlers: ClientTransportHandlers | null = null
  constructor(private reply: (msg: { requestId?: string }) => object | null) {}
  open(h: ClientTransportHandlers) {
    this.handlers = h
    this.isOpen = true
    queueMicrotask(() => h.onOpen())
  }
  send(data: unknown) {
    const response = this.reply(JSON.parse(String(data)))
    if (response) queueMicrotask(() => this.handlers?.onMessage(JSON.stringify(response)))
  }
  close(code = 1000, reason = '') {
    this.isOpen = false
    const h = this.handlers
    this.handlers = null
    h?.onClose(code, reason)
  }
}

async function connect(reply: (msg: { requestId?: string }) => object | null) {
  let transport!: ScriptedTransport
  const conn = new LiveConnection({
    transport: () => (transport = new ScriptedTransport(reply)),
    reconnectInterval: 60_000,
    heartbeatInterval: 60_000,
  })
  await new Promise((r) => setTimeout(r, 0))
  const call = (timeout = 1000) =>
    conn.sendMessageAndWait({ type: 'CALL_ACTION', componentId: 'c1', action: 'x', payload: {} }, timeout).then(
      () => null,
      (e: unknown) => e,
    )
  return { conn, transport, call }
}

describe('LiveError no cliente', () => {
  it('leva o code e o texto do servidor', async () => {
    const { conn, call } = await connect((m) => ({
      type: 'ACTION_RESPONSE',
      requestId: m.requestId,
      success: false,
      error: 'Acabou',
      code: 'OUT_OF_STOCK',
    }))
    const err = await call()
    expect(err).toBeInstanceOf(LiveError)
    expect(isLiveError(err, 'OUT_OF_STOCK')).toBe(true)
    expect(err).toMatchObject({ message: 'Acabou' })
    conn.destroy()
  })

  it('servidor antigo, sem code → UNKNOWN', async () => {
    const { conn, call } = await connect((m) => ({ type: 'ERROR', requestId: m.requestId, error: 'x' }))
    expect(await call()).toMatchObject({ code: 'UNKNOWN', message: 'x' })
    conn.destroy()
  })

  it('tempo esgotado, queda e desconectado', async () => {
    const { conn, transport, call } = await connect(() => null)
    expect(await call(10)).toMatchObject({ code: 'TIMEOUT' })
    const pending = call()
    transport.close(1006, 'queda')
    expect(await pending).toMatchObject({ code: 'CONNECTION_LOST' })
    expect(await call()).toMatchObject({ code: 'NOT_CONNECTED' })
    conn.destroy()
  })
})
