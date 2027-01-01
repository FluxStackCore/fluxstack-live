// Um singleton mudando de mãos entre servidores com Redis de verdade: sair e voltar (#62), estado de quem
// chega por outro servidor (#64) e o dono que some (#63). Cada servidor é um LiveServer com as suas conexões.
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import Redis from 'ioredis'
import { LiveComponent } from '../../packages/core/src/component/LiveComponent'
import { startServer } from '../../packages/core/src/__tests__/server/harness'
import { spyOnConsole } from '../../packages/core/src/__tests__/helpers'
import { RedisClusterAdapter, type RedisClusterAdapterOptions } from '../../packages/redis/src/RedisClusterAdapter'
import { REDIS_TEST_HOST, REDIS_TEST_PORT, redisAvailable } from '../../packages/redis/src/__tests__/redis-available'

const REDIS_UP = await redisAvailable()

class Counter extends LiveComponent<{ count: number; items: string[] }> {
  static componentName = 'Counter'
  static singleton = true
  static defaultState = { count: 0, items: [] as string[] }
  static updatableFields = []
  static publicActions = ['increment'] as const
  increment() {
    return ++this.state.count
  }
}

let prefix: string
const servers: { stop(): Promise<void> }[] = []

async function server(options: Partial<RedisClusterAdapterOptions> = {}) {
  const redis = new Redis({ host: REDIS_TEST_HOST, port: REDIS_TEST_PORT })
  const cluster = new RedisClusterAdapter({ redis, prefix, ...options })
  const app = await startServer({ components: [Counter], cluster })
  const started = {
    ...app,
    cluster,
    redis,
    async stop() {
      await app.server.shutdown()
      redis.disconnect()
    },
  }
  servers.push(started)
  return started
}
type Client = Awaited<ReturnType<Awaited<ReturnType<typeof server>>['connect']>>
const lastState = (client: Client) => client.ofType('STATE_UPDATE').at(-1)?.payload.state

describe.skipIf(!REDIS_UP)('singleton mudando de mãos (Redis de verdade)', () => {
  let consoleSpy: ReturnType<typeof spyOnConsole>
  beforeEach(() => {
    consoleSpy = spyOnConsole()
    prefix = `handover-${Date.now()}-${Math.random()}:`
  })
  afterEach(async () => {
    for (const running of servers.splice(0)) await running.stop()
    consoleSpy.restore()
  })

  describe('sair e abrir de novo (#62)', () => {
    it('o estado continua, com um dono só para os dois servidores', async () => {
      const [a, b] = [await server(), await server()]
      const [ana, bia] = [await a.connect(), await b.connect()]
      const first = await ana.mount('Counter')
      for (let i = 0; i < 5; i++) await ana.call(first, 'increment')

      void ana.unmount(first)
      const second = await ana.mount('Counter')
      expect(lastState(ana)).toEqual({ count: 5, items: [] })
      expect(await a.cluster.getSingletonOwner('Counter')).toEqual({
        instanceId: a.cluster.instanceId,
        componentId: second,
      })
      expect(await bia.mount('Counter')).toBe(second)
      expect((await ana.call(second, 'increment')).result).toBe(6)
      expect((await bia.call(second, 'increment')).result).toBe(7)
    })

    it('três servidores com gente entrando e saindo: nenhum incremento confirmado se perde', async () => {
      const apps = [await server(), await server(), await server()]
      let confirmed = 0
      const visit = async (app: (typeof apps)[number]) => {
        const client = await app.connect()
        for (let round = 0; round < 15; round++) {
          const id = await client.mount('Counter')
          if ((await client.call(id, 'increment')).success) confirmed++
          void client.unmount(id)
        }
      }
      await Promise.all([...apps, ...apps].map(visit))
      expect(confirmed).toBeGreaterThan(0)
      const last = await apps[0]!.connect()
      await last.mount('Counter')
      expect(lastState(last).count).toBe(confirmed)
    })
  })

  describe('estado para quem chega por outro servidor (#64)', () => {
    it('singleton parado por mais tempo que stateTtl: quem chega recebe o estado, e o primeiro HTML também', async () => {
      const [a, b] = [await server({ stateTtl: 1 }), await server({ stateTtl: 1 })]
      const [ana, bia] = [await a.connect(), await b.connect()]
      const id = await ana.mount('Counter')
      for (let i = 0; i < 5; i++) await ana.call(id, 'increment')
      await new Promise((resolve) => setTimeout(resolve, 1500))

      await bia.mount('Counter')
      expect(lastState(bia)).toEqual({ count: 5, items: [] })
      expect(await b.server.registry.publicSingletonState('Counter')).toEqual({ count: 5, items: [] })
    })

    it('dois servidores montando ao mesmo tempo: ninguém recebe um estado vazio', async () => {
      const [a, b] = [await server(), await server()]
      for (let round = 0; round < 20; round++) {
        const [ana, bia] = [await a.connect(), await b.connect()]
        const ids = await Promise.all([ana.mount('Counter'), bia.mount('Counter')])
        expect([lastState(ana), lastState(bia)]).toEqual(Array(2).fill({ count: 0, items: [] }))
        await Promise.all([ana.unmount(ids[0]), bia.unmount(ids[1])])
      }
    })
  })
})
