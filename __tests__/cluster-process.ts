// Um servidor do cluster num processo próprio, para poder ser morto de verdade. Recebe um comando por linha
// (`["mount"]`, `["increment"]`, `["state"]`) e responde um JSON por linha. Um cliente só, ligado em memória.
import { createInterface } from 'node:readline'
import Redis from 'ioredis'
import { LiveComponent } from '../packages/core/src/component/LiveComponent'
import { startServer } from '../packages/core/src/__tests__/server/harness'
import { RedisClusterAdapter } from '../packages/redis/src/RedisClusterAdapter'

class Counter extends LiveComponent<{ count: number }> {
  static componentName = 'Counter'
  static singleton = true
  static defaultState = { count: 0 }
  static updatableFields = []
  static publicActions = ['increment'] as const
  increment() {
    return ++this.state.count
  }
}

const [port, prefix] = process.argv.slice(2)
const redis = new Redis({ host: '127.0.0.1', port: Number(port) })
const cluster = new RedisClusterAdapter({ redis, prefix, singletonTtl: 1, heartbeatInterval: 300, actionTimeout: 500 })
const { server, connect } = await startServer({ components: [Counter], cluster })
const client = await connect()
let id = ''

const commands: Record<string, () => Promise<unknown>> = {
  async mount() {
    id = await client.mount('Counter')
    return { id, state: client.ofType('STATE_UPDATE').at(-1).payload.state }
  },
  increment: () => client.call(id, 'increment'),
  state: () => server.registry.publicSingletonState('Counter'),
}
const reply = (value: unknown) => process.stdout.write(`> ${JSON.stringify(value ?? null)}\n`)
createInterface({ input: process.stdin }).on('line', async (line) => reply(await commands[JSON.parse(line)[0]]!()))
reply('pronto')
