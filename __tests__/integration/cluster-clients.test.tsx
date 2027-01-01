// Vanilla, React e Vue com a tela aberta quando o dono do singleton some (#63). Os clientes estão no servidor B, e
// não sabem que há outros: o id continua o mesmo, e o estado vem como sempre veio.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import type { LiveServer } from '../../packages/core/src/server/LiveServer'
import { startServer } from '../../packages/core/src/__tests__/server/harness'
import { memoryCluster } from '../../packages/core/src/__tests__/component/memory-cluster'
import { LiveConnection } from '../../packages/client/src/connection'
import { LiveComponentHandle } from '../../packages/client/src/component'
import { LiveComponentsProvider } from '../../packages/react/src/LiveComponentsProvider'
import { useLiveComponent } from '../../packages/react/src/hooks/useLiveComponent'
import { _resetPool } from '../../packages/react/src/connectionPool'
import { useLive } from '../../packages/vue/src/index'
import { mountWithLive } from '../../packages/vue/src/__tests__/harness'
import { Board, MemoryLink, links, settle, startMemoryServer, until, type CounterState } from '../memory-server'
import { container, stubDom } from '../react-dom-stub'

interface Screen {
  count(): number
  id(): string | null
  increment(): Promise<unknown>
  close(): void
}
const options = { transport: () => new MemoryLink(), reconnectInterval: 10 }
const empty: CounterState = { count: -1, tags: {} }

async function openVanilla(): Promise<Screen> {
  const connection = new LiveConnection(options)
  const handle = new LiveComponentHandle<CounterState>(connection, 'Board', { initialState: empty })
  await until(() => handle.mounted)
  return {
    count: () => handle.state.count,
    id: () => handle.componentId,
    increment: () => handle.call('increment'),
    close: () => connection.destroy(),
  }
}
async function openReact(): Promise<Screen> {
  let live!: CounterState & { $componentId: string | null; increment(): Promise<number> }
  function Use() {
    live = useLiveComponent<CounterState>('Board', empty) as unknown as typeof live
    return null
  }
  const { createRoot } = await import('react-dom/client')
  const root = createRoot(container())
  root.render(
    <LiveComponentsProvider {...options}>
      <Use />
    </LiveComponentsProvider>,
  )
  await until(() => !!live?.$componentId)
  return {
    count: () => live.count,
    id: () => live.$componentId,
    increment: () => live.increment(),
    close: () => root.unmount(),
  }
}
async function openVue(): Promise<Screen> {
  const app = mountWithLive(options, () => useLive<CounterState>('Board', empty))
  await until(() => app.child.mounted.value)
  return {
    count: () => app.child.state.count,
    id: () => app.child.componentId.value,
    increment: () => app.child.call('increment'),
    close: () => app.unmount(),
  }
}
const screens: Record<string, () => Promise<Screen>> = { vanilla: openVanilla, React: openReact, Vue: openVue }

type App = Awaited<ReturnType<typeof startServer>>
let cluster: ReturnType<typeof memoryCluster>
let owner: App
let other: App
let server: LiveServer
let screen: Screen | null

beforeAll(stubDom)
afterAll(() => vi.unstubAllGlobals())
beforeEach(async () => {
  screen = null
  cluster = memoryCluster()
  owner = await startServer({ components: [Board], cluster: cluster('A') })
  other = await startServer({ components: [Board], cluster: cluster('C') })
  // Por último: os MemoryLink falam com o servidor ligado por último.
  server = await startMemoryServer([], { cluster: cluster('B') })
})
afterEach(async () => {
  screen?.close()
  await settle()
  _resetPool()
  for (const running of [server, owner.server, other.server]) await running.shutdown()
})

describe.each(Object.keys(screens))('%s: o dono do singleton some', (name) => {
  async function open() {
    const ana = await owner.connect()
    const id = await ana.mount('Board')
    await ana.call(id, 'increment')
    screen = await screens[name]!()
    await until(() => screen!.count() === 1)
    expect(screen.id()).toBe(id)
    return { screen, id }
  }

  it('este servidor assume: a tela continua, e uma queda da conexão depois disso também', async () => {
    const { screen, id } = await open()
    await owner.server.shutdown()
    expect(await screen.increment()).toBe(2)
    await until(() => screen.count() === 2)
    expect(screen.id()).toBe(id)
    expect(cluster.owners.get('Board')).toEqual({ instanceId: 'B', componentId: id })

    await settle() // a assinatura do estado atual chega ao cliente
    links[0]!.drop()
    await until(() => links.length === 2 && !!screen.id())
    await settle()
    expect(screen.count()).toBe(2)
    expect(await screen.increment()).toBe(3)
  })

  it('outro servidor assume com outro id: a tela recebe o estado dele e continua', async () => {
    const { screen, id } = await open()
    await owner.server.shutdown()
    const caio = await other.connect()
    const newId = await caio.mount('Board')
    await caio.call(newId, 'increment')
    await until(() => screen.count() === 2)
    expect(newId).not.toBe(id)
    expect(screen.id()).toBe(id)
    expect(await screen.increment()).toBe(3)
    await until(() => screen.count() === 3)
    expect(caio.ofType('STATE_DELTA').at(-1).payload.delta).toEqual({ count: 3 })
  })
})
