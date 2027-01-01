// Um singleton manda uma mensagem por action a cada pessoa, como um componente comum (#81). No cluster, com Redis
// de verdade, também uma publicação só.
import { afterEach, describe, expect, it, vi } from 'vitest'
import Redis from 'ioredis'
import { LiveComponent } from '../../packages/core/src/component/LiveComponent'
import { RedisClusterAdapter } from '../../packages/redis/src/RedisClusterAdapter'
import { REDIS_TEST_HOST, REDIS_TEST_PORT, redisAvailable } from '../../packages/redis/src/__tests__/redis-available'
import { testLive, type TestComponent } from '../../packages/client/src/testing'

const REDIS_UP = await redisAvailable()

interface State {
  n: number
  a: number
  b: number
}
class Regular extends LiveComponent<State> {
  static componentName = 'Regular'
  static publicActions = ['sameField', 'threeFields'] as const
  static updatableFields = [] as const
  static defaultState: State = { n: 0, a: 0, b: 0 }
  sameField() {
    for (let i = 0; i < 10; i++) this.state.n++
  }
  threeFields() {
    this.state.n++
    this.state.a++
    this.state.b++
  }
}
class Shared extends Regular {
  static override componentName = 'Shared'
  static singleton = true
}

const stops: (() => unknown)[] = []
afterEach(async () => {
  for (const stop of stops.splice(0).reverse()) await stop()
})

async function server(prefix?: string) {
  let cluster: RedisClusterAdapter | undefined
  if (prefix) {
    const redis = new Redis({ host: REDIS_TEST_HOST, port: REDIS_TEST_PORT })
    const subscriber = redis.duplicate()
    stops.push(() => {
      redis.disconnect()
      subscriber.disconnect()
    })
    cluster = new RedisClusterAdapter({ redis, subscriber, prefix })
  }
  const live = await testLive({ components: [Regular, Shared], ...(cluster ? { cluster } : {}) })
  stops.push(() => live.close())
  return { live, cluster }
}
const watch = (component: TestComponent<State>) => {
  const seen = { changes: 0 }
  component.onStateChange(() => {
    seen.changes++
  })
  return seen
}

it.each([
  ['Regular', Regular, [1, 0]],
  ['Shared', Shared, [1, 1]],
] as const)('%s: uma mudança de estado por action', async (_name, component, expected) => {
  const { live } = await server()
  const mounted = [await (await live.connect()).mount(component), await (await live.connect()).mount(component)]
  for (const action of ['sameField', 'threeFields'] as const) {
    const seen = mounted.map(watch)
    await mounted[0]!.call(action)
    // A resposta já encontra a tela com a mudança.
    expect(seen[0]!.changes).toBe(1)
    await live.settle()
    expect(seen.map(({ changes }) => changes)).toEqual(expected)
  }
  expect(mounted[0]!.state).toEqual({ n: 11, a: 1, b: 1 })
})

describe.skipIf(!REDIS_UP)('com Redis de verdade', () => {
  it('uma publicação por action, e o outro servidor vê o mesmo', async () => {
    const prefix = `batching-${Date.now()}-${Math.random()}:`
    const [a, b] = [await server(prefix), await server(prefix)]
    const ana = await (await a.live.connect()).mount(Shared)
    const bia = await (await b.live.connect()).mount(Shared)
    const spies = (['saveState', 'saveSingletonState', 'publishDelta'] as const).map((m) => vi.spyOn(a.cluster!, m))
    const seen = watch(bia)

    await ana.call('sameField')
    expect(spies.map((spy) => spy.mock.calls.length)).toEqual([1, 1, 1])
    await bia.waitFor((state) => state.n === 10)
    expect(seen.changes).toBe(1)

    // Pelo outro servidor, a tela de quem chamou também muda antes da resposta.
    await bia.call('threeFields')
    expect(bia.state).toEqual({ n: 11, a: 1, b: 1 })
    expect(seen.changes).toBe(2)
  })
})
