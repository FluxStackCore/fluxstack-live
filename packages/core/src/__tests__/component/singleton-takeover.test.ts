// O dono de um singleton some, ou muda (#63): quem está no outro servidor continua, com o id que já conhecia.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { IClusterAdapter } from '../../cluster/types'
import { AuthenticatedContext } from '../../auth/LiveAuthContext'
import type { LiveAuthContext, LiveAuthProvider } from '../../auth/types'
import { LiveComponent, type LiveComponentClass } from '../../component/LiveComponent'
import { LiveError } from '../../protocol/errors'
import { startServer } from '../server/harness'
import { spyOnConsole } from '../helpers'
import { memoryCluster } from './memory-cluster'

const ran = vi.fn()
const joined = vi.fn()
const instances: Shared[] = []
let broken = false

class Shared extends LiveComponent<{ n: number }> {
  static componentName = 'Shared'
  static singleton = true
  static defaultState = { n: 0 }
  static updatableFields: readonly string[] = ['n']
  static publicActions = ['add', 'refuse'] as const
  constructor(...args: ConstructorParameters<typeof LiveComponent<{ n: number }>>) {
    super(...args)
    if (broken) throw new Error('construtor')
    instances.push(this)
  }
  protected override onClientJoin(_id: string, count: number) {
    joined(count)
  }
  async add() {
    ran()
    return ++this.state.n
  }
  async refuse() {
    ran()
    throw new LiveError('OWNERSHIP_LOST', 'da aplicação')
  }
}

type App = Awaited<ReturnType<typeof startServer>>
type Client = Awaited<ReturnType<App['connect']>>
const apps: App[] = []
async function start(cluster: IClusterAdapter, components: LiveComponentClass[] = [Shared]) {
  const app = await startServer({ components, cluster })
  apps.push(app)
  return app
}
const shown = (client: Client) => client.ofType('STATE_UPDATE').at(-1).payload.state
const known = (client: Client, component: string) =>
  client.send({ type: 'COMPONENT_MOUNT', payload: { component, props: {} }, requestId: 'mount' })
const mountAnswer = (client: Client) => client.received.find((m) => m.requestId === 'mount')

let cluster: ReturnType<typeof memoryCluster>
let consoleSpy: ReturnType<typeof spyOnConsole>
beforeEach(() => {
  consoleSpy = spyOnConsole()
  cluster = memoryCluster()
  broken = false
  instances.length = 0
  ran.mockClear()
  joined.mockClear()
})
afterEach(async () => {
  vi.useRealTimers()
  for (const app of apps.splice(0)) await app.server.shutdown()
  consoleSpy.restore()
})

/** Ana no servidor A, que é o dono; Bia no B. */
async function setup(b: IClusterAdapter = cluster('B'), component: LiveComponentClass = Shared) {
  const a = await start(cluster('A'), [component])
  const other = await start(b, [component])
  const [ana, bia] = [await a.connect(), await other.connect()]
  const id = await ana.mount(component.componentName!)
  await bia.mount(component.componentName!)
  await ana.call(id, 'add')
  await vi.waitFor(() => expect(bia.ofType('STATE_DELTA').at(-1)?.payload.delta).toEqual({ n: 1 }))
  return { a, b: other, ana, bia, id }
}

describe('o dono some', () => {
  it('quem tinha a tela aberta e quem chega usam a instância nova, com o último estado', async () => {
    const { a, b, bia, id } = await setup()
    await a.server.shutdown()
    expect((await bia.call(id, 'add')).result).toBe(2)
    expect(shown(bia)).toEqual({ n: 1 })
    expect(cluster.owners.get('Shared')).toEqual({ instanceId: 'B', componentId: id })
    const caio = await b.connect()
    expect(await caio.mount('Shared')).toBe(id)
    expect((await caio.call(id, 'add')).result).toBe(3)
    expect(bia.ofType('STATE_DELTA').at(-1).payload.delta).toEqual({ n: 3 })
  })

  it('a gravação de um campo também encontra a instância nova', async () => {
    const { a, b, bia, id } = await setup()
    await a.server.shutdown()
    await bia.send({ type: 'PROPERTY_UPDATE', componentId: id, property: 'n', payload: { value: 9 }, requestId: 'w' })
    expect(bia.received.find((m) => m.requestId === 'w')).toMatchObject({ success: true })
    expect(b.server.registry.getComponent(id)?.getSerializableState()).toEqual({ n: 9 })
  })

  it('a última pessoa do dono sai e a do outro servidor só assiste: ele assume sozinho', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] })
    const { ana, b, bia, id } = await setup()
    await ana.unmount(id)
    await vi.waitFor(() => expect(cluster.owners.size).toBe(0))
    vi.advanceTimersByTime(5000)
    await vi.waitFor(() => expect(cluster.owners.get('Shared')?.instanceId).toBe('B'))
    await vi.waitFor(() => expect(b.server.registry.getComponent(id)?.getSerializableState()).toEqual({ n: 1 }))
    expect(shown(bia)).toEqual({ n: 1 })
  })

  it('todas as conexões entram na instância nova, e sair de uma não tira as outras', async () => {
    const { a, b, bia, id } = await setup()
    const caio = await b.connect()
    await caio.mount('Shared')
    await caio.mount('Shared')
    await a.server.shutdown()
    joined.mockClear()
    await bia.call(id, 'add')
    expect(joined.mock.calls).toEqual([[1], [2]])
    await bia.close()
    await caio.unmount(id)
    expect((await caio.call(id, 'add')).result).toBe(3)
    await caio.unmount(id)
    await vi.waitFor(() => expect(cluster.owners.size).toBe(0))
    expect(b.server.registry.getStats().components).toBe(0)
  })

  it('dois servidores percebem juntos: um assume, e nenhuma chamada se perde nem roda duas vezes', async () => {
    const { a, b, bia, id } = await setup()
    const c = await start(cluster('C'))
    const clients = [bia, await c.connect(), await b.connect(), await c.connect()]
    for (const client of clients.slice(1)) await client.mount('Shared')
    await a.server.shutdown()
    ran.mockClear()
    const answers = await Promise.all(clients.map((client) => client.call(id, 'add')))
    expect(answers.map((r) => r.result).sort()).toEqual([2, 3, 4, 5])
    expect(ran).toHaveBeenCalledTimes(4)
    expect(cluster.owners.size).toBe(1)
  })

  it('um terceiro servidor assume antes, com outro id: a tela antiga recebe o estado dele e continua', async () => {
    const { a, bia, id } = await setup()
    await a.server.shutdown()
    const c = await start(cluster('C'))
    const caio = await c.connect()
    const newId = await caio.mount('Shared')
    expect(newId).not.toBe(id)
    await caio.call(newId, 'add')
    // A Bia não chamou nada: foi a mudança publicada pelo novo dono que a levou até ele.
    await vi.waitFor(() => expect(shown(bia)).toEqual({ n: 2 }))
    expect(bia.ofType('STATE_UPDATE').at(-1).componentId).toBe(id)
    expect((await bia.call(id, 'add')).result).toBe(3)
    await vi.waitFor(() => expect(bia.ofType('STATE_DELTA').at(-1).payload.delta).toEqual({ n: 3 }))
    expect(bia.ofType('STATE_DELTA').at(-1).componentId).toBe(id)
  })

  it('todos saem enquanto o servidor assume: a posse é devolvida', async () => {
    const real = cluster('B')
    let leave = async () => {}
    const { a, b, bia, id } = await setup({
      ...real,
      async claimSingleton(name, componentId) {
        const claim = await real.claimSingleton(name, componentId)
        if (claim.claimed) await leave()
        return claim
      },
    })
    await a.server.shutdown()
    leave = () => bia.close()
    await bia.call(id, 'add')
    expect(cluster.owners.size).toBe(0)
    expect(b.server.registry.getStats()).toMatchObject({ components: 0, remoteSingletons: {} })
  })

  it('o construtor lança ao assumir: a posse é devolvida, a tela não é abandonada e a tentativa seguinte funciona', async () => {
    const { a, bia, id } = await setup()
    await a.server.shutdown()
    broken = true
    expect(await bia.call(id, 'add')).toMatchObject({ success: false, error: 'construtor' })
    expect(cluster.owners.size).toBe(0)
    broken = false
    expect((await bia.call(id, 'add')).result).toBe(2)
  })

  it('estado guardado por outra versão da classe: começa do defaultState; sem nada guardado, vale o que a tela mostrava', async () => {
    const first = await setup()
    cluster.singletonStates.set('Shared', { n: 50, __stateVersion: 7 })
    await first.a.server.shutdown()
    expect((await first.bia.call(first.id, 'add')).result).toBe(1)
    for (const app of apps.splice(0)) await app.server.shutdown()

    cluster = memoryCluster()
    const second = await setup()
    cluster.singletonStates.clear()
    await second.a.server.shutdown()
    expect((await second.bia.call(second.id, 'add')).result).toBe(2)
  })
})

describe('quem decide é a posse, e não a demora', () => {
  it('o dono passou do tempo mas está vivo: a action roda uma vez, e ninguém assume', async () => {
    const real = cluster('B')
    const { bia, id } = await setup({
      ...real,
      async forwardAction(request) {
        await real.forwardAction(request)
        throw new Error('Cluster action timeout after 5000ms')
      },
    })
    ran.mockClear()
    expect(await bia.call(id, 'add')).toMatchObject({ success: false, error: expect.stringContaining('timeout') })
    expect(ran).toHaveBeenCalledTimes(1)
    expect(cluster.owners.get('Shared')?.instanceId).toBe('A')
  })

  it('o dono perde a posse entre a conferência e o envio: a action não rodou lá, e roda aqui uma vez', async () => {
    const real = cluster('B')
    let lose = false
    const { a, bia, id } = await setup({
      ...real,
      forwardAction(request) {
        if (lose) cluster.owners.delete('Shared')
        lose = false
        return real.forwardAction(request)
      },
    })
    ran.mockClear()
    lose = true
    expect((await bia.call(id, 'add')).result).toBe(2)
    expect(ran).toHaveBeenCalledTimes(1)
    expect(a.server.registry.getComponent(id)?.getSerializableState()).toEqual({ n: 1 })
  })

  it.each([
    ['a própria action lança OWNERSHIP_LOST', 'refuse', (b: IClusterAdapter) => b],
    [
      'um dono de versão antiga, que não diz se rodou',
      'add',
      (b: IClusterAdapter): IClusterAdapter => ({
        ...b,
        async forwardAction(request) {
          await b.forwardAction(request)
          return { success: false, code: 'OWNERSHIP_LOST', error: '', requestId: request.requestId }
        },
      }),
    ],
  ])('%s: não repete', async (_what, action, adapter) => {
    const { bia, id } = await setup(adapter(cluster('B')))
    ran.mockClear()
    expect(await bia.call(id, action)).toMatchObject({ success: false, code: 'OWNERSHIP_LOST' })
    expect(ran).toHaveBeenCalledTimes(1)
  })

  it('chamar e sair da página em seguida: a action ainda roda no dono', async () => {
    const { ana, bia, id } = await setup()
    const calling = bia.call(id, 'add')
    void bia.unmount(id)
    expect((await calling).result).toBe(2)
    await vi.waitFor(() => expect(ana.ofType('STATE_DELTA').at(-1).payload.delta).toEqual({ n: 2 }))
  })

  it('o cluster não responde quem é o dono: fica com o que tem', async () => {
    const real = cluster('B')
    let down = false
    const { b, bia, id } = await setup({
      ...real,
      getSingletonOwner: async (name) => {
        if (down) throw new Error('redis fora')
        return real.getSingletonOwner(name)
      },
    })
    down = true
    const caio = await b.connect()
    expect(await caio.mount('Shared')).toBe(id)
    expect((await bia.call(id, 'add')).result).toBe(2)
  })
})

describe('o dono perde a posse para outro servidor', () => {
  async function lost() {
    const { a, b, ana, bia, id } = await setup()
    cluster.owners.delete('Shared') // expirou com o servidor parado
    expect((await bia.call(id, 'add')).result).toBe(2)
    const old = instances[0]!
    return { a, b, ana, bia, id, old }
  }

  it('as telas do antigo passam a ver o novo, e o estado do novo não é sobrescrito', async () => {
    const { a, ana, bia, id } = await lost()
    cluster.lost.get('A')!('Shared')
    await vi.waitFor(() => expect(shown(ana)).toEqual({ n: 2 }))
    expect(cluster.singletonStates.get('Shared')).toEqual({ n: 2 })
    expect(ana.ofType('ERROR')).toEqual([])
    expect((await ana.call(id, 'add')).result).toBe(3)
    await vi.waitFor(() => expect(ana.ofType('STATE_DELTA').at(-1).payload.delta).toEqual({ n: 3 }))
    expect(bia.ofType('STATE_DELTA').at(-1).payload.delta).toEqual({ n: 3 })
    expect(a.server.registry.getStats().components).toBe(0)
  })

  it('a instância antiga que continua mudando (um timer) não escreve por cima da nova', async () => {
    const { ana, id, old } = await lost()
    cluster.lost.get('A')!('Shared')
    await vi.waitFor(() => expect(shown(ana)).toEqual({ n: 2 }))
    old.setState({ n: 100 })
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(cluster.singletonStates.get('Shared')).toEqual({ n: 2 })
    expect(cluster.states.get(id)).toEqual({ instanceId: 'B', state: { n: 2 } })
  })

  it('a última pessoa do antigo sai antes de ele perceber: o estado do novo, sob o mesmo id, fica', async () => {
    const { ana, b, id } = await lost()
    await ana.unmount(id)
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(cluster.states.get(id)).toEqual({ instanceId: 'B', state: { n: 2 } })
    expect(cluster.singletonStates.get('Shared')).toEqual({ n: 2 })
    expect(cluster.owners.get('Shared')?.instanceId).toBe('B')
    expect(b.server.registry.getComponent(id)).toBeDefined()
  })
})

describe('static auth depois de assumir', () => {
  class Team extends Shared {
    static override componentName = 'Team'
    static auth = { authorize: (auth: LiveAuthContext) => ['ana', 'bia'].includes(auth.session?.id ?? '') }
    static actionAuth = { refuse: { authorize: (auth: LiveAuthContext) => auth.session?.id === 'ana' } }
  }
  const byToken: LiveAuthProvider = {
    name: 'por-token',
    authenticate: async ({ token }) => (token ? new AuthenticatedContext({ id: String(token) }) : null),
  }
  async function connectAs(app: App, token: string) {
    const client = await app.connect()
    await client.send({ type: 'AUTH', payload: { token } })
    return client
  }

  it('quem não pode continua fora, cada action vale para quem a chama, e o logout desmonta', async () => {
    const [a, b] = [await start(cluster('A'), [Team]), await start(cluster('B'), [Team])]
    for (const app of [a, b]) app.server.useAuth(byToken)
    const [dona, bia] = [await connectAs(a, 'ana'), await connectAs(b, 'bia')]
    const id = await dona.mount('Team')
    await bia.mount('Team')
    const eve = await connectAs(b, 'eve')
    await known(eve, 'Team')
    expect(mountAnswer(eve)).toMatchObject({ success: false, code: 'AUTH_DENIED' })
    await a.server.shutdown()

    expect((await bia.call(id, 'add')).result).toBe(1)
    eve.received.length = 0
    await known(eve, 'Team')
    expect(mountAnswer(eve)).toMatchObject({ success: false, code: 'AUTH_DENIED' })
    expect(await eve.call(id, 'add')).toMatchObject({ success: false, code: 'REHYDRATION_REQUIRED' })
    expect(JSON.stringify(eve.received)).not.toContain('"n"')

    const ana = await connectAs(b, 'ana')
    await ana.mount('Team')
    expect(await bia.call(id, 'refuse')).toMatchObject({ success: false, code: 'AUTH_DENIED' })
    expect(await ana.call(id, 'refuse')).toMatchObject({ success: false, code: 'OWNERSHIP_LOST' })

    await bia.send({ type: 'AUTH', payload: {} })
    expect(bia.ofType('ERROR').at(-1)).toMatchObject({ code: 'AUTH_DENIED', unmounted: true })
    expect(await bia.call(id, 'add')).toMatchObject({ success: false })
    expect((await ana.call(id, 'add')).result).toBe(2)
  })
})
