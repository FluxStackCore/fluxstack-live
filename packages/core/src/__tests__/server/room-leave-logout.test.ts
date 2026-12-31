// Dois componentes da mesma página na mesma sala: um sair não livra o outro da conferência do logout.
import { afterEach, expect, it } from 'vitest'
import { LiveComponent } from '../../component/LiveComponent'
import { AuthenticatedContext } from '../../auth/LiveAuthContext'
import { startServer } from './harness'

class Panel extends LiveComponent<{ n: number }> {
  static componentName = 'Panel'
  static defaultState = { n: 0 }
}

let app: Awaited<ReturnType<typeof startServer>>
afterEach(() => app.server.shutdown())

it('quem ficou na sala sai dela no logout', async () => {
  app = await startServer({ components: [Panel] })
  app.server.useAuth({
    name: 'contas',
    authenticate: async ({ token }) => (token ? new AuthenticatedContext({ id: token }) : null),
    authorizeRoom: async (auth) => auth.authenticated,
  })
  const client = await app.connect()
  await client.send({ type: 'AUTH', payload: { token: 'ana' } })
  const [first, second] = [await client.mount('Panel'), await client.mount('Panel')]
  for (const componentId of [first, second]) await client.send({ type: 'ROOM_JOIN', componentId, roomId: 'cofre' })
  await client.send({ type: 'ROOM_LEAVE', componentId: first, roomId: 'cofre' })
  expect(app.server.roomManager.isInRoom(second, 'cofre')).toBe(true)

  await client.send({ type: 'AUTH', payload: {} })
  await new Promise((resolve) => setTimeout(resolve, 5))
  expect(app.server.roomManager.isInRoom(second, 'cofre')).toBe(false)
  // Sem ninguém dela na sala, a conexão recupera a vaga.
  expect([...client.ws.data.rooms!]).toEqual([])
})
