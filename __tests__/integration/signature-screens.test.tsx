// A assinatura que as telas guardam para retomar: a mais nova, na memória e no localStorage. Com
// `renewAsPatch` (#60) o registro é o texto sem compressão, e o navegador pode não ter espaço para ele.
// React e Vue de verdade contra um LiveServer real.
import type { ReactNode } from 'react'
import type { Root } from 'react-dom/client'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import type { LiveServer } from '../../packages/core/src/server/LiveServer'
import type { SignedState } from '../../packages/core/src/security/StateSignature'
import { LiveComponentsProvider } from '../../packages/react/src/LiveComponentsProvider'
import { useLiveComponent } from '../../packages/react/src/hooks/useLiveComponent'
import { _resetPool } from '../../packages/react/src/connectionPool'
import { useLive } from '../../packages/vue/src/index'
import { mountWithLive } from '../../packages/vue/src/__tests__/harness'
import { MemoryLink, links, startMemoryServer, until } from '../memory-server'
import { container, stubDom } from '../react-dom-stub'
import { Items, QuotaStorage, patchesIn, type ItemsState, type Message } from '../signature-fixtures'

const SECRET = 'o-mesmo-segredo-em-todos-os-servidores'
const servers: LiveServer[] = []
let storage: QuotaStorage
let received: Message[]
let sent: Message[]

class Link extends MemoryLink {
  override open(handlers: Parameters<MemoryLink['open']>[0]) {
    super.open({
      ...handlers,
      onMessage: (data: string | ArrayBuffer) => {
        for (const m of [JSON.parse(String(data))].flat() as Message[]) {
          received.push(m)
          handlers.onMessage(JSON.stringify(m))
        }
      },
    })
  }
  override send(data: string | ArrayBuffer) {
    sent.push(JSON.parse(String(data)) as Message)
    super.send(data)
  }
}

interface Screen {
  state(): ItemsState
  id(): string | null
  call(action: string, payload: unknown): Promise<unknown>
  /** Como fechar a aba: nada é desmontado antes. */
  leave(): Promise<void>
}
const initial = { items: [], title: '' } satisfies ItemsState

async function react(): Promise<Screen> {
  type Live = ItemsState & { $componentId: string | null; $callAndWait(a: string, p: unknown): Promise<unknown> }
  let live!: Live
  function View(): ReactNode {
    live = useLiveComponent<ItemsState>('Items', initial) as unknown as Live
    return null
  }
  const { createRoot } = await import('react-dom/client')
  const root: Root = createRoot(container())
  root.render(
    <LiveComponentsProvider transport={() => new Link()} reconnectInterval={5}>
      <View />
    </LiveComponentsProvider>,
  )
  return {
    state: () => live,
    id: () => live?.$componentId ?? null,
    call: (action, payload) => live.$callAndWait(action, payload),
    async leave() {
      root.unmount()
      await new Promise((r) => setTimeout(r, 20))
      _resetPool()
    },
  }
}

async function vue(): Promise<Screen> {
  const app = mountWithLive({ transport: () => new Link(), reconnectInterval: 5 }, () =>
    useLive<ItemsState>('Items', initial),
  )
  return {
    state: () => app.child.state as ItemsState,
    id: () => app.child.componentId.value,
    call: (action, payload) => (app.child.call as (a: string, p: unknown) => Promise<unknown>)(action, payload),
    leave: async () => app.unmount(),
  }
}

const open = async (ui: () => Promise<Screen>) => {
  const screen = await ui()
  await until(() => !!screen.id())
  return screen
}
const serve = async (renewAsPatch: boolean) => {
  const server = await startMemoryServer([Items], {
    stateSignature: { secret: SECRET, renewInterval: 1, renewAsPatch },
  })
  servers.push(server)
  return server
}

/** O registro que um reload usaria, aberto com a chave do servidor. */
const saved = () => {
  const [record] = [...storage.items.values()]
  const signed = record === undefined ? null : (JSON.parse(record) as { signedState: SignedState }).signedState
  const { stateSignature } = servers[servers.length - 1]!
  if (signed) expect(stateSignature.validateState(signed, { skipNonce: true })).toEqual({ valid: true })
  return signed && { signed, state: stateSignature.extractData(signed) as unknown as ItemsState }
}
let edits = 0
/** Uma edição, até o navegador guardar a assinatura dela. */
async function edit(screen: Screen) {
  const title = `edição ${++edits}`
  await screen.call('rename', { title })
  await until(() => saved()?.state.title === title)
  return title
}
async function untilPatches(screen: Screen) {
  for (let i = 0; i < 40; i++) {
    await edit(screen)
    if (patchesIn(received).length >= 2) return
  }
  throw new Error('os remendos não começaram')
}

beforeAll(stubDom)
afterAll(() => vi.unstubAllGlobals())
beforeEach(() => {
  received = []
  sent = []
  storage = new QuotaStorage()
  vi.stubGlobal('localStorage', storage)
})
afterEach(async () => {
  vi.restoreAllMocks()
  for (const server of servers.splice(0)) await server.shutdown()
})

describe.each([
  ['React', react],
  ['Vue', vue],
] as const)('%s: a assinatura guardada', (_name, ui) => {
  let screen: Screen
  afterEach(() => screen.leave())

  it.each([false, true])(
    'é sempre a mais nova, e é dela que a página recarregada parte, em outro servidor (remendos: %s)',
    async (renewAsPatch) => {
      const first = await serve(renewAsPatch)
      screen = await open(ui)
      // Do mount.
      expect(saved()?.state).toMatchObject(initial)
      // De STATE_SIGNATURE.
      await screen.call('seed', { n: 200 })
      if (renewAsPatch) await untilPatches(screen)
      else await edit(screen)
      const title = await edit(screen)
      expect(saved()!.signed.compressed).toBe(!renewAsPatch)

      // De STATE_UPDATE: outra chamada do servidor manda o estado inteiro.
      const before = saved()!.signed.version
      const link = first.registry as unknown as { wsConnections: Map<string, never> }
      first.registry.resyncConnection(link.wsConnections.get(screen.id()!)!)
      await until(() => saved()!.signed.version > before)
      expect(saved()!.state.title).toBe(title)
      if (renewAsPatch) await untilPatches(screen)
      const last = saved()!

      await screen.leave()
      await serve(renewAsPatch)
      sent = []
      screen = await open(ui)
      expect(sent.find((m) => m.type === 'COMPONENT_REHYDRATE')?.payload.signedState).toEqual(last.signed)
      await until(() => screen.state().title === last.state.title)
      expect(JSON.parse(JSON.stringify(screen.state().items))).toEqual(last.state.items)
      // De STATE_REHYDRATED: a seguinte parte desta.
      expect(saved()!.signed.version).toBe(last.signed.version + 1)
    },
  )

  it('queda: volta do último remendo', async () => {
    await serve(true)
    screen = await open(ui)
    await screen.call('seed', { n: 200 })
    await untilPatches(screen)
    const title = await edit(screen)
    const id = screen.id()
    links[links.length - 1]!.drop()
    await until(() => !!screen.id() && screen.id() !== id)
    await until(() => screen.state().title === title)
    received = []
    await untilPatches(screen)
  })
})

describe.each([
  ['React', react],
  ['Vue', vue],
] as const)('%s: localStorage sem espaço', (_name, ui) => {
  let screen: Screen
  afterEach(() => screen.leave())

  /** Edita `times` vezes e diz o que um reload traria depois de cada uma. */
  async function run(renewAsPatch: boolean, prepare: () => void, times = 20) {
    await serve(renewAsPatch)
    screen = await open(ui)
    await screen.call('seed', { n: 200 })
    await edit(screen)
    prepare()
    for (let i = 0; i < times; i++) await edit(screen)
    return saved()!
  }

  it('o texto não cabe, o comprimido cabe: nenhuma renovação deixa de ser gravada, como sem a opção', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    // Espaço para o registro comprimido crescer um pouco, e só.
    const last = await run(true, () => {
      storage.quota = storage.used + 2000
    })
    expect(last.signed.compressed).toBe(true)
    expect(received.some((m) => m.type === 'STATE_SIGNATURE' && m.payload.plain)).toBe(true)
    expect(patchesIn(received)).toHaveLength(0)
    expect(sent.filter((m) => m.type === 'SIGNATURE_PATCHES').map((m) => m.payload)).toEqual([
      { accept: true },
      { accept: false },
    ])

    await screen.leave()
    await serve(true)
    screen = await open(ui)
    await until(() => screen.state().title === last.state.title)
  })

  it('já há muito guardado: o texto nem é gravado, e o espaço fica para os outros', async () => {
    const big = 'x'.repeat(1024 * 1024 - 12_000)
    const last = await run(true, () => storage.setItem('do-app', big))
    expect(last.signed.compressed).toBe(true)
    expect(patchesIn(received)).toHaveLength(0)
    expect(storage.used).toBeLessThan(1024 * 1024)
    expect(storage.getItem('do-app')).toBe(big)
  })

  it('enche no meio dos remendos: o registro volta a ser o comprimido, com o estado mais novo', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    await serve(true)
    screen = await open(ui)
    await screen.call('seed', { n: 200 })
    await untilPatches(screen)
    expect(saved()!.signed.compressed).toBe(false)
    // Outra parte do app ocupa o que sobrava.
    storage.quota = storage.used - 1

    // `edit` espera o navegador guardar a assinatura desta edição: o registro antigo não ficou.
    await edit(screen)
    expect(saved()!.signed.compressed).toBe(true)
    expect(sent.filter((m) => m.type === 'SIGNATURE_PATCHES').at(-1)?.payload).toEqual({ accept: false, resend: true })
    received = []
    const title = await edit(screen)
    expect(patchesIn(received)).toHaveLength(0)

    await screen.leave()
    await serve(true)
    screen = await open(ui)
    await until(() => screen.state().title === title)
  })

  it('nem o comprimido cabe: o mesmo que sem a opção (o registro anterior fica, com aviso no console)', async () => {
    const outcome = async (renewAsPatch: boolean) => {
      storage.clear()
      storage.quota = Number.POSITIVE_INFINITY
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
      await serve(renewAsPatch)
      screen = await open(ui)
      await screen.call('seed', { n: 200 })
      const title = await edit(screen)
      storage.quota = 0
      await screen.call('rename', { title: 'não coube' })
      await until(() => warn.mock.calls.some(([text]) => String(text).includes('Failed to persist state')))
      const kept = saved()!.state.title === title
      await screen.leave()
      return kept
    }
    expect(await outcome(false)).toBe(true)
    expect(await outcome(true)).toBe(true)
    storage.quota = Number.POSITIVE_INFINITY
    storage.clear()
    screen = await open(ui)
  })
})
