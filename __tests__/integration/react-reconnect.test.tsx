// useLiveComponent com o React de verdade contra um LiveServer real.
import { describe, it, expect, beforeAll, beforeEach, afterAll, afterEach, vi } from 'vitest'
import type { Root } from 'react-dom/client'
import { useEffect, useState, type ReactNode } from 'react'
import type { LiveServer } from '../../packages/core/src/server/LiveServer'
import { MOUNT_TIMEOUT_MS, type LiveConnectionOptions } from '../../packages/client/src/connection'
import { LiveComponentsProvider, useLiveComponents } from '../../packages/react/src/LiveComponentsProvider'
import { useLiveComponent } from '../../packages/react/src/hooks/useLiveComponent'
import { useLiveChunkedUpload } from '../../packages/react/src/hooks/useLiveChunkedUpload'
import { _resetPool } from '../../packages/react/src/connectionPool'
import {
  MemoryLink,
  byToken,
  limitAuthWait,
  links,
  settle,
  slowAuth,
  startMemoryServer,
  until,
  type CounterState,
} from '../memory-server'

type Live = CounterState & {
  $componentId: string | null
  $status: string
  $errorCode: string | null
  increment(): Promise<number>
}

let server: LiveServer
let root: Root | null = null
let live: Record<string, Live> = {}
let context: ReturnType<typeof useLiveComponents>

function Use({ component, as = component }: { component: string; as?: string }) {
  context = useLiveComponents()
  live[as] = useLiveComponent<CounterState>(component, { count: 0, tags: {} }) as unknown as Live
  return null
}

/** Só monta os filhos depois do primeiro login: o estado deles passa a ter dono. */
function AfterLogin({ children }: { children: ReactNode }) {
  const { authenticated } = useLiveComponents()
  const [shown, setShown] = useState(false)
  useEffect(() => {
    if (authenticated) setShown(true)
  }, [authenticated])
  return shown ? children : null
}

/** O mínimo de DOM que o react-dom pede para montar componentes que não desenham nada. */
function container(): Element {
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
  return node as unknown as Element
}

async function render(children: ReactNode, options: LiveConnectionOptions = {}) {
  const { createRoot } = await import('react-dom/client')
  root = createRoot(container())
  root.render(
    <LiveComponentsProvider transport={() => new MemoryLink()} reconnectInterval={10} {...options}>
      {children}
    </LiveComponentsProvider>,
  )
}
const mounted = (as: string) => !!live[as]?.$componentId && live[as]!.$status === 'synced'

beforeAll(() => {
  const doc = { nodeType: 9, readyState: 'complete', addEventListener() {}, activeElement: null }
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
  live = {}
  server = await startMemoryServer()
})
afterEach(async () => {
  MemoryLink.afterMessage = null
  root?.unmount()
  root = null
  await settle()
  _resetPool()
  await server.shutdown()
})

describe('React: sendBinaryDelta', () => {
  it('o que chega entre o render e o registro não se perde', async () => {
    let early: ((componentId: string) => void) | null = (componentId) => {
      early = null
      const id = new TextEncoder().encode(componentId)
      links[0]!.deliver(new Uint8Array([0x01, id.length, ...id, 7]))
    }
    function Binary() {
      const counter = useLiveComponent<CounterState>(
        'Counter',
        { count: 0, tags: {} },
        { binaryDecoder: (payload) => ({ count: payload[0] }) },
      )
      live.Counter = counter as unknown as Live
      if (counter.$componentId) early?.(counter.$componentId)
      return null
    }
    await render(<Binary />)
    await until(() => mounted('Counter'))
    await settle()
    expect(live.Counter!.count).toBe(7)
  })
})

describe('React: upload', () => {
  it('useLiveChunkedUpload envia pelo componente montado, também depois de uma queda', async () => {
    let upload!: ReturnType<typeof useLiveChunkedUpload>
    const errors: string[] = []
    function Uploader() {
      const files = useLiveComponent('Files', { fileUrl: '', progress: 0 })
      live.Files = files as unknown as Live
      upload = useLiveChunkedUpload(files as unknown as Parameters<typeof useLiveChunkedUpload>[0], {
        useBinaryProtocol: false,
        onError: (e) => errors.push(e),
      })
      return null
    }
    const url = () => (live.Files as unknown as { fileUrl: string }).fileUrl
    await render(<Uploader />)
    await until(() => mounted('Files'))
    await upload.uploadFile(new File(['oi'], 'a.txt', { type: 'text/plain' }))
    expect(errors).toEqual([])
    await until(() => url() === '/ok/a.txt')

    links[0]!.drop()
    await until(() => !mounted('Files'))
    await until(() => mounted('Files'))
    await upload.uploadFile(new File(['oi'], 'b.txt', { type: 'text/plain' }))
    expect(errors).toEqual([])
    await until(() => url() === '/ok/b.txt')
  })
})

describe('React: logout e troca de usuário', () => {
  it('logout desmonta quem exige login e limpa a tela; o mesmo usuário volta de onde estava', async () => {
    server.useAuth(byToken)
    await render(
      <AfterLogin>
        <Use component="Private" />
        <Use component="Counter" />
      </AfterLogin>,
      { auth: { token: 'ana' } },
    )
    await until(() => mounted('Private') && mounted('Counter'))
    await live.Private!.increment()
    await until(() => live.Private!.count === 1)
    await settle()

    await context.authenticate({})
    await until(() => !live.Private!.$componentId)
    expect(live.Private!.$errorCode).toBe('AUTH_DENIED')
    expect(live.Private!.count).toBe(0)
    await expect(live.Private!.increment()).rejects.toThrow()
    expect(mounted('Counter')).toBe(true)

    await context.authenticate({ token: 'ana' })
    await until(() => mounted('Private'))
    await until(() => live.Private!.count === 1)
  })

  it('troca direta de usuário: quem perdeu o acesso volta quando o dono volta', async () => {
    server.useAuth(byToken)
    await render(
      <AfterLogin>
        <Use component="OnlyAna" />
      </AfterLogin>,
      { auth: { token: 'ana' } },
    )
    await until(() => mounted('OnlyAna'))
    await context.authenticate({ token: 'bia' })
    await until(() => !live.OnlyAna!.$componentId)
    await settle()
    await context.authenticate({ token: 'ana' })
    await until(() => mounted('OnlyAna'))
  })
})

describe('React: usuário logado depois de uma queda', () => {
  const auth = { token: 't' }

  it.each(['Counter', 'Private'])('%s volta de onde estava', async (name) => {
    server.useAuth(slowAuth())
    await render(
      <AfterLogin>
        <Use component={name} />
      </AfterLogin>,
      { auth },
    )
    await until(() => mounted(name) && context.authenticated)
    await live[name]!.increment()
    await settle()

    links[0]!.drop()
    await until(() => !mounted(name))
    await until(() => mounted(name))
    await settle()

    expect(live[name]!.count).toBe(1)
    expect(await live[name]!.increment()).toBe(2)
  })

  it('login recusado: monta do zero em vez de ficar parado', async () => {
    let reply: 'ok' | 'refuse' = 'ok'
    server.useAuth(slowAuth(() => reply))
    await render(
      <AfterLogin>
        <Use component="Counter" />
      </AfterLogin>,
      { auth },
    )
    await until(() => mounted('Counter') && context.authenticated)
    await live.Counter!.increment()
    await settle()

    reply = 'refuse'
    links[0]!.drop()
    await until(() => !mounted('Counter'))
    await until(() => mounted('Counter'))
    expect(await live.Counter!.increment()).toBe(1)
  })

  it('login recusado em componente que exige login: retoma quando a pessoa entra de novo', async () => {
    let reply: 'ok' | 'refuse' = 'ok'
    server.useAuth(slowAuth(() => reply))
    await render(
      <AfterLogin>
        <Use component="Private" />
      </AfterLogin>,
      { auth },
    )
    await until(() => mounted('Private') && context.authenticated)
    await live.Private!.increment()
    await settle()

    reply = 'refuse'
    links[0]!.drop()
    await until(() => live.Private!.$errorCode === 'AUTH_DENIED')
    reply = 'ok'
    expect(await context.authenticate({ token: 'novo' })).toBe(true)
    await until(() => mounted('Private'))
    await settle()
    expect(live.Private!.count).toBe(1)
  })

  it('login que nunca responde: o componente volta mesmo assim', async () => {
    limitAuthWait(100)
    let reply: 'ok' | 'hang' = 'ok'
    server.useAuth(slowAuth(() => reply))
    await render(
      <AfterLogin>
        <Use component="Counter" />
      </AfterLogin>,
      { auth },
    )
    await until(() => mounted('Counter') && context.authenticated)

    reply = 'hang'
    links[0]!.drop()
    await until(() => !mounted('Counter'))
    await until(() => mounted('Counter'))
    expect(await live.Counter!.increment()).toBe(1)
  })

  it('outra queda durante a espera do login não perde o estado', async () => {
    let reply: 'ok' | 'hang' = 'ok'
    server.useAuth(slowAuth(() => reply))
    await render(
      <AfterLogin>
        <Use component="Counter" />
      </AfterLogin>,
      { auth },
    )
    await until(() => mounted('Counter') && context.authenticated)
    await live.Counter!.increment()
    await settle()

    reply = 'hang'
    links[0]!.drop()
    await until(() => !!links[1]?.sent.some((m) => m.type === 'AUTH'))
    await settle()
    reply = 'ok'
    links[1]!.drop()
    await until(() => links.length === 3 && mounted('Counter'))
    await settle()
    expect(live.Counter!.count).toBe(1)
  })
})

describe('React: problema durante o mount', () => {
  /** Conexão cuja primeira tentativa de mount não chega ao servidor. */
  class LosesFirstMount extends MemoryLink {
    static onMount: (link: MemoryLink) => void = () => {}
    override send(data: string | ArrayBuffer) {
      if (links[0] === this && String(data).includes('COMPONENT_MOUNT')) return LosesFirstMount.onMount(this)
      super.send(data)
    }
  }
  const transport = () => new LosesFirstMount()

  it('conexão que cai no meio: o componente monta na próxima', async () => {
    LosesFirstMount.onMount = (link) => link.drop()
    await render(<Use component="Counter" />, { transport })
    await until(() => links.length === 2 && mounted('Counter'))
    expect(await live.Counter!.increment()).toBe(1)
    expect(live.Counter!.$errorCode).toBeNull()
  })

  it('mount sem resposta: volta quando a conexão é refeita', async () => {
    LosesFirstMount.onMount = () => {}
    await render(<Use component="Counter" />, { transport })
    await until(() => !!live.Counter)
    await new Promise((r) => setTimeout(r, MOUNT_TIMEOUT_MS + 200))
    expect(live.Counter!.$status).toBe('error')
    links[0]!.drop()
    await until(() => mounted('Counter'))
  }, 20_000)
})

describe('React: singleton usado duas vezes na página', () => {
  // Entrega a mudança colada à resposta do mount, antes de o hook se registrar.
  const deltaAfterMount = (nth: number, count: number) => {
    let seen = 0
    MemoryLink.afterMessage = (m) => {
      const id = m.result?.componentId
      if (!id || ++seen !== nth) return
      links[0]!.deliver({ type: 'STATE_DELTA', componentId: id, payload: { delta: { count } } })
    }
  }

  it('o segundo uso recebe a mudança que chega entre a resposta do mount e o registro', async () => {
    deltaAfterMount(2, 7)
    await render([<Use key="a" component="Board" as="a" />, <Use key="b" component="Board" as="b" />])
    await until(() => mounted('a') && mounted('b'))
    await settle()
    expect([live.a!.count, live.b!.count]).toEqual([7, 7])
  })

  it('segundo uso que aparece depois, com o primeiro já registrado', async () => {
    await render(<Use key="a" component="Board" as="a" />)
    await until(() => mounted('a'))
    deltaAfterMount(1, 7)
    root!.render(
      <LiveComponentsProvider transport={() => new MemoryLink()} reconnectInterval={10}>
        <Use key="a" component="Board" as="a" />
        <Use key="b" component="Board" as="b" />
      </LiveComponentsProvider>,
    )
    await until(() => !!live.b && mounted('b'))
    await settle()
    expect([live.a!.count, live.b!.count]).toEqual([7, 7])
  })
})
