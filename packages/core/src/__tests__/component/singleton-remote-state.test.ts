// O estado que um servidor mostra de um singleton que vive em outro (#64): nunca vazio, nunca para trás.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { IClusterAdapter } from '../../cluster/types'
import { LiveComponent } from '../../component/LiveComponent'
import { startServer } from '../server/harness'
import { spyOnConsole } from '../helpers'
import { memoryCluster } from './memory-cluster'

class Shared extends LiveComponent<{ n: number; items: string[] }> {
  static componentName = 'Shared'
  static singleton = true
  static defaultState = { n: 0, items: [] as string[] }
  static updatableFields = []
  static publicActions = ['add'] as const
  async add() {
    return ++this.state.n
  }
}

type App = Awaited<ReturnType<typeof startServer>>
const apps: App[] = []
async function start(cluster: IClusterAdapter) {
  const app = await startServer({ components: [Shared], cluster })
  apps.push(app)
  return app
}
const mountMessage = { type: 'COMPONENT_MOUNT', payload: { component: 'Shared', props: {} }, requestId: 'm' }
let consoleSpy: ReturnType<typeof spyOnConsole>
beforeEach(() => {
  consoleSpy = spyOnConsole()
})
afterEach(async () => {
  vi.useRealTimers()
  for (const app of apps.splice(0)) await app.server.shutdown()
  consoleSpy.restore()
})

describe('estado de um singleton de outro servidor', () => {
  it('dono que ainda não gravou o estado: espera por ele', async () => {
    const cluster = memoryCluster()
    const ana = await (await start(cluster('A'))).connect()
    await ana.call(await ana.mount('Shared'), 'add')
    const real = cluster('B')
    let empty = 2
    const b = await start({ ...real, loadState: async (id) => (empty-- > 0 ? null : real.loadState(id)) })
    const bia = await b.connect()
    await bia.mount('Shared')
    expect(bia.ofType('STATE_UPDATE').map((m) => m.payload.state)).toEqual([{ n: 1, items: [] }])
  })

  it('estado que nunca aparece: o mount falha, em vez de mostrar um estado vazio', async () => {
    const cluster = memoryCluster()
    await (await (await start(cluster('A'))).connect()).mount('Shared')
    const b = await start(cluster('B', { loadState: async () => null }))
    const bia = await b.connect()
    vi.useFakeTimers()
    const mounting = bia.send(mountMessage)
    await vi.advanceTimersByTimeAsync(10_000)
    await mounting
    expect(bia.received.find((m) => m.requestId === 'm')).toMatchObject({
      success: false,
      error: expect.stringContaining("Singleton 'Shared' is not available"),
    })
    expect(bia.ofType('STATE_UPDATE')).toEqual([])
    expect(b.server.registry.getStats().remoteSingletons).toEqual({})
  })

  it('mudança que chega enquanto o estado é lido não se perde', async () => {
    const cluster = memoryCluster()
    const ana = await (await start(cluster('A'))).connect()
    const id = await ana.mount('Shared')
    const real = cluster('B')
    const b = await start({
      ...real,
      async loadState(componentId) {
        const stored = await real.loadState(componentId)
        await ana.call(id, 'add')
        // Um servidor que não é o dono: o que ele publica não conta.
        cluster.deltas.get('B')!(id, 'Shared', { n: 99 }, 'C')
        await new Promise((resolve) => setTimeout(resolve, 10))
        return stored
      },
    })
    const bia = await b.connect()
    await bia.mount('Shared')
    expect(bia.ofType('STATE_UPDATE').at(-1).payload.state).toEqual({ n: 1, items: [] })
  })
})
