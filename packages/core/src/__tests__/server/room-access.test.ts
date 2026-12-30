// O que o cliente pode fazer nas salas só mandando mensagens.
import { describe, it, expect, afterEach } from 'vitest'
import { LiveComponent } from '../../component/LiveComponent'
import { LiveRoom, type LiveRoomOptions } from '../../rooms/LiveRoom'
import type { LiveAuthProvider } from '../../auth/types'
import { startServer } from './harness'

class Panel extends LiveComponent<{ n: number }> {
  static componentName = 'Panel'
  static defaultState = { n: 0 }
  static publicActions = ['enter', 'enterGame', 'say', 'listen', 'shout'] as const
  async enter(id: string) {
    await this.$room(id).join()
  }
  async enterGame(id: string) {
    await this.$room(Game, id).join()
  }
  say(text: string) {
    this.broadcast('msg', text)
  }
  listen() {
    this.onRoomEvent('shout', () => this.state.n++)
  }
  shout() {
    this.emitRoomEvent('shout', 1)
  }
}
class Game extends LiveRoom<{}, {}, { score: number; typing: string }> {
  static roomName = 'game'
  static override $options: LiveRoomOptions = { clientEvents: ['typing'] }
}
class Chat extends LiveRoom<{}, {}, { msg: string }> {
  static roomName = 'chat'
}

let gate: Promise<void> | undefined
const onlyPublicRooms: LiveAuthProvider = {
  name: 'salas',
  authenticate: async () => null,
  async authorizeRoom(_ctx, roomId) {
    await gate
    return roomId.startsWith('publica')
  },
}

let app: Awaited<ReturnType<typeof startServer>>
afterEach(async () => {
  gate = undefined
  await app.server.shutdown()
})
const mount = (client: Awaited<ReturnType<typeof app.connect>>, room: string) =>
  client.send({ type: 'COMPONENT_MOUNT', payload: { component: 'Panel', props: {}, room }, requestId: 'mount' })

describe('sala pedida no mount', () => {
  it('passa pela mesma autorização de ROOM_JOIN', async () => {
    app = await startServer({ components: [Panel] })
    app.server.useAuth(onlyPublicRooms)
    const client = await app.connect()

    await mount(client, 'secreta')
    const reply = client.received.find((m) => m.requestId === 'mount')
    expect(reply).toMatchObject({ type: 'ERROR', code: 'AUTH_DENIED' })
    expect(app.server.roomManager.getMemberCount('secreta')).toBe(0)

    await mount(client, 'publica')
    expect(app.server.roomManager.getMemberCount('publica')).toBe(1)
  })
})

describe('sala com classe pedida no mount', () => {
  const said = (client: Awaited<ReturnType<typeof app.connect>>) =>
    client.ofType('BROADCAST').map((m) => m.payload.data)

  it.each(['mount', 'reidratação'])('%s: só o nome da sala não dá acesso ao que se fala nela', async (how) => {
    app = await startServer({ components: [Panel], rooms: [Game] })
    const [ana, bia, intruder] = [await app.connect(), await app.connect(), await app.connect()]
    const ids: string[] = []
    for (const client of [ana, bia, intruder]) {
      await mount(client, 'game:vip')
      let { componentId, signedState } = client.received.find((m) => m.requestId === 'mount').result
      if (how === 'reidratação') {
        await client.unmount(componentId)
        const payload = { component: 'Panel', signedState, room: 'game:vip' }
        await client.send({ type: 'COMPONENT_REHYDRATE', componentId, payload, requestId: 'r' })
        componentId = client.received.find((m) => m.requestId === 'r').result.newComponentId
      }
      ids.push(componentId)
      await client.call(componentId, 'listen')
    }
    await ana.call(ids[0]!, 'enterGame', 'vip')
    await bia.call(ids[1]!, 'enterGame', 'vip')

    await ana.call(ids[0]!, 'say', 'segredo')
    await intruder.call(ids[2]!, 'say', 'invasão')
    await ana.call(ids[0]!, 'shout')
    await intruder.call(ids[2]!, 'shout')
    await Promise.resolve()

    expect(said(bia)).toEqual(['segredo'])
    expect(said(intruder)).toEqual([])
    const heard = ids.map((id) => (app.server.registry.getComponent(id)!.state as { n: number }).n)
    expect(heard).toEqual([0, 1, 0])
  })
})

describe('ROOM_JOIN', () => {
  it('componente desmontado enquanto a autorização roda não vira membro', async () => {
    app = await startServer({ components: [Panel] })
    app.server.useAuth(onlyPublicRooms)
    const client = await app.connect()
    const id = await client.mount('Panel')

    let open = () => {}
    gate = new Promise((r) => (open = r))
    const joining = client.send({ type: 'ROOM_JOIN', componentId: id, roomId: 'publica', requestId: 'j' })
    await client.unmount(id)
    open()
    await joining

    expect(app.server.roomManager.getMemberCount('publica')).toBe(0)
    expect(client.received.find((m) => m.requestId === 'j')).toMatchObject({ code: 'COMPONENT_NOT_FOUND' })
  })
})

describe('ROOM_EMIT em sala com classe', () => {
  async function twoMembers(room: string) {
    app = await startServer({ components: [Panel], rooms: [Game, Chat] })
    const heard: string[] = []
    for (const event of ['score', 'typing', 'msg']) {
      app.server.roomEvents.on('room', room, event, 'teste', () => heard.push(event))
    }
    const client = await app.connect()
    const id = await client.mount('Panel')
    await client.call(id, 'enter', room)
    const emit = (event: string) =>
      client.send({ type: 'ROOM_EMIT', componentId: id, roomId: room, payload: { event, data: 1 }, requestId: event })
    return { heard, client, emit }
  }

  it('com clientEvents, só passam os eventos da lista', async () => {
    const { heard, client, emit } = await twoMembers('game:1')
    await emit('score')
    await emit('typing')
    expect(heard).toEqual(['typing'])
    expect(client.received.find((m) => m.requestId === 'score')).toMatchObject({ code: 'ROOM_DENIED' })
  })

  it('sem clientEvents, nenhum evento do navegador passa', async () => {
    const { heard, emit } = await twoMembers('chat:1')
    await emit('msg')
    expect(heard).toEqual([])
  })
})
