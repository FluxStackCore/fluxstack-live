// Em SSE e HTTP vários quadros chegam de uma vez: o que vem logo depois do ROOM_JOINED é tratado antes de `join()` continuar.
import { expect, it } from 'vitest'
import type { WebSocketResponse } from '@fluxstack/live'
import { RoomManager, type RoomServerMessage } from '../rooms'

function openRoom(afterJoined: Partial<RoomServerMessage>[], beforeJoined: Partial<RoomServerMessage>[] = []) {
  let deliver!: (message: RoomServerMessage) => void
  const push = (messages: Partial<RoomServerMessage>[]) => {
    for (const m of messages)
      deliver({ componentId: 'c', roomId: 'r', event: '', timestamp: 0, ...m } as RoomServerMessage)
  }
  const manager = new RoomManager({
    componentId: 'c',
    sendMessage() {},
    sendMessageAndWait: () =>
      new Promise<WebSocketResponse>((resolve) => {
        push(beforeJoined)
        resolve({ type: 'ROOM_JOINED', payload: { roomId: 'r', state: { count: 1, tags: { a: 1, b: 1 } } } })
        push(afterJoined)
      }),
    onMessage(handler) {
      deliver = handler
      return () => {}
    },
  })
  return manager.createHandle('r')
}
const change = (state: object): Partial<RoomServerMessage> => ({ type: 'ROOM_STATE', data: { state } })

it('a mudança que chega junto com a entrada não é apagada pelo estado dela', async () => {
  const room = openRoom([change({ count: 2, tags: { a: null } })], [change({ count: 1 })])
  await room.join()
  expect(room.state).toEqual({ count: 2, tags: { b: 1 } })
  expect(room.joined).toBe(true)
})

it('a saída que chega junto com a entrada vale', async () => {
  const room = openRoom([{ type: 'ROOM_LEFT', data: {} }])
  await room.join()
  expect(room.joined).toBe(false)
})
