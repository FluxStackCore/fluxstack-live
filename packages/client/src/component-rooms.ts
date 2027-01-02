// @fluxstack/live/client - the rooms of one component
//
// Joins a RoomManager to a LiveConnection. `LiveComponentHandle` and the Vue composable use it.

import type { WebSocketResponse } from '@fluxstack/live'
import type { HandleConnection } from './component'
import { RoomManager, type RoomManagerOptions, type RoomServerMessage } from './rooms'

const ROOM_MESSAGES: ReadonlySet<string> = new Set([
  'ROOM_EVENT',
  'ROOM_STATE',
  'ROOM_SYSTEM',
  'ROOM_JOINED',
  'ROOM_LEFT',
  // A recusa de uma escrita.
  'ERROR',
])

export interface ComponentRooms {
  readonly manager: RoomManager
  /** Pass every message the component receives; the ones that are not about rooms are ignored. */
  receive(message: WebSocketResponse): void
}

export function componentRooms(
  connection: HandleConnection,
  options: Pick<
    RoomManagerOptions,
    'defaultRoom' | 'onEvent' | 'onPresence' | 'onPresenceRead' | 'onState' | 'onStateRead'
  > = {},
): ComponentRooms {
  const listeners = new Set<(message: RoomServerMessage) => void>()
  const manager = new RoomManager({
    ...options,
    componentId: null,
    sendMessage: (message) => connection.sendMessage(message),
    sendWrite: (message) => connection.sendRoomWrite(message),
    sendMessageAndWait: (message, timeout) => connection.sendMessageAndWait(message, timeout),
    onMessage: (handler) => {
      listeners.add(handler)
      return () => listeners.delete(handler)
    },
    onBinaryMessage: (handler) => connection.registerRoomBinaryHandler(handler),
  })
  return {
    manager,
    receive(message) {
      if (!ROOM_MESSAGES.has(message.type)) return
      // Room frames carry roomId, event and data at the top level.
      for (const listener of listeners) listener(message as unknown as RoomServerMessage)
    },
  }
}
