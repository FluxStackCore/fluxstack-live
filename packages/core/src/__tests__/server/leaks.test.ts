// O que sobra na memória depois de muitos clientes e muitas actions.
import { afterEach, expect, it, vi } from 'vitest'
import type { ComponentRegistry } from '../../component/ComponentRegistry'
import { LiveComponent } from '../../component/LiveComponent'
import type { ActionSecurityManager } from '../../component/managers/ActionSecurityManager'
import { startServer } from './harness'

class Counter extends LiveComponent<{ n: number }> {
  static componentName = 'Counter'
  static defaultState = { n: 0 }
  static publicActions = ['add'] as const
  static actionRateLimit = { maxCalls: 1000, windowMs: 1000 }
  add() {
    return ++this.state.n
  }
}
class Shared extends Counter {
  static override componentName = 'Shared'
  static singleton = true
}

const idle = () => {}
let finishSlow = idle
class Slow extends LiveComponent<{ n: number }> {
  static componentName = 'Slow'
  static defaultState = { n: 0 }
  static publicActions = ['later'] as const
  async later() {
    await new Promise<void>((resolve) => {
      finishSlow = resolve
    })
    this.state.n++
  }
}

/** Mapas internos: não há como ver o vazamento por fora. */
const metadataOf = (registry: ComponentRegistry) => (registry as unknown as { metadata: Map<string, unknown> }).metadata
const signaturesOf = (registry: ComponentRegistry) =>
  (registry as unknown as { signatureRenewer: { entries: Map<string, unknown> } }).signatureRenewer.entries
const bucketsOf = (component: object | undefined) =>
  (component as { _actionSecurity: ActionSecurityManager })._actionSecurity as unknown as {
    _actionCalls: Map<string, unknown>
  }

afterEach(() => {
  vi.useRealTimers()
})

it('montar e desmontar não deixa metadados nem métricas', async () => {
  const { server, connect } = await startServer({ components: [Counter] })
  const c = await connect()
  for (let i = 0; i < 20; i++) await c.unmount(await c.mount('Counter'))
  expect(metadataOf(server.registry).size).toBe(0)
  expect(server.performanceMonitor.getAllMetrics()).toHaveLength(0)
  await server.shutdown()
})

it.each(['unmount', 'close'] as const)('action que termina depois de %s não deixa nada a assinar', async (leave) => {
  const { server, connect } = await startServer({ components: [Slow] })
  const c = await connect()
  const id = await c.mount('Slow')
  expect(signaturesOf(server.registry).size).toBe(1)
  const component = server.registry.getComponent(id)!
  const running = server.registry.executeAction(id, 'later', {})
  await vi.waitFor(() => expect(finishSlow).not.toBe(idle))
  await (leave === 'unmount' ? c.unmount(id) : c.close())
  finishSlow()
  finishSlow = idle
  await running
  expect(component.state).toEqual({ n: 1 })
  expect(signaturesOf(server.registry).size).toBe(0)
  await server.shutdown()
})

it('singleton esquece o limite de actions de quem já saiu', async () => {
  const { server, connect } = await startServer({ components: [Shared] })
  const owner = await connect()
  const id = await owner.mount('Shared')
  vi.useFakeTimers({ toFake: ['Date'] })
  for (let i = 0; i < 50; i++) {
    const c = await connect()
    await c.mount('Shared')
    await c.call(id, 'add')
    await c.close()
  }
  vi.advanceTimersByTime(1000)
  await owner.call(id, 'add')
  expect(bucketsOf(server.registry.getComponent(id))._actionCalls.size).toBe(1)
  await server.shutdown()
})

it('guarda só os tempos recentes de cada action, e o total continua certo', async () => {
  const { server, connect } = await startServer({ components: [Shared], rateLimitMaxTokens: 10_000 })
  const c = await connect()
  const id = await c.mount('Shared')
  for (let i = 0; i < 300; i++) await c.call(id, 'add')
  // O nome vem do cliente: os recusados não podem criar uma lista cada um.
  for (let i = 0; i < 50; i++) await c.call(id, `inventada${i}`)

  const metrics = server.performanceMonitor.getComponentMetrics(id)!
  expect(metrics.actionTimes.get('add')).toHaveLength(100)
  expect(metrics.actionTimes.size).toBe(2)
  expect(server.performanceMonitor.getStats().components[0]?.actionCount).toBe(350)
  await server.shutdown()
})
