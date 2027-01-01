// Quem escreve numa sala com `requestId` recebe a confirmação, com o que mudou de fato (#66).
import { afterEach, expect, it } from 'vitest'
import { LiveComponent } from '../../component/LiveComponent'
import { LiveRoom } from '../../rooms/LiveRoom'
import { startServer } from './harness'

class Editor extends LiveComponent<{ n: number }> {
  static componentName = 'Editor'
  static defaultState = { n: 0 }
  static updatableFields = [] as const
}
class Typed extends LiveRoom<{ title: string }> {
  static override roomName = 'typed'
  static override defaultState = { title: '' }
}

let app: Awaited<ReturnType<typeof startServer>>
afterEach(() => app.server.shutdown())

async function start(options: Partial<Parameters<typeof startServer>[0]> = {}) {
  app = await startServer({ components: [Editor], rooms: [Typed], ...options })
  const client = await app.connect()
  const componentId = await client.mount('Editor')
  await client.send({ type: 'ROOM_JOIN', componentId, roomId: 'plain:1', requestId: 'join' })
  const write = (state: unknown, requestId?: string, roomId = 'plain:1') =>
    client.send({ type: 'ROOM_STATE_SET', componentId, roomId, payload: { state }, timestamp: 1, requestId })
  return { client, componentId, write }
}

it('responde com o que mudou, também quando nada mudou, e avisa no início que responde', async () => {
  const { client, componentId, write } = await start()
  expect(client.ofType('CONNECTION_ESTABLISHED')[0].confirmsRoomWrites).toBe(true)
  await write({ cfg: { a: 1, b: 2 }, $x: 1 }, 'w1')
  await write({ cfg: { a: 5 } }, 'w2')
  await write({ cfg: { a: 5 } }, 'w3')
  const answers = client.ofType('ROOM_STATE')
  expect(answers.map((m) => [m.requestId, m.componentId, m.roomId, m.data.state])).toEqual([
    ['w1', componentId, 'plain:1', { cfg: { a: 1, b: 2 } }],
    ['w2', componentId, 'plain:1', { cfg: { a: 5, b: null } }],
    ['w3', componentId, 'plain:1', {}],
  ])
})

it('sem `requestId` (clientes até a 0.13.0), quem escreve não recebe nada', async () => {
  const { client, write } = await start()
  await write({ a: 1 })
  expect(app.server.roomManager.getRoomState('plain:1')).toEqual({ a: 1 })
  expect(client.ofType('ROOM_STATE')).toEqual([])
  expect(client.ofType('ERROR')).toEqual([])
})

it('a confirmação fica, na conexão, entre as escritas dos outros, na ordem em que o servidor atendeu', async () => {
  const { client, write } = await start()
  const other = await app.connect()
  const otherId = await other.mount('Editor')
  await other.send({ type: 'ROOM_JOIN', componentId: otherId, roomId: 'plain:1', requestId: 'join' })
  const theirs = (v: string) =>
    other.send({ type: 'ROOM_STATE_SET', componentId: otherId, roomId: 'plain:1', payload: { state: { v } } })
  await theirs('antes')
  await write({ v: 'meu' }, 'w')
  await theirs('depois')
  await new Promise((resolve) => setTimeout(resolve, 0))
  expect(client.ofType('ROOM_STATE').map((m) => m.data.state.v)).toEqual(['antes', 'meu', 'depois'])
})

it('toda recusa diz de qual escrita é', async () => {
  const { client, write } = await start({ maxMessageSize: 1000, maxJsonDepth: 8 })
  await write({ v: 'x'.repeat(2000) }, 'grande')
  await write({ v: [[[[[[[[[1]]]]]]]]] }, 'funda')
  await write({ v: 1 }, 'de fora', 'plain:2')
  expect(client.ofType('ERROR').map((m) => [m.requestId, m.code])).toEqual([
    ['grande', 'INVALID_MESSAGE'],
    ['funda', 'INVALID_MESSAGE'],
    ['de fora', 'ROOM_DENIED'],
  ])
  expect(client.ofType('ROOM_STATE')).toEqual([])
})
