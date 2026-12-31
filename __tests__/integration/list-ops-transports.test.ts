// #50 nos três transportes, com um servidor Express em porta de rede e o cliente de verdade:
// WebSocket, SSE + POST e HTTP long-polling. Em SSE e HTTP vários quadros chegam num pedido só.
import express from 'express'
import http from 'http'
import type { AddressInfo } from 'net'
import { afterEach, describe, expect, it } from 'vitest'
import { LiveServer } from '../../packages/core/src/server/LiveServer'
import { LiveComponentHandle } from '../../packages/client/src/component'
import { LiveConnection } from '../../packages/client/src/connection'
import { ExpressTransport } from '../../packages/express/src/index'
import { Chat, SharedChat, type ChatState, type Msg } from '../list-fixtures'

const until = async (check: () => unknown, what: string, ms = 8000) => {
  const start = Date.now()
  while (!check()) {
    if (Date.now() - start > ms) throw new Error(`tempo esgotado: ${what}`)
    await new Promise((r) => setTimeout(r, 10))
  }
}

let httpServer: http.Server | null = null
let live: LiveServer | null = null
const connections: LiveConnection[] = []

afterEach(async () => {
  for (const connection of connections.splice(0)) connection.destroy()
  await live?.shutdown()
  live = null
  const server = httpServer
  httpServer = null
  if (server) {
    server.closeAllConnections?.()
    await new Promise<void>((resolve) => server.close(() => resolve()))
  }
})

async function start(): Promise<number> {
  const app = express()
  httpServer = http.createServer(app)
  live = new LiveServer({
    transport: new ExpressTransport(app, httpServer),
    components: [Chat, SharedChat],
    httpPrefix: false,
    sse: { heartbeatMs: 0 },
    http: { pollTimeoutMs: 300 },
    stateSignature: { renewInterval: 20 },
  })
  await live.start()
  const server = httpServer
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve((server.address() as AddressInfo).port)))
}

type Mode = 'websocket' | 'sse' | 'http'

async function open(port: number, mode: Mode, name: string) {
  const connection = new LiveConnection({
    url: `ws://127.0.0.1:${port}/api/live/ws`,
    transport: mode,
    reconnectInterval: 30,
    heartbeatInterval: 60_000,
  })
  connections.push(connection)
  await until(() => connection.state.connected && connection.state.connectionId, `conexão ${mode}`)
  expect(connection.state.transport).toBe(mode)
  const deltas: unknown[] = []
  const chat = new LiveComponentHandle<ChatState>(connection, name, { autoMount: false })
  chat.onStateChange((_state, delta) => {
    if (delta) deltas.push(delta)
  })
  await chat.mount()
  /** Queda de rede: o transporte fecha sem aviso e o cliente reconecta sozinho. */
  const drop = async () => {
    const old = connection.state.connectionId
    connection.getTransport()?.close(4000, 'queda')
    await until(() => chat.mounted && connection.state.connectionId !== old, `volta por ${mode}`)
  }
  return { connection, chat, deltas, drop }
}

const onServer = (chat: LiveComponentHandle<ChatState>): Msg[] => {
  const state = live?.registry.getComponent(chat.componentId ?? '')?.getSerializableState() as ChatState
  return JSON.parse(JSON.stringify(state.messages)) as Msg[]
}
const usedOps = (deltas: unknown[]) => deltas.filter((d) => JSON.stringify(d).includes('$list')).length

describe.each<Mode>(['websocket', 'sse', 'http'])('listas por operação, transporte %s', (mode) => {
  it('as trocas que a revisão mostrou quebradas, com operações no fio', async () => {
    const port = await start()
    const a = await open(port, mode, 'Chat')
    await a.chat.call('seed', { n: 200 })
    await a.chat.call('add')
    a.deltas.length = 0

    await a.chat.call('editInPlaceThenCopy', { index: 3 })
    expect(a.chat.state.messages[3]?.done).toBe(true)
    await a.chat.call('pushThenCopy')
    expect(a.chat.state.messages).toHaveLength(202)
    await a.chat.call('reverseInPlaceThenCopy')
    expect(a.chat.state.messages[0]?.id).toBe(201)
    await a.chat.call('sortInPlaceThenCopy')
    await a.chat.call('addTwo')
    await a.chat.call('addCapped', { max: 100 })
    await until(() => a.chat.state.messages.length === 100, 'a última troca')

    expect(a.chat.state.messages).toEqual(onServer(a.chat))
    expect(usedOps(a.deltas)).toBeGreaterThanOrEqual(5)
  })

  it('quem perdeu três operações de um singleton volta igual ao servidor', async () => {
    const port = await start()
    const a = await open(port, mode, 'SharedChat')
    const b = await open(port, mode, 'SharedChat')
    await a.chat.call('seed', { n: 60 })
    await a.chat.call('add')
    await until(() => b.chat.state.messages.length === 61, 'b receber a lista')

    b.connection.disconnect()
    await until(() => !b.chat.mounted, 'b cair')
    await a.chat.call('add')
    await a.chat.call('remove', { id: 10 })
    await a.chat.call('edit', { id: 11 })
    b.connection.reconnect()
    await until(() => b.chat.mounted, 'b voltar')
    b.deltas.length = 0
    await a.chat.call('add')
    await a.chat.call('editInPlaceThenCopy', { index: 0 })
    await until(() => b.chat.state.messages[0]?.done === true, 'b receber a última troca')

    expect(b.chat.state.messages).toEqual(onServer(a.chat))
    expect(a.chat.state.messages).toEqual(onServer(a.chat))
    expect(b.chat.state.messages.find((m) => m.id === 11)?.text).toBe('editada')
    expect(usedOps(b.deltas)).toBeGreaterThanOrEqual(1)
  })

  it('quem caiu e retomou o próprio componente segue recebendo operações', async () => {
    const port = await start()
    const a = await open(port, mode, 'Chat')
    await a.chat.call('seed', { n: 60 })
    await a.chat.call('add')
    // A retomada parte do último estado assinado, renovado 20 ms depois da troca.
    await new Promise((r) => setTimeout(r, 120))
    const before = a.chat.state.messages

    await a.drop()
    expect(a.chat.state.messages).toEqual(before)
    a.deltas.length = 0
    await a.chat.call('add')
    await a.chat.call('remove', { id: 20 })
    await a.chat.call('pushThenCopy')
    await until(() => a.chat.state.messages.length === 62, 'a última troca')

    expect(a.chat.state.messages).toEqual(onServer(a.chat))
    // A primeira troca depois de retomar vai inteira; as seguintes, por operações.
    expect(usedOps(a.deltas)).toBeGreaterThanOrEqual(2)
  })
})
