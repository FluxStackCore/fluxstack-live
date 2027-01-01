// `shareRoomState` sorteado: vários servidores escrevem ao mesmo tempo, com mensagens perdidas, respostas que não chegam
// e servidores que caem. No fim, todos os servidores, todos os navegadores e o log têm de ter o mesmo.
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { LiveRoom } from '../../rooms/LiveRoom'
import { readSharedRoom } from '../../rooms/SharedRoom'
import { createServer, type Browser, type Server } from './shared-room-servers'
import { SharedRoomStoreFake, type Net } from './shared-room-store'

type Fields = Record<string, unknown>
interface Item {
  id: string
  n: number
  tags?: string[]
}
interface State {
  chat: Item[]
  lines: string[]
  todo: Item[]
  players: Record<string, { x: number; bag: Record<string, number> }>
  game: Fields | null
  score: number
}
class Arena extends LiveRoom<State, { banned: string[]; password: string | null; log: Record<string, number> }> {
  static roomName = 'arena'
  static defaultState: State = { chat: [], lines: [], todo: [], players: {}, game: { turn: 0 }, score: 0 }
  static defaultMeta = { banned: [], password: null, log: {} }
}

function randomFrom(seed: number) {
  let value = seed
  return (n: number) => {
    value = (value + 0x6d2b79f5) | 0
    let t = Math.imul(value ^ (value >>> 15), 1 | value)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) % n
  }
}

/** Uma mudança sorteada, feita como o código de um app faria. */
function change(random: (n: number) => number, state: State, name: string): Partial<State> {
  const { chat, lines, todo, players, game, score } = state
  const pick = <T>(list: T[]) => list[random(list.length)]
  const who = `p${random(3)}`
  switch (random(14)) {
    case 0:
    case 1:
      return { chat: [...chat, { id: name, n: random(9) }] }
    case 2:
      return { lines: [...lines, name] }
    case 3:
      return { todo: [{ id: name, n: 0 }, ...todo] }
    case 4: {
      const target = pick(todo)
      return { todo: todo.filter((item) => item !== target) }
    }
    case 5: {
      const target = pick(todo)
      return { todo: todo.map((item) => (item === target ? { ...item, n: item.n + 1, tags: [name] } : item)) }
    }
    case 6:
      return { todo: [...todo].sort((a, b) => a.n - b.n) }
    case 7:
      return { players: { ...players, [who]: { x: random(5), bag: { [who]: random(3) } } } }
    case 8: {
      const { [who]: _, ...rest } = players
      return { players: rest }
    }
    case 9: {
      const player = players[who]
      return player ? { players: { ...players, [who]: { ...player, bag: { ...player.bag, [name]: 1 } } } } : {}
    }
    case 10:
      return {
        game: random(3) ? { ...game, turn: random(5), [`k${random(3)}`]: random(2) ? [random(3)] : null } : null,
      }
    case 11:
      return { score: score + 1, game: { turn: random(9), deep: { a: { b: random(4) } } } }
    case 12:
      return { todo: [] }
    default:
      return { score: random(100) }
  }
}

/** As mensagens de cada um chegam em ordem; as de um e de outro, em qualquer uma. */
class RandomNet implements Net {
  private readonly links = new Map<string, { run: () => void; fail?: (() => void) | undefined }[]>()
  lossy = true
  constructor(private readonly random: (n: number) => number) {}
  deliver(link: string, run: () => void, fail?: () => void) {
    this.links.set(link, [...(this.links.get(link) ?? []), { run, fail }])
  }
  step() {
    const links = [...this.links.keys()]
    const link = links[this.random(links.length)]
    if (link === undefined) return false
    const [first, ...rest] = this.links.get(link)!
    if (rest.length > 0) this.links.set(link, rest)
    else this.links.delete(link)
    if (this.lossy && this.random(20) === 0) first!.fail?.()
    else first!.run()
    return true
  }
}

beforeEach(() => {
  vi.useFakeTimers()
  vi.spyOn(console, 'warn').mockImplementation(() => {})
})
afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

const settle = () => vi.advanceTimersByTimeAsync(0)

async function play(seed: number, kind: 'class' | 'plain', wipes: boolean) {
  const random = randomFrom(seed)
  const net = new RandomNet(random)
  const store = new SharedRoomStoreFake(net, 20)
  const roomId = kind === 'class' ? 'arena:1' : 'board'
  let servers: (Server & { name: string })[] = []
  let members: { server: Server & { name: string }; browser: Browser }[] = []
  /** Mensagens que nenhum outro tirou: não podem sumir, nem vir duas vezes. */
  const said = { chat: new Set<string>(), lines: new Set<string>() }
  let count = 0
  const enter = async () => {
    const name = `s${servers.length + count}`
    const server = { ...createServer(store.adapter(name), [Arena]), name }
    servers.push(server)
    const initial = kind === 'plain' ? { initial: { ...Arena.defaultState } } : {}
    for (let i = 0; i < 2; i++) {
      const { browser, done } = server.join(`m${count++}`, roomId, initial)
      let entered = false
      void done.then(() => (entered = true))
      for (let steps = 0; !entered; steps++) {
        if (steps > 5000) throw new Error(`sorteio ${seed}: a entrada não termina`)
        net.step()
        await vi.advanceTimersByTimeAsync(20)
      }
      members.push({ server, browser })
    }
  }
  for (let i = 0; i < 3; i++) await enter()

  for (let step = 0; step < 250; step++) {
    const { server, browser } = members[random(members.length)]!
    const name = `i${step}`
    const roll = random(100)
    if (roll < 45) {
      const state = server.state(roomId) as unknown as State
      const updates = change(random, state, name)
      if (kind === 'plain' && random(2)) {
        // O navegador parte do que ele tem na tela; `$` e listas de outros não são dele para apagar.
        const { score, game, players } = change(random, browser.state as unknown as State, name)
        server.write(browser.id, roomId, {
          ...(score ? { score } : {}),
          ...(game ? { game } : {}),
          ...(players ? { players } : {}),
          $secret: name,
        })
      } else {
        server.manager.setRoomState(roomId, updates)
        if (updates.chat) said.chat.add(name)
        if (updates.lines) said.lines.add(name)
      }
    } else if (roll < 50 && kind === 'class') {
      const { meta } = server.room<Arena>(roomId)
      if (random(2)) meta.banned.push(name)
      else meta.password = name
      meta.log[name] = step
    } else if (roll < 90) {
      net.step()
    } else if (roll < 98) {
      await vi.advanceTimersByTimeAsync(random(400))
    } else if (roll === 98 && servers.length > 2) {
      // Morre: nada do que ele ainda não mandou conta, e ninguém avisa.
      servers = servers.filter((other) => other !== server)
      members = members.filter((member) => member.server !== server)
      store.kill(server.name)
      const known = JSON.stringify([...store.rooms.values()]) + JSON.stringify(servers.map((s) => s.state(roomId)))
      for (const names of Object.values(said)) {
        for (const name of names) if (!new RegExp(`\\b${name}\\b`).test(known)) names.delete(name)
      }
    } else if (roll === 99) {
      if (wipes && random(2)) store.rooms.clear()
      else if (servers.length < 4) await enter()
    }
    if (random(3)) await settle()
  }

  net.lossy = false
  for (let i = 0; i < 400; i++) {
    // Um pedido que gera outro sem fim seria um laço no servidor.
    for (let steps = 0; net.step(); steps++) {
      if (steps > 5000) throw new Error(`sorteio ${seed}: os servidores não param de falar`)
      await settle()
    }
    await vi.advanceTimersByTimeAsync(50)
  }
  return { servers, members, store, said, roomId, key: `${kind}:${roomId}` }
}
const FIRST = Number(process.env.FUZZ_FIRST ?? 1)
const SEEDS = Number(process.env.FUZZ_SEEDS ?? 10)
for (const kind of ['class', 'plain'] as const) {
  for (const wipes of [false, true]) {
    it(
      `${kind}${wipes ? ', com o Redis perdendo tudo' : ''}: ${SEEDS} sorteios terminam iguais`,
      async () => {
        for (let seed = FIRST; seed < FIRST + SEEDS; seed++) {
          const { servers, members, store, said, roomId, key } = await play(seed, kind, wipes)
          const saved = store.rooms.get(key)!
          const { state } = readSharedRoom(saved.snapshot.state, saved.log)
          for (const server of servers) expect(server.state(roomId), `servidor, sorteio ${seed}`).toEqual(state)
          for (const { browser } of members) expect(browser.state, `navegador, sorteio ${seed}`).toEqual(state)
          expect(JSON.stringify(state)).not.toContain('$secret')
          for (const server of servers) expect(server.manager.getMemberCount(roomId)).toBe(members.length)
          if (kind === 'class') {
            const metas = servers.map((server) => server.room<Arena>(roomId).meta)
            for (const meta of metas) expect(meta, `meta, sorteio ${seed}`).toEqual(metas[0])
            expect(JSON.stringify(members.map(({ browser }) => browser.frames))).not.toContain('banned')
          }
          if (!wipes) {
            const { chat, lines } = state as unknown as State
            expect(chat.map(({ id }) => id).sort(), `chat, sorteio ${seed}`).toEqual([...said.chat].sort())
            expect([...lines].sort(), `lines, sorteio ${seed}`).toEqual([...said.lines].sort())
          }
          // Os que morreram, e os que ficam abertos, não seguem batendo no próximo sorteio.
          vi.clearAllTimers()
          vi.mocked(console.warn).mockClear()
        }
      },
      60_000 + SEEDS * 2000,
    )
  }
}
