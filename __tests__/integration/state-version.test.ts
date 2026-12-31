// #56: `static stateVersion`. Um deploy que muda o tipo de um campo não pode deixar a aba aberta
// retomar o estado antigo: as actions leriam um texto onde o código novo espera uma lista.
import { afterEach, describe, expect, it } from 'vitest'
import { LiveComponent } from '../../packages/core/src/component/LiveComponent'
import { LiveComponentHandle } from '../../packages/client/src/component'
import { LiveConnection } from '../../packages/client/src/connection'
import { testLive, until, type TestLive, type TestLiveOptions } from '../../packages/client/src/testing'

/** Antes do deploy: `items` é um texto. */
class CartBefore extends LiveComponent<{ items: string | null }> {
  static componentName = 'Cart'
  static defaultState = { items: null as string | null }
  static publicActions = ['add'] as const
  add(p: { item: string }) {
    this.state.items = this.state.items ? `${this.state.items},${p.item}` : p.item
  }
}
/** Depois do deploy: `items` é uma lista. O `defaultState` é o mesmo (`null`). */
class CartAfter extends LiveComponent<{ items: string[] | null }> {
  static componentName = 'Cart'
  static defaultState = { items: null as string[] | null }
  static publicActions = ['add', 'count'] as const
  add(p: { item: string }) {
    this.state.items = [...(this.state.items ?? []).filter((item) => item !== p.item), p.item]
  }
  count() {
    return (this.state.items ?? []).length
  }
}
const versioned = <C extends typeof CartBefore | typeof CartAfter>(Base: C, stateVersion: number, singleton = false) =>
  class extends (Base as typeof CartAfter) {
    static stateVersion = stateVersion
    static singleton = singleton
  }

const secret = { stateSignature: { secret: 'o-mesmo-segredo-nas-duas-versoes-do-servidor' } }
const servers: TestLive[] = []
const connections: LiveConnection[] = []
afterEach(async () => {
  for (const connection of connections.splice(0)) connection.destroy()
  for (const server of servers.splice(0)) await server.close()
})

/** Um navegador que fica aberto enquanto o servidor é trocado pelo da versão nova. */
async function deploy(before: TestLiveOptions['components'], after: TestLiveOptions['components']) {
  const old = await testLive({ components: before, ...secret })
  servers.push(old)
  let current = old
  const connection = new LiveConnection({
    url: 'ws://live.test/api/live/ws',
    transport: (endpoints) => current.transport(endpoints),
    reconnectInterval: 5,
    heartbeatInterval: 60_000,
  })
  connections.push(connection)
  await until(() => connection.state.connectionId, 'a conexão')
  const cart = new LiveComponentHandle<{ items: unknown }>(connection, 'Cart', { autoMount: false })
  await cart.mount()
  await cart.call('add', { item: 'café' })
  await old.settle()
  expect(cart.state.items).toBe('café')

  const next = await testLive({ components: after, ...secret })
  servers.push(next)
  const oldId = cart.componentId
  current = next
  old.drop()
  await until(() => cart.mounted && cart.componentId !== oldId, 'o componente voltar no servidor novo')
  return cart
}

describe('stateVersion', () => {
  it('sem stateVersion, como hoje: a aba retoma o estado antigo e a action quebra', async () => {
    const cart = await deploy([CartBefore], [CartAfter])
    expect(cart.state.items).toBe('café')
    await expect(cart.call('add', { item: 'chá' })).rejects.toThrow(/filter is not a function/)
  })

  it('versão diferente: a retomada é recusada, o componente monta com o defaultState e a action funciona', async () => {
    const cart = await deploy([versioned(CartBefore, 1)], [versioned(CartAfter, 2)])
    expect(cart.state.items).toBeNull()
    await cart.call('add', { item: 'chá' })
    expect(cart.state.items).toEqual(['chá'])
  })

  it('declarar stateVersion pela primeira vez também descarta o estado aberto', async () => {
    const cart = await deploy([CartBefore], [versioned(CartAfter, 1)])
    expect(cart.state.items).toBeNull()
    await cart.call('add', { item: 'chá' })
    expect(cart.state.items).toEqual(['chá'])
  })

  it('mesma versão: retoma como hoje', async () => {
    const cart = await deploy([versioned(CartBefore, 3)], [versioned(CartBefore, 3)])
    expect(cart.state.items).toBe('café')
    await cart.call('add', { item: 'chá' })
    expect(cart.state.items).toBe('café,chá')
  })

  it('singleton reiniciado com outra versão começa do defaultState; com a mesma, do estado de antes', async () => {
    const fresh = await deploy([versioned(CartBefore, 1, true)], [versioned(CartAfter, 2, true)])
    expect(fresh.state.items).toBeNull()
    await fresh.call('add', { item: 'chá' })
    expect(await fresh.call('count')).toBe(1)

    const kept = await deploy([versioned(CartBefore, 1, true)], [versioned(CartBefore, 1, true)])
    expect(kept.state.items).toBe('café')
  })

  it('a versão não chega ao estado do componente', async () => {
    const live = await testLive({ components: [versioned(CartAfter, 7)], ...secret })
    servers.push(live)
    const ana = await live.connect()
    const cart = await ana.mount('Cart')
    await cart.call('add', { item: 'a' })
    await live.settle()
    await ana.drop()
    expect(cart.state).toEqual({ items: ['a'] })
    const instance = live.server.registry.getComponent(cart.componentId ?? '')
    expect(Object.keys(instance?.getSerializableState() ?? {})).toEqual(['items'])
  })
})
