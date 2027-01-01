// #66 nos três transportes, com um servidor Express em porta de rede: escritas ao acaso de quatro
// componentes, dois deles na mesma página. Em SSE e HTTP vários quadros chegam num pedido só.
import express from 'express'
import http from 'http'
import type { AddressInfo } from 'net'
import { afterEach, describe, expect, it } from 'vitest'
import { LiveComponent } from '../../packages/core/src/component/LiveComponent'
import { LiveServer } from '../../packages/core/src/server/LiveServer'
import { LiveComponentHandle } from '../../packages/client/src/component'
import { LiveConnection } from '../../packages/client/src/connection'
import { applyDelta } from '../../packages/client/src/state'
import { until } from '../../packages/client/src/testing'
import { ExpressTransport } from '../../packages/express/src/index'

class Editor extends LiveComponent<{ n: number }> {
  static componentName = 'Editor'
  static defaultState = { n: 0 }
  static updatableFields = [] as const
}
type Mode = 'websocket' | 'sse' | 'http'
type Changes = Record<string, unknown>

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
    components: [Editor],
    httpPrefix: false,
    sse: { heartbeatMs: 0 },
    http: { pollTimeoutMs: 300 },
    rateLimitMaxTokens: 10_000,
    rateLimitRefillRate: 10_000,
  })
  await live.start()
  const server = httpServer
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve((server.address() as AddressInfo).port)))
}

async function connect(port: number, mode: Mode) {
  const connection = new LiveConnection({
    url: `ws://127.0.0.1:${port}/api/live/ws`,
    transport: mode,
    heartbeatInterval: 60_000,
  })
  connections.push(connection)
  await until(() => connection.state.connected && connection.state.connectionId, `conexão ${mode}`)
  return connection
}

/** Um componente na sala, com a soma dos avisos de mudança que ela deu. */
async function enter(connection: LiveConnection) {
  const handle = new LiveComponentHandle(connection, 'Editor', { autoMount: false })
  await handle.mount()
  const room = handle.room('plain:1')
  await room.join()
  let sum: Changes = structuredClone(room.state)
  room.onSystem('state:change', (changes) => (sum = applyDelta(sum, changes)))
  const write = (changes: Changes) => {
    room.setState(changes)
    sum = structuredClone(room.state)
  }
  return { room, write, sum: () => sum }
}

function rng(seed: number) {
  let s = seed
  return () => {
    s = (s * 1664525 + 1013904223) % 4294967296
    return s / 4294967296
  }
}

describe.each<Mode>(['websocket', 'sse', 'http'])('transporte %s', (mode) => {
  it.each([1, 2, 3])('escritas ao acaso, semente %i: todos terminam iguais ao servidor', async (seed) => {
    const rand = rng(seed)
    const pick = <T>(list: readonly T[]): T => list[Math.floor(rand() * list.length)]!
    const randomChanges = (): Changes =>
      pick<() => Changes>([
        () => ({ title: pick(['a', 'b', 'c']) }),
        () => ({ [pick(['x', 'y', 'z'])]: Math.floor(rand() * 100) }),
        () => ({ doc: { [pick(['p', 'q', 'r'])]: pick([1, 2, null]) } }),
        () => ({ doc: { deep: { [pick(['u', 'v'])]: pick([1, null, { k: 1 }]) }, p: pick([1, 2]) } }),
        () => ({ doc: null }),
        () => ({ list: [Math.floor(rand() * 100)] }),
      ])()

    const port = await start()
    const first = await connect(port, mode)
    const people = [
      await enter(first),
      await enter(first),
      await enter(await connect(port, mode)),
      await enter(await connect(port, mode)),
    ]
    const mine = people.map(() => 0)
    let older = 0
    const check = () =>
      people.forEach(({ room }, i) => {
        if (mine[i] && room.state[`mine${i}`] !== mine[i]) older++
      })

    for (let step = 0; step < 80; step++) {
      const i = Math.floor(rand() * people.length)
      // `mineN` só é escrito por N: a tela dele nunca pode mostrar um valor anterior.
      people[i]!.write(rand() < 0.3 ? { [`mine${i}`]: ++mine[i]! } : randomChanges())
      check()
      if (rand() < 0.4) await new Promise((r) => setTimeout(r, Math.floor(rand() * 4)))
      check()
    }
    expect(older).toBe(0)

    // Cada um escreve por último um campo só seu: quando todos viram todos, nada mais está a caminho.
    people.forEach(({ write }, i) => write({ [`end${i}`]: true }))
    await until(
      () => people.every(({ room }) => people.every((_, i) => room.state[`end${i}`])),
      'a última escrita de cada um',
    )
    const onServer = () => JSON.parse(JSON.stringify(live!.roomManager.getRoomState('plain:1')))
    await until(
      () => people.every(({ room }) => JSON.stringify(sorted(room.state)) === JSON.stringify(sorted(onServer()))),
      'todos iguais ao servidor',
    )
    for (const { sum } of people) expect(sum()).toEqual(onServer())
  })
})

/** Com as chaves em ordem: a ordem em que chegaram não faz parte do estado. */
function sorted(value: unknown): unknown {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return value
  return Object.fromEntries(
    Object.entries(value)
      .sort(([a], [b]) => (a < b ? -1 : 1))
      .map(([key, inner]) => [key, sorted(inner)]),
  )
}
