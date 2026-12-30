// Sala usada com `$room(Classe, id)` sem estar em `LiveServer({ rooms })`: as regras da classe valem do mesmo jeito.
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { LiveComponent } from '../../component/LiveComponent'
import { LiveRoom } from '../../rooms/LiveRoom'
import { RoomRegistry } from '../../rooms/RoomRegistry'
import { startServer } from './harness'

class Vip extends LiveRoom<{}, {}, { msg: string }> {
  static roomName = 'vip'
  override onJoin({ payload }: { payload?: unknown }) {
    return payload === 'senha' ? undefined : false
  }
}
class Panel extends LiveComponent<{ heard: string[] }> {
  static componentName = 'Panel'
  static defaultState = { heard: [] as string[] }
  static publicActions = ['enter', 'say', 'shout', 'rooms', 'speakInMountRoom'] as const
  protected left: string[] = []
  protected override onRoomLeave(roomId: string) {
    this.left.push(roomId)
  }
  enter(password: string) {
    const room = this.$room(Vip, '1')
    room.on('msg', (text) => (this.state.heard = [...this.state.heard, text]))
    return room.join(password)
  }
  say(text: string) {
    this.$room(Vip, '1').emit('msg', text)
  }
  shout(text: string) {
    this.broadcast('shout', text)
  }
  rooms() {
    return { rooms: this.$rooms, left: this.left }
  }
  speakInMountRoom() {
    this.$room.emit('msg', 'invasão')
  }
}

let app: Awaited<ReturnType<typeof startServer>>
beforeEach(async () => {
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  app = await startServer({ components: [Panel] })
})
afterEach(async () => {
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
  await app.server.shutdown()
})
const join = (client: Awaited<ReturnType<typeof app.connect>>, componentId: string, roomId = 'vip:1') =>
  client.send({
    type: 'ROOM_JOIN',
    componentId,
    roomId,
    payload: { initialState: { dono: 'intruso' } },
    requestId: 'j',
  })

it('onJoin que recusa não deixa entrar nem ouvir', async () => {
  const [ana, intruder] = [await app.connect(), await app.connect()]
  const ids = [await ana.mount('Panel'), await intruder.mount('Panel')] as const
  expect((await ana.call(ids[0], 'enter', 'senha')).result).toEqual({})
  expect((await intruder.call(ids[1], 'enter', 'errada')).result).toMatchObject({ rejected: true })
  await ana.call(ids[0], 'say', 'segredo')
  await Promise.resolve()

  expect(app.server.roomManager.getMemberCount('vip:1')).toBe(1)
  expect(intruder.ofType('ROOM_EVENT')).toEqual([])
  await join(intruder, ids[1])
  expect(intruder.received.find((m) => m.requestId === 'j')).toMatchObject({ code: 'ROOM_DENIED' })
  expect(console.warn).toHaveBeenCalledWith(expect.stringContaining('LiveServer({ rooms: [Vip] })'))
})

it.each(['ROOM_JOIN', 'room do mount'])(
  'quem entrou antes de a classe existir (%s) sai, e a sala começa do zero',
  async (how) => {
    const [ana, intruder] = [await app.connect(), await app.connect()]
    const byMount = how !== 'ROOM_JOIN'
    await intruder.send({
      type: 'COMPONENT_MOUNT',
      payload: { component: 'Panel', props: {}, room: byMount ? 'vip:1' : undefined },
      requestId: 'm',
    })
    const id: string = intruder.received.find((m) => m.requestId === 'm').result.componentId
    if (!byMount) await join(intruder, id)
    expect(app.server.roomManager.getMemberCount('vip:1')).toBe(1)

    const anaId = await ana.mount('Panel')
    await ana.call(anaId, 'enter', 'senha')
    await ana.call(anaId, 'say', 'segredo')
    await Promise.resolve()

    expect(app.server.roomManager.getRoomState('vip:1')).toEqual({})
    expect(app.server.roomManager.getMemberCount('vip:1')).toBe(1)
    expect(intruder.ofType('ROOM_LEFT')).toMatchObject([{ componentId: id, roomId: 'vip:1' }])
    expect(intruder.ofType('ROOM_EVENT')).toEqual([])
    expect((await intruder.call(id, 'rooms')).result).toEqual({ rooms: [], left: ['vip:1'] })
    if (byMount) {
      expect(await intruder.call(id, 'speakInMountRoom')).toMatchObject({ success: false })
      await intruder.call(id, 'shout', 'invasão')
      await Promise.resolve()
      expect(ana.ofType('BROADCAST')).toEqual([])
    }
  },
)

it('sala comum com outro nome continua aberta', async () => {
  const client = await app.connect()
  const id = await client.mount('Panel')
  await join(client, id, 'publica:1')
  await client.call(id, 'enter', 'senha')
  expect(app.server.roomManager.getComponentRooms(id).sort()).toEqual(['publica:1', 'vip:1'])
})

it('useRoom() depois do start também fecha a sala comum que já existia', async () => {
  const client = await app.connect()
  const id = await client.mount('Panel')
  await join(client, id)
  app.server.useRoom(Vip)
  expect(app.server.roomManager.getComponentRooms(id)).toEqual([])
})

/** Outra avaliação do mesmo arquivo; `edit` muda o código. */
const reload = (edit = '') =>
  new Function(
    'LiveRoom',
    `return class Vip extends LiveRoom { static roomName = 'vip'; onJoin() { return false } ${edit} }`,
  )(LiveRoom) as typeof Vip

it('mesma classe carregada de novo: aceita sem mudança; editada, só em desenvolvimento', () => {
  const registry = new RoomRegistry()
  const [first, again, edited] = [reload(), reload(), reload('novo() {}')]
  expect(registry.adopt(first)).toBe(true)
  expect(registry.adopt(again)).toBe(false)
  expect(registry.get('vip')).toBe(first)

  vi.stubEnv('NODE_ENV', 'production')
  expect(() => registry.adopt(edited)).toThrow(/roomName 'vip'/)
  vi.stubEnv('NODE_ENV', 'development')
  expect(registry.adopt(edited)).toBe(false)
  expect(registry.get('vip')).toBe(edited)
})

it('outra classe com o mesmo roomName é erro em qualquer ambiente', () => {
  class Impostor extends LiveRoom<{}> {
    static roomName = 'vip'
  }
  const registry = new RoomRegistry()
  registry.register(Vip)
  expect(() => registry.adopt(Impostor)).toThrow(/Vip and Impostor .*roomName 'vip'/)
})

it('roomName com dois-pontos também acha a classe', () => {
  class Nested extends LiveRoom<{}> {
    static roomName = 'jogo:mesa'
  }
  const registry = new RoomRegistry()
  registry.register(Nested)
  expect(registry.resolveFromId('jogo:mesa:1')).toBe(Nested)
  expect(registry.resolveFromId('jogo:outra')).toBeUndefined()
})
