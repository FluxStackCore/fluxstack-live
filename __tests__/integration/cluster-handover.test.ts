// Um singleton mudando de mãos entre servidores com Redis de verdade: sair e voltar (#62), estado de quem
// chega por outro servidor (#64) e o dono que some (#63). Cada servidor é um LiveServer com as suas conexões.
import { spawn, type ChildProcess } from 'node:child_process'
import path from 'node:path'
import { createInterface } from 'node:readline'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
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

/** Validade curta, para a posse de quem parou de renovar vencer logo. */
const quick = { singletonTtl: 1, heartbeatInterval: 300, actionTimeout: 500 }

let prefix: string
const servers: { stop(): Promise<void> }[] = []

async function server(options: Partial<RedisClusterAdapterOptions> = {}) {
  const redis = new Redis({ host: REDIS_TEST_HOST, port: REDIS_TEST_PORT })
  const subscriber = redis.duplicate()
  const cluster = new RedisClusterAdapter({ redis, subscriber, prefix, ...options })
  const app = await startServer({ components: [Counter], cluster })
  const started = {
    ...app,
    cluster,
    redis,
    async stop() {
      await app.server.shutdown()
      redis.disconnect()
    },
    /** Para os outros servidores, um processo morto: nada é devolvido nem avisado. */
    crash() {
      redis.disconnect()
      subscriber.disconnect()
    },
  }
  servers.push(started)
  return started
}
type Client = Awaited<ReturnType<Awaited<ReturnType<typeof server>>['connect']>>
const lastState = (client: Client) => client.ofType('STATE_UPDATE').at(-1)?.payload.state

/** Um servidor num processo próprio (`cluster-process.ts`). `ask` devolve a resposta de um comando. */
async function serverProcess(children: ChildProcess[]) {
  const dir = path.resolve(__dirname, '..')
  const child = spawn(
    'bun',
    [
      `--tsconfig-override=${path.join(dir, 'cluster-process.tsconfig.json')}`,
      path.join(dir, 'cluster-process.ts'),
      String(REDIS_TEST_PORT),
      prefix,
    ],
    { stdio: ['pipe', 'pipe', 'inherit'] },
  )
  children.push(child)
  const waiting: ((value: any) => void)[] = []
  createInterface({ input: child.stdout! }).on('line', (line) => {
    if (line.startsWith('> ')) waiting.shift()?.(JSON.parse(line.slice(2)))
  })
  const answer = () => new Promise<any>((resolve) => waiting.push(resolve))
  const ready = answer()
  await ready
  return {
    ask(command: 'mount' | 'increment' | 'state') {
      child.stdin!.write(`${JSON.stringify([command])}\n`)
      return answer()
    },
    kill: () =>
      new Promise((resolve) => {
        child.once('exit', resolve)
        child.kill('SIGKILL')
      }),
  }
}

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

  describe('o dono some (#63)', () => {
    const ownerOf = async (app: Awaited<ReturnType<typeof server>>) =>
      (await app.cluster.getSingletonOwner('Counter'))?.instanceId

    it.each(['stop', 'crash'] as const)('%s: quem estava no outro servidor e quem chega continuam', async (how) => {
      const [a, b] = [await server(quick), await server(quick)]
      const [ana, bia] = [await a.connect(), await b.connect()]
      await ana.mount('Counter')
      const id = await bia.mount('Counter')
      expect((await bia.call(id, 'increment')).result).toBe(1)

      await a[how]()
      await vi.waitFor(async () => expect(await ownerOf(b)).not.toBe(a.cluster.instanceId), { timeout: 4000 })
      expect((await bia.call(id, 'increment')).result).toBe(2)
      const caio = await b.connect()
      const late = await caio.mount('Counter')
      expect(lastState(caio)).toEqual({ count: 2, items: [] })
      expect((await caio.call(late, 'increment')).result).toBe(3)
      expect(await ownerOf(b)).toBe(b.cluster.instanceId)
    })

    it('dois sobreviventes agem no mesmo instante: um dono, e nenhum incremento perdido', async () => {
      const [a, b, c] = [await server(), await server(), await server()]
      const ana = await a.connect()
      const id = await ana.mount('Counter')
      await ana.call(id, 'increment')
      const clients = [await b.connect(), await c.connect(), await b.connect(), await c.connect()]
      for (const client of clients) await client.mount('Counter')
      await a.stop()
      const results = await Promise.all(clients.map((client) => client.call(id, 'increment')))
      expect(results.map((r) => r.result).sort()).toEqual([2, 3, 4, 5])
    })

    it('o dono perde a posse: as telas dele passam a ver o novo dono', async () => {
      const [a, b] = [await server(), await server()]
      const [ana, bia] = [await a.connect(), await b.connect()]
      const id = await ana.mount('Counter')
      await ana.call(id, 'increment')
      await bia.mount('Counter')
      await a.redis.del(`${prefix}singleton:Counter`) // venceu com A parado
      expect((await bia.call(id, 'increment')).result).toBe(2)
      expect(await ownerOf(a)).toBe(b.cluster.instanceId)

      await (a.cluster as any).renewSingletonClaims() // A volta a andar
      await vi.waitFor(() => expect(lastState(ana)).toEqual({ count: 2, items: [] }))
      expect((await ana.call(id, 'increment')).result).toBe(3)
      expect((await bia.call(id, 'increment')).result).toBe(4)
    })

    it('processos separados e SIGKILL no dono: os outros dois continuam de onde estava', {
      timeout: 30_000,
    }, async () => {
      const children: ChildProcess[] = []
      try {
        const [a, b, c] = await Promise.all([1, 2, 3].map(() => serverProcess(children)))
        const { id } = await a!.ask('mount')
        expect((await b!.ask('mount')).id).toBe(id)
        expect((await c!.ask('mount')).id).toBe(id)
        expect((await b!.ask('increment')).result).toBe(1)
        await a!.kill()

        // Até a posse vencer, o dono morto ainda é o dono: a action termina em timeout, e não roda.
        await vi.waitFor(async () => expect((await b!.ask('increment')).result).toBe(2), { timeout: 10_000 })
        expect((await c!.ask('increment')).result).toBe(3)
        await vi.waitFor(async () => expect(await b!.ask('state')).toEqual({ count: 3 }))
        await vi.waitFor(async () => expect(await c!.ask('state')).toEqual({ count: 3 }))

        // O segundo dono também morre.
        await b!.kill()
        await vi.waitFor(async () => expect((await c!.ask('increment')).result).toBe(4), { timeout: 10_000 })
      } finally {
        for (const child of children) child.kill('SIGKILL')
      }
    })
  })
})
