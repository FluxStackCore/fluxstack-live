// Servidores com `shareState` em um processo só, cada um com o seu LiveRoomManager, e o que o navegador de cada membro tem.
import type { AnyLiveRoom, LiveRoomClass } from '../../rooms/LiveRoom'
import { LiveRoomManager } from '../../rooms/LiveRoomManager'
import { RoomEventBus } from '../../rooms/RoomEventBus'
import { RoomRegistry } from '../../rooms/RoomRegistry'
import type { IRoomPubSubAdapter } from '../../rooms/adapters'
import { msgpackCodec, parseRoomFrame } from '../../rooms/RoomCodec'
import { sendImmediate } from '../../transport/WsSendBatcher'
import type { RoomJoinOptions } from '../../component/context'
import { deepAssign } from '../../utils/deepDiff'
import { createMockWS } from '../helpers'

type Fields = Record<string, unknown>
interface Frame {
  event: string
  data: unknown
}
function decode(raw: string | Uint8Array): Frame[] {
  if (typeof raw === 'string') return [JSON.parse(raw) as Frame | Frame[]].flat()
  const { event, payload } = parseRoomFrame(raw)!
  return [{ event, data: msgpackCodec.decode(payload) }]
}

export interface Browser {
  id: string
  /** O estado, com o mesmo merge do cliente. `undefined` enquanto não entrou. */
  state: Fields | undefined
  frames: Frame[]
  rejected?: string
}

export function createServer(
  pubsub: IRoomPubSubAdapter,
  rooms: LiveRoomClass[],
  options: ConstructorParameters<typeof LiveRoomManager>[2] = { shareState: { serverTimeoutMs: 3000 } },
) {
  const events = new RoomEventBus()
  const manager = new LiveRoomManager(events, pubsub, options)
  manager.roomRegistry = new RoomRegistry()
  for (const room of rooms) manager.roomRegistry.register(room)
  const evicted: string[] = []
  manager.onEvicted = (componentId) => evicted.push(componentId)
  const sockets = new Map<string, ReturnType<typeof createMockWS>>()
  return {
    manager,
    events,
    evicted,
    join(id: string, roomId: string, join: { payload?: unknown; initial?: Fields; options?: RoomJoinOptions } = {}) {
      const ws = createMockWS()
      sockets.set(id, ws)
      const browser: Browser = { id, state: undefined, frames: [] }
      ws.send = (raw) => {
        for (const frame of decode(raw as string | Uint8Array)) {
          browser.frames.push(frame)
          const { state } = (frame.data ?? {}) as { state?: Fields }
          if (frame.event === '$state:update' && browser.state) deepAssign(browser.state, state)
        }
      }
      const extra = 'payload' in join ? { payload: join.payload } : undefined
      const done = manager.joinRoom(id, roomId, ws, join.initial, join.options, extra).then((result) => {
        if (result.rejected) browser.rejected = result.reason
        else browser.state = structuredClone(result.state as Fields)
      })
      return { browser, done }
    },
    /** ROOM_STATE_SET, com a confirmação que o LiveServer manda a quem escreveu. */
    write(id: string, roomId: string, state: Fields) {
      if (!manager.isInRoom(id, roomId) || manager.isServerOnlyState(roomId)) return false
      const changes = manager.setRoomStateFromClient(roomId, state, id)
      sendImmediate(sockets.get(id)!, JSON.stringify({ event: '$state:update', data: { state: changes ?? {} } }))
      return true
    },
    room: <R extends AnyLiveRoom>(roomId: string) => manager.getRoomInstance(roomId) as R,
    state: (roomId: string) => manager.getRoomState<Fields>(roomId),
    async close() {
      manager.closePresence()
      await manager.closeSharedRooms()
    },
  }
}
export type Server = ReturnType<typeof createServer>
