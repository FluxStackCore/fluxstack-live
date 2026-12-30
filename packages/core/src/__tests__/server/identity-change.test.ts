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
  static publicActions = ['who', 'enter', 'say', 'speak', 'leave'] as const
  async enter(id: string) {
    await this.$room(id).join()
  }
  say(text: string) {
    this.broadcast('msg', text)
  }
  speak(text: string) {
    return this.$room.emit('msg', text)
  }
  async leave() {
    await this.$room.leave()
  }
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

describe('salas de uma conexão que muda de usuário', () => {
  /** Só a Ana e a Bia entram na diretoria. */
  async function board(authorizing: () => Promise<unknown> = async () => {}) {
    vi.spyOn(console, 'log').mockImplementation(() => {})
    const { server, connect } = await startServer({ components: [Open] })
    server.useAuth({
      name: 'nomes',
      authenticate: async ({ token }) => (token ? new AuthenticatedContext({ id: String(token) }) : null),
      authorizeRoom: async (auth, room) => {
        await authorizing()
        return room !== 'diretoria' || ['ana', 'bia'].includes(auth.session?.id ?? '')
      },
    })
    async function client(user: string, room?: string) {
      const c = await connect()
      const login = (token?: string) => c.send({ type: 'AUTH', payload: { token } })
      await login(user)
      await c.send({ type: 'COMPONENT_MOUNT', payload: { component: 'Open', props: {}, room }, requestId: 'm' })
      const id: string = c.received.find((m) => m.requestId === 'm').result.componentId
      const join = (roomId: string) => c.send({ type: 'ROOM_JOIN', componentId: id, roomId, payload: {} })
      return { ...c, login, id, join }
    }
    return { server, client }
  }
  const rooms = (server: Awaited<ReturnType<typeof board>>['server'], id: string) =>
    server.roomManager.getComponentRooms(id)

  it('logout tira das salas que o novo usuário não pode pedir, e avisa o cliente', async () => {
    const { server, client } = await board()
    const ana = await client('ana')
    const bia = await client('bia')
    for (const c of [ana, bia]) await c.join('diretoria')
    await ana.join('publica')
    await ana.call(ana.id, 'enter', 'escolhida-pelo-servidor')

    await ana.login()
    expect(rooms(server, ana.id)).toEqual(['publica', 'escolhida-pelo-servidor'])
    expect(ana.ofType('ROOM_LEFT')).toMatchObject([{ componentId: ana.id, roomId: 'diretoria' }])

    const before = ana.received.length
    server.roomManager.emitToRoom('diretoria', 'msg', 'segredo')
    await wait(0)
    expect(ana.received.slice(before)).toEqual([])
    expect(bia.ofType('ROOM_EVENT')).toHaveLength(1)

    await ana.login('ana')
    await ana.join('diretoria')
    expect(rooms(server, ana.id)).toContain('diretoria')
  })

  it('vale para a sala do mount e para o broadcast()', async () => {
    const { server, client } = await board()
    const ana = await client('ana', 'diretoria')
    const bia = await client('bia', 'diretoria')
    await ana.login('caio')
    expect(rooms(server, ana.id)).toEqual([])

    await bia.call(bia.id, 'say', 'segredo')
    await ana.call(ana.id, 'say', 'invasão')
    await wait(0)
    expect(ana.ofType('BROADCAST')).toEqual([])
    expect(bia.ofType('BROADCAST').map((m) => m.payload.data)).toEqual(['segredo'])
  })

  it('logout durante a entrada também tira da sala', async () => {
    let slow = false
    const { server, client } = await board(async () => {
      if (slow) await wait(20)
    })
    const ana = await client('ana')
    slow = true
    const joining = ana.join('diretoria')
    slow = false
    await ana.login()
    await joining
    expect(rooms(server, ana.id)).toEqual([])
  })

  it.each(['$room usado antes do logout', '$room usado só depois'])(
    'sala do mount: ninguém fala nela enquanto não puder, e volta com o login (%s)',
    async (when) => {
      const { server, client } = await board()
      const ana = await client('ana', 'diretoria')
      const bia = await client('bia', 'diretoria')
      const heard = () => bia.ofType('ROOM_EVENT').map((m) => m.data)
      if (when.includes('antes')) await ana.call(ana.id, 'speak', 'um')
      const before = heard()

      for (const user of [undefined, 'caio']) {
        await ana.login(user)
        expect(await ana.call(ana.id, 'speak', 'invasão')).toMatchObject({
          success: false,
          error: "The current user has no access to room 'diretoria'",
        })
      }
      server.roomManager.emitToRoom('diretoria', 'msg', 'segredo', bia.id)
      await wait(0)
      expect(heard()).toEqual(before)
      expect(ana.ofType('ROOM_EVENT')).toEqual([])

      await ana.login('ana')
      expect(rooms(server, ana.id)).toEqual(['diretoria'])
      expect(ana.ofType('ROOM_JOINED')).toMatchObject([{ componentId: ana.id, roomId: 'diretoria' }])
      expect(await ana.call(ana.id, 'speak', 'voltei')).toMatchObject({ success: true })
      await bia.call(bia.id, 'say', 'oi')
      await wait(0)
      expect(heard()).toEqual([...before, 'voltei'])
      expect(ana.ofType('BROADCAST').map((m) => m.payload.data)).toEqual(['oi'])
    },
  )

  it('não volta à sala do mount de onde já tinha saído', async () => {
    const { server, client } = await board()
    const ana = await client('ana', 'diretoria')
    await ana.call(ana.id, 'leave')
    await ana.login()
    await ana.login('ana')
    expect(rooms(server, ana.id)).toEqual([])
  })

  it.each([0, 5, 15])('logins seguidos, com %i ms entre eles: só fica na sala quem pode', async (gap) => {
    const { server, client } = await board(() => wait(10))
    const ana = await client('ana', 'diretoria')
    for (const last of ['ana', undefined]) {
      const first = ana.login(last ? undefined : 'ana')
      await wait(gap)
      await Promise.all([first, ana.login(last)])
      const { result: user } = await ana.call(ana.id, 'who')
      if (gap > 0) expect(user).toBe(last ?? null)
      expect(rooms(server, ana.id)).toEqual(user === 'ana' ? ['diretoria'] : [])
      expect((await ana.call(ana.id, 'speak', 'oi')).success).toBe(user === 'ana')
    }
  })

  it('sala escolhida por uma action fica, mesmo que outro componente da página a tenha pedido', async () => {
    const { server, client } = await board()
    const ana = await client('ana')
    await ana.call(ana.id, 'enter', 'diretoria')
    const other = await ana.mount('Open')
    await ana.send({ type: 'ROOM_JOIN', componentId: other, roomId: 'diretoria', payload: {} })
    await ana.login()
    expect([rooms(server, ana.id), rooms(server, other)]).toEqual([['diretoria'], []])
  })
})
