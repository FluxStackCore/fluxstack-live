// #59, primeiro passo: `relayRoomEvents` com um processo por servidor, LiveServer, clientes e Redis de verdade.
import { spawn, type ChildProcess } from 'node:child_process'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { REDIS_TEST_PORT, redisAvailable } from '../../packages/redis/src/__tests__/redis-available'

const REDIS_UP = await redisAvailable()
const script = fileURLToPath(new URL('./room-events-server.mjs', import.meta.url))

interface View {
  seen: string[][]
  screens: number[]
  onEvent: number
  last: string
  count: number
}

const running: ChildProcess[] = []
let prefix: string

async function startServer({ relay = true, port = REDIS_TEST_PORT } = {}) {
  const args = [script, prefix, String(port), relay ? 'relay' : '']
  const child = spawn(process.execPath, args, { stdio: ['pipe', 'pipe', 'inherit'] })
  running.push(child)
  const waiting: { resolve: (value: unknown) => void; reject: (err: Error) => void }[] = []
  createInterface({ input: child.stdout }).on('line', (line) => {
    // O resto é log do servidor.
    if (line.startsWith('@')) waiting.shift()?.resolve(JSON.parse(line.slice(1)))
  })
  child.on('exit', () => {
    for (const { reject } of waiting.splice(0)) reject(new Error('o servidor do teste saiu'))
  })
  const read = () => new Promise<unknown>((resolve, reject) => waiting.push({ resolve, reject }))
  const run = async (name: string, options: object = {}) => {
    const answer = read()
    child.stdin.write(`${JSON.stringify({ name, ...options })}\n`)
    const value = await answer
    if (value && typeof value === 'object' && 'error' in value) throw new Error(String(value.error))
    return value
  }
  await read()
  return {
    child,
    open: () => run('open'),
    say: (member: number, texts: string[], last?: string) => run('say', { member, texts, last }),
    leave: (member: number) => run('leave', { member }),
    view: async () => (await run('view')) as View,
  }
}

beforeEach(() => {
  prefix = `events-${Date.now()}-${Math.random()}:`
})
afterEach(() => {
  for (const child of running.splice(0)) child.kill('SIGKILL')
})

describe.skipIf(!REDIS_UP)('eventos de sala entre servidores', () => {
  it('chegam uma vez a cada membro, na ordem de quem emitiu; onEvent só na origem; o estado não cruza', async () => {
    const [a, b] = await Promise.all([startServer(), startServer()])
    await a.open()
    await b.open()
    await b.open() // sem pausa: quando o join termina, já recebe
    const sent = Array.from({ length: 200 }, (_, i) => `a${i}`)
    await a.say(0, sent, 'de A')
    await vi.waitFor(async () => expect((await b.view()).seen[1]).toHaveLength(200), 5000)
    expect(await b.view()).toEqual({ seen: [sent, sent], screens: [200, 200], onEvent: 0, last: '', count: 2 })
    expect(await a.view()).toEqual({ seen: [[]], screens: [0], onEvent: 200, last: 'de A', count: 1 })
  })

  it('sem a opção, só roomPubSub: nada chega ao outro servidor', async () => {
    const [a, b, c] = await Promise.all([startServer(), startServer({ relay: false }), startServer()])
    for (const server of [a, b, c]) await server.open()
    await a.say(0, ['oi'])
    // Quando chega a C, B também já teria recebido: o Redis entrega a todos juntos.
    await vi.waitFor(async () => expect((await c.view()).seen).toEqual([['oi']]), 5000)
    expect(await b.view()).toMatchObject({ seen: [[]], screens: [0] })
  })

  it('um servidor morre e os outros seguem; quem saiu da sala não recebe mais', async () => {
    const [a, b, c] = await Promise.all([startServer(), startServer(), startServer()])
    for (const server of [a, b, c, c]) await server.open()
    a.child.kill('SIGKILL')
    await b.say(0, ['um'])
    await vi.waitFor(async () => expect((await c.view()).seen).toEqual([['um'], ['um']]), 5000)
    await c.leave(0)
    await b.say(0, ['dois'])
    await vi.waitFor(async () => expect((await c.view()).seen[1]).toEqual(['um', 'dois']), 5000)
    expect((await c.view()).screens).toEqual([1, 2])
  })
})

describe('sem Redis', () => {
  it('a entrada na sala espera um pouco e segue', async () => {
    const a = await startServer({ port: 1 })
    const start = Date.now()
    await a.open()
    expect(Date.now() - start).toBeLessThan(8000)
    await a.open()
    await a.say(0, ['oi'])
    expect((await a.view()).seen).toEqual([[], ['oi']])
  })
})
