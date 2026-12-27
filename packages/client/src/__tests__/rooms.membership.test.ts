// `joined` acompanha o servidor: trocas rápidas, saída pelo servidor, queda de
// conexão e Fast Refresh.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { RoomManager, type RoomServerMessage } from '../rooms'

type Sent = { type: string; roomId: string; componentId: string; payload?: { initialState?: unknown } }

function setup(options: { componentId?: string | null; defaultRoom?: string } = {}) {
  const sent: Sent[] = []
  const members = new Set<string>()
  let respond: (msg: Sent) => Promise<unknown> = async (msg) => ({
    type: msg.type === 'ROOM_JOIN' ? 'ROOM_JOINED' : 'ROOM_LEFT',
    componentId: msg.componentId,
    payload: { roomId: msg.roomId, state: { n: 1 } },
  })
  const handlers = new Set<(m: RoomServerMessage) => void>()
  let binary: ((f: Uint8Array) => void) | undefined
  const manager = new RoomManager<Record<string, unknown>>({
    componentId: options.componentId === undefined ? 'c1' : options.componentId,
    defaultRoom: options.defaultRoom,
    sendMessage: (m) => {
      sent.push(m as Sent)
    },
    // O servidor processa cada pedido um pouco depois de recebê-lo.
    sendMessageAndWait: async (m) => {
      const msg = m as Sent
      sent.push(msg)
      await new Promise((r) => setTimeout(r, 1))
      const res = await respond(msg)
      if (msg.type === 'ROOM_JOIN') members.add(`${msg.componentId}@${msg.roomId}`)
      else members.delete(`${msg.componentId}@${msg.roomId}`)
      return res as never
    },
    onMessage: (h) => {
      handlers.add(h)
      return () => handlers.delete(h)
    },
    onBinaryMessage: (h) => {
      binary = h
      return () => {
        binary = undefined
      }
    },
  })
  return {
    manager,
    sent,
    members,
    types: () => sent.map((m) => m.type),
    onRequest: (fn: typeof respond) => {
      respond = fn
    },
    receive: (type: RoomServerMessage['type'], roomId: string, data: unknown = {}, event = '') => {
      for (const h of handlers) h({ type, componentId: 'c1', roomId, event, data, timestamp: 0 })
    },
    frame: (roomId: string, event: string, payload: Uint8Array) => {
      const enc = new TextEncoder()
      const [c, r, e] = [enc.encode('c1'), enc.encode(roomId), enc.encode(event)]
      binary?.(new Uint8Array([2, c.length, ...c, r.length, ...r, 0, e.length, ...e, ...payload]))
    },
  }
}

beforeEach(() => {
  vi.spyOn(console, 'warn').mockImplementation(() => {})
})
afterEach(() => vi.restoreAllMocks())

describe('trocas rápidas', () => {
  it('join + leave sem esperar deixa fora', async () => {
    const { manager, members } = setup()
    const room = manager.createHandle('livre')
    const joining = room.join()
    await room.leave()
    await joining
    expect(members.size).toBe(0)
    expect(room.joined).toBe(false)
  })

  it('leave + join sem esperar deixa dentro', async () => {
    const { manager, members } = setup()
    const room = manager.createHandle('livre')
    await room.join()
    const leaving = room.leave()
    await room.join()
    await leaving
    expect([...members]).toEqual(['c1@livre'])
    expect(room.joined).toBe(true)
  })

  it('duas chamadas de join mandam um pedido só', async () => {
    const { manager, types } = setup()
    const room = manager.createHandle('livre')
    await Promise.all([room.join(), room.join()])
    expect(types()).toEqual(['ROOM_JOIN'])
  })

  it('join sem resposta (timeout): leave ainda pede a saída', async () => {
    const { manager, types, onRequest } = setup()
    const room = manager.createHandle('livre')
    onRequest(() => Promise.reject(new Error('Request timeout after 5000ms')))
    await expect(room.join()).rejects.toThrow('timeout')
    onRequest(async () => ({ type: 'ROOM_LEFT' }))
    await room.leave()
    expect(types()).toEqual(['ROOM_JOIN', 'ROOM_LEAVE'])
  })

  it('entrada recusada chega a quem chamou', async () => {
    const { manager, onRequest } = setup()
    onRequest(() => Promise.reject(new Error('Room access denied')))
    await expect(manager.createHandle('livre').join()).rejects.toThrow('Room access denied')
  })
})

describe('servidor e conexão', () => {
  it('ROOM_LEFT enviado pelo servidor desliga joined', () => {
    const { manager, receive } = setup()
    const room = manager.createHandle('chat:1')
    receive('ROOM_JOINED', 'chat:1', { state: {} })
    expect(room.joined).toBe(true)
    receive('ROOM_LEFT', 'chat:1')
    expect(room.joined).toBe(false)
  })

  it('componente novo após a queda: volta às salas em que o cliente entrou, com o mesmo initialState', async () => {
    const { manager, members, sent } = setup()
    const room = manager.createHandle('livre')
    await room.join({ a: 1 })
    manager.setComponentId(null)
    expect(room.joined).toBe(false)
    members.clear()
    manager.setComponentId('c2')
    await vi.waitFor(() => expect(room.joined).toBe(true))
    expect([...members]).toEqual(['c2@livre'])
    expect(sent.at(-1)?.payload?.initialState).toEqual({ a: 1 })
  })

  it('não volta a salas de onde saiu, nem às que o servidor é quem abre', async () => {
    const { manager, receive, types } = setup()
    const room = manager.createHandle('livre')
    await room.join()
    await room.leave()
    receive('ROOM_JOINED', 'chat:1', { state: {} })
    manager.setComponentId('c2')
    await new Promise((r) => setTimeout(r, 10))
    expect(types()).toEqual(['ROOM_JOIN', 'ROOM_LEAVE'])
    expect(manager.getJoinedRooms()).toEqual([])
  })

  it('volta recusada avisa no console', async () => {
    const { manager, onRequest } = setup()
    await manager.createHandle('livre').join()
    onRequest(() => Promise.reject(new Error('Room access denied')))
    manager.setComponentId('c2')
    await vi.waitFor(() =>
      expect(console.warn).toHaveBeenCalledWith(expect.stringContaining('livre'), expect.any(Error)),
    )
  })

  it('Fast Refresh (destroy + resubscribe com o mesmo componente) mantém joined e state', () => {
    const { manager, receive } = setup()
    receive('ROOM_JOINED', 'chat:1', { state: { msgs: ['oi'] } })
    manager.destroy()
    manager.resubscribe()
    const room = manager.createHandle('chat:1')
    expect(room.joined).toBe(true)
    expect(room.state).toEqual({ msgs: ['oi'] })
  })
})

describe('nada se perde em silêncio', () => {
  it('emit antes de o componente montar avisa', () => {
    const { manager, sent } = setup({ componentId: null })
    manager.createHandle('livre').emit('oi', 1)
    expect(sent).toEqual([])
    expect(console.warn).toHaveBeenCalledWith(expect.stringMatching(/livre.*oi.*\$ready/))
  })

  it('emit fora da sala avisa uma vez; dentro dela e na sala padrão, não', async () => {
    const { manager } = setup({ defaultRoom: 'padrao' })
    manager.createHandle('padrao').emit('oi', 1)
    const room = manager.createHandle('livre')
    await room.join()
    room.emit('oi', 1)
    expect(console.warn).not.toHaveBeenCalled()
    manager.createHandle('outra').emit('oi', 1)
    manager.createHandle('outra').emit('oi', 2)
    expect(console.warn).toHaveBeenCalledTimes(1)
  })
})

describe("salas com codec: 'json'", () => {
  const json = (text: string) => new TextEncoder().encode(text)
  const receiveFrame = (payload: Uint8Array) => {
    const { manager, frame } = setup()
    const got: unknown[] = []
    manager.createHandle('txt:1').on('ev', (d) => got.push(d))
    frame('txt:1', 'ev', payload)
    return got
  }

  it.each([
    ['{"n":5}', { n: 5 }],
    ['[1,2]', [1, 2]],
    ['"olá"', 'olá'],
    [' 5', 5],
    ['42', 42],
    ['null', null],
    ['true', true],
  ])('decodifica %s', (text, value) => {
    expect(receiveFrame(json(text))).toEqual([value])
  })

  it('msgpack de um byte continua sendo msgpack', () => {
    expect(receiveFrame(new Uint8Array([0x35]))).toEqual([0x35])
  })

  it('formato desconhecido (codec próprio) é descartado com aviso, em vez de virar lixo', () => {
    expect(receiveFrame(json('a=1;b=2'))).toEqual([])
    expect(console.warn).toHaveBeenCalled()
  })
})
