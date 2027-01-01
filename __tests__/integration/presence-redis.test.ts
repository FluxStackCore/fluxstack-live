// Presença entre servidores com Redis de verdade: dois LiveRoomManager, cada um com as suas conexões.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import Redis from 'ioredis'
import { LiveRoom } from '../../packages/core/src/rooms/LiveRoom'
import { LiveRoomManager } from '../../packages/core/src/rooms/LiveRoomManager'
import { RoomEventBus } from '../../packages/core/src/rooms/RoomEventBus'
import { RoomRegistry } from '../../packages/core/src/rooms/RoomRegistry'
import { parseRoomFrame } from '../../packages/core/src/rooms/RoomCodec'
import { AuthenticatedContext } from '../../packages/core/src/auth/LiveAuthContext'
import { createMockWS } from '../../packages/core/src/__tests__/helpers'
import { RedisRoomAdapter } from '../../packages/redis/src/RedisRoomAdapter'
import { REDIS_TEST_HOST, REDIS_TEST_PORT, redisAvailable } from '../../packages/redis/src/__tests__/redis-available'

const REDIS_UP = await redisAvailable()

class DocRoom extends LiveRoom<{ text: string }, object, object, { name: string }> {
  static roomName = 'doc'
  static defaultState = { text: '' }
  static presence = { graceMs: 300 }
}

const cleanup: (() => unknown)[] = []

function startServer(prefix: string) {
  const redis = new Redis({ host: REDIS_TEST_HOST, port: REDIS_TEST_PORT })
  const adapter = new RedisRoomAdapter({ redis, prefix })
  const manager = new LiveRoomManager(new RoomEventBus(), adapter)
  manager.roomRegistry = new RoomRegistry()
  manager.roomRegistry.register(DocRoom)
  cleanup.push(async () => {
    manager.closePresence()
    await adapter.shutdown()
    redis.disconnect()
  })
  let connections = 0
  return {
    manager,
    redis,
    async join(componentId: string, user: string, room = 'doc:a') {
      const ws = createMockWS({
        connectionId: `${componentId}-${++connections}`,
        authContext: new AuthenticatedContext({ id: user }),
      })
      ws.send = vi.fn()
      await manager.joinRoom(componentId, room, ws)
      manager.getPresence(room)?.set(componentId, { name: user })
      return ws
    },
    people: (room = 'doc:a') =>
      (manager.getPresence(room)?.list() ?? []).map((p) => `${String(p.name)} x${p.tabs}`).sort(),
  }
}

describe.skipIf(!REDIS_UP)('presença com Redis', () => {
  let prefix: string
  beforeEach(() => {
    prefix = `presence-${Date.now()}-${Math.random()}:`
  })
  afterEach(async () => {
    for (const run of cleanup.splice(0)) await run()
  })

  it('quem está em cada servidor aparece nos dois, sem repetir a pessoa, e chega ao navegador', async () => {
    const a = startServer(prefix)
    const b = startServer(prefix)
    const screen = await a.join('a1', 'ana')
    await vi.waitFor(() => expect(a.people()).toEqual(['ana x1']))
    await b.join('b1', 'bia')
    await b.join('b2', 'ana')
    await vi.waitFor(() => expect(a.people()).toEqual(['ana x2', 'bia x1']))
    await vi.waitFor(() => expect(b.people()).toEqual(['ana x2', 'bia x1']))
    await vi.waitFor(() => {
      const frames = vi
        .mocked(screen.send)
        .mock.calls.map(([data]) =>
          data instanceof Uint8Array ? new TextDecoder().decode(parseRoomFrame(data)?.payload) : String(data),
        )
      expect(frames.join()).toContain('bia')
    })
  })

  it('cai em um e volta pelo outro: continua uma pessoa com uma aba', async () => {
    const a = startServer(prefix)
    const b = startServer(prefix)
    await a.join('a1', 'ana')
    await b.join('b1', 'bia')
    await vi.waitFor(() => expect(b.people()).toHaveLength(2))
    await a.manager.leaveRoom('a1', 'doc:a', 'disconnect')
    await b.join('b2', 'ana')
    await new Promise((resolve) => setTimeout(resolve, 600))
    expect(b.people()).toEqual(['ana x1', 'bia x1'])
  })

  it('outra sala não recebe nada, e a presença não fica gravada no Redis', async () => {
    const a = startServer(prefix)
    const b = startServer(prefix)
    await b.join('b1', 'eve', 'doc:publica')
    await a.join('a1', 'ana', 'doc:vip')
    a.manager.setRoomState('doc:vip', { text: 'oi' })
    await new Promise((resolve) => setTimeout(resolve, 300))
    expect(b.people('doc:publica')).toEqual(['eve x1'])
    expect(b.manager.getPresence('doc:vip')).toBeUndefined()
    const keys = await a.redis.keys(`${prefix}*`)
    expect(keys).toEqual([`${prefix}fields:doc:vip`])
    const { 'f:text': text, ...rest } = await a.redis.hgetall(keys[0]!)
    expect(text).toBe('"oi"')
    // O resto é só a marca do servidor que grava.
    expect(Object.keys(rest)).toEqual([expect.stringMatching(/^w:/)])
  })
})
