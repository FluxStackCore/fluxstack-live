// Troca de sala e campos pendentes no LiveComponentHandle, contra um LiveServer real: o que é de uma
// sala nunca vai para outra, em nenhum momento da montagem, da retomada ou de uma queda.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { LiveComponent } from '@fluxstack/live'
import { LiveComponentHandle, type LiveBinding } from '@fluxstack/live/client'
import { PendingFields } from '@fluxstack/live/client'
import type { SavedState } from '../persistence'
import { testLive, until, type TestClient, type TestLive } from '../testing'

type State = { text: string; n: number }
const initial: State = { text: '', n: 0 }

/** Um texto por sala, como num banco de dados. */
let db: Record<string, string>
/** Tudo o que o servidor executou, em ordem. */
let ran: string[]
let gate: Promise<void>

class Doc extends LiveComponent<State> {
  static componentName = 'Doc'
  static defaultState = initial
  static publicActions = ['setValue', 'save', 'add'] as const
  static updatableFields = ['text'] as const
  constructor(...args: ConstructorParameters<typeof LiveComponent<State>>) {
    super(...args)
    if (this.room === 'proibida') throw new Error('sem acesso')
  }
  protected override async onMount() {
    ran.push(`${this.room}:entrou`)
    await gate
    this.state.text = db[this.room ?? ''] ?? ''
  }
  override setValue<K extends keyof State>(payload: { key: K; value: State[K] }) {
    if (payload.value === 'recusado') throw new Error('valor recusado')
    ran.push(`${this.room}:${payload.key}=${payload.value}`)
    db[this.room ?? ''] = String(payload.value)
    return super.setValue(payload)
  }
  save() {
    ran.push(`${this.room}:salvou`)
  }
  add() {
    return ++this.state.n
  }
  protected override onDestroy() {
    ran.push(`${this.room}:saiu`)
  }
}

class Private extends Doc {
  static override componentName = 'Private'
  static auth = { required: true }
}

let live: TestLive
let client: TestClient
let handle: LiveComponentHandle<State>

beforeEach(async () => {
  db = { a: 'A', b: 'B' }
  ran = []
  gate = Promise.resolve()
  live = await testLive({ components: [Doc, Private] })
  client = await live.connect()
})
afterEach(async () => {
  handle.destroy()
  await live.close()
})

/** Os registros do navegador, um por sala. */
function browser() {
  const records = new Map<string | undefined, NonNullable<ReturnType<SavedState['read']>>>()
  return (room: string | undefined): SavedState => ({
    read: () => records.get(room) ?? null,
    write(signedState) {
      records.set(room, { signedState, room })
      return true
    },
    clear: () => void records.delete(room),
  })
}

let room: string
type Binding = Partial<LiveBinding<State>>
/** Como uma tela: com campos pendentes e, se pedido, estado salvo. */
function open(first: string, binding: Binding = {}, name = 'Doc') {
  room = first
  handle = new LiveComponentHandle<State>(
    client.connection,
    name,
    { initialState: initial, room },
    { onChange() {}, saved: null, fields: (host) => new PendingFields(host), ...binding },
  )
  handle.start()
}
function goTo(next: string) {
  room = next
  handle.setRoom(next)
}
const type = (value: string, delay?: number) =>
  handle.fields!.set('text', { value, room, trigger: 'change', typed: true }, delay)
const mounted = () => until(() => handle.mounted, 'the component')
const onServer = () => live.server.registry.getStats().components
function hold() {
  let release!: () => void
  gate = new Promise((resolve) => (release = resolve))
  return () => {
    gate = Promise.resolve()
    release()
  }
}

describe('troca de sala', () => {
  it('montado: o texto pendente vai para a sala antiga, e a nova começa do zero', async () => {
    open('a')
    await mounted()
    expect(await handle.call('add')).toBe(1)
    type('texto de A', 1000)
    goTo('b')
    expect([handle.mounted, handle.state, handle.fields!.size]).toEqual([false, initial, 0])
    await mounted()
    await live.settle()
    expect([handle.state, db, onServer()]).toEqual([{ text: 'B', n: 0 }, { a: 'texto de A', b: 'B' }, 1])
    expect(ran).toEqual(['a:entrou', 'a:text=texto de A', 'a:saiu', 'b:entrou'])
  })

  it('no meio da montagem: a resposta da sala antiga é desfeita, e a nova monta', async () => {
    const release = hold()
    open('a')
    await until(() => ran.length === 1)
    goTo('b')
    goTo('c')
    release()
    await mounted()
    await live.settle()
    expect([handle.state.text, onServer(), handle.error]).toEqual(['', 1, null])
    expect(ran.filter((line) => line !== 'a:saiu')).toEqual(['a:entrou', 'c:entrou'])
  })

  it('no meio da volta de uma queda: não retoma o estado da sala antiga', async () => {
    open('a', { saved: browser() })
    await mounted()
    await handle.call('add')
    await live.settle()
    const release = hold()
    live.drop()
    await until(() => ran.filter((line) => line === 'a:entrou').length === 2)
    expect(handle.rehydrating).toBe(true)
    goTo('b')
    release()
    await mounted()
    await live.settle()
    expect([handle.state, onServer()]).toEqual([{ text: 'B', n: 0 }, 1])
  })

  it('no meio da volta, para uma sala com registro no navegador: parte do registro dela', async () => {
    open('b', { saved: browser() })
    await mounted()
    await handle.call('add')
    await live.settle()
    goTo('a')
    await mounted()
    await live.settle()
    const release = hold()
    live.drop()
    await until(() => handle.rehydrating)
    await live.settle()
    goTo('b')
    release()
    await mounted()
    await live.settle()
    expect([handle.state, onServer()]).toEqual([{ text: 'B', n: 1 }, 1])
  })

  it('antes de o login terminar: nada é pedido para a sala antiga', async () => {
    let answer!: () => void
    live.server.useAuth({
      name: 'manual',
      authenticate: () => new Promise((resolve) => (answer = () => resolve(null))),
    })
    const login = client.connection.authenticate({ token: 'x' })
    await until(() => !!answer)
    open('a')
    goTo('b')
    answer()
    await login
    await mounted()
    expect(ran).toEqual(['b:entrou'])
  })

  it('a recusa da sala antiga, que chega depois da troca, não interessa', async () => {
    const errors: string[] = []
    const asked = vi.spyOn(client.connection, 'sendMessageAndWait')
    open('proibida')
    handle.onError((error) => errors.push(error))
    // O pedido já saiu, e a resposta leva pelo menos um `setTimeout`.
    for (let i = 0; i < 10; i++) await Promise.resolve()
    expect(asked).toHaveBeenCalledOnce()
    goTo('b')
    await mounted()
    await live.settle()
    expect([errors, handle.error, handle.state.text]).toEqual([[], null, 'B'])
  })

  it('a sala nova passa a ser a do componente: emitir nela não avisa que falta entrar', async () => {
    open('a')
    await mounted()
    goTo('b')
    await mounted()
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    handle.room('b').emit('oi', {})
    expect(warn).not.toHaveBeenCalled()
    handle.room('a').emit('oi', {})
    expect(warn).toHaveBeenCalledOnce()
    warn.mockRestore()
  })

  it('queda no meio da troca: monta na sala nova quando a conexão volta', async () => {
    const release = hold()
    open('a')
    await until(() => ran.length === 1)
    goTo('b')
    live.drop()
    release()
    await mounted()
    await live.settle()
    expect([handle.state.text, onServer(), handle.error]).toEqual(['B', 1, null])
  })

  it('sem conexão: o texto da sala antiga não vai para a nova', async () => {
    open('a')
    await mounted()
    client.goOffline()
    type('texto de A')
    goTo('b')
    expect(handle.fields!.size).toBe(0)
    void client.goOnline()
    await mounted()
    await live.settle()
    expect([handle.state.text, db]).toEqual(['B', { a: 'A', b: 'B' }])
  })

  it('sala recusada: nada da anterior fica; de lá ainda se vai para outra', async () => {
    open('a')
    await mounted()
    goTo('proibida')
    await until(() => handle.error)
    expect([handle.error, handle.mounted, handle.state, handle.signedState]).toEqual([
      'sem acesso',
      false,
      initial,
      null,
    ])
    goTo('b')
    await mounted()
    expect([handle.error, handle.state.text]).toEqual([null, 'B'])
  })

  it('cada sala tem o seu registro no navegador, e a volta parte dele', async () => {
    const records = browser()
    open('a', { saved: records })
    await mounted()
    await handle.call('add')
    await live.settle()
    goTo('b')
    await mounted()
    await live.settle()
    expect([handle.state.n, records('b').read()?.room]).toEqual([0, 'b'])
    goTo('a')
    await until(() => handle.mounted && handle.state.n === 1)
    expect(onServer()).toBe(1)
  })

  it('desmontado: fica desmontado, e mount() usa a sala nova', async () => {
    open('a')
    await mounted()
    await handle.unmount()
    goTo('b')
    await live.settle()
    expect([handle.mounted, onServer()]).toEqual([false, 0])
    await handle.mount()
    expect(handle.state.text).toBe('B')
  })

  it('no cliente puro também', async () => {
    handle = new LiveComponentHandle<State>(client.connection, 'Doc', { initialState: initial, room: 'a' })
    await mounted()
    const states: string[] = []
    handle.onStateChange((state) => states.push(state.text))
    handle.setRoom('b')
    await mounted()
    await live.settle()
    expect([handle.state.text, onServer(), states[0]]).toEqual(['B', 1, ''])
    live.drop()
    await until(() => !handle.mounted)
    await mounted()
    expect(ran.at(-1)).toBe('b:entrou')
  })
})

describe('campos pendentes', () => {
  it('saem antes de uma action, e antes de o componente sair', async () => {
    open('a')
    await mounted()
    type('um', 1000)
    await handle.call('save')
    type('dois', 1000)
    handle.fire('save')
    type('três', 1000)
    await handle.unmount()
    await live.settle()
    const wrote = ran.filter((line) => line !== 'a:entrou')
    expect(wrote).toEqual(['a:text=um', 'a:salvou', 'a:text=dois', 'a:salvou', 'a:text=três', 'a:saiu'])
  })

  it('unmount() antes de o mount responder também entrega', async () => {
    const release = hold()
    open('a')
    await until(() => ran.length === 1)
    type('cedo', 1000)
    void handle.unmount()
    release()
    await until(() => ran.includes('a:saiu'))
    expect(ran).toEqual(['a:entrou', 'a:text=cedo', 'a:saiu'])
  })

  it('sem conexão o valor espera, e sai quando o componente volta', async () => {
    open('a')
    await mounted()
    client.goOffline()
    type('sem rede')
    await expect(handle.fields!.send('text')).rejects.toMatchObject({ code: 'NOT_CONNECTED' })
    expect(handle.fields!.size).toBe(1)
    void client.goOnline()
    await until(() => handle.fields!.size === 0)
    expect(db.a).toBe('sem rede')
  })

  it('perdeu o acesso: o que a pessoa digitava é esquecido', async () => {
    await client.login({ id: 'ana' })
    open('a', {}, 'Private')
    await mounted()
    type('da ana', 1000)
    await client.login()
    await until(() => !handle.mounted)
    expect([handle.fields!.size, handle.errorCode]).toEqual([0, 'AUTH_DENIED'])
    await client.login({ id: 'bia' })
    await mounted()
    await live.settle()
    expect(db.a).toBe('A')
  })

  it('a recusa fica em `error` até um envio posterior ser aceito', async () => {
    open('a')
    await mounted()
    type('recusado')
    await expect(handle.fields!.send('text')).rejects.toThrow('valor recusado')
    expect([handle.error, handle.errorCode, handle.fields!.size]).toEqual(['valor recusado', 'ACTION_FAILED', 0])
    type('bom')
    await handle.fields!.send('text')
    expect([handle.error, db.a]).toEqual([null, 'bom'])
  })
})
