// Logout ou troca de usuário com componentes já montados.
import { describe, expect, it, vi } from 'vitest'
import { AuthenticatedContext } from '../../auth/LiveAuthContext'
import type { LiveAuthContext } from '../../auth/types'
import { LiveComponent } from '../../component/LiveComponent'
import type { ActionCaller } from '../../component/managers/ActionSecurityManager'
import { startServer } from './harness'

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms))

class Open extends LiveComponent<{ n: number }> {
  static componentName = 'Open'
  static defaultState = { n: 0 }
  static publicActions = ['who'] as const
  who() {
    return this.$auth.session?.id ?? null
  }
}
class Private extends Open {
  static override componentName = 'Private'
  static override auth = { required: true }
  static upload = true
}
class Admin extends Open {
  static override componentName = 'Admin'
  static override auth = { roles: ['admin'] }
}
class Slow extends Open {
  static override componentName = 'Slow'
  static override auth = {
    authorize: async (auth: LiveAuthContext) => {
      await wait(20)
      return auth.authenticated
    },
  }
}
class Lobby extends LiveComponent<{ n: number }> {
  static componentName = 'Lobby'
  static defaultState = { n: 0 }
  static singleton = true
  static auth = { required: true }
  static publicActions = ['who'] as const
  who(_payload: unknown, caller?: ActionCaller) {
    return caller?.auth.session?.id
  }
}

async function setup() {
  vi.spyOn(console, 'log').mockImplementation(() => {})
  const { server, connect } = await startServer({ components: [Open, Private, Admin, Slow, Lobby] })
  server.useAuth({
    name: 'nomes',
    authenticate: async ({ token }) =>
      token ? new AuthenticatedContext({ id: String(token), roles: token === 'ana' ? ['admin'] : [] }) : null,
  })
  async function client(user?: string) {
    const c = await connect()
    const login = (token?: string) =>
      c.send({ type: 'AUTH', payload: { token }, requestId: `auth${c.received.length}` })
    if (user) await login(user)
    return { ...c, login }
  }
  return { server, client }
}

describe('a conexão muda de identidade', () => {
  it('logout desmonta quem exige login e avisa o cliente', async () => {
    const { server, client } = await setup()
    const c = await client('ana')
    const id = await c.mount('Private')
    await c.login()

    expect(server.registry.getComponent(id)).toBeUndefined()
    expect(c.ofType('ERROR')).toMatchObject([{ componentId: id, code: 'AUTH_DENIED', unmounted: true }])
    expect(await c.call(id, 'who')).toMatchObject({ success: false })
    // O aviso chega antes da resposta do login.
    const types = c.received.map((m) => m.type)
    expect(types.indexOf('ERROR')).toBeLessThan(types.lastIndexOf('AUTH_RESPONSE'))
  })

  it('quem continua autorizado passa a ver o usuário novo', async () => {
    const { server, client } = await setup()
    const c = await client('ana')
    const [open, priv, admin] = [await c.mount('Open'), await c.mount('Private'), await c.mount('Admin')]
    await c.login('bia')

    expect((await c.call(open, 'who')).result).toBe('bia')
    expect((await c.call(priv, 'who')).result).toBe('bia')
    expect(server.registry.getComponent(priv)?.userId).toBe('bia')
    expect(server.registry.getComponent(admin)).toBeUndefined()

    await c.login()
    expect((await c.call(open, 'who')).result).toBeNull()
    expect(server.registry.getComponent(open)?.userId).toBeUndefined()
  })

  it('singleton: sai só a conexão que perdeu o acesso', async () => {
    const { server, client } = await setup()
    const [a, b] = [await client('ana'), await client('bia')]
    const id = await a.mount('Lobby')
    await a.mount('Lobby')
    await b.mount('Lobby')
    await a.login()

    expect(await a.call(id, 'who')).toMatchObject({ success: false })
    expect((await b.call(id, 'who')).result).toBe('bia')
    expect(b.ofType('ERROR')).toEqual([])
    await b.login()
    expect(server.registry.getComponent(id)).toBeUndefined()
  })

  it('enquanto um authorize demorado decide, nenhuma action roda com o acesso antigo', async () => {
    const { client } = await setup()
    const c = await client('ana')
    const id = await c.mount('Slow')
    const who = vi.spyOn(Slow.prototype, 'who')
    const logout = c.login()
    await wait(5)
    const reply = await c.call(id, 'who')
    await logout
    expect(reply).toMatchObject({ success: false })
    expect(who).not.toHaveBeenCalled()
    who.mockRestore()
  })

  it('mount em andamento durante o logout não fica com o usuário antigo', async () => {
    const { server, client } = await setup()
    const c = await client('ana')
    const mounting = c.send({ type: 'COMPONENT_MOUNT', payload: { component: 'Slow', props: {} }, requestId: 'm' })
    await wait(5)
    await c.login()
    await mounting
    expect(c.received.find((m) => m.requestId === 'm')).toMatchObject({ success: false, code: 'AUTH_DENIED' })
    expect(server.registry.getStats().components).toBe(0)
  })

  it('o estado de um usuário continua sendo dele depois da troca', async () => {
    const { server, client } = await setup()
    const c = await client('ana')
    const id = await c.mount('Open')
    await c.login('bia')
    server.registry.resyncConnection(c.ws)
    const { signedState } = c.ofType('STATE_UPDATE').at(-1).payload
    const resume = async () => {
      const requestId = `r${c.received.length}`
      await c.send({
        type: 'COMPONENT_REHYDRATE',
        componentId: id,
        payload: { component: 'Open', signedState },
        requestId,
      })
      return c.received.find((m) => m.requestId === requestId)
    }
    expect(await resume()).toMatchObject({ success: false, code: 'INVALID_STATE' })
    await c.login('ana')
    expect(await resume()).toMatchObject({ success: true })
  })

  it('cancela os uploads em andamento de quem foi desmontado', async () => {
    const { server, client } = await setup()
    const c = await client('ana')
    const file = { uploadId: 'u', filename: 'a.txt', fileType: 'text/plain', fileSize: 5 }
    await c.send({ type: 'FILE_UPLOAD_START', componentId: await c.mount('Private'), ...file })
    expect(server.fileUploadManager.getUploadStatus('u')).not.toBeNull()
    await c.login()
    expect(server.fileUploadManager.getUploadStatus('u')).toBeNull()
  })
})
