// Dois primeiros mounts ao mesmo tempo, no mesmo servidor com cluster: a segunda entrada via o
// singleton como sendo "de outro servidor" (ela mesma) e ficava com um componente que não respondia.
import { expect, it } from 'vitest'
import type { IClusterAdapter } from '../../cluster/types'
import { LiveComponent } from '../../component/LiveComponent'
import { startServer } from '../server/harness'

class Shared extends LiveComponent<{ n: number }> {
  static componentName = 'Shared'
  static singleton = true
  static defaultState = { n: 0 }
  static publicActions = ['add'] as const
  async add() {
    return ++this.state.n
  }
}

const tick = () => new Promise((r) => setTimeout(r, 5))
function cluster(failFirst = false): IClusterAdapter {
  let owner: string | null = null
  let calls = 0
  const adapter: Partial<IClusterAdapter> = {
    instanceId: 'eu',
    async claimSingleton(_name, componentId) {
      await tick()
      if (failFirst && ++calls === 1) throw new Error('redis fora')
      if (owner) return { claimed: false }
      owner = componentId
      return { claimed: true }
    },
    async getSingletonOwner() {
      await tick()
      return owner ? { instanceId: 'eu', componentId: owner } : null
    },
    loadState: async () => null,
    verifySingletonOwnership: async () => true,
    onDelta() {},
    onOwnershipLost() {},
    onActionForward() {},
    async start() {},
    async shutdown() {},
    async saveState() {},
    async saveSingletonState() {},
    async publishDelta() {},
    async releaseSingleton() {
      owner = null
    },
    async deleteState() {},
    forwardAction: async () => ({ success: false, error: 'não deveria encaminhar', requestId: '' }),
  }
  return adapter as IClusterAdapter
}

it('os dois recebem a mesma instância, e as ações de ambos funcionam', async () => {
  const app = await startServer({ components: [Shared as never], cluster: cluster() })
  const [a, b] = [await app.connect(), await app.connect()]
  const [idA, idB] = await Promise.all([a.mount('Shared'), b.mount('Shared')])
  expect(idB).toBe(idA)
  expect((await a.call(idA, 'add')).result).toBe(1)
  expect((await b.call(idB, 'add')).result).toBe(2)
  await app.server.shutdown()
})

it('se o primeiro falha, o segundo não fica esperando para sempre', async () => {
  const app = await startServer({ components: [Shared as never], cluster: cluster(true) })
  const [a, b] = [await app.connect(), await app.connect()]
  const first = a.mount('Shared').catch(() => 'falhou')
  const id = await b.mount('Shared')
  expect(await first).toBe('falhou')
  expect((await b.call(id, 'add')).result).toBe(1)
  await app.server.shutdown()
})
