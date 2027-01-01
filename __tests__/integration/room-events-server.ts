// Um servidor por processo, comandado por linhas JSON: o contexto dos LiveComponent é global, e dois LiveServer no mesmo
// processo o dividem. Argumentos: prefixo das chaves, porta do Redis, e `relay` para ligar `relayRoomEvents`.
import { createRequire } from 'node:module'
import { createInterface } from 'node:readline'
import type { Redis as RedisClient } from 'ioredis'
import { LiveComponent, LiveRoom } from '@fluxstack/live'
import { RedisRoomAdapter } from '../../packages/redis/src/RedisRoomAdapter'
import { testLive, type TestComponent } from '../../packages/client/src/testing'

// ioredis só está instalado para o pacote redis.
const { Redis } = createRequire(new URL('../../packages/redis/package.json', import.meta.url))('ioredis') as {
  Redis: typeof RedisClient
}
const [prefix, port, relay] = process.argv.slice(2)
let onEvent = 0

class ChatRoom extends LiveRoom<{ last: string }, object, { msg: { text: string } }> {
  static roomName = 'chat'
  static defaultState = { last: '' }
  onEvent() {
    onEvent++
  }
}
class Chat extends LiveComponent<{ seen: string[] }> {
  static componentName = 'Chat'
  static defaultState = { seen: [] as string[] }
  static updatableFields = [] as const
  static publicActions = ['enter', 'say', 'exit'] as const
  async enter() {
    const room = this.$room(ChatRoom, 'x')
    room.on('msg', ({ text }) => this.setState({ seen: [...this.state.seen, text] }))
    await room.join()
  }
  say({ texts, last }: { texts: string[]; last?: string }) {
    const room = this.$room(ChatRoom, 'x')
    for (const text of texts) room.emit('msg', { text })
    if (last) room.setState({ last })
  }
  async exit() {
    await this.$room(ChatRoom, 'x').leave()
  }
}

const redis = new Redis({ port: Number(port) })
redis.on('error', () => {})
const roomPubSub = new RedisRoomAdapter({ redis, prefix: prefix! })
;(roomPubSub as unknown as { subscriber: RedisClient }).subscriber.on('error', () => {})
const live = await testLive({
  components: [Chat],
  rooms: [ChatRoom],
  roomPubSub,
  ...(relay === 'relay' ? { relayRoomEvents: true } : {}),
})
const members: TestComponent<{ seen: string[] }>[] = []

const commands: Record<string, (args: { member: number; texts: string[]; last?: string }) => unknown> = {
  async open() {
    const chat = await (await live.connect()).mount(Chat)
    await chat.call('enter')
    members.push(chat)
  },
  say: ({ member, ...payload }) => members[member]!.call('say', payload),
  leave: ({ member }) => members[member]!.call('exit'),
  async view() {
    await live.settle()
    return {
      // O que o `.on()` de cada componente ouviu, e o que chegou ao navegador dele.
      seen: members.map((member) => member.state.seen),
      screens: members.map((member) => member.events.filter(({ event }) => event === 'msg').length),
      onEvent,
      last: live.server.roomManager.getRoomState<{ last: string }>('chat:x').last,
      count: live.server.roomManager.getMemberCount('chat:x'),
    }
  },
}

const answer = (value: unknown) => console.log(`@${JSON.stringify(value ?? null)}`)
answer('ready')
for await (const line of createInterface({ input: process.stdin })) {
  const { name, ...args } = JSON.parse(line)
  try {
    answer(await commands[name]!(args))
  } catch (error) {
    answer({ error: String(error) })
  }
}
process.exit(0)
