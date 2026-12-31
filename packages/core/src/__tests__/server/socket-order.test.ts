// No WebSocket as mensagens não têm fila, mas login, troca de conexão e salas valem na ordem em que foram pedidos.
import { afterEach, describe, expect, it } from 'vitest'
import { LiveComponent } from '../../component/LiveComponent'
import { LiveRoom } from '../../rooms/LiveRoom'
import { AuthenticatedContext } from '../../auth/LiveAuthContext'
import { startServer } from './harness'

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

class Seat extends LiveRoom {
  static override roomName = 'seat'
  static override $options = { maxMembers: 1 }
  override async onLeave() {
    await wait(20)
  }
}
class Panel extends LiveComponent<{ who: string; seat: string }> {
  static componentName = 'Panel'
  static defaultState = { who: '', seat: '' }
  static publicActions = ['slow', 'quick', 'sit'] as const
  protected override onMount() {
    this.state.who = this.$auth.session?.id ?? 'ninguém'
  }
  async slow() {
    await wait(40)
    return 'fim'
  }
  quick() {
    return 'já'
  }
  async sit(id: string) {
    return (await this.$room(Seat, id).join()).rejected ?? false
  }
}

let app: Awaited<ReturnType<typeof startServer>>
afterEach(() => app.server.shutdown())

async function start() {
  app = await startServer({ components: [Panel], rooms: [Seat] })
  app.server.useAuth({
    name: 'contas',
    // O login demora mais que o logout.
    async authenticate({ token }) {
      await wait(20)
      return token ? new AuthenticatedContext({ id: token }) : null
    },
    async authorizeRoom() {
      await wait(20)
      return true
    },
  })
  return app.connect()
}

describe('WebSocket', () => {
  it('um logout pedido durante o login vale por último', async () => {
    const client = await start()
    void client.send({ type: 'AUTH', payload: { token: 'ana' } })
    void client.send({ type: 'AUTH', payload: {} })
    await wait(60)
    expect(client.ws.data.authContext?.authenticated).toBe(false)
    // O login, que terminou depois, responde com quem está na conexão.
    expect(client.ofType('AUTH_RESPONSE').map((m) => m.success)).toEqual([false, false])
  })

  it('uma action lenta não atrasa as outras nem o login', async () => {
    const client = await start()
    const id = await client.mount('Panel')
    const call = { type: 'CALL_ACTION', componentId: id, payload: {}, expectResponse: true }
    void client.send({ ...call, action: 'slow', requestId: 'lenta' })
    void client.send({ ...call, action: 'quick', requestId: 'rapida' })
    void client.send({ type: 'AUTH', payload: { token: 'ana' }, requestId: 'login' })
    await wait(100)
    const order = client.received.map((m) => m.requestId).filter((r) => ['lenta', 'rapida', 'login'].includes(r))
    expect(order).toEqual(['rapida', 'login', 'lenta'])
  })

  it('entrar e sair em seguida termina fora da sala', async () => {
    const client = await start()
    const componentId = await client.mount('Panel')
    void client.send({ type: 'ROOM_JOIN', componentId, roomId: 'sala' })
    void client.send({ type: 'ROOM_LEAVE', componentId, roomId: 'sala' })
    await wait(60)
    expect(app.server.roomManager.isInRoom(componentId, 'sala')).toBe(false)
  })

  it('quem volta de uma queda encontra o próprio lugar livre', async () => {
    const before = await start()
    for (const seat of ['a', 'b']) await before.call(await before.mount('Panel'), 'sit', seat)
    const { resumeToken } = before.ofType('CONNECTION_ESTABLISHED')[0]
    const after = await app.connect()
    void after.send({ type: 'CONNECTION_REPLACE', token: resumeToken })
    void after.send({ type: 'COMPONENT_MOUNT', payload: { component: 'Panel', props: {} }, requestId: 'volta' })
    const mounted = () => after.received.find((m) => m.requestId === 'volta')
    while (!mounted()) await wait(1)
    const { componentId } = mounted().result
    expect((await after.call(componentId, 'sit', 'b')).result).toBe(false)
  })
})
