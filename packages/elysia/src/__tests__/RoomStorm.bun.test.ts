// Tempestade de salas: clientes reais entram, saem, falam e perdem a conexão ao acaso, nos três
// transportes. Quando a poeira baixa, cada sala tem exatamente quem deveria e cada mensagem chega
// uma vez só. A semente é fixa; troque com STORM_SEED para procurar outros casos.
// Run with: cd packages/elysia && bun test RoomStorm
import { afterAll, beforeAll, describe, expect, it } from 'bun:test'
import { Elysia } from 'elysia'
import { LiveComponent, LiveRoom, LiveServer } from '@fluxstack/live'
import { LiveComponentHandle, LiveConnection } from '@fluxstack/live-client'
import { ElysiaTransport } from '../index'

const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms))

class StormRoom extends LiveRoom<{ people: number }, Record<string, never>, { said: { id: string } }> {
  static override roomName = 'storm'
  static override defaultState = { people: 0 }
  static override defaultMeta = {}
  static override $options = { clientEvents: [] }
  override async onJoin() {
    await sleep(Math.random() * 6) // autorização, banco...
    this.setState({ people: this.state.people + 1 })
  }
  override onLeave() {
    this.setState({ people: this.state.people - 1 })
  }
  /** Pela sala, e não pelo componente: quem fala também ouve. */
  say(id: string) {
    this.emit('said', { id })
  }
}

interface StormState {
  rooms: string[]
  heard: string[]
}

class Storm extends LiveComponent<StormState> {
  static override componentName = 'Storm'
  static override defaultState: StormState = { rooms: [], heard: [] }
  static override publicActions = ['enter', 'exit', 'say'] as const
  private readonly listeners = new Map<string, () => void>()

  protected override onRehydrate() {
    const { rooms } = this.state
    this.setState({ rooms: [], heard: [] })
    for (const room of rooms) void this.enter({ room })
  }

  async enter({ room }: { room: string }) {
    const handle = this.$room(StormRoom, room)
    const result = await handle.join()
    if (result.rejected) return
    if (!this.listeners.has(room)) {
      this.listeners.set(
        room,
        handle.on('said', ({ id }) => this.setState({ heard: [...this.state.heard, `${room}:${id}`] })),
      )
    }
    if (!this.state.rooms.includes(room)) this.setState({ rooms: [...this.state.rooms, room] })
  }

  async exit({ room }: { room: string }) {
    // Só depois do await: uma entrada pedida antes ainda pode estar terminando.
    await this.$room(StormRoom, room).leave()
    this.listeners.get(room)?.()
    this.listeners.delete(room)
    this.setState({ rooms: this.state.rooms.filter((name) => name !== room) })
  }

  async say({ room, id }: { room: string; id: string }) {
    if (this.state.rooms.includes(room)) this.$room(StormRoom, room).say(id)
  }
}

let server: LiveServer
let app: Elysia
let host: string
beforeAll(async () => {
  app = new Elysia()
  server = new LiveServer({
    transport: new ElysiaTransport(app as never),
    components: [Storm as never],
    rooms: [StormRoom as never],
    sse: true,
    http: true,
    rateLimitMaxTokens: 100_000,
    rateLimitRefillRate: 100_000,
  } as never)
  await server.start()
  app.listen(0)
  host = `127.0.0.1:${app.server!.port}`
})
afterAll(async () => {
  await server.shutdown()
  await app.stop(true)
})

async function client(transport: 'websocket' | 'sse' | 'http') {
  const connection = new LiveConnection({
    url: `ws://${host}/api/live/ws`,
    transport,
    autoConnect: false,
    reconnectInterval: 20,
  } as never)
  connection.connect()
  while (!connection.state.connected) await sleep(5)
  const handle = new LiveComponentHandle<StormState>(connection, 'Storm', { initialState: { rooms: [], heard: [] } })
  while (!handle.mounted) await sleep(5)
  return { connection, handle }
}

it('queda logo depois de entrar na sala: volta dentro dela', async () => {
  const { connection, handle } = await client('websocket')
  await handle.call('enter', { room: 'logo' })
  await handle.call('enter', { room: 'segunda' })
  await handle.call('exit', { room: 'logo' })
  await sleep(30) // só o tempo de a resposta chegar
  connection.getWebSocket()?.close(3000, 'queda')
  await sleep(300)
  expect(handle.state.rooms).toEqual(['segunda'])
  expect(server.roomManager.getStats().rooms['storm:segunda']?.members).toBe(1)
  expect(server.roomManager.getStats().rooms['storm:logo']?.members ?? 0).toBe(0)
  handle.destroy()
  connection.destroy()
})

const SEED = Number(process.env['STORM_SEED'] ?? 1)
const ROOMS = ['a', 'b', 'c', 'd']

describe.each(['websocket', 'sse', 'http'] as const)('%s', (transport) => {
  it(`semente ${SEED}`, async () => {
    let seed = SEED * 7919 + transport.length
    const random = () => {
      seed = (seed * 1103515245 + 12345) % 2 ** 31
      return seed / 2 ** 31
    }
    const pick = <T>(list: readonly T[]) => list[Math.floor(random() * list.length)]!
    const room = (name: string) => `${transport}-${name}`

    const clients = await Promise.all(Array.from({ length: 24 }, () => client(transport)))

    for (let step = 0; step < 400; step++) {
      const { connection, handle } = pick(clients)
      const chance = random()
      const name = room(pick(ROOMS))
      // Sem esperar: é o clique duplo, a troca rápida de sala, a queda no meio da entrada.
      if (chance < 0.45) handle.call('enter', { room: name }).catch(() => {})
      else if (chance < 0.8) handle.call('exit', { room: name }).catch(() => {})
      else if (chance < 0.9) handle.call('say', { room: name, id: `ruído-${step}` }).catch(() => {})
      else if (transport === 'websocket' && chance < 0.95) connection.getWebSocket()?.close(3000, 'queda')
      else connection.reconnect()
      if (random() < 0.3) await sleep(random() * 12)
    }

    const until = async (check: () => boolean, what: () => string) => {
      for (let i = 0; i < 300 && !check(); i++) await sleep(20)
      if (!check()) throw new Error(what())
    }
    const expected = (name: string) => clients.filter(({ handle }) => handle.state.rooms.includes(name)).length
    const people = (name: string) => server.roomManager.getRoomInstance?.(`storm:${name}`)?.state['people'] ?? 0
    const members = (name: string) => server.roomManager.getStats().rooms[`storm:${name}`]?.members ?? 0
    const report = () =>
      ROOMS.map((n) => `${n}: tela ${expected(room(n))}, sala ${people(room(n))}, membros ${members(room(n))}`).join(
        ' | ',
      )
    await until(() => clients.every(({ connection, handle }) => connection.state.connected && handle.mounted), report)
    await sleep(400)
    await until(
      () => ROOMS.every((n) => expected(room(n)) === people(room(n)) && people(room(n)) === members(room(n))),
      report,
    )
    expect(ROOMS.reduce((sum, n) => sum + expected(room(n)), 0)).toBeGreaterThan(5)

    // Uma mensagem por sala: cada membro ouve exatamente uma vez, e ninguém de fora ouve.
    for (const n of ROOMS) {
      const speaker = clients.find(({ handle }) => handle.state.rooms.includes(room(n)))
      await speaker?.handle.call('say', { room: room(n), id: 'final' })
    }
    await sleep(300)
    for (const { handle } of clients) {
      const heard = handle.state.heard.filter((entry) => entry.endsWith(':final')).sort()
      expect(heard).toEqual(handle.state.rooms.map((name) => `${name}:final`).sort())
    }

    for (const { connection, handle } of clients) {
      handle.destroy()
      connection.destroy()
    }
    await until(() => ROOMS.every((n) => people(room(n)) === 0 && members(room(n)) === 0), report)
  }, 60_000)
})
