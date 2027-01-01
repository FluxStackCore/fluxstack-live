// Eventos de sala entre servidores (`relayEvents`), com um barramento em memória. Com Redis e um processo por servidor:
// __tests__/integration/room-events-redis.test.ts.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { LiveRoom } from '../../rooms/LiveRoom'
import { LiveRoomManager } from '../../rooms/LiveRoomManager'
import { RoomEventBus } from '../../rooms/RoomEventBus'
import { RoomRegistry } from '../../rooms/RoomRegistry'
import type { IRoomPubSubAdapter } from '../../rooms/adapters'
import { msgpackCodec, parseRoomFrame } from '../../rooms/RoomCodec'
import { createMockWS } from '../helpers'

type Handler = (event: string, data: unknown) => void

interface Frame {
  event: string
  data: unknown
}
/** Salas com classe falam em binário; as outras, em JSON, com as mensagens de um mesmo instante juntas. */
function decode(raw: string | Uint8Array): Frame[] {
  if (typeof raw === 'string') return [JSON.parse(raw) as Frame | Frame[]].flat()
  const { event, payload } = parseRoomFrame(raw)!
  return [{ event, data: msgpackCodec.decode(payload) }]
}
/** As mensagens em JSON saem no fim do instante. */
const flush = () => new Promise((resolve) => setTimeout(resolve, 0))

/** Entrega a todos, inclusive a quem publicou: um adapter de terceiros pode não filtrar. */
class Bus {
  readonly handlers = new Map<string, Set<Handler>>()
  readonly published: string[] = []
  send(channel: string, event: string, data: unknown) {
    const copy: unknown = data === undefined ? undefined : JSON.parse(JSON.stringify(data))
    for (const handler of [...(this.handlers.get(channel) ?? [])]) handler(event, copy)
  }
  adapter(): IRoomPubSubAdapter {
    return {
      publish: async (channel, event, data) => {
        this.published.push(`${channel} ${event}`)
        this.send(channel, event, data)
      },
      subscribe: async (channel, handler) => {
        const set = this.handlers.get(channel) ?? new Set()
        this.handlers.set(channel, set.add(handler))
        return () => {
          set.delete(handler)
          if (set.size === 0) this.handlers.delete(channel)
        }
      },
      publishMembership: async (channel, action, subscriberId) =>
        this.send(channel, `$sub:${action}`, { subscriberId }),
      publishStateChange: async (channel, state) => this.send(channel, '$state:update', { state }),
    }
  }
}

const onEvent = vi.fn()
class Chat extends LiveRoom<{ last: string }> {
  static roomName = 'chat'
  static defaultState = { last: '' }
  onEvent(event: string, data: unknown) {
    onEvent(this._manager, event, data)
  }
}

let bus: Bus
const managers: LiveRoomManager[] = []

function server({ relayEvents = true, pubsub = bus.adapter(), rooms = [Chat] as (typeof Chat)[] } = {}) {
  const events = new RoomEventBus()
  const manager = new LiveRoomManager(events, pubsub, { relayEvents })
  manager.roomRegistry = new RoomRegistry()
  for (const room of rooms) manager.roomRegistry.register(room)
  managers.push(manager)
  return {
    manager,
    events,
    async join(componentId: string, roomId = 'chat:1') {
      const ws = createMockWS()
      const screen: Frame[] = []
      ws.send = (raw) => void screen.push(...decode(raw as string | Uint8Array))
      await manager.joinRoom(componentId, roomId, ws)
      const heard: unknown[] = []
      events.on('room', roomId, 'msg', componentId, (data) => heard.push(data))
      return { heard, screen }
    },
  }
}
const messages = (frames: Frame[]) => frames.filter(({ event }) => event === 'msg').map(({ data }) => data)

beforeEach(() => {
  bus = new Bus()
  onEvent.mockClear()
  vi.spyOn(console, 'warn').mockImplementation(() => {})
})
afterEach(() => {
  for (const manager of managers.splice(0)) manager.closePresence()
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe('eventos entre servidores', () => {
  it('desligado (o padrão): nada é escutado, e só se publica o que já se publicava', async () => {
    const a = server({ relayEvents: false })
    const b = server({ relayEvents: false })
    await a.join('a1')
    const bia = await b.join('b1')
    a.manager.emitToRoom('chat:1', 'msg', 'oi', 'a1')
    expect([...bus.handlers.keys()]).toEqual([])
    expect(bus.published).toEqual(['chat:1 msg'])
    expect([bia.heard, messages(bia.screen)]).toEqual([[], []])
  })

  it('o navegador e o .on() do outro servidor recebem uma vez; onEvent roda só na origem', async () => {
    const a = server()
    const b = server()
    const ana = await a.join('a1')
    const ari = await a.join('a2')
    const bia = await b.join('b1')
    a.manager.emitToRoom('chat:1', 'msg', { text: 'oi' }, 'a1')
    a.manager.emitToRoom('chat:1', 'msg', { text: 'tchau' }, 'a1')
    const both = [{ text: 'oi' }, { text: 'tchau' }]
    expect([bia.heard, messages(bia.screen)]).toEqual([both, both])
    // Quem emitiu não recebe de volta, e o colega dele não recebe em dobro.
    expect([ana.heard, messages(ana.screen)]).toEqual([[], []])
    expect([ari.heard, messages(ari.screen)]).toEqual([both, both])
    expect(onEvent.mock.calls).toEqual(both.map((data) => [a.manager, 'msg', data]))
  })

  it('com a opção ligada em um só, o outro segue como antes', async () => {
    const a = server()
    const b = server({ relayEvents: false })
    const ana = await a.join('a1')
    const bia = await b.join('b1')
    a.manager.emitToRoom('chat:1', 'msg', 1)
    b.manager.emitToRoom('chat:1', 'msg', 2)
    expect([ana.heard, bia.heard]).toEqual([[1], [2]])
  })

  it('evento com nome iniciado por $ não sai daqui, nem é aceito de fora', async () => {
    const a = server({ rooms: [] })
    const b = server({ rooms: [] })
    await a.join('a1', 'livre')
    const bia = await b.join('b1', 'livre')
    await flush()
    const before = bia.screen.length
    const names = ['$state:update', '$sub:join', '$sub:leave', '$presence', '$']
    for (const name of names) {
      // Numa sala sem classe, o navegador escolhe o nome.
      a.manager.emitToRoom('livre', name, { state: { hacked: true } }, 'a1')
      bus.send('$events:plain:livre', name, { from: 'x', data: { state: { hacked: true } } })
    }
    await flush()
    expect(bus.published.filter((line) => line.startsWith('$events'))).toEqual([])
    expect(bia.screen).toHaveLength(before)
    expect(b.manager.getRoomState('livre')).toEqual({})
  })

  it('estado, entradas e contagem continuam de cada servidor', async () => {
    const a = server()
    const b = server()
    const bia = await b.join('b1')
    const before = bia.screen.length
    await a.join('a1')
    a.manager.setRoomState('chat:1', { last: 'A' })
    expect(bia.screen).toHaveLength(before)
    expect(b.manager.getRoomState('chat:1')).toEqual({ last: '' })
    expect(b.manager.getMemberCount('chat:1')).toBe(1)
  })

  it('sala com classe aqui e sem classe lá, com o mesmo id, não se ouvem', async () => {
    const withClass = server()
    const without = server({ rooms: [] })
    const ana = await withClass.join('a1')
    // Entrou sem passar pelo onJoin, e pode emitir o que quiser.
    const eve = await without.join('e1')
    withClass.manager.emitToRoom('chat:1', 'msg', 'segredo')
    without.manager.emitToRoom('chat:1', 'msg', 'forjado')
    expect([ana.heard, eve.heard]).toEqual([['segredo'], ['forjado']])
  })

  it('a sala que fecha para de escutar; aberta de novo, recebe uma vez só', async () => {
    vi.useFakeTimers()
    const a = server()
    const b = server()
    await a.join('a1')
    await b.join('b1')
    expect(bus.handlers.get('$events:class:chat:1')?.size).toBe(2)
    await b.manager.leaveRoom('b1', 'chat:1')
    await vi.advanceTimersByTimeAsync(5 * 60 * 1000)
    expect(bus.handlers.get('$events:class:chat:1')?.size).toBe(1)
    const back = await b.join('b2')
    a.manager.emitToRoom('chat:1', 'msg', 'oi')
    expect(back.heard).toEqual(['oi'])
    b.manager.closePresence()
    a.manager.closePresence()
    expect(bus.handlers.size).toBe(0)
  })
})

describe('adapter que falha ou não responde', () => {
  it('sem resposta, a entrada segue em 2 s com um aviso; as próximas não esperam', async () => {
    vi.useFakeTimers()
    const s = server({ pubsub: { ...bus.adapter(), subscribe: () => new Promise(() => {}) } })
    let joined = false
    const joining = s.join('a1').then((member) => {
      joined = true
      return member
    })
    await vi.advanceTimersByTimeAsync(1900)
    expect(joined).toBe(false)
    await vi.advanceTimersByTimeAsync(200)
    expect(joined).toBe(true)
    const ana = await joining
    await s.join('a2')
    s.manager.emitToRoom('chat:1', 'msg', 'oi', 'a2')
    expect(ana.heard).toEqual(['oi'])
    expect(vi.mocked(console.warn).mock.calls.filter(([line]) => String(line).includes('other servers'))).toHaveLength(
      1,
    )
  })

  it('a assinatura recusada não recusa a entrada, e é tentada de novo até dar certo', async () => {
    vi.useFakeTimers()
    const real = bus.adapter()
    let down = true
    const subscribe: IRoomPubSubAdapter['subscribe'] = (channel, handler) =>
      down ? Promise.reject(new Error('fora do ar')) : real.subscribe(channel, handler)
    const a = server()
    const b = server({ pubsub: { ...real, subscribe } })
    await a.join('a1')
    const bia = await b.join('b1')
    a.manager.emitToRoom('chat:1', 'msg', 1)
    await vi.advanceTimersByTimeAsync(5000)
    down = false
    await vi.advanceTimersByTimeAsync(5000)
    a.manager.emitToRoom('chat:1', 'msg', 2)
    expect(bia.heard).toEqual([2])
    expect(vi.mocked(console.warn).mock.calls.join()).toContain('fora do ar')
  })

  it('um adapter que só publica continua funcionando', async () => {
    const { subscribe: _, ...publishOnly } = bus.adapter()
    const s = server({ pubsub: publishOnly as IRoomPubSubAdapter })
    const ana = await s.join('a1')
    s.manager.emitToRoom('chat:1', 'msg', 'oi')
    expect(ana.heard).toEqual(['oi'])
  })
})
