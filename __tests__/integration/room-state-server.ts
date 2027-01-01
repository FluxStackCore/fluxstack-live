// Um servidor por processo, comandado por linhas JSON (ver room-events-server.ts). Argumentos: prefixo das chaves, porta
// do Redis, e `off` para um servidor sem `shareRoomState`.
import { createRequire } from 'node:module'
import { createInterface } from 'node:readline'
import type { Redis as RedisClient } from 'ioredis'
import { LiveComponent, LiveRoom, type RoomJoinContext, type RoomLeaveContext } from '@fluxstack/live'
import { RedisRoomAdapter } from '../../packages/redis/src/RedisRoomAdapter'
import { testLive, type TestComponent } from '../../packages/client/src/testing'

// ioredis só está instalado para o pacote redis.
const { Redis } = createRequire(new URL('../../packages/redis/package.json', import.meta.url))('ioredis') as {
  Redis: typeof RedisClient
}
const [prefix, port, mode] = process.argv.slice(2)
type Fields = Record<string, unknown>

interface Message {
  id: string
  n: number
}
interface ChatState {
  messages: Message[]
  lines: string[]
  people: Record<string, { x: number; tags: string[] }>
  game: Fields | null
  n: number
}
let saved: Fields | null | undefined
const calls: string[] = []

class ChatRoom extends LiveRoom<ChatState, { password: string | null }, { said: { id: string } }> {
  static roomName = 'chat'
  static defaultState: ChatState = { messages: [], lines: [], people: {}, game: null, n: 0 }
  static defaultMeta = { password: null }
  static $options = { maxMembers: 6, clientEvents: [] }
  async onCreate() {
    calls.push('onCreate')
    saved = await roomPubSub.getPersistedState(this.id)
  }
  onJoin({ payload, membership, componentId }: RoomJoinContext) {
    if (this.meta.password && (payload as { password?: string } | undefined)?.password !== this.meta.password)
      return false
    ;(membership as { id?: string }).id = componentId
    this.setState({ people: { ...this.state.people, [componentId]: { x: 0, tags: [] } } })
  }
  onLeave({ componentId }: RoomLeaveContext) {
    const { [componentId]: _, ...people } = this.state.people
    this.setState({ people })
  }
  say(id: string) {
    this.emitWithState('said', { id }, { messages: [...this.state.messages, { id, n: 0 }] })
  }
  lock(password: string) {
    this.meta.password = password
  }
}

class Chat extends LiveComponent<{ heard: string[] }> {
  static componentName = 'Chat'
  static defaultState = { heard: [] as string[] }
  static updatableFields = [] as const
  static publicActions = ['enter', 'exit', 'say', 'set', 'lock', 'random'] as const
  async enter(payload: { password?: string }) {
    const room = this.$room(ChatRoom, 'x')
    // O evento diz "olhe o estado": ele já tem de estar aqui.
    room.on('said', ({ id }) =>
      this.setState({ heard: [...this.state.heard, `${id} ${room.state.messages.some((m) => m.id === id)}`] }),
    )
    return await room.join(payload)
  }
  async exit() {
    await this.$room(ChatRoom, 'x').leave()
  }
  say({ ids }: { ids: string[] }) {
    for (const id of ids) this.$room(ChatRoom, 'x').say(id)
  }
  set({ state }: { state: Partial<ChatState> }) {
    this.$room(ChatRoom, 'x').setState(state)
  }
  lock({ password }: { password: string }) {
    this.$room(ChatRoom, 'x').lock(password)
  }
  /** Escritas sorteadas, com pausas do tamanho de uma volta ao Redis. Devolve o que acrescentou às listas. */
  async random({ seed, count }: { seed: number; count: number }) {
    const room = this.$room(ChatRoom, 'x')
    let value = seed
    const random = (n: number) => {
      value = (value * 1103515245 + 12345) % 2147483648
      return Math.floor((value / 2147483648) * n)
    }
    const added: { messages: string[]; lines: string[] } = { messages: [], lines: [] }
    for (let i = 0; i < count; i++) {
      const { messages, lines, people, game } = room.state
      const ids = Object.keys(people)
      const who = ids[random(ids.length)] ?? 'x'
      const name = `${seed}-${i}`
      const roll = random(8)
      if (roll < 2) added.messages.push(name)
      if (roll === 2) added.lines.push(name)
      if (roll < 2) room.setState({ messages: [...messages, { id: name, n: 0 }] })
      else if (roll === 2) room.setState({ lines: [...lines, name] })
      else if (roll === 3) room.setState({ messages: messages.map((m) => (random(3) ? m : { ...m, n: m.n + 1 })) })
      else if (roll === 4) {
        const person = people[who]
        if (person) room.setState({ people: { ...people, [who]: { x: random(9), tags: [...person.tags, name] } } })
      } else if (roll === 5) {
        const { [`k${random(3)}`]: _, ...rest } = game ?? {}
        room.setState({ game: random(4) ? { ...rest, [`k${random(3)}`]: { deep: { [name]: [] } } } : null })
      } else room.setState({ n: random(1000) })
      if (random(4) === 0) await new Promise((resolve) => setTimeout(resolve, random(3)))
    }
    return added
  }
}
/** O navegador entra e escreve sozinho em uma sala sem classe. */
class Board extends LiveComponent<object> {
  static componentName = 'Board'
  static defaultState = {}
  static publicActions = [] as const
}

const redis = new Redis({ port: Number(port), retryStrategy: () => 200, maxRetriesPerRequest: 2 })
redis.on('error', () => {})
const roomPubSub = new RedisRoomAdapter({ redis, prefix: prefix! })
const { subscriber } = roomPubSub as unknown as { subscriber: RedisClient }
subscriber.on('error', () => {})
const live = await testLive({
  components: [Chat, Board],
  rooms: [ChatRoom],
  roomPubSub,
  relayRoomEvents: true,
  ...(mode === 'off' ? {} : { shareRoomState: { serverTimeoutMs: 1500 } }),
})
type Chat_ = TestComponent<{ heard: string[] }>
const members: Chat_[] = []
const boards: TestComponent<object>[] = []
const screen = (member: TestComponent<object>, id: string) =>
  JSON.parse(JSON.stringify(member.room(id).state)) as Fields

const commands: Record<string, (args: Record<string, never>) => unknown> = {
  async open({ password }) {
    const chat = await (await live.connect()).mount(Chat)
    const result = await chat.call<{ rejected?: boolean; reason?: string }>('enter', { password })
    if (result.rejected) return result.reason
    members.push(chat)
    return 'in'
  },
  call: ({ member, action, payload }) => members[member]!.call(action, payload),
  async board({ initial }) {
    const board = await (await live.connect()).mount(Board)
    await board.room('board').join(initial)
    boards.push(board)
  },
  draw: ({ member, state }) => boards[member]!.room('board').setState(state),
  // O que um navegador mal-intencionado pode mandar.
  forge({ member }) {
    const room = members[member]!.room<Fields>('chat:x')
    room.setState({ n: -1 })
    room.emit('said', { id: 'forged' })
  },
  hang: () => subscriber.disconnect(true),
  stop: () => live.close(),
  async view() {
    await live.settle()
    const manager = live.server.roomManager
    return {
      state: manager.getRoomState('chat:x'),
      screens: members.map((member) => screen(member, 'chat:x')),
      heard: members.map((member) => member.state.heard),
      joins: members.map((member) => member.events.filter(({ event }) => event === '$sub:join').at(-1)?.data ?? null),
      count: manager.getMemberCount('chat:x'),
      board: manager.getRoomState('board'),
      boards: boards.map((board) => screen(board, 'board')),
      seen: JSON.stringify(members.map((member) => member.events)),
      saved,
      calls,
    }
  },
}

const answer = (value: unknown) => console.log(`@${JSON.stringify(value ?? null)}`)
answer('ready')
for await (const line of createInterface({ input: process.stdin })) {
  const { name, ...args } = JSON.parse(line)
  try {
    answer(await commands[name]!(args as Record<string, never>))
  } catch (error) {
    answer({ error: String(error) })
  }
}
process.exit(0)
