// O login muda fora da conexão: sessão encerrada, papel trocado, conta apagada.
import { afterEach, describe, expect, it, vi } from 'vitest'
import { AuthenticatedContext } from '../../auth/LiveAuthContext'
import type { LiveAuthContext, LiveAuthProvider } from '../../auth/types'
import { LiveComponent } from '../../component/LiveComponent'
import { startServer } from './harness'

class Notes extends LiveComponent<{ n: number }> {
  static componentName = 'Notes'
  static defaultState = { n: 0 }
  static auth = { required: true }
  static publicActions = ['roles'] as const
  roles() {
    return this.$auth.session?.roles ?? null
  }
}
class Panel extends Notes {
  static override componentName = 'Panel'
  static override auth = { required: true, roles: ['admin'] }
}

async function setup() {
  vi.spyOn(console, 'log').mockImplementation(() => {})
  const { server, connect } = await startServer({ components: [Notes, Panel] })
  /** Contas: usuário → papéis. Apagar a entrada encerra o login. */
  const accounts = new Map([
    ['ana', ['admin']],
    ['bia', ['user']],
  ])
  const refresh = vi.fn(async (context: LiveAuthContext, _usedAt: number) => find(context.session?.id))
  const find = (id = '') => {
    const roles = accounts.get(id)
    return roles ? new AuthenticatedContext({ id, roles: [...roles] }) : null
  }
  const provider: LiveAuthProvider = { name: 'contas', authenticate: async ({ token }) => find(token), refresh }
  server.useAuth(provider)
  async function client(token: string) {
    const c = await connect()
    await c.send({ type: 'AUTH', payload: { token }, requestId: 'login' })
    return c
  }
  return { server, accounts, refresh, client }
}

afterEach(() => {
  vi.restoreAllMocks()
  vi.useRealTimers()
})

describe('liveServer.refreshAuth()', () => {
  it('login encerrado: desmonta o que exige login, em todas as conexões da pessoa, e avisa', async () => {
    const { server, accounts, client } = await setup()
    const [aba1, aba2, bia] = [await client('ana'), await client('ana'), await client('bia')]
    const ids = [await aba1.mount('Notes'), await aba2.mount('Notes')]
    const other = await bia.mount('Notes')
    accounts.delete('ana')
    await server.refreshAuth((auth) => auth.session?.id === 'ana')

    for (const [i, c] of [aba1, aba2].entries()) {
      expect(await c.call(ids[i]!, 'roles')).toMatchObject({ success: false })
      expect(c.ofType('AUTH_RESPONSE').at(-1)).toMatchObject({ success: false, payload: { authenticated: false } })
    }
    expect((await bia.call(other, 'roles')).result).toEqual(['user'])
  })

  it('papel trocado: vale no $auth já montado, e sai só do que exige o papel perdido', async () => {
    const { server, accounts, client } = await setup()
    const ana = await client('ana')
    const [notes, panel] = [await ana.mount('Notes'), await ana.mount('Panel')]
    accounts.set('ana', ['user'])
    await server.refreshAuth()

    expect((await ana.call(notes, 'roles')).result).toEqual(['user'])
    expect(server.registry.getComponent(panel)).toBeUndefined()
    expect(ana.ofType('AUTH_RESPONSE').at(-1).payload.session.roles).toEqual(['user'])
  })

  it('nada mudou: a conexão nem fica sabendo', async () => {
    const { server, client } = await setup()
    const ana = await client('ana')
    const before = ana.received.length
    await server.refreshAuth()
    expect(ana.received).toHaveLength(before)
  })

  it('provider fora do ar: o login continua, e as outras conexões são conferidas', async () => {
    const { server, accounts, refresh, client } = await setup()
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    const [ana, bia] = [await client('ana'), await client('bia')]
    const [a, b] = [await ana.mount('Notes'), await bia.mount('Notes')]
    accounts.clear()
    refresh.mockRejectedValueOnce(new Error('banco fora'))
    await server.refreshAuth()
    expect((await ana.call(a, 'roles')).result).toEqual(['admin'])
    expect(await bia.call(b, 'roles')).toMatchObject({ success: false })
    expect(error).toHaveBeenCalled()
  })

  it('quem trocou de usuário durante a conferência não é deslogado por ela', async () => {
    const { server, refresh, client } = await setup()
    const c = await client('ana')
    let finish = (_: null) => {}
    refresh.mockReturnValueOnce(new Promise((resolve) => (finish = resolve)))
    const checking = server.refreshAuth()
    await c.send({ type: 'AUTH', payload: { token: 'bia' }, requestId: 'troca' })
    finish(null)
    await checking
    expect(c.ws.data.authContext?.session?.id).toBe('bia')
  })

  it('informa a última vez que a pessoa fez algo, e batimento não conta', async () => {
    vi.useFakeTimers({ now: 1_000_000, toFake: ['Date'] })
    const { server, refresh, client } = await setup()
    const ana = await client('ana')
    const id = await ana.mount('Notes')
    vi.setSystemTime(1_005_000)
    await ana.call(id, 'roles')
    vi.setSystemTime(1_060_000)
    await ana.send({ type: 'PING', every: 30_000 })
    await server.refreshAuth()
    expect(refresh.mock.calls[0]?.[1]).toBe(1_005_000)
  })

  it('provider sem refresh não é afetado', async () => {
    const { server, client } = await setup()
    server.useAuth({
      name: 'demo',
      authenticate: async ({ token }) => new AuthenticatedContext({ id: `demo-${token}` }),
    })
    const c = await client('x')
    await server.refreshAuth()
    expect(c.ws.data.authContext?.session?.id).toBe('demo-x')
  })
})
