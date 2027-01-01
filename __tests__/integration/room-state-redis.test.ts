// #59: `shareRoomState` com um processo por servidor, LiveServer, clientes e Redis de verdade.
import { spawn, type ChildProcess } from 'node:child_process'
import { createRequire } from 'node:module'
import { createServer, type Server, type Socket, connect } from 'node:net'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'
import type { Redis as RedisClient } from 'ioredis'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { REDIS_TEST_HOST, REDIS_TEST_PORT, redisAvailable } from '../../packages/redis/src/__tests__/redis-available'
import { RedisRoomAdapter } from '../../packages/redis/src/RedisRoomAdapter'

const REDIS_UP = await redisAvailable()
const script = fileURLToPath(new URL('./room-state-server.mjs', import.meta.url))
// O alias de `ioredis` desta suíte é o CommonJS, sem `new` no Node: o mesmo pacote, por aqui.
const { Redis } = createRequire(new URL('../../packages/redis/package.json', import.meta.url))('ioredis') as {
  Redis: typeof RedisClient
}

type Fields = Record<string, unknown>
interface ChatState {
  messages: { id: string }[]
  lines: string[]
  people: Fields
  n: number
}
interface View {
  state: ChatState
  screens: ChatState[]
  heard: string[][]
  joins: ({ count: number } | null)[]
  count: number
  board: Fields
  boards: Fields[]
  seen: string
  saved: ChatState | null
  calls: string[]
}

const running: ChildProcess[] = []
let prefix: string

async function startServer({ share = true, port = REDIS_TEST_PORT } = {}) {
  const child = spawn(process.execPath, [script, prefix, String(port), share ? '' : 'off'], {
    stdio: ['pipe', 'pipe', 'inherit'],
  })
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
    run,
    open: (password?: string) => run('open', { password }),
    call: (action: string, payload: object, member = 0) => run('call', { member, action, payload }),
    say: (...ids: string[]) => run('call', { member: 0, action: 'say', payload: { ids } }),
    view: async () => (await run('view')) as View,
  }
}
type TestServer = Awaited<ReturnType<typeof startServer>>
const startServers = (count: number, options?: Parameters<typeof startServer>[0]) =>
  Promise.all(Array.from({ length: count }, () => startServer(options)))

/** O estado que o Redis tem, lido como um app leria. */
async function savedState(port = REDIS_TEST_PORT) {
  const redis = new Redis({ port })
  const adapter = new RedisRoomAdapter({ redis, prefix })
  ;(adapter as unknown as { shares: boolean }).shares = true
  try {
    return await adapter.getPersistedState<ChatState>('chat:x')
  } finally {
    await adapter.shutdown()
    redis.disconnect()
  }
}

/** Espera até servidores, navegadores e Redis terem o mesmo, e devolve. */
async function converged(servers: TestServer[], check: (state: ChatState) => void, timeout = 15_000) {
  let state!: ChatState
  await vi.waitFor(async () => {
    const views = await Promise.all(servers.map((server) => server.view()))
    state = views[0]!.state
    check(state)
    for (const view of views) for (const other of [view.state, ...view.screens]) expect(other).toEqual(state)
    expect(await savedState()).toEqual(state)
  }, timeout)
  return state
}
const ids = ({ messages }: ChatState) => messages.map(({ id }) => id)

/** Entre um servidor e o Redis: corta a conexão e recusa as novas, sem mexer no Redis dos outros testes. */
async function redisProxy() {
  const sockets = new Set<Socket>()
  let up = true
  const server: Server = createServer((socket) => {
    if (!up) return socket.destroy()
    const redis = connect({ host: REDIS_TEST_HOST, port: REDIS_TEST_PORT })
    for (const side of [socket, redis]) {
      sockets.add(side)
      side.on('error', () => {})
      side.on('close', () => {
        sockets.delete(side)
        socket.destroy()
        redis.destroy()
      })
    }
    socket.pipe(redis).pipe(socket)
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address() as { port: number }
  proxies.push(() => {
    for (const socket of sockets) socket.destroy()
    server.close()
  })
  return {
    port,
    down() {
      up = false
      for (const socket of sockets) socket.destroy()
    },
    up() {
      up = true
    },
  }
}
const proxies: (() => void)[] = []

beforeEach(() => {
  prefix = `state-${Date.now()}-${Math.random()}:`
})
afterEach(() => {
  for (const child of running.splice(0)) child.kill('SIGKILL')
  for (const close of proxies.splice(0)) close()
})

describe.skipIf(!REDIS_UP)('estado de sala entre servidores', () => {
  it('mensagem, mudança de estado e entrada de um lado são vistas do outro', async () => {
    const [a, b] = (await startServers(2)) as [TestServer, TestServer]
    await a.open()
    await a.say('antes')
    await b.open()
    // O `join()` de B só termina com o estado que A já tinha.
    expect(ids((await b.view()).screens[0]!)).toEqual(['antes'])
    await Promise.all([a.say('from A'), b.say('from B')])
    await a.call('set', { state: { n: 5, game: { turn: 'ana' } } })
    const state = await converged([a, b], (state) => {
      expect(ids(state).sort()).toEqual(['antes', 'from A', 'from B'])
      expect(state).toMatchObject({ n: 5, game: { turn: 'ana' } })
    })
    expect(Object.keys(state.people)).toHaveLength(2)
    await vi.waitFor(async () => {
      const [fromA, fromB] = await Promise.all([a.view(), b.view()])
      expect([fromA.count, fromB.count, fromA.joins[0]]).toMatchObject([2, 2, { count: 2 }])
      // O evento de `emitWithState` chega depois do estado de que fala.
      expect([fromA.heard, fromB.heard].map(([heard]) => heard!.includes('from A true'))).toEqual([true, true])
      expect([fromA.heard, fromB.heard].map(([heard]) => heard!.includes('from B true'))).toEqual([true, true])
    }, 5000)
  })

  it('três servidores escrevendo ao mesmo tempo terminam iguais, sem perder mensagens', async () => {
    const servers = await startServers(3)
    for (const server of servers) await Promise.all([server.open(), server.open()])
    const writes = servers.flatMap((server, i) =>
      [0, 1].map((member) => server.call('random', { seed: 1000 + i * 10 + member, count: 120 }, member)),
    )
    const added = (await Promise.all(writes)) as { messages: string[]; lines: string[] }[]
    await converged(servers, (state) => {
      expect(Object.keys(state.people)).toHaveLength(6)
      for (const list of ['messages', 'lines'] as const) {
        const all = list === 'lines' ? state.lines : ids(state)
        expect(all).toHaveLength(added.reduce((sum, mine) => sum + mine[list].length, 0))
        // De cada um, tudo, na ordem em que escreveu.
        for (const mine of added) expect(all.filter((id) => mine[list].includes(id))).toEqual(mine[list])
      }
    })
  })

  it('a sala sem classe: o navegador escreve, menos `$`; e não se mistura com a de classe', async () => {
    const [a, b] = (await startServers(2)) as [TestServer, TestServer]
    await a.run('board', { initial: { draw: [], $owner: 'eu' } })
    await b.run('board', { initial: { draw: ['do B'] } })
    await a.open()
    await Promise.all([
      a.run('draw', { member: 0, state: { draw: ['a'], last: 'a', $owner: 'a' } }),
      b.run('draw', { member: 0, state: { size: 3, last: 'b' } }),
    ])
    await vi.waitFor(async () => {
      const [x, y] = await Promise.all([a.view(), b.view()])
      // No mesmo campo, vale um dos dois, o mesmo para todos.
      expect(x.board).toEqual({ draw: ['a'], size: 3, last: expect.stringMatching(/^[ab]$/) })
      for (const board of [y.board, ...x.boards, ...y.boards]) expect(board).toEqual(x.board)
    }, 5000)
  })

  it('senha, limite de pessoas, clientEvents e estado só do servidor valem nos dois', async () => {
    const [a, b] = (await startServers(2)) as [TestServer, TestServer]
    await a.open()
    await b.open()
    await a.call('lock', { password: 'segredo' })
    await vi.waitFor(async () => expect(await b.open()).toBe('Join rejected by room'), 5000)
    expect(await b.open('segredo')).toBe('in')
    const joins = await Promise.all([a, b, a, b, a, b].map((server) => server.open('segredo')))
    expect(joins.sort()).toEqual(['Room is full', 'Room is full', 'Room is full', 'in', 'in', 'in'])
    await b.run('forge', { member: 0 })
    await a.say('depois')
    await converged([a, b], (state) => expect([state.n, ids(state)]).toEqual([0, ['depois']]))
    const views = await Promise.all([a.view(), b.view()])
    expect(views.map(({ count }) => count)).toEqual([6, 6])
    for (const view of views) {
      expect(JSON.stringify([view.screens, view.seen])).not.toMatch(/segredo|password/)
      expect(view.heard.flat()).not.toContain('forged false')
    }
  })

  it('um servidor morto deixa de contar; quem chega depois recebe tudo', async () => {
    const [a, b] = (await startServers(2)) as [TestServer, TestServer]
    for (const server of [a, a, b]) await server.open()
    await a.say('de A')
    await converged([a, b], (state) => expect(ids(state)).toEqual(['de A']))
    a.child.kill('SIGKILL')
    await b.say('de B')
    const c = await startServer()
    expect(await c.open()).toBe('in')
    await converged([b, c], (state) => expect(ids(state)).toEqual(['de A', 'de B']))
    await vi.waitFor(async () => {
      expect([await b.view(), await c.view()].map(({ count }) => count)).toEqual([2, 2])
    }, 10_000)
  })

  it('desligar com shutdown tira as pessoas de lá; fechada em todos, a sala recomeça e o que ficou pode ser lido', async () => {
    const [a, b] = (await startServers(2)) as [TestServer, TestServer]
    await a.open()
    await b.open()
    await a.say('fica')
    await a.run('stop')
    await converged([b], (state) => expect([ids(state), Object.keys(state.people).length]).toEqual([['fica'], 1]))
    // A contagem vem em outra mensagem, que pode chegar depois do estado.
    await vi.waitFor(async () => expect((await b.view()).count).toBe(1), 5000)
    await b.run('stop')
    expect(ids((await savedState())!)).toEqual(['fica'])
    const c = await startServer()
    await c.open()
    const view = await c.view()
    expect([ids(view.state), ids(view.saved!), view.calls]).toEqual([[], ['fica'], ['onCreate']])
  })

  it('mensagens perdidas: o servidor percebe o buraco e pede o que falta', async () => {
    const [a, b] = (await startServers(2)) as [TestServer, TestServer]
    await a.open()
    await b.open()
    for (let i = 0; i < 20; i++) {
      if (i % 5 === 0) await b.run('hang')
      await a.say(`m${i}`)
    }
    await converged([a, b], (state) => expect(ids(state)).toEqual(Array.from({ length: 20 }, (_, i) => `m${i}`)))
  })

  it('Redis fora do ar e de volta: as escritas seguem, a entrada não trava, e tudo se junta', async () => {
    const proxy = await redisProxy()
    const [a, b] = [await startServer({ port: proxy.port }), await startServer()]
    await a.open()
    await b.open()
    await a.say('antes')
    await converged([a, b], (state) => expect(ids(state)).toEqual(['antes']))
    proxy.down()
    await a.say('a1', 'a2')
    await b.say('b1')
    expect(ids((await a.view()).screens[0]!)).toEqual(['antes', 'a1', 'a2'])
    const start = Date.now()
    expect(await a.open()).toBe('in')
    expect(Date.now() - start).toBeLessThan(4000)
    proxy.up()
    await converged([a, b], (state) => {
      expect(ids(state)).toEqual(['antes', 'b1', 'a1', 'a2'])
      expect(Object.keys(state.people)).toHaveLength(3)
    })
    expect((await b.view()).count).toBe(3)
  })

  it('o Redis perde tudo: os servidores ficam iguais outra vez', async () => {
    const servers = await startServers(2)
    for (const server of servers) await server.open()
    await servers[0]!.say('m')
    await converged(servers, (state) => expect(ids(state)).toEqual(['m']))
    const redis = new Redis({ port: REDIS_TEST_PORT })
    await redis.del(`${prefix}shared:class:chat:x`)
    redis.disconnect()
    await Promise.all(servers.map((server, i) => server.say(`depois ${i}`)))
    await converged(servers, (state) => expect(ids(state).sort()).toEqual(['depois 0', 'depois 1', 'm']))
  })

  it('deploy aos poucos: um servidor sem a opção fica com o estado dele, e não estraga o dos outros', async () => {
    const [a, b, old] = [await startServer(), await startServer(), await startServer({ share: false })]
    for (const server of [a, b, old]) await server.open()
    await Promise.all([a.say('a'), b.say('b'), old.say('old')])
    await converged([a, b], (state) => expect(ids(state).sort()).toEqual(['a', 'b']))
    const view = await old.view()
    expect([ids(view.state), view.count]).toEqual([['old'], 1])
    expect((await a.view()).count).toBe(2)
  })
})
