// #65: o que o RedisRoomAdapter guarda é o estado da sala, e não a última diferença enviada aos membros.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import Redis from 'ioredis'
import { LiveRoom } from '../../packages/core/src/rooms/LiveRoom'
import { LiveRoomManager } from '../../packages/core/src/rooms/LiveRoomManager'
import { RoomEventBus } from '../../packages/core/src/rooms/RoomEventBus'
import { RoomRegistry } from '../../packages/core/src/rooms/RoomRegistry'
import { createMockWS } from '../../packages/core/src/__tests__/helpers'
import { RedisRoomAdapter } from '../../packages/redis/src/RedisRoomAdapter'
import { REDIS_TEST_HOST, REDIS_TEST_PORT, redisAvailable } from '../../packages/redis/src/__tests__/redis-available'

const REDIS_UP = await redisAvailable()
const EMPTY_ROOM_MS = 5 * 60 * 1000

type State = Record<string, unknown>

class Deep extends LiveRoom<State> {
  static roomName = 'deep'
  static defaultState = { players: { zed: { x: 9, y: 9 } }, log: ['start'] }
}
class Shallow extends LiveRoom<State> {
  static roomName = 'shallow'
  static defaultState = Deep.defaultState
  static $options = { deepDiff: false }
}
/** Como a documentação manda restaurar. */
class Restored extends LiveRoom<State> {
  static roomName = 'restored'
  static defaultState = { players: {}, n: 0 }
  static load: (roomId: string) => Promise<State | null>
  async onCreate() {
    const saved = await Restored.load(this.id)
    if (saved) this.setState(saved)
  }
}

const cleanup: (() => unknown)[] = []
let prefix: string

function startServer(options: { stateTtl?: number } = {}) {
  const redis = new Redis({ host: REDIS_TEST_HOST, port: REDIS_TEST_PORT })
  const adapter = new RedisRoomAdapter({ redis, prefix, ...options })
  const manager = new LiveRoomManager(new RoomEventBus(), adapter)
  manager.roomRegistry = new RoomRegistry()
  for (const room of [Deep, Shallow, Restored]) manager.roomRegistry.register(room)
  const stop = async () => {
    await adapter.shutdown()
    redis.disconnect()
  }
  cleanup.push(stop)
  return {
    manager,
    adapter,
    redis,
    stop,
    async open(roomId: string) {
      await manager.joinRoom('c', roomId, createMockWS())
      return manager.getRoomInstance(roomId) as LiveRoom<State>
    },
    saved: () => adapter.getPersistedState('deep:1'),
  }
}
const json = (value: unknown): unknown => JSON.parse(JSON.stringify(value))

describe.skipIf(!REDIS_UP)('estado salvo da sala', () => {
  beforeEach(() => {
    prefix = `saved-${Date.now()}-${Math.random()}:`
  })
  afterEach(async () => {
    vi.useRealTimers()
    for (const run of cleanup.splice(0)) await run()
  })

  for (const Room of [Deep, Shallow]) {
    it(`${Room.roomName}: a cada mudança, o salvo é igual ao estado da sala`, async () => {
      const { adapter, open } = startServer()
      const roomId = `${Room.roomName}:1`
      const room = await open(roomId)
      const steps: State[] = [
        { players: { zed: { x: 9, y: 8 } } },
        { players: { zed: { x: 9, y: 8 }, ana: { x: 1, y: 1 }, bia: { x: 5, y: 5, hp: null } } },
        { players: { ana: { x: 2, y: 1 }, bia: { x: 5, y: 5, hp: null } } },
        { log: [] },
        { empty: {}, nested: { list: [], deep: { a: { b: { c: { d: [] } } } } } },
        { id: Number.MAX_SAFE_INTEGER, top: null, f: 0.1 + 0.2 },
        { players: {} },
        { players: 3 },
        { players: { back: {} } },
      ]
      for (const step of steps) {
        room.setState(step)
        await vi.waitFor(async () => expect(await adapter.getPersistedState(roomId)).toEqual(json(room.state)))
      }
      expect(room.state).toMatchObject({ players: { back: {} }, log: [], top: null, id: Number.MAX_SAFE_INTEGER })
    })
  }

  it('quem escuta continua recebendo só a diferença', async () => {
    const a = startServer()
    const b = startServer()
    const heard: unknown[] = []
    await b.adapter.subscribe('deep:1', (event, data) => event === '$state:update' && heard.push(data))
    const room = await a.open('deep:1')
    room.setState({ players: { zed: { x: 9, y: 1 } } })
    room.setState({ players: {} })
    await vi.waitFor(() =>
      expect(heard).toEqual([{ state: { players: { zed: { y: 1 } } } }, { state: { players: { zed: null } } }]),
    )
  })

  it('muitas mudanças seguidas: fica a última', async () => {
    const { open, saved } = startServer()
    const room = await open('deep:1')
    for (let i = 0; i <= 300; i++) room.setState({ players: { ana: { x: i, y: i % 7 } } })
    await vi.waitFor(async () => expect(await saved()).toMatchObject({ players: { ana: { x: 300, y: 6 } } }))
  })

  it('dois servidores mudam campos diferentes ao mesmo tempo: os dois ficam', async () => {
    const a = startServer()
    const b = startServer()
    const [roomA, roomB] = [await a.open('deep:1'), await b.open('deep:1')]
    for (let i = 1; i <= 50; i++) {
      roomA.setState({ [`a${i}`]: i, same: `A${i}` })
      roomB.setState({ [`b${i}`]: i, same: `B${i}` })
    }
    await vi.waitFor(async () => expect(await a.saved()).toMatchObject({ a50: 50, b50: 50 }))
    const saved = (await a.saved())!
    for (let i = 1; i <= 50; i++) expect([saved[`a${i}`], saved[`b${i}`]]).toEqual([i, i])
    expect(['A50', 'B50']).toContain(saved.same)
  })

  it('a sala fechou e abriu de novo sem restaurar: nada da anterior se mistura', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'], shouldAdvanceTime: true })
    const a = startServer()
    const b = startServer()
    const first = await a.open('deep:1')
    first.setState({ players: { old: { x: 1 } }, extra: 'old' })
    await vi.waitFor(async () => expect(await a.saved()).toHaveProperty('extra'))
    await a.manager.leaveRoom('c', 'deep:1')
    await vi.advanceTimersByTimeAsync(EMPTY_ROOM_MS)
    expect(a.manager.getRoomInstance('deep:1')).toBeUndefined()
    // Fechada, ainda dá para restaurar.
    expect(await b.saved()).toMatchObject({ players: { old: { x: 1 } }, extra: 'old' })

    // O servidor A continua no ar, mas sem esta sala.
    const second = await b.open('deep:1')
    second.setState({ log: ['new'] })
    await vi.waitFor(async () => expect(await b.saved()).toEqual({ ...Deep.defaultState, log: ['new'] }))

    // No mesmo servidor também.
    await b.manager.leaveRoom('c', 'deep:1')
    await vi.advanceTimersByTimeAsync(EMPTY_ROOM_MS)
    const third = await b.open('deep:1')
    third.setState({ n: 1 })
    await vi.waitFor(async () => expect(await b.saved()).toEqual({ ...Deep.defaultState, n: 1 }))
  })

  it('o servidor caiu sem avisar: a sala aberta em outro não se mistura com a dele', async () => {
    const a = startServer()
    const room = await a.open('deep:1')
    room.setState({ extra: 'old' })
    await vi.waitFor(async () => expect(await a.saved()).toHaveProperty('extra'))
    await a.stop()
    const b = startServer()
    const reopened = await b.open('deep:1')
    reopened.setState({ n: 1 })
    await vi.waitFor(async () => expect(await b.saved()).toEqual({ ...Deep.defaultState, n: 1 }))
  })

  it('restaurar no onCreate continua de onde a anterior parou', async () => {
    const a = startServer()
    Restored.load = (roomId) => a.adapter.getPersistedState(roomId)
    const room = await a.open('restored:1')
    room.setState({ players: { ana: { x: 1, list: [] } }, n: 3 })
    await vi.waitFor(async () => expect(await a.adapter.getPersistedState('restored:1')).toMatchObject({ n: 3 }))
    await a.stop()

    const b = startServer()
    Restored.load = (roomId) => b.adapter.getPersistedState(roomId)
    const restored = await b.open('restored:1')
    expect(restored.state).toEqual({ players: { ana: { x: 1, list: [] } }, n: 3 })
    restored.setState({ n: 4 })
    await vi.waitFor(async () =>
      expect(await b.adapter.getPersistedState('restored:1')).toEqual({ players: { ana: { x: 1, list: [] } }, n: 4 }),
    )
  })

  it('o salvo venceu ou foi apagado com a sala aberta: a mudança seguinte grava o estado inteiro', async () => {
    const { adapter, open, saved } = startServer()
    const room = await open('deep:1')
    room.setState({ extra: 1 })
    await vi.waitFor(async () => expect(await saved()).toHaveProperty('extra'))
    expect(await adapter.deletePersistedState('deep:1')).toBe(true)
    room.setState({ n: 1 })
    await vi.waitFor(async () => expect(await saved()).toEqual({ ...Deep.defaultState, extra: 1, n: 1 }))
  })

  it('uma gravação que falhou é corrigida pela seguinte', async () => {
    const { redis, open, saved } = startServer()
    const room = await open('deep:1')
    room.setState({ extra: 1 })
    await vi.waitFor(async () => expect(await saved()).toHaveProperty('extra'))
    vi.spyOn(redis, 'eval').mockRejectedValueOnce(new Error('fora do ar'))
    room.setState({ extra: 2 })
    await vi.waitFor(() => expect(redis.eval).toHaveBeenCalled())
    // Deixa a recusa chegar ao adapter.
    await redis.ping()
    room.setState({ n: 1 })
    await vi.waitFor(async () => expect(await saved()).toEqual({ ...Deep.defaultState, extra: 2, n: 1 }))
  })

  it('o que uma versão anterior salvou, com partes faltando, não é lido nem atrapalha', async () => {
    const { adapter, redis, open, saved } = startServer()
    await redis.set(`${prefix}state:deep:1`, '{"players":{"ana":{"x":2}},"log":{}}')
    expect(await saved()).toBeNull()
    const room = await open('deep:1')
    room.setState({ log: ['a'] })
    await vi.waitFor(async () => expect(await saved()).toEqual({ ...Deep.defaultState, log: ['a'] }))
    await adapter.deletePersistedState('deep:1')
    expect(await redis.keys(`${prefix}*`)).toEqual([])
  })

  it('o prazo vale a partir da última mudança; com 0, não há prazo', async () => {
    const a = startServer({ stateTtl: 100 })
    ;(await a.open('deep:1')).setState({ n: 1 })
    await vi.waitFor(async () => expect(await a.redis.ttl(`${prefix}fields:deep:1`)).toBeGreaterThan(90))
    const b = startServer({ stateTtl: 0 })
    ;(await b.open('deep:2')).setState({ n: 1 })
    await vi.waitFor(async () => expect(await b.redis.ttl(`${prefix}fields:deep:2`)).toBe(-1))
  })
})

describe('adapter sem os parâmetros novos', () => {
  it('recebe a diferença de sempre, e fechar a sala não o chama', async () => {
    const changes: unknown[] = []
    const adapter = {
      publish: async () => {},
      subscribe: async () => () => {},
      publishMembership: async () => {},
      publishStateChange: async (roomId: string, updates: unknown) => void changes.push([roomId, updates]),
    }
    const manager = new LiveRoomManager(new RoomEventBus(), adapter)
    await manager.joinRoom('c', 'plain', createMockWS(), { a: { x: 1, y: 1 } })
    manager.setRoomState('plain', { a: { x: 2, y: 1 } })
    expect(changes).toEqual([['plain', { a: { x: 2 } }]])
    vi.useFakeTimers()
    await manager.leaveRoom('c', 'plain')
    await vi.advanceTimersByTimeAsync(EMPTY_ROOM_MS)
    vi.useRealTimers()
    expect(manager.getStats().totalRooms).toBe(0)
  })
})
