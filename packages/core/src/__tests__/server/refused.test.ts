// Quem desenvolve precisa saber por que o navegador não foi atendido: antes a recusa só ia para ele.
import { describe, expect, it } from 'vitest'
import { LiveServer } from '../../server/LiveServer'
import { LiveComponent } from '../../component/LiveComponent'
import type { LiveRefusal } from '../../component/ComponentRegistry'
import { createMockWS } from '../helpers'

class Perfil extends LiveComponent<{ nome: string; papel: string }> {
  static override componentName = 'Perfil'
  static override defaultState = { nome: '', papel: 'user' }
  static override publicActions = ['salvar'] as const
  static override updatableFields = ['nome']
  salvar() {}
  apagar() {}
}

async function setup() {
  const refused: LiveRefusal[] = []
  const transport = { registerWebSocket: async () => {}, registerHttpRoutes: async () => {} }
  const { registry } = new LiveServer({
    transport,
    components: [Perfil],
    onRefused: (refusal) => refused.push(refusal),
  })
  const ws = createMockWS()
  const { componentId } = await registry.mountComponent(ws, 'Perfil')
  return { refused, registry, ws, componentId }
}

describe('onRefused', () => {
  it('conta a action fora de publicActions, o campo fora de updatableFields e o componente que não existe', async () => {
    const { refused, registry, ws, componentId } = await setup()
    await registry.handleMessage(ws, { type: 'CALL_ACTION', componentId, action: 'apagar', payload: undefined })
    await registry.handleMessage(ws, {
      type: 'PROPERTY_UPDATE',
      componentId,
      property: 'papel',
      payload: { value: 'admin' },
    })
    await registry.handleMessage(ws, { type: 'COMPONENT_MOUNT', componentId: 'x', payload: { component: 'Sumiu' } })

    expect(refused).toMatchObject([
      { code: 'ACTION_NOT_CALLABLE', component: 'Perfil', name: 'apagar' },
      { code: 'PROPERTY_REJECTED', component: 'Perfil', name: 'papel' },
      { code: 'COMPONENT_NOT_FOUND', component: 'Sumiu' },
    ])
  })

  it('não é chamado quando dá certo', async () => {
    const { refused, registry, ws, componentId } = await setup()
    await registry.handleMessage(ws, { type: 'CALL_ACTION', componentId, action: 'salvar', payload: undefined })
    expect(refused).toEqual([])
  })
})
