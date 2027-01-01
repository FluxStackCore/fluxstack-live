// Sair de um singleton e abrir de novo na hora (#62): o mount encontrava a posse antiga, era recusado, e
// criava mesmo assim uma instância sem posse, com o `defaultState`.
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { IClusterAdapter } from '../../cluster/types'
import { LiveComponent, type LiveComponentClass } from '../../component/LiveComponent'
import { startServer } from '../server/harness'
import { spyOnConsole } from '../helpers'
import { memoryCluster } from './memory-cluster'

class Shared extends LiveComponent<{ n: number }> {
  static componentName = 'Shared'
  static singleton = true
  static defaultState = { n: 0 }
  static updatableFields = []
  static publicActions = ['add'] as const
  async add() {
    return ++this.state.n
  }
}
class Versioned extends Shared {
  static override componentName = 'Versioned'
  static override stateVersion = 3
}

type App = Awaited<ReturnType<typeof startServer>>
const apps: App[] = []
async function start(cluster: IClusterAdapter, components: LiveComponentClass[] = [Shared, Versioned]) {
  const app = await startServer({ components, cluster })
  apps.push(app)
  return app
}
afterEach(async () => {
  for (const app of apps.splice(0)) await app.server.shutdown()
})
const free = (cluster: ReturnType<typeof memoryCluster>, name = 'Shared') =>
  vi.waitFor(() => expect(cluster.owners.has(name)).toBe(false))

describe('sair de um singleton e abrir de novo', () => {
  it.each(['Shared', 'Versioned'])('%s: o estado continua e a instância tem a posse', async (name) => {
    const cluster = memoryCluster()
    const a = await start(cluster('A'))
    const b = await start(cluster('B'))
    const ana = await a.connect()
    const first = await ana.mount(name)
    for (let i = 0; i < 5; i++) await ana.call(first, 'add')

    void ana.unmount(first)
    const second = await ana.mount(name)
    expect(ana.ofType('STATE_UPDATE').at(-1).payload.state).toEqual({ n: 5 })
    expect(cluster.owners.get(name)).toEqual({ instanceId: 'A', componentId: second })

    const bia = await b.connect()
    expect(await bia.mount(name)).toBe(second)
    expect((await bia.call(second, 'add')).result).toBe(6)
  })

  it('duas pessoas chegando enquanto a última sai: uma instância só', async () => {
    const cluster = memoryCluster()
    const a = await start(cluster('A'))
    const [ana, bia, caio] = [await a.connect(), await a.connect(), await a.connect()]
    const first = await ana.mount('Shared')
    await ana.call(first, 'add')
    void ana.unmount(first)
    const ids = await Promise.all([bia.mount('Shared'), caio.mount('Shared')])
    expect(ids[0]).toBe(ids[1])
    expect((await bia.call(ids[0], 'add')).result).toBe(2)
    expect((await caio.call(ids[0], 'add')).result).toBe(3)
  })

  it('posse recusada e, na leitura seguinte, sem dono: tenta de novo em vez de criar sem posse', async () => {
    const cluster = memoryCluster()
    const real = cluster('A')
    let refusals = 2
    const app = await start({
      ...real,
      claimSingleton: async (name, id) => (refusals-- > 0 ? { claimed: false } : real.claimSingleton(name, id)),
    })
    const id = await (await app.connect()).mount('Shared')
    expect(cluster.owners.get('Shared')).toEqual({ instanceId: 'A', componentId: id })
  })

  it('a conexão cai enquanto o mount espera a devolução: não fica nem instância nem posse', async () => {
    const cluster = memoryCluster()
    const real = cluster('A')
    let finish: (() => void) | undefined
    const app = await start({
      ...real,
      releaseSingleton: async (name) => {
        await new Promise<void>((r) => (finish = r))
        return real.releaseSingleton(name)
      },
    })
    const [ana, bia] = [await app.connect(), await app.connect()]
    void ana.unmount(await ana.mount('Shared'))
    const mounting = bia.send({ type: 'COMPONENT_MOUNT', payload: { component: 'Shared', props: {} }, requestId: 'm' })
    await vi.waitFor(() => expect(finish).toBeDefined())
    await bia.close()
    finish!()
    await mounting
    expect(cluster.owners.size).toBe(0)
    expect(app.server.registry.getStats().components).toBe(0)
  })
})

describe('a posse nunca fica sem instância', () => {
  it('guardar o estado falha: a posse é devolvida do mesmo jeito', async () => {
    const consoleSpy = spyOnConsole()
    const cluster = memoryCluster()
    const app = await start(
      cluster('A', {
        saveSingletonState: async () => {
          throw new Error('redis fora')
        },
      }),
    )
    const ana = await app.connect()
    void ana.unmount(await ana.mount('Shared'))
    await free(cluster)
    consoleSpy.restore()
  })

  it('o construtor lança depois da posse: ela é devolvida, e o próximo mount funciona', async () => {
    const consoleSpy = spyOnConsole()
    let broken = true
    class Fragile extends Shared {
      static override componentName = 'Fragile'
      constructor(...args: ConstructorParameters<typeof Shared>) {
        super(...args)
        if (broken) throw new Error('construtor')
      }
    }
    const cluster = memoryCluster()
    const app = await start(cluster('A'), [Fragile])
    const ana = await app.connect()
    await ana.send({ type: 'COMPONENT_MOUNT', payload: { component: 'Fragile', props: {} }, requestId: 'x' })
    expect(ana.received.find((m) => m.requestId === 'x')).toMatchObject({ success: false })
    expect(cluster.owners.size).toBe(0)
    broken = false
    expect((await ana.call(await ana.mount('Fragile'), 'add')).result).toBe(1)
    consoleSpy.restore()
  })

  it('posse que sobrou neste servidor, sem instância: é devolvida, e não vira um proxy para ele mesmo', async () => {
    const cluster = memoryCluster()
    cluster.owners.set('Shared', { instanceId: 'A', componentId: 'velho' })
    const app = await start(cluster('A'))
    const ana = await app.connect()
    expect((await ana.call(await ana.mount('Shared'), 'add')).result).toBe(1)
    expect(cluster.owners.get('Shared')?.componentId).not.toBe('velho')
  })

  it('a dona sai durante o onMount, e outra pessoa já está montando: a posse nova fica', async () => {
    let finish = () => {}
    let slow = true
    class SlowMount extends Shared {
      static override componentName = 'SlowMount'
      protected override onMount() {
        if (slow) return new Promise<void>((r) => (finish = r))
      }
    }
    const cluster = memoryCluster()
    const app = await start(cluster('A'), [SlowMount])
    const [ana, bia] = [await app.connect(), await app.connect()]
    const mounting = ana.send({ type: 'COMPONENT_MOUNT', payload: { component: 'SlowMount' }, requestId: 'm' })
    await vi.waitFor(() => expect(app.server.registry.getStats().components).toBe(1))
    await ana.close()
    await free(cluster, 'SlowMount')
    slow = false
    const second = bia.mount('SlowMount')
    await vi.waitFor(() => expect(cluster.owners.has('SlowMount')).toBe(true))
    finish()
    await mounting
    const id = await second
    expect(cluster.owners.get('SlowMount')).toEqual({ instanceId: 'A', componentId: id })
  })
})
