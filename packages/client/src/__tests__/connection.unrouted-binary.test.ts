// Frames binários de sala que chegam entre a resposta do mount e o
// registerComponent não podem se perder: são guardados e entregues na ordem.
import { describe, it, expect, afterEach } from 'vitest'
import { LiveComponentHandle } from '../component'
import { LiveConnection } from '../connection'
import { clientMessages } from '../protocol'
import type { ClientTransport, ClientTransportHandlers } from '../transports'

let handlers: ClientTransportHandlers
let conn: LiveConnection
const sent: string[] = []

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
    send(data: string) {
      sent.push(data)
    },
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

  /** Monta (só a resposta do servidor importa): o uso passa a esperar o registerComponent. */
  const mount = async (componentId: string) => {
    const response = conn.sendMessageAndWait(clientMessages.mount('m', { component: 'C', props: {} }))
    const requestId = JSON.parse(sent.at(-1) ?? '{}').requestId
    handlers.onMessage(JSON.stringify({ type: 'COMPONENT_MOUNTED', success: true, requestId, result: { componentId } }))
    await response
  }
  /** Como o RoomManager de um uso: recebe depois de pronto. */
  const use = () => {
    const seen: string[] = []
    const state = { ready: false, seen }
    conn.registerRoomBinaryHandler((f) => {
      if (state.ready) seen.push(`bin${f[f.length - 1]}`)
      return state.ready
    })
    return {
      seen,
      register() {
        state.ready = true
        conn.registerComponent('c1', (m) => {
          seen.push(m.type)
        })
      },
    }
  }

  it('depois da resposta do mount, a ordem com o JSON também vale', async () => {
    connect()
    const { seen, register } = use()
    await mount('c1')
    handlers.onMessage(JSON.stringify({ type: 'ROOM_JOINED', componentId: 'c1', roomId: 'r' }))
    handlers.onMessage(frame(0x03, 'c1', 1))
    register()
    expect(seen).toEqual(['ROOM_JOINED', 'bin1'])
  })

  it('singleton usado duas vezes na página: cada uso recebe tudo uma vez, na ordem', async () => {
    connect()
    const first = use()
    const second = use()
    await mount('c1')
    first.register()
    await mount('c1')
    handlers.onMessage(JSON.stringify({ type: 'ROOM_JOINED', componentId: 'c1', roomId: 'r' }))
    handlers.onMessage(frame(0x02, 'c1', 1))
    expect(first.seen).toEqual(['ROOM_JOINED', 'bin1'])
    second.register()
    expect(first.seen).toEqual(['ROOM_JOINED', 'bin1'])
    expect(second.seen).toEqual(['ROOM_JOINED', 'bin1'])
  })

  it.each(['antes', 'depois'])(
    'sendBinaryDelta que chega %s da resposta do mount espera o registro, na ordem',
    async (when) => {
      connect()
      const seen: string[] = []
      if (when === 'depois') await mount('c1')
      handlers.onMessage(frame(0x01, 'c1', 1))
      handlers.onMessage(JSON.stringify({ type: 'STATE_DELTA', componentId: 'c1' }))
      handlers.onMessage(frame(0x01, 'c1', 2))
      if (when === 'antes') await mount('c1')
      conn.registerBinaryHandler('c1', (payload) => seen.push(`bin${payload[0]}`))
      conn.registerComponent('c1', (m) => {
        seen.push(m.type)
      })
      expect(seen).toEqual(['bin1', 'STATE_DELTA', 'bin2'])
      handlers.onMessage(frame(0x01, 'c1', 3))
      expect(seen.slice(3)).toEqual(['bin3'])
    },
  )

  it('LiveComponentHandle: decoder definido antes do mount recebe o que vem junto com a resposta', async () => {
    connect()
    const handle = new LiveComponentHandle<{ n: number }>(conn, 'C', { initialState: { n: 0 }, autoMount: false })
    handle.setBinaryDecoder((payload) => ({ n: payload[0] ?? -1 }))
    const mounting = handle.mount()
    await new Promise((resolve) => setTimeout(resolve, 0))
    const requestId = JSON.parse(sent.at(-1) ?? '{}').requestId
    const result = { componentId: 'c1', initialState: { n: 1 } }
    handlers.onMessage(JSON.stringify({ type: 'COMPONENT_MOUNTED', success: true, requestId, result }))
    handlers.onMessage(frame(0x01, 'c1', 7))
    await mounting
    expect(handle.state.n).toBe(7)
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
