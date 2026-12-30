// Ao voltar de uma queda, o cliente diz qual conexão era a dele, antes de qualquer outra mensagem.
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { LiveConnection } from '../connection'
import type { ClientTransport, ClientTransportHandlers } from '../transports'

class FakeTransport implements ClientTransport {
  readonly kind = 'fake'
  isOpen = false
  isConnecting = false
  sent: Record<string, unknown>[] = []
  handlers!: ClientTransportHandlers
  constructor(private token?: string) {}
  open(h: ClientTransportHandlers) {
    this.handlers = h
    this.isOpen = true
    queueMicrotask(() => {
      h.onOpen()
      h.onMessage(JSON.stringify({ type: 'CONNECTION_ESTABLISHED', connectionId: 'c', resumeToken: this.token }))
    })
  }
  send(data: string | ArrayBuffer) {
    this.sent.push(JSON.parse(String(data)))
  }
  close() {
    this.isOpen = false
  }
  drop() {
    this.isOpen = false
    this.handlers.onClose(1006, '')
  }
}

let created: FakeTransport[]
let conn: LiveConnection
const connect = (tokens: (string | undefined)[]) => {
  created = []
  conn = new LiveConnection({
    transport: () => {
      const t = new FakeTransport(tokens[created.length])
      created.push(t)
      return t
    },
    heartbeatInterval: 5000,
  })
}
beforeEach(() => {
  vi.useFakeTimers()
  vi.spyOn(Math, 'random').mockReturnValue(0.5) // espera sem sorteio
})
afterEach(() => {
  conn.destroy()
  vi.useRealTimers()
  vi.restoreAllMocks()
})
const replaced = (t: FakeTransport) => t.sent.filter((m) => m.type === 'CONNECTION_REPLACE')

it('manda o token da conexão anterior como primeira mensagem', async () => {
  connect(['um', 'dois', 'tres'])
  await vi.advanceTimersByTimeAsync(0)
  expect(replaced(created[0]!)).toEqual([])
  created[0]!.drop()
  await vi.advanceTimersByTimeAsync(2000)
  expect(created[1]!.sent[0]).toEqual({ type: 'CONNECTION_REPLACE', token: 'um' })
  created[1]!.drop()
  await vi.advanceTimersByTimeAsync(2000)
  expect(replaced(created[2]!)).toEqual([{ type: 'CONNECTION_REPLACE', token: 'dois' }])
})

it('servidor 0.10, sem token: não manda nada', async () => {
  connect([undefined, undefined])
  await vi.advanceTimersByTimeAsync(0)
  created[0]!.drop()
  await vi.advanceTimersByTimeAsync(2000)
  expect(replaced(created[1]!)).toEqual([])
})

it('o batimento diz de quanto em quanto tempo ele vem', async () => {
  connect(['um'])
  await vi.advanceTimersByTimeAsync(0)
  expect(created[0]!.sent[0]).toEqual({ type: 'PING', every: 5000 })
})
