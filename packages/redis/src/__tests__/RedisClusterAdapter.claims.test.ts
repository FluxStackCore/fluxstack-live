// A posse de um singleton no Redis: só quem a tem a apaga, e uma devolvida não volta pelo heartbeat (#62).
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import Redis from 'ioredis'
import { RedisClusterAdapter, type RedisClusterAdapterOptions } from '../RedisClusterAdapter'
import { REDIS_TEST_HOST, REDIS_TEST_PORT, redisAvailable } from './redis-available'

const REDIS_UP = await redisAvailable()

describe.skipIf(!REDIS_UP)('RedisClusterAdapter — posse', () => {
  let prefix: string
  const running: { adapter: RedisClusterAdapter; redis: Redis }[] = []
  const claim = () => running[0]!.redis.get(`${prefix}singleton:S`)

  async function start(options: Partial<RedisClusterAdapterOptions> = {}) {
    const redis = new Redis({ host: REDIS_TEST_HOST, port: REDIS_TEST_PORT })
    const adapter = new RedisClusterAdapter({ redis, prefix, heartbeatInterval: 60_000, ...options })
    await adapter.start()
    running.push({ adapter, redis })
    return { adapter, redis, heartbeat: () => (adapter as any).renewSingletonClaims() as Promise<void> }
  }
  beforeEach(() => {
    prefix = `claims-${Date.now()}-${Math.random()}:`
  })
  afterEach(async () => {
    for (const { adapter, redis } of running.splice(0)) {
      await adapter.shutdown()
      redis.disconnect()
    }
  })

  it.each(['releaseSingleton', 'shutdown'] as const)(
    '%s não apaga a posse que passou a outra instância',
    async (how) => {
      const [a, b] = [await start(), await start()]
      await a.adapter.claimSingleton('S', 'velho')
      await a.redis.del(`${prefix}singleton:S`) // expirou
      await b.adapter.claimSingleton('S', 'novo')
      await a.adapter[how]('S')
      expect(await claim()).toBe(`${b.adapter.instanceId}:novo`)
    },
  )

  /** Devolve a posse logo depois da resposta de `command`, no meio do heartbeat. */
  async function releaseDuring(a: Awaited<ReturnType<typeof start>>, command: 'get' | 'set') {
    const original = (a.redis as any)[command].bind(a.redis)
    ;(a.redis as any)[command] = async (...args: unknown[]) => {
      const reply = await original(...args)
      ;(a.redis as any)[command] = original
      await a.adapter.releaseSingleton('S')
      return reply
    }
    await a.heartbeat()
  }

  it.each([
    ['get', false],
    ['get', true],
    ['set', true],
  ] as const)('devolvida durante o %s do heartbeat (expirada: %s): não volta', async (command, expired) => {
    const a = await start()
    await a.adapter.claimSingleton('S', 'x')
    if (expired) await a.redis.del(`${prefix}singleton:S`)
    await releaseDuring(a, command)
    expect(await claim()).toBeNull()
    await a.heartbeat()
    expect(await claim()).toBeNull()
  })

  it('ler o estado recuperado falha depois da posse: ela é devolvida', async () => {
    const a = await start()
    a.adapter.loadSingletonState = async () => {
      throw new Error('redis fora')
    }
    await expect(a.adapter.claimSingleton('S', 'x')).rejects.toThrow('redis fora')
    expect(await claim()).toBeNull()
  })
})
