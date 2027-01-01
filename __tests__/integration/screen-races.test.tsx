// O que acontece com um componente quando a conexão, o login ou o servidor mudam no pior momento. O
// cliente puro, o Vue e o React passam pelos mesmos casos, contra um LiveServer real (`testLive`).
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { AuthenticatedContext } from '../../packages/core/src/auth/LiveAuthContext'
import { LiveComponent } from '../../packages/core/src/component/LiveComponent'
import { LiveComponentHandle } from '../../packages/client/src/component'
import { LiveConnection, type LiveConnectionOptions } from '../../packages/client/src/connection'
import { testLive, until, type TestLive } from '../../packages/client/src/testing'
import { LiveComponentsProvider, useLiveComponents } from '../../packages/react/src/LiveComponentsProvider'
import { useLiveComponent } from '../../packages/react/src/hooks/useLiveComponent'
import { _resetPool } from '../../packages/react/src/connectionPool'
import { useLive } from '../../packages/vue/src/index'
import { mountWithLive } from '../../packages/vue/src/__tests__/harness'
import { container, stubDom } from '../react-dom-stub'

type State = { count: number; box: { name: string; deep: { n: number } } }
const initial = (): State => ({ count: 0, box: { name: '', deep: { n: 0 } } })

/** Quanto o `onMount` do servidor demora: cada um espera a promessa que estiver aqui quando ele começa. */
let gate: Promise<void> = Promise.resolve()
function hold(): () => void {
  let open!: () => void
  gate = new Promise((resolve) => (open = resolve))
  return () => {
    gate = Promise.resolve()
    open()
  }
}

class Panel extends LiveComponent<State> {
  static componentName = 'Panel'
  static defaultState = initial()
  static publicActions = ['increment', 'rename'] as const
  static updatableFields = [] as const
  protected override async onMount() {
    await gate
  }
  increment() {
    return ++this.state.count
  }
  rename(p: { name: string }) {
    this.state.box = { ...this.state.box, name: p.name }
  }
}
class Editors extends Panel {
  static override componentName = 'Editors'
  static auth = { required: true, roles: ['editor'] }
}
class Members extends Panel {
  static override componentName = 'Members'
  static auth = { required: true }
}
class Broken extends Panel {
  static override componentName = 'Broken'
  constructor(...args: ConstructorParameters<typeof Panel>) {
    super(...args)
    throw new Error('quebrado')
  }
}

interface Screen {
  connection: LiveConnection
  mounted(): boolean
  count(): number
  error(): string | null
  call(action: string, payload?: unknown): Promise<unknown>
  close(): void
}
const INTERVAL = { reconnectInterval: 5, heartbeatInterval: 60_000 }

const screens: Record<string, (live: TestLive, name: string, options: LiveConnectionOptions) => Promise<Screen>> = {
  async client(live, name, options) {
    const connection = new LiveConnection({ ...INTERVAL, ...options, transport: live.transport })
    const handle = new LiveComponentHandle<State>(connection, name, { initialState: initial() })
    return {
      connection,
      mounted: () => handle.mounted,
      count: () => handle.state.count,
      error: () => handle.error,
      call: (action, payload) => handle.call(action, payload),
      close: () => connection.destroy(),
    }
  },
  async vue(live, name, options) {
    const app = mountWithLive({ ...INTERVAL, ...options, transport: live.transport }, () =>
      useLive<State>(name, initial()),
    )
    return {
      connection: app.ctx.connection,
      mounted: () => app.child.mounted.value,
      count: () => app.child.state.count,
      error: () => app.child.error.value,
      call: (action, payload) => app.child.call(action, payload),
      close: app.unmount,
    }
  },
  async react(live, name, options) {
    let used!: State & {
      $componentId: string | null
      $error: string | null
      $callAndWait(action: string, payload?: unknown): Promise<{ result: unknown }>
    }
    let context!: ReturnType<typeof useLiveComponents>
    function View() {
      context = useLiveComponents()
      used = useLiveComponent<State>(name, initial()) as unknown as typeof used
      void [used.$componentId, used.count]
      return null
    }
    const root = (await import('react-dom/client')).createRoot(container())
    root.render(
      <LiveComponentsProvider {...INTERVAL} {...options} transport={live.transport}>
        <View />
      </LiveComponentsProvider>,
    )
    await until(() => used)
    return {
      connection: { authenticate: (credentials: object) => context.authenticate(credentials) } as LiveConnection,
      mounted: () => used.$componentId !== null,
      count: () => used.count,
      error: () => used.$error,
      call: async (action, payload) => (await used.$callAndWait(action, payload)).result,
      close: () => root.unmount(),
    }
  },
}

let live: TestLive
let screen: Screen | null
/** O que as telas pediram ao servidor, desde o começo do teste. */
let asked: string[]
/** Quanto a tela espera por uma montagem ou retomada (10 s no navegador). */
let deadline: number | undefined
const count = (type: string) => asked.filter((sent) => sent === type).length
const onServer = () => live.server.registry.getStats().components

beforeAll(stubDom)
afterAll(() => vi.unstubAllGlobals())
beforeEach(async () => {
  screen = null
  asked = []
  deadline = undefined
  gate = Promise.resolve()
  live = await testLive({ components: [Panel, Editors, Members, Broken] })
  // O token é o id; depois de dois-pontos, o papel. Vazio é logout.
  live.server.useAuth({
    name: 'por-token',
    async authenticate({ token, ms }) {
      await new Promise((resolve) => setTimeout(resolve, Number(ms ?? 0)))
      const [id, role] = String(token ?? '').split(':')
      return id ? new AuthenticatedContext({ id, roles: role ? [role] : [] }) : null
    },
  })
  const { sendMessageAndWait } = LiveConnection.prototype
  vi.spyOn(LiveConnection.prototype, 'sendMessageAndWait').mockImplementation(function (
    this: LiveConnection,
    message,
    timeout,
  ) {
    asked.push(message.type)
    return sendMessageAndWait.call(this, message, message.type.startsWith('COMPONENT_') ? deadline : timeout)
  })
})
afterEach(async () => {
  screen?.close()
  await new Promise((resolve) => setTimeout(resolve, 20))
  _resetPool()
  await live.close()
  vi.restoreAllMocks()
})

describe.each(Object.keys(screens))('%s', (kind) => {
  async function open(name: string, options: LiveConnectionOptions = {}) {
    screen = await screens[kind]!(live, name, options)
    return screen
  }
  /** Montado, com `count: 1` já assinado pelo servidor. */
  async function counted() {
    const opened = await open('Panel')
    await until(() => opened.mounted())
    await opened.call('increment')
    await until(() => opened.count() === 1)
    await live.settle()
    return opened
  }

  it('queda no meio da montagem: monta na conexão seguinte, um componente só', async () => {
    const release = hold()
    const opened = await open('Panel')
    await until(() => count('COMPONENT_MOUNT') === 1)
    await live.settle()
    live.drop()
    release()
    await until(() => opened.mounted())
    await live.settle()
    expect([onServer(), count('COMPONENT_MOUNT'), opened.error()]).toEqual([1, 2, null])
    expect(await opened.call('increment')).toBe(1)
  })

  it('queda no meio da retomada: a conexão seguinte retoma o mesmo estado', async () => {
    const opened = await counted()
    const release = hold()
    live.drop()
    await until(() => count('COMPONENT_REHYDRATE') === 1)
    await live.settle()
    live.drop()
    release()
    await until(() => opened.mounted())
    await live.settle()
    expect([opened.count(), onServer(), count('COMPONENT_MOUNT')]).toEqual([1, 1, 1])
    expect(opened.error()).toBeNull()
    expect(await opened.call('increment')).toBe(2)
  })

  it('retomada lenta: avisa, não monta do zero, e a conexão seguinte volta de onde estava', async () => {
    const opened = await counted()
    const release = hold()
    deadline = 40
    live.drop()
    await until(() => opened.error()?.includes('timeout'))
    await new Promise((resolve) => setTimeout(resolve, 60))
    expect([opened.mounted(), count('COMPONENT_MOUNT')]).toEqual([false, 1])
    release()
    deadline = undefined
    live.drop()
    await until(() => opened.mounted())
    await live.settle()
    expect([opened.count(), onServer(), opened.error()]).toEqual([1, 1, null])
  })

  it('logout durante o login: quem exige login não fica montado, e monta quando a pessoa entra', async () => {
    const opened = await open('Members')
    await until(() => opened.error()?.includes('AUTH_DENIED'))
    const login = opened.connection.authenticate({ token: 'ana', ms: 30 })
    const logout = opened.connection.authenticate({})
    await Promise.all([login, logout])
    await live.settle()
    await new Promise((resolve) => setTimeout(resolve, 100))
    expect([opened.mounted(), onServer()]).toEqual([false, 0])

    await opened.connection.authenticate({ token: 'bia' })
    await until(() => opened.mounted())
    expect(onServer()).toBe(1)
  })

  it('a mesma pessoa ganha o papel que faltava: o componente recusado monta', async () => {
    const opened = await open('Editors', { auth: { token: 'ana' } })
    await until(() => opened.error()?.includes('AUTH_DENIED'))
    await opened.connection.authenticate({ token: 'ana:editor' })
    await until(() => opened.mounted())
    expect(opened.error()).toBeNull()
  })

  it('recusado por outro motivo: o login não faz o Vue nem o React pedirem de novo', async () => {
    const opened = await open('Broken')
    await until(() => opened.error() === 'quebrado')
    const before = count('COMPONENT_MOUNT')
    await opened.connection.authenticate({ token: 'ana' })
    await live.settle()
    await new Promise((resolve) => setTimeout(resolve, 80))
    expect(count('COMPONENT_MOUNT') > before).toBe(kind === 'client')
  })
})

describe('vue', () => {
  it('uma mudança altera os objetos do estado no lugar: o que a tela guardou de dentro dele continua valendo', async () => {
    const app = mountWithLive({ ...INTERVAL, transport: live.transport }, () => useLive<State>('Panel', initial()))
    try {
      const { child } = app
      await until(() => child.mounted.value)
      const { state } = child
      const current = state.box
      await child.call('rename', { name: 'nova' })
      await until(() => current.name === 'nova')
      expect(state.box).toBe(current)
      expect(child.state).toBe(state)
      await live.settle()
      live.drop()
      await until(() => !child.mounted.value)
      await until(() => child.mounted.value)
      expect([child.state === state, state.box.name]).toEqual([true, 'nova'])
    } finally {
      app.unmount()
    }
  })

  it('perdeu o acesso: o estado da tela volta ao inicial, sem o que só o servidor tinha mandado', async () => {
    const app = mountWithLive({ ...INTERVAL, transport: live.transport, auth: { token: 'ana' } }, () =>
      useLive<Partial<State>>('Members', { box: initial().box }),
    )
    try {
      const { child, ctx } = app
      await until(() => child.mounted.value)
      await child.call('rename', { name: 'segredo' })
      await until(() => child.state.box?.name === 'segredo')
      expect(child.state.count).toBe(0)
      await ctx.connection.authenticate({})
      await until(() => !child.mounted.value)
      expect([{ ...child.state }, child.errorCode.value]).toEqual([{ box: initial().box }, 'AUTH_DENIED'])
    } finally {
      app.unmount()
    }
  })

  it('onRehydrate: uma vez por retomada, com o componente montado; um erro nele não joga fora o estado', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const seen: boolean[] = []
    const app = mountWithLive({ ...INTERVAL, transport: live.transport }, () => {
      const panel = useLive<State>('Panel', initial(), {
        onRehydrate() {
          seen.push(panel.mounted.value)
          throw new Error('do app')
        },
      })
      return panel
    })
    try {
      const { child } = app
      await until(() => child.mounted.value)
      await child.call('increment')
      await live.settle()
      expect(seen).toEqual([])
      for (const times of [1, 2]) {
        live.drop()
        await until(() => seen.length === times && child.mounted.value)
        // Antes da próxima renovação: o que há é a assinatura da própria retomada.
        expect(child.signedState.value).not.toBeNull()
        await live.settle()
        expect([child.state.count, child.error.value]).toEqual([1, null])
      }
      expect([seen, onServer(), count('COMPONENT_MOUNT')]).toEqual([[true, true], 1, 1])
    } finally {
      app.unmount()
    }
  })
})
