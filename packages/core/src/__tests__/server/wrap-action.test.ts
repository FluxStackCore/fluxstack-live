import { describe, expect, it } from 'vitest'
import { LiveServer, type LiveServerOptions } from '../../server/LiveServer'
import { LiveComponent } from '../../component/LiveComponent'
import { createMockWS } from '../helpers'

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
