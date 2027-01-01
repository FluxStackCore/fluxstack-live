import { describe, expect, it } from 'vitest'
import { LiveServer, type LiveServerOptions } from '../../server/LiveServer'
import { LiveComponent } from '../../component/LiveComponent'
import { createMockWS } from '../helpers'
import { startServer } from './harness'

class Conta extends LiveComponent<{ total: number }> {
  static override componentName = 'Conta'
  static override defaultState = { total: 0 }
  static override publicActions = ['soma', 'falha'] as const

  async soma({ por }: { por: number }) {
    this.state.total += por
    return this.state.total
  }
  async falha() {
    throw new Error('banco caiu')
  }
}

async function mounted(wrapAction: LiveServerOptions['wrapAction']) {
  const transport = { registerWebSocket: async () => {}, registerHttpRoutes: async () => {} }
  const { registry } = new LiveServer({ transport, components: [Conta], wrapAction })
  const { componentId } = await registry.mountComponent(createMockWS(), 'Conta')
  return (action: string, payload?: unknown) => registry.executeAction(componentId, action, payload)
}

describe('wrapAction', () => {
  it('envolve cada action, com os nomes, e devolve o resultado dela', async () => {
    const seen: string[] = []
    const call = await mounted(async ({ component, action }, run) => {
      seen.push(`antes ${component}.${action}`)
      const result = await run()
      seen.push(`depois ${result}`)
      return result
    })
    expect(await call('soma', { por: 2 })).toBe(2)
    expect(seen).toEqual(['antes Conta.soma', 'depois 2'])
  })

  it('vê o erro da action, que continua chegando a quem chamou', async () => {
    let seen: unknown
    const call = await mounted((_, run) =>
      run().catch((error) => {
        seen = error
        throw error
      }),
    )
    await expect(call('falha')).rejects.toThrow('banco caiu')
    expect((seen as Error).message).toBe('banco caiu')
  })

  it('nome que não está em publicActions não é repassado: quem o escolhe é o navegador', async () => {
    const seen: string[] = []
    const call = await mounted(({ action }, run) => {
      seen.push(action)
      return run()
    })
    await expect(call('inventada-123')).rejects.toThrow()
    expect(seen).toEqual(['(rejected)'])
  })
})

class Ficha extends LiveComponent<{ nome: string; papel: string }> {
  static override componentName = 'Ficha'
  static override defaultState = { nome: '', papel: 'user' }
  static override publicActions = ['salvar'] as const
  static override updatableFields = ['nome'] as const
  salvar() {}
}
/** `setValue` próprio é uma action como as outras: sem `publicActions`, não existe para o navegador. */
class FichaPropria extends Ficha {
  static override componentName = 'FichaPropria'
  override setValue<K extends 'nome' | 'papel'>(payload: { key: K; value: { nome: string; papel: string }[K] }) {
    return super.setValue(payload)
  }
}

describe('nomes das métricas e de wrapAction', () => {
  async function namesOf(component: typeof Ficha, calls: [action: string, payload?: unknown][]) {
    const wrapped: string[] = []
    const { server, connect } = await startServer({
      components: [component],
      wrapAction: ({ action }, run) => {
        wrapped.push(action)
        return run()
      },
    })
    const client = await connect()
    const id = await client.mount(component.componentName)
    for (const [action, payload] of calls) await client.call(id, action, payload)
    const times = server.performanceMonitor.getComponentMetrics(id)!.actionTimes
    const measured = Object.fromEntries([...times].map(([name, samples]) => [name, samples.length]))
    await server.shutdown()
    return { wrapped, measured }
  }

  it('$field num campo liberado é `setValue`; campo recusado e nome inventado são `(rejected)`', async () => {
    const { wrapped, measured } = await namesOf(Ficha, [
      ['salvar'],
      ['setValue', { key: 'nome', value: 'Ana' }],
      ['setValue', { key: 'papel', value: 'admin' }],
      ['setValue', { key: 'inventado-1', value: 1 }],
      ['inventada-2'],
    ])
    expect(wrapped).toEqual(['salvar', 'setValue', '(rejected)', '(rejected)', '(rejected)'])
    expect(measured).toEqual({ salvar: 1, setValue: 1, '(rejected)': 3 })
  })

  it('`setValue` próprio fora de publicActions é `(rejected)`', async () => {
    const { wrapped, measured } = await namesOf(FichaPropria, [['setValue', { key: 'nome', value: 'Ana' }]])
    expect(wrapped).toEqual(['(rejected)'])
    expect(measured).toEqual({ '(rejected)': 1 })
  })
})
