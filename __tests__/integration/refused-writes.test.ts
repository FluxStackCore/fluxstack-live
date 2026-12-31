// Escrita recusada: o nome do campo vem do navegador e não pode ficar guardado no servidor.
import { afterEach, expect, it } from 'vitest'
import { LiveComponent } from '../../packages/core/src/component/LiveComponent'
import { testLive, type TestLive } from '../../packages/client/src/testing'

class Closed extends LiveComponent<{ items: { id: number }[] }> {
  static componentName = 'Closed'
  static singleton = true
  static defaultState = { items: [] as { id: number }[] }
  static updatableFields = [] as const
  static publicActions = ['setValue'] as const
}

let live: TestLive
afterEach(() => live?.close())

it('nomes inventados não ocupam memória; o de um campo de verdade continua valendo', async () => {
  live = await testLive({ components: [Closed] })
  const ana = await live.connect()
  const screen = await ana.mount(Closed)
  let refused = 0
  const refuse = () => void refused++
  for (let i = 0; i < 30; i++) {
    await screen.set(`inventado${i}` as never, 1 as never).catch(refuse)
    await screen.call('setValue', { key: `outro${i}`, value: 1 }).catch(refuse)
  }
  expect(refused).toBe(60)
  const component = live.server.registry.getComponent(screen.componentId!) as unknown as {
    _stateManager: { _sentLists: { epochs: Map<string, number> } }
  }
  expect([...component._stateManager._sentLists.epochs.keys()]).toEqual([])
  await screen.set('items' as never, [] as never).catch(refuse)
  expect([...component._stateManager._sentLists.epochs.keys()]).toEqual(['items'])
})
