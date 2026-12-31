// Presença de sala com servidor e clientes de verdade, em memória (issue #51).
import { LiveComponent, LiveRoom } from '@fluxstack/live'
import { afterEach, describe, expect, expectTypeOf, it } from 'vitest'
import { testLive, until, type TestLive } from '../testing'

const GRACE = 150

class DocRoom extends LiveRoom<{ text: string }, object, object, { name: string; typing: boolean }> {
  static roomName = 'doc'
  static presence = { graceMs: GRACE }
  static defaultState = { text: '' }

  onJoin({ payload }: { payload?: unknown }) {
    if (this.id === 'doc:vip' && payload !== 'senha') return false
  }
}

class PlainRoom extends LiveRoom {
  static roomName = 'plain'
}

class Editor extends LiveComponent<{ name: string; open: string[] }> {
  static componentName = 'Editor'
  static defaultState = { name: '', open: [] as string[] }
  static mountFields = ['name'] as const
  static publicActions = ['open', 'close', 'typing', 'write', 'who', 'wrongRoom', 'huge', 'outside'] as const

  async open(p: { doc: string; password?: string }) {
    const room = this.$room(DocRoom, p.doc)
    const { rejected } = await room.join(p.password)
    if (rejected) return false
    room.presence.set({ name: this.state.name })
    if (!this.state.open.includes(p.doc)) this.state.open = [...this.state.open, p.doc]
    return true
  }
  async close(p: { doc: string }) {
    await this.$room(DocRoom, p.doc).leave()
  }
  typing(p: { doc: string; on: boolean | null }) {
    this.$room(DocRoom, p.doc).presence.set({ typing: p.on })
  }
  write(p: { doc: string; text: string }) {
    this.$room(DocRoom, p.doc).setState({ text: p.text })
  }
  who(p: { doc: string }) {
    return this.$room(DocRoom, p.doc).presence.list
  }
  async wrongRoom() {
    await this.$room(PlainRoom, 'x').join()
    this.$room(PlainRoom, 'x').presence.set({})
  }
  huge() {
    this.$room(DocRoom, 'a').presence.set({ name: 'x'.repeat(5000) })
  }
  outside() {
    this.$room(DocRoom, 'a').presence.set({ name: 'fantasma' })
  }
  protected onRehydrate() {
    for (const doc of this.state.open) void this.open({ doc })
  }
  protected onAuthChange() {
    const name = this.$auth.session ? `conta ${this.$auth.session.id}` : 'visitante'
    for (const doc of this.state.open) this.$room(DocRoom, doc).presence.set({ name })
  }
}

class Members extends Editor {
  static componentName = 'Members'
  static auth = { required: true }
}

class Screen extends Editor {
  static componentName = 'Screen'
  static singleton = true
}

let live: TestLive
afterEach(() => live?.close())
const start = async () => {
  live = await testLive({ components: [Editor, Members, Screen], rooms: [DocRoom, PlainRoom] })
}
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

async function editor(name: string, user?: string, component = Editor) {
  const client = await live.connect(user ? { user: { id: user } } : {})
  const mounted = await client.mount(component, { initialState: { name } })
  const room = mounted.room<DocRoom>('doc:a')
  const seen: string[] = []
  const names = () =>
    room.presence
      .map((p) => `${p.name}${p.tabs > 1 ? ` x${p.tabs}` : ''}${p.typing ? ' digitando' : ''}`)
      .sort()
      .join(', ')
  room.onPresence(() => seen.push(names()))
  return { client, mounted, room, seen, names, open: () => mounted.call('open', { doc: 'a' }) }
}
const shows = (e: { names: () => string }, what: string) =>
  until(() => e.names() === what, `'${what}', got '${e.names()}'`)

describe('presença: uma entrada por pessoa', () => {
  it('duas abas do mesmo usuário são uma entrada, e a lista sabe quem sou eu', async () => {
    await start()
    const ana = await editor('Ana', 'u1')
    const ana2 = await editor('Ana', 'u1')
    const bia = await editor('Bia', 'u2')
    for (const e of [ana, ana2, bia]) await e.open()
    for (const e of [ana, ana2, bia]) await shows(e, 'Ana x2, Bia')
    expect(ana2.room.presence.find((p) => p.me)).toEqual({ id: 'u1', name: 'Ana', tabs: 2, me: true })
    expect(await bia.mounted.call('who', { doc: 'a' })).toEqual([
      { id: 'u1', name: 'Ana', tabs: 2, me: false },
      { id: 'u2', name: 'Bia', tabs: 1, me: true },
    ])
    ana2.client.close()
    await shows(bia, 'Ana, Bia')
    expectTypeOf(bia.room.presence[0]!.name).toEqualTypeOf<string | undefined>()
  })

  it('dois componentes da mesma página contam uma aba', async () => {
    await start()
    const ana = await editor('Ana', 'u1')
    const other = await ana.client.mount(Editor, { initialState: { name: 'Ana' } })
    await ana.open()
    await other.call('open', { doc: 'a' })
    await wait(80)
    expect(ana.names()).toBe('Ana')
    await other.unmount()
    await wait(80)
    expect(ana.names()).toBe('Ana')
  })

  it('cada visitante sem login é uma pessoa, com um id que não é o da conexão', async () => {
    await start()
    const a = await editor('A')
    const b = await editor('B')
    await a.open()
    await b.open()
    await shows(a, 'A, B')
    const secrets = [a, b].flatMap((e) => [e.client.connection.state.connectionId, e.mounted.componentId])
    for (const { id } of a.room.presence) expect(secrets).not.toContain(id)
  })

  it('o nome dado logo depois do join chega junto com a pessoa', async () => {
    await start()
    const ana = await editor('Ana', 'u1')
    await ana.open()
    await shows(ana, 'Ana')
    await (await editor('Bia', 'u2')).open()
    await shows(ana, 'Ana, Bia')
    expect(ana.seen).toEqual(['', 'Ana', 'Ana, Bia'])
  })

  it('digitando numa aba que fecha não fica preso; null tira o campo', async () => {
    await start()
    const ana = await editor('Ana', 'u1')
    const ana2 = await editor('Ana', 'u1')
    await ana.open()
    await ana2.open()
    await ana2.mounted.call('typing', { doc: 'a', on: true })
    await shows(ana, 'Ana x2 digitando')
    ana2.client.close()
    await shows(ana, 'Ana')
    await ana.mounted.call('typing', { doc: 'a', on: true })
    await shows(ana, 'Ana digitando')
    await ana.mounted.call('typing', { doc: 'a', on: null })
    await shows(ana, 'Ana')
    expect(Object.keys(ana.room.presence[0]!)).not.toContain('typing')
  })

  it('um singleton na sala não é uma pessoa', async () => {
    await start()
    const ana = await editor('Ana', 'u1')
    await ana.open()
    const board = await ana.client.mount(Screen, { initialState: { name: 'Painel' } })
    await board.call('open', { doc: 'a' })
    await wait(80)
    expect(ana.names()).toBe('Ana')
  })

  it('a presença fica fora do estado da sala, e a lista é a mesma até mudar', async () => {
    await start()
    const ana = await editor('Ana', 'u1')
    await ana.open()
    await shows(ana, 'Ana')
    const before = ana.room.presence
    await ana.mounted.call('write', { doc: 'a', text: 'oi' })
    expect(ana.room.state).toEqual({ text: 'oi' })
    expect(ana.room.presence).toBe(before)
    expect(live.server.roomManager.getRoomState('doc:a')).toEqual({ text: 'oi' })
  })
})

describe('presença: queda e volta', () => {
  it.each([
    ['logado', 'u2'],
    ['sem login', undefined],
  ])('%s: voltar dentro do prazo não gera evento, nem na segunda queda', async (_, user) => {
    await start()
    const ana = await editor('Ana', 'u1')
    const bia = await editor('Bia', user)
    await ana.open()
    await bia.open()
    await shows(ana, 'Ana, Bia')
    ana.seen.length = 0
    const { id } = ana.room.presence.find((p) => p.name === 'Bia')!
    for (let i = 0; i < 2; i++) {
      await bia.client.drop()
      await shows(bia, 'Ana, Bia')
      await wait(GRACE + 100)
    }
    expect(ana.seen).toEqual([])
    expect(ana.room.presence.find((p) => p.name === 'Bia')!.id).toBe(id)
    expect(bia.room.presence.find((p) => p.me)!.id).toBe(id)
  })

  it('quem não volta sai depois do prazo; quem sai da sala sai na hora', async () => {
    await start()
    const ana = await editor('Ana', 'u1')
    const bia = await editor('Bia', 'u2')
    await ana.open()
    await bia.open()
    await shows(ana, 'Ana, Bia')
    bia.client.goOffline()
    await wait(GRACE / 2)
    expect(ana.names()).toBe('Ana, Bia')
    expect(bia.names()).toBe('')
    await shows(ana, 'Ana')
    await bia.client.goOnline()
    await shows(ana, 'Ana, Bia')
    const asked = Date.now()
    await bia.mounted.call('close', { doc: 'a' })
    await shows(ana, 'Ana')
    expect(Date.now() - asked).toBeLessThan(GRACE)
  })
})

describe('presença: troca de login com a sala aberta', () => {
  it('a entrada passa a ser de quem entrou, sem o que era do anterior, e volta no logout', async () => {
    await start()
    const ana = await editor('Ana', 'u1')
    const guest = await editor('Edge-42')
    await ana.open()
    await guest.open()
    await guest.mounted.call('typing', { doc: 'a', on: true })
    await shows(ana, 'Ana, Edge-42 digitando')
    await guest.client.login({ id: 'u2' })
    await shows(ana, 'Ana, conta u2')
    await shows(guest, 'Ana, conta u2')
    expect(guest.room.presence.find((p) => p.me)).toEqual({ id: 'u2', name: 'conta u2', tabs: 1, me: true })
    await guest.client.login({ id: 'u1' })
    await until(() => ana.room.presence.length === 1 && ana.room.presence[0]!.tabs === 2)
    await guest.client.login()
    await shows(ana, 'Ana, visitante')
  })

  it('logout de um componente que exige login: sai da lista na hora, e a tela dele não guarda quem estava lá', async () => {
    await start()
    const ana = await editor('Ana', 'u1')
    const bia = await editor('Bia', 'u2', Members)
    await ana.open()
    await bia.open()
    await shows(bia, 'Ana, Bia')
    await bia.client.login()
    await until(() => ana.names() === 'Ana')
    expect(bia.room.presence).toEqual([])
  })
})

describe('presença: só para quem está na sala', () => {
  it('recusado, de fora e quem saiu não recebem nada', async () => {
    await start()
    const ana = await editor('Ana', 'u1')
    const eve = await editor('Eve', 'u9')
    const frames: string[] = []
    const transport = eve.client.connection.getTransport()!
    expect(transport).toBeTruthy()
    const incoming = eve.client.connection as unknown as { handleIncoming(data: unknown): void }
    const original = incoming.handleIncoming.bind(incoming)
    incoming.handleIncoming = (data) => {
      frames.push(typeof data === 'string' ? data : new TextDecoder().decode(data as ArrayBuffer))
      original(data)
    }
    expect(await eve.mounted.call('open', { doc: 'vip' })).toBe(false)
    await ana.mounted.call('open', { doc: 'vip', password: 'senha' })
    await ana.mounted.call('typing', { doc: 'vip', on: true })
    await wait(80)
    await live.settle()
    expect(frames.join()).not.toContain('Ana')
    expect(eve.mounted.room('doc:vip').presence).toEqual([])
    // O navegador também não entra por conta própria.
    await expect(eve.mounted.room('doc:vip').join()).rejects.toThrow()

    await ana.open()
    await eve.open()
    await shows(eve, 'Ana, Eve')
    await eve.mounted.call('close', { doc: 'a' })
    await until(() => eve.names() === '')
    frames.length = 0
    await ana.mounted.call('typing', { doc: 'a', on: true })
    await wait(80)
    expect(frames.join()).not.toContain('Ana')
  })

  it('set sem estar na sala não cria ninguém; sala sem presence e nome enorme dizem o que fazer', async () => {
    await start()
    const ana = await editor('Ana', 'u1')
    await ana.open()
    await (await editor('X')).mounted.call('outside')
    await wait(80)
    expect(ana.names()).toBe('Ana')
    await expect(ana.mounted.call('wrongRoom')).rejects.toThrow("Add 'static presence = true'")
    await expect(ana.mounted.call('huge')).rejects.toThrow('limit is 2048')
  })
})
