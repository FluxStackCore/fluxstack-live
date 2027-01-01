// O script do Redis que ordena uma sala compartilhada, comparado pedido a pedido com a versão em memória dos testes do
// core (shared-room-store.ts): o que os testes de lá garantem só vale se os dois fizerem o mesmo.
import { createRequire } from 'node:module'
import type { Redis as RedisClient } from 'ioredis'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { SharedRoomRequest } from '../../packages/core/src'
import { SharedRoomStoreFake } from '../../packages/core/src/__tests__/rooms/shared-room-store'
import { REDIS_TEST_PORT, redisAvailable } from '../../packages/redis/src/__tests__/redis-available'
import { RedisRoomAdapter } from '../../packages/redis/src/RedisRoomAdapter'

const REDIS_UP = await redisAvailable()
// O alias de `ioredis` desta suíte é o CommonJS, sem `new` no Node: o mesmo pacote, por aqui.
const { Redis } = createRequire(new URL('../../packages/redis/package.json', import.meta.url))('ioredis') as {
  Redis: typeof RedisClient
}
const doc = (state: object, written = false) =>
  JSON.stringify({ state, meta: {}, serverOnly: false, client: false, written, creator: '', ready: true })
const set = (w: string, q: number, field: string, value: unknown) =>
  JSON.stringify({ w, q, state: { [field]: [0, value] } })

/** O começo do id de uma sala é de quem a abriu; o resto, do Redis. */
const started = (life: string) => life.split(':')[0]

describe.skipIf(!REDIS_UP)('sala compartilhada no Redis', () => {
  let redis: RedisClient
  let adapter: RedisRoomAdapter
  let prefix: string

  beforeEach(() => {
    prefix = `store-${Date.now()}-${Math.random()}:`
    redis = new Redis({ port: REDIS_TEST_PORT })
    adapter = new RedisRoomAdapter({ redis, prefix, stateTtl: 60 })
  })
  afterEach(async () => {
    await adapter.shutdown()
    const keys = await redis.keys(`${prefix}*`)
    if (keys.length > 0) await redis.del(...keys)
    redis.disconnect()
  })

  const request = (writer: string, change: Partial<SharedRoomRequest> = {}): SharedRoomRequest => ({
    ...{ writer, after: 0, entries: [], seq: 1, wrote: false, members: 1, slots: 1, max: 0 },
    ...{ timeoutMs: 60_000, close: false, ...change },
  })
  const open = (id: string, state: object = {}) => ({ id, snapshot: doc(state), seqs: {} })

  it('responde e publica o mesmo que a versão em memória, em pedidos sorteados', async () => {
    let seed = 11
    const random = (n: number) => {
      seed = (seed * 1103515245 + 12345) % 2147483648
      return Math.floor((seed / 2147483648) * n)
    }
    const fake = new SharedRoomStoreFake()
    const other = fake.adapter()
    const heard: string[][] = [[], []]
    await adapter.subscribeSharedRoom('plain:x', (message) => message && heard[0]!.push(message))
    await other.subscribeSharedRoom!('plain:x', (message) => message && heard[1]!.push(message))

    // Cada um guarda o que sabe, e às vezes esquece: pede de novo, repete, volta atrás.
    const writers = Array.from({ length: 4 }, (_, i) => ({ id: `w${i}`, lives: ['', ''], after: 0, seq: 1, opened: 0 }))
    for (let step = 0; step < 600; step++) {
      const writer = writers[random(4)]!
      const opening = writer.lives[0] === '' || random(25) === 0
      const entries = opening
        ? []
        : Array.from({ length: random(4) }, (_, i) => set(writer.id, writer.seq + i, 'n', [step, {}, [], 'ç"/', i]))
      const close = !opening && random(25) === 0
      const change = request(writer.id, {
        after: random(6) ? writer.after : random(writer.after + 1),
        ...(opening
          ? { open: open(`${writer.id}-${random(8) ? ++writer.opened : writer.opened}`, { step }) }
          : { life: 'another' }),
        entries,
        seq: writer.seq,
        wrote: entries.length > 0,
        members: random(4),
        slots: random(6),
        max: random(3) ? 0 : 6,
        // 0: já conta como morto no pedido seguinte.
        timeoutMs: random(10) ? 600_000 : 0,
        ...(random(8) || opening ? {} : { snapshot: { version: writer.after, state: doc({ step }) } }),
        close,
      })
      const right = random(40) > 0
      const inRoom = (i: number) => (opening || !right ? change : { ...change, life: writer.lives[i] })
      const [{ compact: _, ...a }, { compact: __, ...b }] = [
        await adapter.syncSharedRoom('plain:x', inRoom(0)),
        await other.syncSharedRoom!('plain:x', inRoom(1)),
      ]
      expect({ ...a, life: started(a.life) }, `pedido ${step}`).toEqual({ ...b, life: started(b.life) })
      if (a.lost || close) Object.assign(writer, { lives: ['', ''], seq: 1 })
      else {
        // A resposta que se perde: o próximo pedido repete as mesmas mudanças.
        const lost = random(6) === 0
        Object.assign(writer, {
          lives: [a.life, b.life],
          ...(lost ? {} : { after: a.version, seq: writer.seq + entries.length }),
        })
        if (opening) writer.seq = (a.writers[writer.id]?.seq ?? 0) + 1
      }
    }
    await vi.waitFor(() => expect(heard[0]).toHaveLength(heard[1]!.length))
    const parse = (messages: string[]) =>
      messages.map((text) => {
        const message = JSON.parse(text.slice(text.indexOf(' '))) as { life: string }
        return [text.split(' ')[0], { ...message, life: started(message.life) }]
      })
    expect(parse(heard[0]!)).toEqual(parse(heard[1]!))
  })

  it('o mesmo `open` repetido acha a sala que começou; se o Redis perdeu tudo, a nova tem outro id', async () => {
    const again = request('a', { open: open('A') })
    const first = await adapter.syncSharedRoom('plain:x', again)
    expect(await adapter.syncSharedRoom('plain:x', again)).toEqual(first)
    await redis.del(`${prefix}shared:plain:x`)
    expect((await adapter.syncSharedRoom('plain:x', again)).life).not.toBe(first.life)
  })

  it('o log é encurtado, e quem ficou para trás recebe o estado inteiro', async () => {
    const { life } = await adapter.syncSharedRoom('plain:x', request('a', { open: open('A') }))
    const entries = Array.from({ length: 450 }, (_, i) => set('a', i + 1, 'n', i))
    const reply = await adapter.syncSharedRoom('plain:x', request('a', { life, entries, wrote: true }))
    expect([reply.version, reply.added, reply.compact]).toEqual([450, 450, true])
    const size = () => redis.hlen(`${prefix}shared:plain:x`)
    expect(await size()).toBeGreaterThan(450)
    const snapshot = { version: 440, state: doc({ n: 439 }, true) }
    await adapter.syncSharedRoom('plain:x', request('a', { life, after: 450, seq: 451, snapshot }))
    expect(await size()).toBeLessThan(25)
    const late = await adapter.syncSharedRoom('plain:x', request('b', { open: open('B') }))
    expect([late.life, late.snapshot?.version, late.entries.length]).toEqual([life, 440, 10])
    expect(await adapter.getPersistedState('x')).toEqual({ n: 449 })
  })

  it('o que a sala anterior deixou pode ser lido até a nova escrever; deletePersistedState apaga os dois', async () => {
    const first = set('a', 1, 'list', [])
    const a = await adapter.syncSharedRoom('class:x', request('a', { open: open('A', { n: 1 }) }))
    await adapter.syncSharedRoom('class:x', request('a', { life: a.life, entries: [first], wrote: true, close: true }))
    expect(await adapter.getPersistedState('x')).toEqual({ n: 1, list: [] })
    const b = await adapter.syncSharedRoom('class:x', request('b', { open: open('B', { n: 0 }) }))
    expect(await adapter.getPersistedState('x')).toEqual({ n: 1, list: [] })
    // Abriu e fechou sem escrever: o que vale segue sendo o da primeira.
    await adapter.syncSharedRoom('class:x', request('b', { life: b.life, close: true }))
    const c = await adapter.syncSharedRoom('class:x', request('c', { open: open('C', { n: 0 }) }))
    expect(await adapter.getPersistedState('x')).toEqual({ n: 1, list: [] })
    await adapter.syncSharedRoom('class:x', request('c', { life: c.life, entries: [set('c', 1, 'n', 5)], wrote: true }))
    expect(await adapter.getPersistedState('x')).toEqual({ n: 5 })
    expect(await redis.ttl(`${prefix}shared:class:x`)).toBeGreaterThan(50)
    expect(await adapter.deletePersistedState('x')).toBe(true)
    expect(await adapter.getPersistedState('x')).toBeNull()
  })
})
