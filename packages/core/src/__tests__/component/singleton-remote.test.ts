// Singleton que mora em outro servidor. Dois LiveServer ligados por um cluster em memória.
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type {
  ClusterActionRequest,
  ClusterActionResponse,
  ClusterDeltaHandler,
  IClusterAdapter,
} from '../../cluster/types'
import { LiveComponent } from '../../component/LiveComponent'
import { startServer } from '../server/harness'

type Teams = Record<string, { goals: number }>
class Board extends LiveComponent<{ teams: Teams; title: string; locked: boolean }> {
  static componentName = 'Board'
  static singleton = true
  static defaultState = { teams: { blue: { goals: 0 }, pink: { goals: 0 } } as Teams, title: '', locked: false }
  static updatableFields = ['title']
  static publicActions = ['goal', 'remove'] as const
  goal(team: string) {
    this.setState({ teams: { ...this.state.teams, [team]: { goals: 1 } } })
  }
  remove(team: string) {
    const { [team]: _, ...teams } = this.state.teams
    this.setState({ teams })
  }
}

type Handler = (request: ClusterActionRequest) => Promise<ClusterActionResponse>
function memoryCluster() {
  const json = <T>(value: T): T => JSON.parse(JSON.stringify(value))
  const owners = new Map<string, { instanceId: string; componentId: string }>()
  const states = new Map<string, unknown>()
  const deltas = new Map<string, ClusterDeltaHandler>()
  const actions = new Map<string, Handler>()
  return (instanceId: string): IClusterAdapter => ({
    instanceId,
    async saveState(id, _name, state) {
      states.set(id, json(state))
    },
    async loadState(id) {
      return { componentName: '', instanceId, updatedAt: 0, state: json(states.get(id)) }
    },
    async deleteState() {},
    async publishDelta(id, name, delta) {
      for (const [other, handler] of deltas) if (other !== instanceId) handler(id, name, json(delta), instanceId)
    },
    onDelta: (handler) => void deltas.set(instanceId, handler),
    async claimSingleton(name, componentId) {
      if (owners.has(name)) return { claimed: false }
      owners.set(name, { instanceId, componentId })
      return { claimed: true }
    },
    getSingletonOwner: async (name) => owners.get(name) ?? null,
    async releaseSingleton(name) {
      owners.delete(name)
    },
    verifySingletonOwnership: async () => true,
    onOwnershipLost() {},
    async saveSingletonState() {},
    loadSingletonState: async () => null,
    forwardAction: (request) => actions.get(request.targetInstanceId)!(json(request)),
    onActionForward: (handler) => void actions.set(instanceId, handler),
    async start() {},
    async shutdown() {},
  })
}

type App = Awaited<ReturnType<typeof startServer>>
let owner: App
let other: App
beforeEach(async () => {
  const cluster = memoryCluster()
  owner = await startServer({ components: [Board], cluster: cluster('A') })
  other = await startServer({ components: [Board], cluster: cluster('B') })
})
afterEach(async () => {
  await owner.server.shutdown()
  await other.server.shutdown()
})

async function setup() {
  const a = await owner.connect()
  const b = await other.connect()
  const id = await a.mount('Board')
  expect(await b.mount('Board')).toBe(id)
  return { a, b, id }
}
const write = async (client: Awaited<ReturnType<App['connect']>>, id: string, property: string, value: unknown) => {
  const requestId = `w${client.received.length}`
  await client.send({ type: 'PROPERTY_UPDATE', componentId: id, property, payload: { value }, requestId })
  return client.received.find((m) => m.requestId === requestId)
}

describe('singleton em outro servidor', () => {
  it('quem chega depois de mudanças recebe o estado inteiro', async () => {
    const { a, id } = await setup()
    await a.call(id, 'goal', 'blue')
    await a.call(id, 'goal', 'green')
    await a.call(id, 'remove', 'pink')

    const late = await other.connect()
    await late.mount('Board')
    expect(late.ofType('STATE_UPDATE')[0].payload.state.teams).toEqual({ blue: { goals: 1 }, green: { goals: 1 } })
  })

  it('gravar um campo chega ao dono e volta a todos, com as mesmas regras', async () => {
    const { a, b, id } = await setup()
    expect(await write(b, id, 'title', 'final')).toMatchObject({ success: true })
    expect(owner.server.registry.getComponent(id)?.getSerializableState()).toMatchObject({ title: 'final' })
    for (const client of [a, b]) expect(client.ofType('STATE_DELTA').at(-1).payload.delta).toEqual({ title: 'final' })

    expect(await write(b, id, 'locked', true)).toMatchObject({ success: false, code: 'PROPERTY_REJECTED' })
  })
})
