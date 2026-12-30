// No Node 22, uma tentativa de WebSocket que falha dispara `error` sem `close`, e o socket segue em CONNECTING.
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { LiveConnection } from '../connection'

let attempts: FakeWebSocket[]
class FakeWebSocket {
  static CONNECTING = 0
  static OPEN = 1
  readyState = 0
  binaryType = ''
  onopen = () => {}
  onerror = () => {}
  onclose = (_event: { code: number; reason: string }) => {}
  constructor() {
    attempts.push(this)
  }
  send() {}
  close() {}
}

let conn: LiveConnection
beforeEach(() => {
  attempts = []
  vi.useFakeTimers()
  vi.stubGlobal('WebSocket', FakeWebSocket)
  conn = new LiveConnection({ url: 'ws://app.test', reconnectInterval: 100 })
})
afterEach(() => {
  conn.destroy()
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

it('tenta de novo, uma vez por falha, mesmo que o close também chegue', () => {
  attempts[0]!.onerror()
  attempts[0]!.onclose({ code: 1006, reason: '' })
  vi.advanceTimersByTime(150)
  expect(attempts).toHaveLength(2)
  attempts[1]!.onerror()
  vi.advanceTimersByTime(300)
  expect(attempts).toHaveLength(3)
})

it('erro com a conexão aberta não a derruba: quem fecha é o close', () => {
  attempts[0]!.readyState = 1
  attempts[0]!.onopen()
  attempts[0]!.onerror()
  expect(conn.state.connected).toBe(true)
  attempts[0]!.onclose({ code: 1006, reason: '' })
  expect(conn.state.connected).toBe(false)
})
