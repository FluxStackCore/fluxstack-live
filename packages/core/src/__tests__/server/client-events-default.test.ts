// Sala com classe: o navegador só emite o que está em `clientEvents`.
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { LiveComponent } from '../../component/LiveComponent'
import { LiveRoom } from '../../rooms/LiveRoom'
import { startServer } from './harness'

class Closed extends LiveRoom {
  static roomName = 'closed'
  static defaultState = {}
}
class Listed extends LiveRoom {
  static roomName = 'listed'
  static defaultState = {}
  static $options = { clientEvents: ['typing'] }
}
class Open extends LiveRoom {
  static roomName = 'open'
  static defaultState = {}
  static $options = { clientEvents: '*' as const }
}
class Page extends LiveComponent<{ n: number }> {
  static componentName = 'Page'
  static defaultState = { n: 0 }
  static publicActions = ['enter'] as const
  async enter() {
    await this.$room(Closed, '1').join()
    await this.$room(Listed, '1').join()
    await this.$room(Open, '1').join()
  }
}

let warn: ReturnType<typeof vi.spyOn>
beforeEach(() => {
  warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
})
afterEach(() => warn.mockRestore())

async function setup() {
  const app = await startServer({ components: [Page as never], rooms: [Closed, Listed, Open] as never })
  const client = await app.connect()
  const id = await client.mount('Page')
  await client.call(id, 'enter')
  const emit = async (roomId: string, event: string) => {
    const before = client.ofType('ERROR').length
    await client.send({ type: 'ROOM_EMIT', componentId: id, roomId, payload: { event, data: 1 } })
    return client.ofType('ERROR')[before]
  }
  return { app, client, id, emit }
}

it('sem `clientEvents`, recusa e diz como liberar', async () => {
  const { app, emit } = await setup()
  const refused = await emit('closed:1', 'message')
  expect(refused).toMatchObject({ code: 'ROOM_DENIED' })
  expect(refused.error).toContain('clientEvents')
  await emit('closed:1', 'message')
  const about = warn.mock.calls.filter((c: unknown[]) => String(c[0]).includes('clientEvents'))
  expect(about, 'avisa uma vez no servidor').toHaveLength(1)
  await app.server.shutdown()
})

it('lista libera só o que está nela; "*" libera tudo', async () => {
  const { app, emit } = await setup()
  expect(await emit('listed:1', 'typing')).toBeUndefined()
  expect(await emit('listed:1', 'message')).toMatchObject({ code: 'ROOM_DENIED' })
  expect(await emit('open:1', 'message')).toBeUndefined()
  await app.server.shutdown()
})

it('sala sem classe continua aberta', async () => {
  const { app, client, id, emit } = await setup()
  await client.send({ type: 'ROOM_JOIN', componentId: id, roomId: 'livre' })
  expect(await emit('livre', 'message')).toBeUndefined()
  await app.server.shutdown()
})

it('nome com `$` é do framework: recusado também com "*" e em sala sem classe', async () => {
  const { app, client, id, emit } = await setup()
  await client.send({ type: 'ROOM_JOIN', componentId: id, roomId: 'livre' })
  const heard: string[] = []
  const emitted = vi.spyOn(app.server.roomManager, 'emitToRoom').mockImplementation((_room, event) => heard.push(event))
  for (const room of ['open:1', 'livre']) {
    for (const event of ['$sub:join', '$state:update']) {
      const refused = await emit(room, event)
      expect(refused).toMatchObject({ code: 'ROOM_DENIED' })
      expect(refused.error).toContain('belong to the framework')
    }
  }
  expect(heard).toEqual([])
  emitted.mockRestore()
  await app.server.shutdown()
})
