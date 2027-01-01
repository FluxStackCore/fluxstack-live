// unmount() enquanto o componente monta ou volta de uma queda: o cliente puro, o React e o Vue
// fazem o mesmo, com um LiveServer real (#67).
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Root } from 'react-dom/client'
import type { LiveServer } from '../../packages/core/src/server/LiveServer'
import { LiveComponent } from '../../packages/core/src/component/LiveComponent'
import { LiveConnection, type LiveConnectionOptions } from '../../packages/client/src/connection'
import { LiveComponentHandle } from '../../packages/client/src/component'
import { LiveComponentsProvider } from '../../packages/react/src/LiveComponentsProvider'
import { useLiveComponent } from '../../packages/react/src/hooks/useLiveComponent'
import { _resetPool } from '../../packages/react/src/connectionPool'
import { useLive } from '../../packages/vue/src/index'
import { mountWithLive } from '../../packages/vue/src/__tests__/harness'
import { MemoryLink, links, settle, slowAuth, startMemoryServer, until } from '../memory-server'

let mounts = 0
class Panel extends LiveComponent<{ count: number }> {
  static componentName = 'Panel'
  static defaultState = { count: 0 }
  static publicActions = ['increment'] as const
  protected onMount() {
    mounts++
  }
  increment() {
    return ++this.state.count
  }
}

interface Screen {
  mount(): Promise<void>
  unmount(): Promise<void>
  readonly mounted: boolean
  readonly count: number
  increment(): Promise<unknown>
  /** Tudo o que foi avisado como erro. */
  errors(): unknown[]
}

let server: LiveServer
let closeScreen: (() => void) | null = null
const connectionOptions = { transport: () => new MemoryLink(), reconnectInterval: 10 }

const screens: Record<string, (component: string, options?: LiveConnectionOptions) => Promise<Screen>> = {
  async client(component, options) {
    const connection = new LiveConnection({ ...connectionOptions, ...options })
    closeScreen = () => connection.destroy()
    const handle = new LiveComponentHandle<{ count: number }>(connection, component, { autoMount: false })
    const errors: unknown[] = []
    handle.onError((error) => errors.push(error))
    await until(() => connection.state.connected)
    return {
      mount: () => handle.mount(),
      unmount: () => handle.unmount(),
      get mounted() {
        return handle.mounted
      },
      get count() {
        return handle.state.count
      },
      increment: () => handle.call('increment'),
      errors: () => (handle.error === null ? errors : [...errors, handle.error]),
    }
  },

  async react(component, options) {
    const errors: unknown[] = []
    let live!: {
      count: number
      $connected: boolean
      $componentId: string | null
      $error: string | null
      $mount(): Promise<void>
      $unmount(): Promise<void>
      increment(): Promise<number>
    }
    function Use() {
      const used = useLiveComponent<{ count: number }>(
        component,
        { count: 0 },
        { autoMount: false, onError: (error) => errors.push(error) },
      )
      live = used as unknown as typeof live
      // Lidos no render, como numa tela.
      void [live.$componentId, live.count]
      return null
    }
    const { createRoot } = await import('react-dom/client')
    const node = {
      nodeType: 1,
      nodeName: 'DIV',
      tagName: 'DIV',
      namespaceURI: 'http://www.w3.org/1999/xhtml',
      ownerDocument: document,
      addEventListener() {},
      removeEventListener() {},
      textContent: '',
    }
    const root: Root = createRoot(node as unknown as Element)
    closeScreen = () => root.unmount()
    root.render(
      <LiveComponentsProvider {...connectionOptions} {...options}>
        <Use />
      </LiveComponentsProvider>,
    )
    await until(() => live?.$connected)
    return {
      mount: () => live.$mount(),
      unmount: () => live.$unmount(),
      get mounted() {
        return live.$componentId !== null
      },
      get count() {
        return live.count
      },
      increment: () => live.increment(),
      errors: () => (live.$error === null ? errors : [...errors, live.$error]),
    }
  },

  async vue(component, options) {
    const app = mountWithLive({ ...connectionOptions, ...options }, () =>
      useLive<{ count: number }>(component, { count: 0 }, { autoMount: false }),
    )
    closeScreen = app.unmount
    await until(() => app.ctx.connected.value)
    const { child } = app
    return {
      mount: () => child.mount(),
      unmount: () => child.unmount(),
      get mounted() {
        return child.mounted.value
      },
      get count() {
        return child.state.count
      },
      increment: () => child.call('increment'),
      errors: () => (child.error.value === null ? [] : [child.error.value]),
    }
  },
}

const onServer = () => server.registry.getStats().components
const asked = (type: string) => links.flatMap((link) => link.sent).filter((message) => message.type === type).length

/** Derruba a conexão e espera o cliente voltar e tudo assentar. */
async function dropAndReturn() {
  const count = links.length
  links[count - 1]!.drop()
  await until(() => links.length === count + 1 && links[count]!.isOpen)
  await settle()
}

/** Montado, com `count: 1` já assinado pelo servidor, e pedindo para voltar depois de uma queda. */
async function resuming(screen: Screen) {
  await screen.mount()
  await until(() => screen.mounted)
  await screen.increment()
  await until(() => screen.count === 1)
  await settle()
  links.at(-1)!.drop()
  await until(() => asked('COMPONENT_REHYDRATE') === 1)
  expect(screen.mounted).toBe(false)
}

beforeAll(() => {
  const doc = {
    nodeType: 9,
    readyState: 'complete',
    addEventListener() {},
    removeEventListener() {},
    activeElement: null,
  }
  vi.stubGlobal('document', doc)
  vi.stubGlobal('window', {
    document: doc,
    event: undefined,
    HTMLIFrameElement: class {},
    addEventListener() {},
    removeEventListener() {},
  })
})
afterAll(() => vi.unstubAllGlobals())
beforeEach(async () => {
  mounts = 0
  server = await startMemoryServer([Panel])
})
afterEach(async () => {
  closeScreen?.()
  closeScreen = null
  await settle()
  _resetPool()
  await server.shutdown()
})

describe.each(Object.keys(screens))('%s', (kind) => {
  const open = screens[kind]!

  it('unmount() durante o mount: nada fica no servidor, nem volta depois de uma queda', async () => {
    const screen = await open('Panel')
    const mounting = screen.mount()
    await until(() => asked('COMPONENT_MOUNT') === 1)
    await screen.unmount()
    await mounting
    await settle()
    expect([screen.mounted, onServer(), screen.errors()]).toEqual([false, 0, []])

    await dropAndReturn()
    expect([screen.mounted, onServer(), screen.errors()]).toEqual([false, 0, []])
  })

  it('mount() antes da primeira resposta: termina montado, com um componente só', async () => {
    const screen = await open('Panel')
    const mounting = screen.mount()
    await until(() => asked('COMPONENT_MOUNT') === 1)
    await screen.unmount()
    await screen.mount()
    await mounting
    await until(() => screen.mounted)
    await settle()
    expect([screen.mounted, onServer(), mounts]).toEqual([true, 1, 1])

    await dropAndReturn()
    expect([screen.mounted, onServer()]).toEqual([true, 1])
  })

  it('unmount() na volta de uma queda: não volta', async () => {
    const screen = await open('Panel')
    await resuming(screen)
    await screen.unmount()
    await settle()
    expect([screen.mounted, onServer(), screen.errors()]).toEqual([false, 0, []])

    await dropAndReturn()
    expect([screen.mounted, onServer(), screen.errors()]).toEqual([false, 0, []])
  })

  it('unmount() e mount() na volta de uma queda: um componente só, do zero', async () => {
    const screen = await open('Panel')
    await resuming(screen)
    await screen.unmount()
    await screen.mount()
    await until(() => screen.mounted)
    await settle()
    expect([screen.count, onServer(), screen.errors()]).toEqual([0, 1, []])
    expect(await screen.increment()).toBe(1)
  })

  it('unmount() e mount() seguidos, sem esperar pelo primeiro', async () => {
    const screen = await open('Panel')
    await screen.mount()
    await until(() => screen.mounted)
    await screen.increment()
    void screen.unmount()
    await screen.mount()
    await settle()
    expect([screen.mounted, screen.count, onServer()]).toEqual([true, 0, 1])
  })

  it('mount que o servidor recusa depois de unmount(): nenhum erro é avisado', async () => {
    const screen = await open('OnlyAna')
    const mounting = screen.mount()
    await until(() => asked('COMPONENT_MOUNT') === 1)
    await screen.unmount()
    await mounting
    await settle()
    expect([screen.mounted, screen.errors()]).toEqual([false, []])

    await screen.mount().catch(() => {})
    await until(() => screen.errors().length > 0)
    expect(String(screen.errors()[0])).toContain('AUTH_DENIED')
  })

  it('unmount() antes de o login terminar: nada é pedido ao servidor', async () => {
    let answer!: () => void
    server.useAuth({
      name: 'manual',
      authenticate: () => new Promise((resolve) => (answer = () => resolve(null))),
    })
    const screen = await open('Panel', { auth: { token: 't' } })
    const mounting = screen.mount()
    await until(() => !!answer)
    await screen.unmount()
    answer()
    await mounting
    await settle()
    expect([screen.mounted, asked('COMPONENT_MOUNT'), screen.errors()]).toEqual([false, 0, []])
    await screen.mount()
    await until(() => screen.mounted)
  })

  it('singleton: desistir de um mount e pedir outro', async () => {
    const screen = await open('Board')
    const mounting = screen.mount()
    await until(() => asked('COMPONENT_MOUNT') === 1)
    await screen.unmount()
    await mounting
    await screen.mount()
    await until(() => screen.mounted)
    await settle()
    expect(onServer()).toBe(1)
    expect(await screen.increment()).toBe(1)
    await until(() => screen.count === 1)
    await screen.unmount()
    await settle()
    expect(onServer()).toBe(0)
  })
})

it.each(['react', 'vue'])('%s: unmount() e mount() sem conexão: monta do zero quando ela volta', async (kind) => {
  server.useAuth(slowAuth())
  const screen = await screens[kind]!('Panel')
  await screen.mount()
  await until(() => screen.mounted)
  await screen.increment()
  await settle()
  links[0]!.drop()
  await until(() => !screen.mounted)
  await screen.unmount()
  await screen.mount()
  expect(screen.mounted).toBe(false)
  await until(() => screen.mounted)
  await settle()
  expect([screen.count, onServer()]).toEqual([0, 1])
})
