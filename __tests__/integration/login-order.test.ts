// O último login ou logout pedido vale, nesta conexão e na próxima; sem conexão, ninguém está logado.
import { afterEach, beforeEach, expect, it } from 'vitest'
import type { LiveServer } from '../../packages/core/src/server/LiveServer'
import { LiveConnection, type LiveAuthSource } from '../../packages/client/src/connection'
import { MemoryLink, settle, slowAuth, startMemoryServer, until } from '../memory-server'

let server: LiveServer
let connection: LiveConnection
beforeEach(async () => {
  server = await startMemoryServer()
})
afterEach(async () => {
  connection.destroy()
  await server.shutdown()
})
async function connect(auth?: LiveAuthSource) {
  connection = new LiveConnection({ transport: () => new MemoryLink(), reconnectInterval: 5, auth })
  await until(() => !!connection.state.connectionId)
}
async function reconnect() {
  const { connectionId } = connection.state
  connection.reconnect()
  await until(() => !!connection.state.connectionId && connection.state.connectionId !== connectionId)
  await settle()
}

it.each(['authenticate', 'setAuth'] as const)(
  'logout por %s durante o login: a próxima conexão é anônima',
  async (how) => {
    server.useAuth(slowAuth())
    await connect()
    const login = connection.authenticate({ token: 'ana' })
    await Promise.all([login, how === 'setAuth' ? connection.setAuth(undefined) : connection.authenticate({})])
    expect(connection.state.auth).toEqual({ authenticated: false, session: null })
    await reconnect()
    expect(connection.state.auth).toEqual({ authenticated: false, session: null })
  },
)

it('a sessão acabou enquanto a conexão era refeita: o usuário antigo some de `auth`', async () => {
  server.useAuth(slowAuth())
  let logged = true
  await connect(async () => (logged ? { token: 'ana' } : {}))
  await until(() => connection.state.auth.authenticated)
  logged = false
  await reconnect()
  expect(connection.state.auth).toEqual({ authenticated: false, session: null })
})
