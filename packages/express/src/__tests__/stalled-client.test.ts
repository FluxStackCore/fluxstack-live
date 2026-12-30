// Cliente WebSocket que para de ler: o servidor não guarda mensagens sem limite nem as perde calado.
import { afterEach, expect, it } from 'vitest'
import express from 'express'
import http from 'http'
import net, { type AddressInfo } from 'net'
import { MAX_WS_BUFFERED_BYTES, type GenericWebSocket } from '@fluxstack/live'
import { ExpressTransport } from '../index'

let stop = async () => {}
afterEach(() => stop())

const until = async (cond: () => boolean) => {
  for (const start = Date.now(); !cond(); await new Promise((r) => setTimeout(r, 5))) {
    if (Date.now() - start > 5000) throw new Error('timeout')
  }
}

/** Handshake na mão, para poder parar de ler o socket. */
async function stalledClient(port: number): Promise<net.Socket> {
  const socket = net.connect(port, '127.0.0.1')
  socket.on('error', () => {})
  const key = 'dGhlIHNhbXBsZSBub25jZQ=='
  socket.write(
    `GET /ws HTTP/1.1\r\nHost: x\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: ${key}\r\nSec-WebSocket-Version: 13\r\n\r\n`,
  )
  await new Promise((r) => socket.once('data', r))
  return socket.pause()
}

it('acima do limite, encerra a conexão e para de acumular', async () => {
  const sockets: GenericWebSocket[] = []
  const app = express()
  const server = http.createServer(app)
  const transport = new ExpressTransport(app, server)
  await transport.registerWebSocket({
    path: '/ws',
    onOpen: (ws) => void sockets.push(ws),
    onMessage() {},
    onClose() {},
  })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  stop = async () => {
    await transport.shutdown()
    server.closeAllConnections()
    await new Promise((r) => server.close(r))
  }
  const { port } = server.address() as AddressInfo
  const client = await stalledClient(port)
  await until(() => sockets.length === 1)
  const [ws] = sockets as [GenericWebSocket]

  const chunk = 'x'.repeat(1024 * 1024)
  let sent = 0
  while (ws.readyState === 1 && sent < 100) {
    ws.send(chunk)
    sent++
    await new Promise((r) => setImmediate(r))
  }
  expect(ws.readyState).toBeGreaterThan(1)
  expect(sent).toBeGreaterThanOrEqual(MAX_WS_BUFFERED_BYTES / chunk.length)
  expect(sent).toBeLessThan(60)
  client.destroy()
})
