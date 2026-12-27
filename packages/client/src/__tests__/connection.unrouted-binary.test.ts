// Frames binários de sala que chegam entre a resposta do mount e o
// registerComponent não podem se perder: são guardados e entregues na ordem.
import { describe, it, expect, afterEach } from 'vitest'
import { LiveConnection } from '../connection'
import type { ClientTransport, ClientTransportHandlers } from '../transports'

let handlers: ClientTransportHandlers
let conn: LiveConnection

function connect() {
  let open = false
  const transport = {
    kind: 'fake',
    get isOpen() {
      return open
    },
    get isConnecting() {
      return false
    },
    open(h: ClientTransportHandlers) {
      handlers = h
      open = true
      h.onOpen()
    },
    send() {},
    close() {
      open = false
    },
  } as unknown as ClientTransport
  conn = new LiveConnection({ url: 'ws://t/api/live/ws', transport: () => transport, heartbeatInterval: 60_000 })
}

function frame(type: number, id: string, tail: number): ArrayBuffer {
  const idBytes = new TextEncoder().encode(id)
  return new Uint8Array([type, idBytes.length, ...idBytes, tail]).buffer
}

afterEach(() => {
  conn.destroy()
})

describe('frames binários antes do registro', () => {
  it('guarda e entrega na ordem ao registrar, junto com o JSON', () => {
    connect()
    const seen: string[] = []
    let mounted = false // como o RoomManager: só reconhece frames depois de saber o próprio id
    conn.registerRoomBinaryHandler((f) => {
      if (mounted) seen.push(`bin${f[f.length - 1]}`)
      return mounted
    })

    handlers.onMessage(frame(0x03, 'c1', 1))
    handlers.onMessage(JSON.stringify({ type: 'ROOM_JOINED', componentId: 'c1', roomId: 'r' }))
    handlers.onMessage(frame(0x02, 'c1', 2))
    expect(seen).toEqual([])

    mounted = true
    conn.registerComponent('c1', (m) => {
      seen.push(m.type)
    })
    expect(seen).toEqual(['bin1', 'ROOM_JOINED', 'bin2'])
  })

  it('quem escuta sem registrar componente recebe na hora', () => {
    connect()
    const seen: number[] = []
    conn.registerRoomBinaryHandler((f) => {
      seen.push(f[f.length - 1] ?? -1)
    })
    handlers.onMessage(frame(0x02, 'c1', 3))
    expect(seen).toEqual([3])
  })

  it('componente já registrado recebe na hora, uma vez', () => {
    connect()
    const seen: number[] = []
    conn.registerRoomBinaryHandler((f) => {
      seen.push(f[f.length - 1] ?? -1)
    })
    conn.registerComponent('c1', () => {})
    handlers.onMessage(frame(0x03, 'c1', 7))
    expect(seen).toEqual([7])
  })
})
