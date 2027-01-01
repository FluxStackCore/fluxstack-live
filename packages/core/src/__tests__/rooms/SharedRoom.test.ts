// `shareRoomState`: uma sala em vários servidores. Com Redis e um processo por servidor:
// __tests__/integration/room-state-redis.test.ts. Sorteio: SharedRoom.fuzz.test.ts.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { LiveRoom, type LiveRoomClass, type RoomJoinContext, type RoomLeaveContext } from '../../rooms/LiveRoom'
import type { IRoomPubSubAdapter } from '../../rooms/adapters'
import { createServer, type Server } from './shared-room-servers'
import { SharedRoomStoreFake, type Net } from './shared-room-store'

interface State {
  messages: string[]
  people: Record<string, number>
  round: number
}
let hooks: string[]
/** O que o banco de um app responderia, para o `onCreate`. */
let database: Promise<number>

class Chat extends LiveRoom<State, { password: string | null; banned: string[] }> {
  static roomName = 'chat'
  static defaultState: State = { messages: [], people: {}, round: 0 }
  static defaultMeta = { password: null, banned: [] }
  async onCreate() {
    this.meta.password = 'from-database'
    const round = await database
    this.setState({ round })
    hooks.push('onCreate')
  }
  onJoin({ componentId, payload }: RoomJoinContext) {
    hooks.push(`join ${componentId}`)
    const { password, banned } = this.meta
    if (password !== (payload as { password?: string } | undefined)?.password || banned.includes(componentId))
      return false
    this.setState({ people: { ...this.state.people, [componentId]: 1 } })
  }
  onLeave({ componentId }: RoomLeaveContext) {
    const { [componentId]: _, ...people } = this.state.people
    this.setState({ people })
  }
  onDestroy() {
    hooks.push('onDestroy')
    this.setState({ messages: [], round: -1 })
    this.meta.password = null
  }
  say(text: string) {
    this.setState({ messages: [...this.state.messages, text] })
  }
  async ban(id: string) {
    await Promise.resolve()
    this.meta.banned.push(id)
  }
}
let checking: Promise<void> | undefined
class Vault extends LiveRoom<{ secret: string }, { banned: string[] }> {
  static roomName = 'vault'
  static defaultState = { secret: '' }
  static defaultMeta = { banned: [] }
  async onJoin({ componentId }: RoomJoinContext) {
    const { banned } = this.meta
    const allowed = !banned.includes(componentId)
    await checking
    return allowed ? undefined : false
  }
}
class Duel extends LiveRoom<{ n: number }> {
  static roomName = 'duel'
  static defaultState = { n: 0 }
  static $options = { maxMembers: 2 }
}
const payload = { password: 'from-database' }

let store: SharedRoomStoreFake
let warnings: string[]
const servers: Server[] = []
const open = (pubsub: IRoomPubSubAdapter = store.adapter(), rooms: LiveRoomClass[] = [Chat, Duel, Vault]) => {
  const server = createServer(pubsub, rooms)
  servers.push(server)
  return server
}
const settle = (ms = 0) => vi.advanceTimersByTimeAsync(ms)
async function enter(
  server: Server,
  id: string,
  room = 'chat:1',
  options: Parameters<Server['join']>[2] = { payload },
) {
  const { browser, done } = server.join(id, room, options)
  await settle()
  await done
  await settle()
  return browser
}

beforeEach(() => {
  vi.useFakeTimers()
  hooks = []
  warnings = []
  database = Promise.resolve(7)
  checking = undefined
  store = new SharedRoomStoreFake()
  vi.spyOn(console, 'warn').mockImplementation((text: unknown) => void warnings.push(String(text)))
})
afterEach(async () => {
  for (const server of servers.splice(0)) {
    const closing = server.close()
    await settle(5000)
    await closing
  }
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe('a mesma sala em dois servidores', () => {
  it('estado, contagem e avisos de entrada e saída são de todos', async () => {
    const [a, b] = [open(), open()]
    const ana = await enter(a, 'ana')
    const bia = await enter(b, 'bia')
    expect(ana.frames.filter(({ event }) => event === '$sub:join')).toEqual([
      { event: '$sub:join', data: { subscriberId: 'bia', count: 2 } },
    ])
    a.room<Chat>('chat:1').say('a')
    b.room<Chat>('chat:1').say('b')
    await settle()
    for (const state of [a.state('chat:1'), b.state('chat:1'), ana.state, bia.state]) {
      expect(state).toEqual({ messages: ['a', 'b'], people: { ana: 1, bia: 1 }, round: 7 })
    }
    expect([a, b].map((server) => server.room<Chat>('chat:1').memberCount)).toEqual([2, 2])
    await b.manager.leaveRoom('bia', 'chat:1')
    await settle()
    expect(ana.frames.at(-1)).toEqual({ event: '$sub:leave', data: { subscriberId: 'bia', count: 1 } })
    expect(ana.state).toMatchObject({ people: { ana: 1 } })
  })

  it('sala com classe em um servidor e sem classe no outro não se misturam', async () => {
    const [a, plain] = [open(), open(undefined, [])]
    await enter(a, 'ana')
    const bob = await enter(plain, 'bob', 'chat:1', { initial: { messages: ['forjada'] } })
    plain.write('bob', 'chat:1', { round: 99 })
    await settle()
    expect(a.state('chat:1')).toMatchObject({ messages: [], round: 7 })
    expect(bob.state).toEqual({ messages: ['forjada'], round: 99 })
    expect([a, plain].map((server) => server.manager.getMemberCount('chat:1'))).toEqual([1, 1])
  })

  it('cada aplicação muda a sua cópia, e a identidade de `state` e `meta` fica', async () => {
    const [a, b] = [open(), open()]
    await enter(a, 'ana')
    await enter(b, 'bia')
    const { state, meta } = b.room<Chat>('chat:1')
    a.room<Chat>('chat:1').say('oi')
    await a.room<Chat>('chat:1').ban('x')
    await settle(1000)
    expect([state.messages, meta.banned]).toEqual([['oi'], ['x']])
    state.messages.push('fora do setState')
    b.manager.setRoomState('chat:1', { messages: [...state.messages] })
    await settle()
    expect(a.state('chat:1').messages).toEqual(['oi', 'fora do setState'])
  })
})

describe('o que um sorteio achou', () => {
  it('o Redis perde tudo quando um servidor ia encurtar o log: o estado antigo não passa por cima do novo', async () => {
    let deaf = false
    store = new SharedRoomStoreFake({ deliver: (link, run) => void (deaf && link.endsWith('messages') ? 0 : run()) }, 8)
    const [a, b] = [open(), open()]
    await enter(a, 'ana')
    const bia = await enter(b, 'bia')
    a.room<Chat>('chat:1').say('a')
    await settle()
    store.rooms.clear()
    deaf = true
    for (let i = 0; i < 8; i++) {
      b.room<Chat>('chat:1').say(`b${i}`)
      await settle()
    }
    deaf = false
    a.room<Chat>('chat:1').say('fim')
    await settle(2000)
    const messages = ['a', ...Array.from({ length: 8 }, (_, i) => `b${i}`), 'fim']
    for (const state of [a.state('chat:1'), b.state('chat:1'), bia.state]) expect(state).toMatchObject({ messages })
  })

  it('a resposta do `open` se perde e o Redis também: a sala repetida é outra', async () => {
    let lose = false
    store = new SharedRoomStoreFake({
      deliver: (link, run, fail) => (lose && link === 'a answers' ? fail?.() : run()),
    })
    const [a, b] = [open(store.adapter('a')), open(store.adapter('b'))]
    await enter(a, 'ana')
    await enter(b, 'bia')
    store.rooms.clear()
    a.room<Chat>('chat:1').say('a')
    await Promise.resolve()
    lose = true
    await settle(300)
    b.room<Chat>('chat:1').say('b')
    await settle(1200)
    store.rooms.clear()
    lose = false
    await settle(8000)
    b.room<Chat>('chat:1').say('fim')
    await settle(2000)
    expect(a.state('chat:1')).toEqual(b.state('chat:1'))
    // O que só um servidor tinha quando o Redis perdeu tudo pode sumir; o que ele escreve depois, não.
    expect(a.state('chat:1').messages).toEqual(expect.arrayContaining(['a', 'fim']))
  })

  it('`meta` mudado aqui e ainda não visto não se perde com o que vem do outro', async () => {
    const [a, b] = [open(), open()]
    await enter(a, 'ana')
    await enter(b, 'bia')
    const { meta } = a.room<Chat>('chat:1')
    await settle()
    b.room<Chat>('chat:1').meta.banned.push('caio')
    meta.banned.push('eva')
    await settle(1200)
    for (const server of [a, b]) expect(server.room<Chat>('chat:1').meta.banned).toEqual(['caio', 'eva'])
  })
})

describe('onCreate e onDestroy', () => {
  it('semeia uma vez; o segundo servidor espera o onCreate do primeiro', async () => {
    let answer!: (round: number) => void
    database = new Promise((resolve) => (answer = resolve))
    const [a, b] = [open(), open()]
    const ana = a.join('ana', 'chat:1', { payload })
    await settle()
    const bia = b.join('bia', 'chat:1', { payload })
    await settle(500)
    expect([ana.browser.state, bia.browser.state]).toEqual([undefined, undefined])
    answer(3)
    await settle()
    await Promise.all([ana.done, bia.done])
    expect([ana.browser.state, bia.browser.state]).toMatchObject([{ round: 3 }, { round: 3 }])

    a.manager.setRoomState('chat:1', { round: 50 })
    a.room<Chat>('chat:1').meta.password = 'nova'
    await settle()
    database = Promise.resolve(8)
    const c = open()
    const caio = await enter(c, 'caio', 'chat:1', { payload: { password: 'nova' } })
    expect(caio.state).toMatchObject({ round: 50 })
    expect(c.room<Chat>('chat:1').meta).toEqual({ password: 'nova', banned: [] })
    expect([a, b].map((server) => server.room<Chat>('chat:1').meta.password)).toEqual(['nova', 'nova'])
    expect(hooks.filter((hook) => hook === 'onCreate')).toHaveLength(3)
  })

  it('quem abriu morre no meio do onCreate: outro toma o lugar', async () => {
    database = new Promise(() => {})
    const a = open(store.adapter('dies'))
    void a.join('ana', 'chat:1', { payload })
    await settle()
    store.kill('dies')
    database = Promise.resolve(4)
    const b = open()
    const { browser, done } = b.join('bia', 'chat:1', { payload })
    await settle(6000)
    await done
    expect(browser.state).toMatchObject({ round: 4 })
    servers.splice(servers.indexOf(a), 1)
  })

  it('fechar em um servidor não muda a sala que segue no outro; fechada em todos, a próxima começa do zero', async () => {
    const [a, b] = [open(), open()]
    await enter(a, 'ana')
    const bia = await enter(b, 'bia')
    b.room<Chat>('chat:1').say('oi')
    await a.manager.leaveRoom('ana', 'chat:1')
    await settle(5 * 60_000 + 100)
    expect(hooks.filter((hook) => hook === 'onDestroy')).toHaveLength(1)
    expect(a.room('chat:1')).toBeUndefined()
    expect(bia.state).toEqual({ messages: ['oi'], people: { bia: 1 }, round: 7 })
    expect(b.room<Chat>('chat:1').meta.password).toBe('from-database')

    await b.manager.leaveRoom('bia', 'chat:1')
    await settle(5 * 60_000 + 100)
    expect((await enter(a, 'ana')).state).toEqual({ messages: [], people: { ana: 1 }, round: 7 })
  })
})

describe('regras de acesso', () => {
  it('a senha trocada em um servidor vale na entrada do outro, mesmo sem a mensagem ter chegado', async () => {
    const quiet: Net = { deliver: (link, run) => (link.endsWith('messages') ? undefined : run()) }
    store = new SharedRoomStoreFake(quiet)
    const [a, b] = [open(), open()]
    await enter(a, 'ana')
    await enter(b, 'bia')
    a.room<Chat>('chat:1').meta.password = 'nova'
    await settle()
    expect((await enter(b, 'eva')).rejected).toBe('Join rejected by room')
    expect((await enter(b, 'caio', 'chat:1', { payload: { password: 'nova' } })).state).toBeDefined()
  })

  it('`meta` não vai para navegador nenhum', async () => {
    const [a, b] = [open(), open()]
    const [ana, bia] = [await enter(a, 'ana'), await enter(b, 'bia')]
    a.room<Chat>('chat:1').meta.password = 'segredo'
    await a.room<Chat>('chat:1').ban('x')
    await settle(1000)
    expect(b.room<Chat>('chat:1').meta).toEqual({ password: 'segredo', banned: ['x'] })
    const seen = JSON.stringify([ana, bia])
    for (const word of ['segredo', 'password', 'banned', 'from-database']) expect(seen).not.toContain(word)
  })

  it('o que um navegador grava com `$` é ignorado em todos', async () => {
    const [a, b] = [open(), open()]
    await enter(a, 'ana', 'sala', { initial: { n: 1, $admin: 'ana' } })
    const bia = await enter(b, 'bia', 'sala', {})
    a.manager.setRoomState('sala', { $limit: 5 })
    b.write('bia', 'sala', { n: 2, $limit: 99, $admin: 'bia' })
    await settle()
    expect([a.state('sala'), b.state('sala'), bia.state]).toEqual(Array(3).fill({ n: 2, $limit: 5 }))
  })

  it('estado só do servidor, pedido em um, vale no outro; a escrita que chega depois não entra', async () => {
    const waiting: (() => void)[] = []
    let hold = false
    store = new SharedRoomStoreFake({
      deliver: (link, run) => (hold && link.endsWith('messages') ? void waiting.push(run) : run()),
    })
    const [a, b] = [open(), open()]
    const bob = await enter(b, 'bob', 'mesa', { initial: { dono: 'bob' } })
    expect(b.write('bob', 'mesa', { pontos: 1 })).toBe(true)
    await settle()
    hold = true
    await enter(a, 'ana', 'mesa', { initial: { pontos: 0 }, options: { serverOnlyState: true } })
    // O aviso ainda não chegou a B, que aceita.
    expect(b.write('bob', 'mesa', { pontos: 1000 })).toBe(true)
    await settle()
    for (const run of waiting.splice(0)) run()
    await settle(2000)
    for (const state of [a.state('mesa'), b.state('mesa')]) expect(state).toEqual({ pontos: 0 })
    expect(bob.state).toEqual({ pontos: 0, dono: null })
    expect(b.write('bob', 'mesa', { pontos: 1000 })).toBe(false)
  })

  it('maxMembers conta todos os servidores, também em entradas ao mesmo tempo; quem sai libera o lugar', async () => {
    const all = [open(), open(), open()]
    const joins = all.flatMap((server, i) => [0, 1].map((n) => server.join(`m${i}${n}`, 'duel:1')))
    await settle(3000)
    await Promise.all(joins.map(({ done }) => done))
    const inside = joins.filter(({ browser }) => browser.state)
    expect(inside).toHaveLength(2)
    for (const { browser } of joins) if (!browser.state) expect(browser.rejected).toBe('Room is full')
    const { id } = inside[0]!.browser
    await all[Number(id[1])]!.manager.leaveRoom(id, 'duel:1')
    await settle()
    expect((await enter(all[2]!, 'nova', 'duel:1', {})).state).toBeDefined()
    expect((await enter(all[1]!, 'outra', 'duel:1', {})).rejected).toBe('Room is full')
  })

  it('campo de `meta` que não é JSON fica em cada servidor, com um aviso', async () => {
    const a = open()
    await enter(a, 'ana')
    const meta = a.room<Chat>('chat:1').meta as unknown as Record<string, unknown>
    meta.timer = () => {}
    await settle(2000)
    expect(typeof meta.timer).toBe('function')
    expect(warnings.filter((text) => text.includes('meta.timer of Chat stays on each server'))).toHaveLength(1)
  })
})

describe('sem o Redis', () => {
  /** O adapter de um servidor que perde e recupera o contato. */
  function unstable() {
    const adapter = store.adapter()
    const link = { up: true }
    const guard =
      <A extends unknown[], R>(call: (...args: A) => Promise<R>) =>
      (...args: A): Promise<R> =>
        link.up ? call(...args) : Promise.reject(new Error('down'))
    const pubsub = {
      ...adapter,
      syncSharedRoom: guard(adapter.syncSharedRoom!),
      subscribeSharedRoom: guard((key: string, handler: (message?: string) => void) =>
        adapter.subscribeSharedRoom!(key, (message) => link.up && handler(message)),
      ),
    }
    return { link, pubsub }
  }

  it('as escritas seguem nos dois lados e se juntam na volta', async () => {
    const { link, pubsub } = unstable()
    const [a, b] = [open(pubsub), open()]
    const ana = await enter(a, 'ana')
    const bia = await enter(b, 'bia')
    link.up = false
    a.room<Chat>('chat:1').say('a1')
    b.room<Chat>('chat:1').say('b1')
    await settle(1000)
    a.room<Chat>('chat:1').say('a2')
    expect(ana.state!.messages).toEqual(['a1', 'a2'])
    link.up = true
    await settle(6000)
    for (const state of [a.state('chat:1'), b.state('chat:1'), ana.state, bia.state]) {
      expect(state!.messages).toEqual(['b1', 'a1', 'a2'])
    }
    expect(warnings.filter((text) => text.includes('does not follow the other servers'))).toHaveLength(1)
  })

  it('muitas escritas na queda viram poucas, e nenhuma mensagem se perde', async () => {
    const { link, pubsub } = unstable()
    const [a, b] = [open(pubsub), open()]
    await enter(a, 'ana')
    await enter(b, 'bia')
    link.up = false
    const said = Array.from({ length: 1000 }, (_, i) => `a${i}`)
    for (const text of said) a.room<Chat>('chat:1').say(text)
    b.room<Chat>('chat:1').say('b')
    await settle(100)
    link.up = true
    await settle(6000)
    expect(b.state('chat:1').messages).toEqual(['b', ...said])
    expect(a.state('chat:1')).toEqual(b.state('chat:1'))
    expect([...store.rooms.values()][0]!.version).toBeLessThan(300)
  })

  it('quem entrou com as regras antigas é conferido na volta, antes de ver o que é dos outros', async () => {
    const { link, pubsub } = unstable()
    const [a, b] = [open(pubsub), open()]
    await enter(b, 'bia')
    b.room<Chat>('chat:1').meta.password = 'nova'
    b.room<Chat>('chat:1').say('só para quem tem a senha')
    await settle()
    link.up = false
    const start = Date.now()
    const eva = await enter(a, 'eva')
    const caio = await enter(a, 'caio', 'chat:1', { payload: { password: 'from-database' } })
    expect([Date.now() - start, eva.state, caio.state]).toMatchObject([0, {}, {}])
    b.room<Chat>('chat:1').meta.password = 'from-database'
    b.room<Chat>('chat:1').meta.banned = ['eva']
    await settle()
    link.up = true
    await settle(6000)
    expect(a.evicted).toEqual(['eva'])
    expect(JSON.stringify(eva)).not.toContain('só para')
    expect(caio.state).toEqual({ messages: ['só para quem tem a senha'], people: { bia: 1, caio: 1 }, round: 7 })
    expect(a.state('chat:1')).toEqual(caio.state)
    expect(a.manager.getMemberCount('chat:1')).toBe(2)
  })

  it('o Redis volta com um onJoin pela metade: a pessoa passa pelas regras novas', async () => {
    const { link, pubsub } = unstable()
    const [a, b] = [open(pubsub), open()]
    await enter(b, 'bia', 'vault:1', {})
    b.room<Vault>('vault:1').meta.banned = ['eva']
    b.manager.setRoomState('vault:1', { secret: 'cofre' })
    await settle()
    link.up = false
    let finish!: () => void
    checking = new Promise((resolve) => (finish = resolve))
    const [eva, ana] = ['eva', 'ana'].map((id) => a.join(id, 'vault:1', {}))
    await settle(100)
    link.up = true
    await settle(6000)
    finish()
    await settle(100)
    await Promise.all([eva!.done, ana!.done])
    expect([eva!.browser.rejected, eva!.browser.state]).toEqual(['Join rejected by room', undefined])
    expect(ana!.browser.state).toEqual({ secret: 'cofre' })
    expect([a, b].map((server) => server.manager.getMemberCount('vault:1'))).toEqual([2, 2])
  })

  it('um evento que chega antes da conferência não vai para quem não pode mais estar na sala', async () => {
    const { link, pubsub } = unstable()
    const relays = new Set<(event: string, data: unknown) => void>()
    const relay = {
      publish: async (channel: string, event: string, data: unknown) => {
        if (channel.startsWith('$events')) for (const handler of relays) handler(event, data)
      },
      subscribe: async (channel: string, handler: (event: string, data: unknown) => void) => {
        if (channel.startsWith('$events')) relays.add(handler)
        return () => relays.delete(handler)
      },
    }
    const options = { shareState: { serverTimeoutMs: 3000 }, relayEvents: true }
    const a = createServer({ ...pubsub, ...relay }, [Chat], options)
    const b = createServer({ ...store.adapter(), ...relay }, [Chat], options)
    servers.push(a, b)
    await enter(b, 'bia')
    b.room<Chat>('chat:1').meta.banned = ['eva']
    await settle()
    link.up = false
    const [eva, ana] = [await enter(a, 'eva'), await enter(a, 'ana')]
    b.manager.emitToRoom('chat:1', 'msg', 'oi')
    await settle(1000)
    link.up = true
    await settle(6000)
    const heard = [eva, ana].map(({ frames }) => frames.filter(({ event }) => event === 'msg').length)
    expect([a.evicted, heard]).toEqual([['eva'], [0, 0]])
    b.manager.emitToRoom('chat:1', 'msg', 'de novo')
    await settle()
    expect(ana.frames.at(-1)).toEqual({ event: 'msg', data: 'de novo' })
  })

  it('o onCreate que rodou sem saber da sala não passa por cima dela', async () => {
    const { link, pubsub } = unstable()
    const [a, b] = [open(pubsub), open()]
    await enter(b, 'bia')
    b.manager.setRoomState('chat:1', { round: 50 })
    b.room<Chat>('chat:1').meta.password = 'nova'
    await settle()
    link.up = false
    await enter(a, 'ana')
    a.room<Chat>('chat:1').say('oi')
    link.up = true
    await settle(6000)
    expect(b.state('chat:1')).toMatchObject({ round: 50, messages: ['oi'] })
    expect([a, b].map((server) => server.room<Chat>('chat:1').meta.password)).toEqual(['nova', 'nova'])
    expect(a.evicted).toEqual(['ana'])
  })

  it('um Redis que não responde segura a entrada por 2 segundos, uma vez', async () => {
    store = new SharedRoomStoreFake({ deliver: () => {} })
    const a = open()
    const ana = a.join('ana', 'chat:1', { payload })
    await settle(1900)
    expect(ana.browser.state).toBeUndefined()
    await settle(200)
    await ana.done
    expect(ana.browser.state).toMatchObject({ round: 7 })
    expect((await enter(a, 'bia')).state).toMatchObject({ people: { ana: 1, bia: 1 } })
  })
})

describe('o adapter', () => {
  it('sem o que é preciso: avisa, e cada servidor segue com o seu estado', async () => {
    const { syncSharedRoom: _, ...incomplete } = store.adapter()
    const published = vi.fn(async () => {})
    const [a, b] = [open({ ...incomplete, publishStateChange: published }), open()]
    expect(warnings).toEqual([expect.stringContaining('shareRoomState is off')])
    await enter(a, 'ana')
    await enter(b, 'bia')
    a.room<Chat>('chat:1').say('a')
    expect([b.state('chat:1').messages, published.mock.calls.length > 0]).toEqual([[], true])
  })

  it('desligado, nada é pedido nem escutado', async () => {
    const pubsub = store.adapter()
    const a = createServer(pubsub, [Chat], {})
    await enter(a, 'ana')
    a.room<Chat>('chat:1').say('a')
    await settle(60_000)
    expect([store.requests, store.listeners.size]).toEqual([0, 0])
  })

  it('uma action com várias escritas faz um pedido só', async () => {
    const a = open()
    await enter(a, 'ana')
    const before = store.requests
    for (let i = 0; i < 50; i++) a.room<Chat>('chat:1').say(`${i}`)
    await settle()
    expect(store.requests - before).toBe(1)
  })
})
