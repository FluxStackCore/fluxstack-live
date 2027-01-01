// Um singleton em cluster fala das salas com o id que o navegador conhece (#80): o da posse, desde o construtor.
import { afterEach, describe, expect, it, vi } from 'vitest'
import Redis from 'ioredis'
import { LiveComponent, type LiveComponentClass } from '../../packages/core/src/component/LiveComponent'
import type { IClusterAdapter } from '../../packages/core/src/cluster/types'
import { memoryCluster } from '../../packages/core/src/__tests__/component/memory-cluster'
import { startServer } from '../../packages/core/src/__tests__/server/harness'
import { RedisClusterAdapter } from '../../packages/redis/src/RedisClusterAdapter'
import { REDIS_TEST_HOST, REDIS_TEST_PORT, redisAvailable } from '../../packages/redis/src/__tests__/redis-available'
import { testLive } from '../../packages/client/src/testing'

const REDIS_UP = await redisAvailable()

class Lobby extends LiveComponent<{ heard: number }> {
  static componentName = 'Lobby'
  static singleton = true
  static publicActions = ['join', 'say', 'ids'] as const
  static updatableFields = [] as const
  static defaultState = { heard: 0 }
  idAtBirth = this.id

  async join() {
    this.$room('chat').on('msg', () => {
      this.state.heard++
    })
    await this.$room('chat').join({ topic: 'old' })
  }
  say() {
    this.$room('chat').setState({ topic: 'new' })
    this.$room('chat').emit('msg', { text: 'hi' }, { includeSelf: true })
  }
  ids() {
    return [this.idAtBirth, this.id]
  }
}
/** Entra na sala num campo da classe, com um construtor que não repassa `options`. */
class EarlyLobby extends Lobby {
  static override componentName = 'EarlyLobby'
  entering = this.join()
  constructor(...[state, ws]: ConstructorParameters<typeof Lobby>) {
    super(state, ws)
  }
}
/** Cria outros componentes no construtor, antes e depois do próprio. */
const helpers: LiveComponent[] = []
class Helper extends LiveComponent {}
class Parent extends Lobby {
  static override componentName = 'Parent'
  constructor(...args: ConstructorParameters<typeof Lobby>) {
    helpers.push(new Helper({}, args[1]))
    super(...args)
    helpers.push(new Helper({}, args[1]))
  }
}

const stops: (() => unknown)[] = []
afterEach(async () => {
  for (const stop of stops.splice(0).reverse()) await stop()
})

function redisCluster(): IClusterAdapter {
  const redis = new Redis({ host: REDIS_TEST_HOST, port: REDIS_TEST_PORT })
  const subscriber = redis.duplicate()
  stops.push(() => {
    redis.disconnect()
    subscriber.disconnect()
  })
  return new RedisClusterAdapter({ redis, subscriber, prefix: `lobby-${Date.now()}-${Math.random()}:` })
}

async function visit(component: LiveComponentClass & typeof Lobby, cluster?: IClusterAdapter) {
  const live = await testLive({ components: [component], ...(cluster ? { cluster } : {}) })
  stops.push(() => live.close())
  const client = await live.connect()
  const lobby = await client.mount(component)
  const room = lobby.room('chat')
  if (component !== EarlyLobby) await lobby.call('join')
  await lobby.call('say')
  await live.settle()
  const seen = { state: lobby.state, events: lobby.events, room: room.state }
  const [born, id] = (await lobby.call('ids')) as string[]
  return { live, client, lobby, seen, born, id }
}

describe.each([
  ['sem cluster', () => undefined, true],
  ['cluster em memória', () => memoryCluster()('A'), true],
  ['Redis de verdade', redisCluster, REDIS_UP],
] as const)('%s', (_name, cluster, available) => {
  it.skipIf(!available).each([
    ['na action', Lobby],
    ['num campo da classe', EarlyLobby],
    ['com outros componentes criados no construtor', Parent],
  ] as const)('entra na sala %s: o navegador a recebe', async (_when, component) => {
    const { live, client, lobby, seen, born, id } = await visit(component, cluster())
    expect(seen).toEqual({
      state: { heard: 1 },
      events: [{ room: 'chat', event: 'msg', data: { text: 'hi' } }],
      room: { topic: 'new' },
    })
    expect([born, id]).toEqual([lobby.componentId, lobby.componentId])

    // A última conexão saiu: o componente sai da sala com o id com que entrou.
    expect(live.server.roomManager.isInRoom(lobby.componentId!, 'chat')).toBe(true)
    await client.close()
    await vi.waitFor(() => expect(live.server.roomManager.getMemberCount?.('chat')).toBe(0))
  })
})

it('o id da posse é de um componente só', async () => {
  helpers.length = 0
  const { lobby } = await visit(Parent, memoryCluster()('A'))
  expect(new Set([lobby.componentId, ...helpers.map((helper) => helper.id)]).size).toBe(3)
})

it('um construtor que lança não deixa o id para o próximo componente', async () => {
  const cluster = memoryCluster()
  let broken = true
  class Fragile extends Lobby {
    static override componentName = 'Fragile'
    constructor(...args: ConstructorParameters<typeof Lobby>) {
      if (broken) throw new Error('construtor')
      super(...args)
    }
  }
  const app = await startServer({ components: [Fragile], cluster: cluster('A') })
  stops.push(() => app.server.shutdown())
  const ana = await app.connect()
  await ana.send({ type: 'COMPONENT_MOUNT', payload: { component: 'Fragile', props: {} }, requestId: 'x' })
  expect(ana.received.find((m) => m.requestId === 'x').success).toBe(false)
  broken = false
  const loose = new Fragile({}, ana.ws)
  const id = await ana.mount('Fragile')
  expect(cluster.owners.get('Fragile')?.componentId).toBe(id)
  expect(loose.id).not.toBe(id)
})

it('quem assume o singleton de outro servidor fala das salas com o id que os clientes já tinham', async () => {
  const cluster = memoryCluster()
  const start = async (name: string) => {
    const app = await startServer({ components: [EarlyLobby], cluster: cluster(name) })
    stops.push(() => app.server.shutdown())
    return app
  }
  const [a, b] = [await start('A'), await start('B')]
  const [ana, bia] = [await a.connect(), await b.connect()]
  const id = await ana.mount('EarlyLobby')
  expect(await bia.mount('EarlyLobby')).toBe(id)
  await a.server.shutdown()
  await bia.call(id, 'say')
  const joined = bia.ofType('ROOM_JOINED').concat(bia.ofType('ROOM_EVENT'))
  expect(joined.length).toBeGreaterThan(0)
  expect(new Set(joined.map((m) => m.componentId))).toEqual(new Set([id]))
  expect(b.server.roomManager.isInRoom(id, 'chat')).toBe(true)
})
