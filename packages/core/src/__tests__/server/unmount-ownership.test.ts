// O componentId vaza (stats, broadcasts): saber o id não pode bastar para desmontar.
import { describe, it, expect, afterEach } from 'vitest'
import { LiveComponent } from '../../component/LiveComponent'
import { startServer } from './harness'

class Cart extends LiveComponent<{ items: number }> {
  static componentName = 'Cart'
  static defaultState = { items: 0 }
  static publicActions = ['add'] as const
  add() {
    return ++this.state.items
  }
}

let app: Awaited<ReturnType<typeof startServer>>
afterEach(() => app.server.shutdown())

describe('COMPONENT_UNMOUNT', () => {
  it('de outra conexão não destrói o componente nem revela se ele existe', async () => {
    app = await startServer({ components: [Cart] })
    const owner = await app.connect()
    const attacker = await app.connect()
    const id = await owner.mount('Cart')

    await attacker.send({ type: 'COMPONENT_UNMOUNT', componentId: id, requestId: 'x' })
    await attacker.send({ type: 'COMPONENT_UNMOUNT', componentId: 'inexistente', requestId: 'y' })

    expect((await owner.call(id, 'add')).result).toBe(1)
    const [real, fake] = attacker.received.slice(-2)
    expect({ ...real, componentId: '', requestId: '' }).toEqual({ ...fake, componentId: '', requestId: '' })
  })

  it('do dono desmonta', async () => {
    app = await startServer({ components: [Cart] })
    const owner = await app.connect()
    const id = await owner.mount('Cart')
    await owner.unmount(id)
    expect(app.server.registry.getComponent(id)).toBeUndefined()
  })
})
