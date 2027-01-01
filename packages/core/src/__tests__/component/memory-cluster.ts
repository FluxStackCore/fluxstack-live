// Cluster em memória com as regras do RedisClusterAdapter: posse atômica, só quem a tem a devolve, e uma
// volta de rede em cada operação. `cluster('A')` é o adaptador do servidor A.
import type {
  ClusterActionRequest,
  ClusterActionResponse,
  ClusterDeltaHandler,
  ClusterSingletonOwner,
  IClusterAdapter,
} from '../../cluster/types'

const json = <T>(value: T): T => (value === undefined ? value : JSON.parse(JSON.stringify(value)))
const roundTrip = () => new Promise((r) => setTimeout(r, 1))

export function memoryCluster() {
  const owners = new Map<string, ClusterSingletonOwner>()
  const states = new Map<string, { instanceId: string; state: unknown }>()
  const singletonStates = new Map<string, unknown>()
  const deltas = new Map<string, ClusterDeltaHandler>()
  const actions = new Map<string, (request: ClusterActionRequest) => Promise<ClusterActionResponse>>()
  const lost = new Map<string, (name: string) => void>()

  const cluster = (instanceId: string, overrides: Partial<IClusterAdapter> = {}): IClusterAdapter => ({
    instanceId,
    async saveState(id, _name, state) {
      states.set(id, { instanceId, state: json(state) })
    },
    async loadState(id) {
      await roundTrip()
      const stored = states.get(id)
      return stored ? { componentName: '', updatedAt: 0, ...json(stored) } : null
    },
    async deleteState(id) {
      await roundTrip()
      states.delete(id)
    },
    async publishDelta(id, name, delta) {
      const sent = json(delta)
      await roundTrip()
      for (const [other, handler] of deltas) if (other !== instanceId) handler(id, name, json(sent), instanceId)
    },
    onDelta: (handler) => void deltas.set(instanceId, handler),
    async claimSingleton(name, componentId) {
      await roundTrip()
      if (owners.has(name)) return { claimed: false }
      owners.set(name, { instanceId, componentId })
      await roundTrip()
      return { claimed: true, recoveredState: json(singletonStates.get(name)) }
    },
    async getSingletonOwner(name) {
      await roundTrip()
      return owners.get(name) ?? null
    },
    async releaseSingleton(name) {
      await roundTrip()
      if (owners.get(name)?.instanceId === instanceId) owners.delete(name)
    },
    async verifySingletonOwnership(name) {
      await roundTrip()
      return owners.get(name)?.instanceId === instanceId
    },
    onOwnershipLost: (handler) => void lost.set(instanceId, handler),
    async saveSingletonState(name, state) {
      singletonStates.set(name, json(state))
      await roundTrip()
    },
    loadSingletonState: async (name) => json(singletonStates.get(name)) ?? null,
    async forwardAction(request) {
      const sent = json(request)
      await roundTrip()
      const handler = actions.get(request.targetInstanceId)
      if (!handler) throw new Error('Cluster action timeout')
      return json(await handler(sent))
    },
    onActionForward: (handler) => void actions.set(instanceId, handler),
    async start() {},
    async shutdown() {
      deltas.delete(instanceId)
      actions.delete(instanceId)
      for (const [name, owner] of owners) if (owner.instanceId === instanceId) owners.delete(name)
    },
    ...overrides,
  })

  return Object.assign(cluster, { owners, states, singletonStates, lost, actions, deltas })
}
