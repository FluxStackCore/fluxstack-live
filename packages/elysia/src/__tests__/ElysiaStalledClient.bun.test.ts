// Cliente WebSocket que para de ler. Passado o limite, o Bun descarta mensagens: a conexão é encerrada.
// Run with: cd packages/elysia && bun test
import { afterEach, expect, it } from 'bun:test'
import net from 'net'
import { Elysia } from 'elysia'
import type { GenericWebSocket } from '@fluxstack/live'
import { ElysiaTransport } from '../index'

let stop = async () => {}
afterEach(() => stop())

it('encerra com 1008 em vez de perder mensagens calado', async () => {
  const app = new Elysia()
  const sockets: GenericWebSocket[] = []
  const closed: number[] = []
  new ElysiaTransport(app as never).registerWebSocket({
    path: '/ws',
    onOpen: (ws) => void sockets.push(ws),
    onMessage() {},
    onClose: (_ws, code) => void closed.push(code),
  })
  app.listen(0)
  const client = net.connect(app.server!.port!, '127.0.0.1')
  client.on('error', () => {})
  stop = async () => {
    client.destroy()
    await app.stop(true)
  }
  // Handshake na mão, para poder parar de ler o socket.
  const key = 'dGhlIHNhbXBsZSBub25jZQ=='
  client.write(
    `GET /ws HTTP/1.1\r\nHost: x\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: ${key}\r\nSec-WebSocket-Version: 13\r\n\r\n`,
  )
  await new Promise((r) => client.once('data', r))
  client.pause()
  while (sockets.length === 0) await Bun.sleep(5)
  const ws = sockets[0]!

  const chunk = 'x'.repeat(1024 * 1024)
  let sent = 0
  while (ws.readyState === 1 && sent < 100) {
    ws.send(chunk)
    sent++
    await Bun.sleep(0)
  }
  expect(ws.readyState).toBeGreaterThan(1)
  expect(sent).toBeLessThan(60)
  for (let i = 0; i < 200 && closed.length === 0; i++) await Bun.sleep(5)
  expect(closed).toHaveLength(1)
})
