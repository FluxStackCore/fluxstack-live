// Permissões, limite de actions e validade do estado guardado.
import { afterEach, describe, expect, it, vi } from 'vitest'
import { AuthenticatedContext } from '../../auth/LiveAuthContext'
import { LiveAuthManager } from '../../auth/LiveAuthManager'
import { LiveComponent } from '../../component/LiveComponent'
import { setLiveComponentContext } from '../../component/context'
import { LiveRoomManager } from '../../rooms/LiveRoomManager'
import { RoomEventBus } from '../../rooms/RoomEventBus'
import { StateSignatureManager } from '../../security/StateSignature'
import { createMockWS } from '../helpers'

const roomEvents = new RoomEventBus()
setLiveComponentContext({ roomEvents, roomManager: new LiveRoomManager(roomEvents) })

afterEach(() => void vi.useRealTimers())

describe('permissões exigidas', () => {
  const manager = new LiveAuthManager()
  const reader = new AuthenticatedContext({ id: 'ana', permissions: ['ler'] })
  const both = new AuthenticatedContext({ id: 'bia', permissions: ['ler', 'apagar'] })
  const permissions = ['ler', 'apagar']

  it('uma action pede todas, não uma qualquer', async () => {
    expect((await manager.authorizeAction(reader, 'Notas', 'apagar', { permissions })).allowed).toBe(false)
    expect((await manager.authorizeAction(both, 'Notas', 'apagar', { permissions })).allowed).toBe(true)
  })

  it('um componente também', async () => {
    expect((await manager.authorizeComponent(reader, { permissions })).allowed).toBe(false)
    expect((await manager.authorizeComponent(both, { permissions })).allowed).toBe(true)
  })
})

describe('actionRateLimit num componente compartilhado', () => {
  class Shared extends LiveComponent<{ n: number }> {
    static override componentName = 'Shared'
    static override publicActions = ['ping'] as const
    static override actionRateLimit = { maxCalls: 2, windowMs: 60_000 }
    static defaultState = { n: 0 }
    ping() {
      return 'pong'
    }
  }

  it('quem gasta o próprio limite não tira a vez dos outros', async () => {
    const shared = new Shared({}, createMockWS())
    const auth = new AuthenticatedContext({ id: 'x' })
    const call = (connectionId: string) => shared.executeAction('ping', {}, { connectionId, auth })
    await call('abusada')
    await call('abusada')
    await expect(call('abusada')).rejects.toThrow('rate limit exceeded')
    await expect(call('outra')).resolves.toBe('pong')
  })
})

describe('estado guardado no navegador', () => {
  it('deixa de valer depois de maxStateAge', () => {
    vi.useFakeTimers()
    const manager = new StateSignatureManager({ secret: 'segredo-de-teste', maxStateAge: 60_000 })
    const signed = manager.signState('c1', { count: 1 }, 1)
    vi.advanceTimersByTime(60_000)
    expect(manager.validateState(signed).valid).toBe(true)
    vi.advanceTimersByTime(1)
    expect(manager.validateState(signed)).toEqual({ valid: false, error: 'State expired' })
    manager.shutdown()
  })
})
