// A conexão cai enquanto o servidor ainda decide se o componente pode montar.
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { IClusterAdapter } from '../../cluster/types'
import { LiveComponent } from '../../component/LiveComponent'
import { startServer } from './harness'

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms))
const created = vi.fn()

class Slow extends LiveComponent<{ n: number }> {
  static componentName = 'Slow'
  static defaultState = { n: 0 }
  static publicActions = [] as const
  static auth = {
    authorize: async () => {
      await wait(10)
      return true
    },
  }
  protected override onMount() {
    created()
  }
}
class SlowShared extends Slow {
  static override componentName = 'SlowShared'
  static singleton = true
}
class Plain extends LiveComponent<{ n: number }> {
  static componentName = 'Plain'
  static defaultState = { n: 0 }
}
class Shared extends Plain {
  static override componentName = 'Shared'
  static singleton = true
}

const message = (component: string, room?: string) => ({
  type: 'COMPONENT_MOUNT',
  payload: { component, props: {}, room },
  requestId: 'm',
})

let app: Awaited<ReturnType<typeof startServer>>
afterEach(async () => {
  created.mockClear()
  await app.server.shutdown()
})
const leftovers = () => {
  const { components, connections, rooms, singletons, remoteSingletons } = app.server.registry.getStats()
  return { components, connections, rooms, singletons, remoteSingletons }
}
const nothing = { components: 0, connections: 0, rooms: 0, singletons: {}, remoteSingletons: {} }

describe('queda durante o mount', () => {
  it.each(['Slow', 'SlowShared'])('authorize demorado de %s: nada é criado', async (name) => {
    app = await startServer({ components: [Slow, SlowShared] })
    const c = await app.connect()
    const mounting = c.send(message(name, 'sala'))
    await c.close()
    await mounting
    expect(created).not.toHaveBeenCalled()
    expect(leftovers()).toEqual(nothing)
  })

  it('authorizeRoom demorado: nada é criado', async () => {
    app = await startServer({ components: [Plain] })
    app.server.useAuth({
      name: 'salas',
      authenticate: async () => null,
      authorizeRoom: async () => {
        await wait(10)
        return true
      },
    })
    const c = await app.connect()
    const mounting = c.send(message('Plain', 'sala'))
    await c.close()
    await mounting
    expect(leftovers()).toEqual(nothing)
  })

  it('re-hidratação: nada é criado', async () => {
    app = await startServer({ components: [Slow] })
    const first = await app.connect()
    await first.mount('Slow')
    const { signedState } = first.received.find((m) => m.requestId?.startsWith('m')).result
    await first.close()

    created.mockClear()
    const c = await app.connect()
    const resuming = c.send({
      type: 'COMPONENT_REHYDRATE',
      componentId: 'x',
      payload: { component: 'Slow', signedState },
      requestId: 'r',
    })
    await c.close()
    await resuming
    expect(created).not.toHaveBeenCalled()
    expect(leftovers()).toEqual(nothing)
  })

  it.each([true, false])('cluster (posse obtida: %s): a posse é devolvida e nada fica', async (claimed) => {
    const releaseSingleton = vi.fn(async () => {})
    const slowly = async <T>(value: T) => {
      await wait(10)
      return value
    }
    const cluster: Partial<IClusterAdapter> = {
      instanceId: 'eu',
      claimSingleton: () => slowly({ claimed }),
      getSingletonOwner: () => slowly({ instanceId: 'outro', componentId: 'c' }),
      loadState: async () => null,
      releaseSingleton,
      onDelta() {},
      onOwnershipLost() {},
      onActionForward() {},
      async start() {},
      async shutdown() {},
      async saveState() {},
      async saveSingletonState() {},
      async deleteState() {},
    }
    app = await startServer({ components: [Shared], cluster: cluster as IClusterAdapter })
    const c = await app.connect()
    const mounting = c.send(message('Shared'))
    await wait(2)
    await c.close()
    await mounting
    expect(leftovers()).toEqual(nothing)
    expect(releaseSingleton).toHaveBeenCalledTimes(claimed ? 1 : 0)
  })
})
