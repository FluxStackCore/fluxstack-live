// O que o navegador escreve numa sala aparece na hora e termina igual ao servidor, no cliente puro,
// no React e no Vue, com um LiveServer real (#66).
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import type { Root } from 'react-dom/client'
import { LiveComponent } from '../../packages/core/src/component/LiveComponent'
import { LiveRoom } from '../../packages/core/src/rooms/LiveRoom'
import { LiveConnection } from '../../packages/client/src/connection'
import { LiveComponentHandle } from '../../packages/client/src/component'
import { applyDelta } from '../../packages/client/src/state'
import type { RoomHandle } from '../../packages/client/src/rooms'
import { testLive, until, type TestLive, type TestLiveOptions } from '../../packages/client/src/testing'
import { LiveComponentsProvider } from '../../packages/react/src/LiveComponentsProvider'
import { useLiveComponent } from '../../packages/react/src/hooks/useLiveComponent'
import { _resetPool } from '../../packages/react/src/connectionPool'
import { useLive } from '../../packages/vue/src/index'
import { mountWithLive } from '../../packages/vue/src/__tests__/harness'

class Editor extends LiveComponent<{ n: number }> {
  static componentName = 'Editor'
  static defaultState = { n: 0 }
  static updatableFields = [] as const
  static publicActions = ['write', 'enterTyped'] as const
  write(p: { state: Record<string, unknown> }) {
    this.$room('plain:1').setState(p.state)
  }
  async enterTyped() {
    await this.$room(TypedRoom, '1').join()
  }
}
class SharedEditor extends Editor {
  static componentName = 'SharedEditor'
  static singleton = true
}
class TypedRoom extends LiveRoom<{ title: string }> {
  static roomName = 'typed'
  static defaultState = { title: '' }
}

type Room = RoomHandle<Record<string, any>>
interface Screen {
  room(id: string): Room
  call(action: string, payload?: unknown): Promise<unknown>
  /** Tudo o que foi avisado como erro, e o estado da sala que se via naquele instante. */
  errors: { code: string; title: unknown }[]
  readonly connection: LiveConnection
  componentId(): string | null
}

let live: TestLive
const cleanups: (() => void)[] = []

const screens: Record<string, (component?: string) => Promise<Screen>> = {
  async client(component = 'Editor') {
    const connection = new LiveConnection({ transport: live.transport, reconnectInterval: 5 })
    cleanups.push(() => connection.destroy())
    const handle = new LiveComponentHandle(connection, component)
    const errors: Screen['errors'] = []
    handle.onError((message) => errors.push({ code: message, title: handle.room('plain:1').state.title }))
    await until(() => handle.mounted, 'o componente montar')
    return {
      room: (id) => handle.room(id) as Room,
      call: (action, payload) => handle.call(action, payload),
      errors,
      connection,
      componentId: () => handle.componentId,
    }
  },

  async react(component = 'Editor') {
    const errors: Screen['errors'] = []
    let editor!: {
      $componentId: string | null
      $room(id: string): Room
      $callAndWait(action: string, payload?: unknown): Promise<unknown>
    }
    let connection!: LiveConnection
    function Use() {
      const used = useLiveComponent<{ n: number }>(
        component,
        { n: 0 },
        { onError: (_message, code) => errors.push({ code: code!, title: editor.$room('plain:1').state.title }) },
      )
      editor = used as unknown as typeof editor
      void editor.$componentId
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
    cleanups.push(() => root.unmount())
    // O pool guarda a conexão pelo transporte: um por tela, para que duas não a dividam.
    const transport: typeof live.transport = (endpoints) => live.transport(endpoints)
    const listen = vi.spyOn(LiveConnection.prototype, 'connect').mockImplementation(function (this: LiveConnection) {
      connection = this
      listen.mockRestore()
      this.connect()
    })
    root.render(
      <LiveComponentsProvider transport={transport} reconnectInterval={5}>
        <Use />
      </LiveComponentsProvider>,
    )
    await until(() => editor?.$componentId, 'o componente montar')
    return {
      room: (id) => editor.$room(id),
      call: (action, payload) => editor.$callAndWait(action, payload),
      errors,
      connection,
      componentId: () => editor.$componentId,
    }
  },

  async vue(component = 'Editor') {
    const app = mountWithLive({ transport: live.transport, reconnectInterval: 5 }, () =>
      useLive<{ n: number }>(component, { n: 0 }),
    )
    cleanups.push(app.unmount)
    await until(() => app.child.mounted.value, 'o componente montar')
    const { child } = app
    const room = (id: string) => child.room(id) as Room
    return {
      room,
      call: (action, payload) => child.call(action, payload),
      get errors() {
        return child.errorCode.value ? [{ code: child.errorCode.value, title: room('plain:1').state.title }] : []
      },
      connection: app.ctx.connection,
      componentId: () => child.componentId.value,
    }
  },
}

async function start(options: TestLiveOptions = {}) {
  live = await testLive({ components: [Editor, SharedEditor], rooms: [TypedRoom], ...options })
}
const onServer = () => live.server.roomManager.getRoomState('plain:1')

/** Outra pessoa, na mesma sala. */
async function other(): Promise<Room> {
  const bia = await (await live.connect()).mount(Editor)
  const room = bia.room('plain:1') as Room
  await room.join()
  return room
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
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) cleanup()
  await live.settle()
  _resetPool()
  await live.close()
})

describe.each(Object.keys(screens))('%s', (kind) => {
  const open = screens[kind]!

  it('duas pessoas escrevem o mesmo campo: todos ficam com o valor que o servidor atendeu por último', async () => {
    await start()
    const mine = (await open()).room('plain:1')
    const theirs = await other()
    await mine.join()

    theirs.setState({ title: 'dela' })
    mine.setState({ title: 'meu' })
    expect([mine.state.title, theirs.state.title]).toEqual(['meu', 'dela'])
    await live.settle()
    expect([onServer(), mine.state, theirs.state]).toEqual(Array(3).fill({ title: 'meu' }))

    mine.title = 'meu 2'
    theirs.setState({ title: 'dela 2' })
    await live.settle()
    expect([onServer(), mine.state, theirs.state]).toEqual(Array(3).fill({ title: 'dela 2' }))
  })

  it('campos diferentes e objetos aninhados ao mesmo tempo, e o mesmo valor escrito pelos dois', async () => {
    await start()
    const mine = (await open()).room('plain:1')
    const theirs = await other()
    await mine.join()
    theirs.setState({ doc: { a: 1, b: { c: 1, d: 2 } } })
    await live.settle()

    theirs.setState({ x: 1, doc: { a: 2, b: { c: 1 } }, same: 'igual' })
    mine.setState({ y: 2, doc: { a: 1, b: { c: null, e: 3 } }, same: 'igual' })
    await live.settle()
    const expected = { x: 1, y: 2, doc: { a: 1, b: { e: 3 } }, same: 'igual' }
    expect([onServer(), mine.state, theirs.state]).toEqual(Array(3).fill(expected))
  })

  it('objeto escrito pela metade: quem escreveu vê o mesmo que o servidor, desde já', async () => {
    await start()
    const mine = (await open()).room('plain:1')
    const theirs = await other()
    await mine.join()
    mine.setState({ cfg: { a: 1, b: 2 } })
    await live.settle()

    mine.setState({ cfg: { a: 5 } })
    expect(mine.state).toEqual({ cfg: { a: 5 } })
    await live.settle()
    expect([onServer(), mine.state, theirs.state]).toEqual(Array(3).fill({ cfg: { a: 5 } }))

    mine.setState({ cfg: { a: null } })
    await live.settle()
    expect([onServer(), mine.state, theirs.state]).toEqual(Array(3).fill({ cfg: {} }))
  })

  it('digitando depressa: um valor mais antigo nunca volta por cima', async () => {
    await start()
    const mine = (await open()).room('plain:1')
    const theirs = await other()
    await mine.join()
    const seen: unknown[] = []
    mine.onSystem('state:change', () => seen.push(mine.state.title))
    let typed = ''
    for (const letter of 'uma frase comprida') {
      typed += letter
      theirs.setState({ title: `dela ${typed.length}` })
      mine.setState({ title: typed })
      await new Promise((r) => setTimeout(r, 0))
      expect(mine.state.title).toBe(typed)
    }
    await live.settle()
    expect(seen).toEqual([])
    expect([onServer(), mine.state, theirs.state]).toEqual(Array(3).fill({ title: typed }))
  })

  it('escrita durante o join(): a resposta dele não a apaga', async () => {
    await start()
    const mine = (await open()).room('plain:1')
    const theirs = await other()
    theirs.setState({ title: 'antes', n: 1 })
    await live.settle()
    const joining = mine.join()
    mine.setState({ title: 'escrito entrando' })
    await joining
    expect(mine.state).toEqual({ title: 'escrito entrando', n: 1 })
    await live.settle()
    expect([onServer(), mine.state, theirs.state]).toEqual(Array(3).fill({ title: 'escrito entrando', n: 1 }))
  })

  it('sala com classe: a escrita recusada aparece, é desfeita e o erro é avisado', async () => {
    await start()
    const screen = await open()
    await screen.call('enterTyped')
    await live.settle()
    const room = screen.room('typed:1')
    const changes: unknown[] = []
    room.onSystem('state:change', (change) => changes.push(change))
    room.setState({ title: 'x' })
    expect(room.state.title).toBe('x')
    await until(() => room.state.title === '', 'a escrita ser desfeita')
    expect(changes).toEqual([{ title: '' }])
    await until(() => screen.errors.length > 0, 'o erro')
    expect(screen.errors).toHaveLength(1)
  })

  it.each([
    ['mensagem grande demais', { maxMessageSize: 2000 }, 'INVALID_MESSAGE', () => 'x'.repeat(3000)],
    [
      'mensagem funda demais',
      { maxJsonDepth: 8 },
      'INVALID_MESSAGE',
      () => Array.from({ length: 12 }).reduce((inner) => [inner], 1 as unknown),
    ],
  ])('%s: a escrita é desfeita e o erro é avisado', async (_name, options, code, value) => {
    await start(options)
    const screen = await open()
    const mine = screen.room('plain:1')
    const theirs = await other()
    await mine.join()
    mine.setState({ title: 'bom' })
    await live.settle()
    const big = value()
    mine.setState({ title: big })
    expect(mine.state.title).toEqual(big)
    await until(() => mine.state.title === 'bom', 'a escrita ser desfeita')
    await until(() => screen.errors.length > 0, 'o erro')
    expect(screen.errors).toHaveLength(1)
    // Dentro do aviso a escrita já está desfeita. (O cliente puro só dá o texto.)
    expect(screen.errors[0]!.title).toBe('bom')
    if (kind !== 'client') expect(screen.errors[0]!.code).toBe(code)

    // A escrita recusada não esconde o que vem depois.
    theirs.setState({ title: 'dela' })
    await live.settle()
    expect([onServer(), mine.state]).toEqual([{ title: 'dela' }, { title: 'dela' }])
  })

  it('limite de mensagens: a escrita recusada é desfeita, e as aceitas ficam', async () => {
    await start({ rateLimitMaxTokens: 20, rateLimitRefillRate: 1 })
    const screen = await open()
    const mine = screen.room('plain:1')
    await mine.join()
    for (let i = 1; i <= 40; i++) mine.setState({ i, [`f${i}`]: i })
    expect(mine.state.i).toBe(40)
    await live.settle()
    expect(onServer().i).toBeLessThan(40)
    expect(mine.state).toEqual(onServer())
    await until(() => screen.errors.length > 0, 'o erro')
    if (kind !== 'client') expect(screen.errors[0]!.code).toBe('RATE_LIMITED')
  })

  it('dois usos do mesmo singleton na página: cada um vê o que o outro escreveu', async () => {
    await start()
    const screen = await open('SharedEditor')
    const second = new LiveComponentHandle(screen.connection, 'SharedEditor')
    cleanups.push(() => second.destroy())
    await until(() => second.mounted, 'o segundo uso')
    const [one, two] = [screen.room('plain:1'), second.room('plain:1') as Room]
    await one.join()
    await two.join()
    let events = 0
    two.onSystem('state:change', () => events++)
    one.setState({ v: 1, cfg: { a: 1, b: 1 } })
    await live.settle()
    expect([onServer(), one.state, two.state]).toEqual(Array(3).fill({ v: 1, cfg: { a: 1, b: 1 } }))
    expect(events).toBe(1)
    two.setState({ v: 2, cfg: { a: 2 } })
    one.setState({ w: 3 })
    await live.settle()
    expect([onServer(), one.state, two.state]).toEqual(Array(3).fill({ v: 2, cfg: { a: 2 }, w: 3 }))
  })

  it('dois componentes da mesma página na mesma sala', async () => {
    await start()
    const screen = await open()
    const second = new LiveComponentHandle(screen.connection, 'Editor')
    cleanups.push(() => second.destroy())
    await until(() => second.mounted, 'o segundo componente')
    const [one, two] = [screen.room('plain:1'), second.room('plain:1') as Room]
    await one.join()
    await two.join()
    one.setState({ v: 'um' })
    two.setState({ v: 'dois' })
    await live.settle()
    expect([onServer(), one.state, two.state]).toEqual(Array(3).fill({ v: 'dois' }))
  })

  it('o setState() de uma action chega uma vez a quem a chamou, também com uma escrita a caminho (#55)', async () => {
    await start()
    const screen = await open()
    const mine = screen.room('plain:1')
    await mine.join()
    const changes: unknown[] = []
    mine.onSystem('state:change', (change) => changes.push(change))
    await screen.call('write', { state: { a: 1 } })
    await live.settle()
    expect(changes).toEqual([{ a: 1 }])
    mine.setState({ b: 1 })
    await screen.call('write', { state: { a: 2 } })
    await live.settle()
    expect(changes).toEqual([{ a: 1 }, { a: 2 }])
    expect([onServer(), mine.state]).toEqual([
      { a: 2, b: 1 },
      { a: 2, b: 1 },
    ])
  })

  it('queda com escritas a caminho: ao voltar, a tela é a do servidor e nada fica pendente', async () => {
    await start()
    const screen = await open()
    const mine = screen.room('plain:1')
    const theirs = await other()
    await mine.join()
    mine.setState({ title: 'antes' })
    await live.settle()

    const before = screen.componentId()
    mine.setState({ title: 'perdido na queda' })
    screen.connection.getTransport()!.close(1006, 'queda')
    expect(mine.state.title).toBe('perdido na queda')
    theirs.setState({ title: 'dela' })
    await until(() => screen.componentId() && screen.componentId() !== before && mine.joined, 'a volta à sala')
    await live.settle()
    expect([onServer(), mine.state]).toEqual([{ title: 'dela' }, { title: 'dela' }])
    theirs.setState({ title: 'dela 2' })
    await live.settle()
    expect(mine.state.title).toBe('dela 2')
    expect(screen.errors).toEqual([])
  })

  it('os avisos de mudança, somados, dão o estado', async () => {
    await start()
    const mine = (await open()).room('plain:1')
    const theirs = await other()
    await mine.join()
    let sum: Record<string, unknown> = {}
    mine.onSystem('state:change', (change) => (sum = applyDelta(sum, change)))
    const write = (changes: Record<string, unknown>) => {
      mine.setState(changes)
      sum = structuredClone(mine.state)
    }
    theirs.setState({ cfg: { a: 1, b: 2 }, title: 'dela' })
    write({ title: 'meu' })
    await live.settle()
    write({ cfg: { a: 5 } })
    theirs.setState({ cfg: { a: 1, z: 1 }, list: [1] })
    await live.settle()
    expect([onServer(), mine.state, sum]).toEqual(Array(3).fill({ cfg: { a: 1, z: 1 }, title: 'meu', list: [1] }))
  })

  it('servidor que não confirma (até a 0.13.0): nada fica pendente, e nada muda nas mensagens', async () => {
    await start()
    const sent: Record<string, unknown>[] = []
    const { transport } = live
    live = {
      ...live,
      transport(endpoints) {
        const link = transport(endpoints)
        const { open: openLink, send } = link
        link.open = (handlers) =>
          openLink({
            ...handlers,
            onMessage: (data) => handlers.onMessage(String(data).replace(',"confirmsRoomWrites":true', '')),
          })
        link.send = (data) => {
          sent.push(JSON.parse(String(data)))
          send(data)
        }
        return link
      },
    }
    const mine = (await open()).room('plain:1')
    const theirs = await other()
    await mine.join()
    mine.setState({ title: 'meu', cfg: { a: 1 } })
    await live.settle()
    const write = sent.find((message) => message.type === 'ROOM_STATE_SET')
    expect(write).toMatchObject({ payload: { state: { title: 'meu', cfg: { a: 1 } } } })
    expect(write).not.toHaveProperty('requestId')
    theirs.setState({ title: 'dela' })
    await live.settle()
    expect([onServer(), mine.state]).toEqual(Array(2).fill({ title: 'dela', cfg: { a: 1 } }))
  })
})
