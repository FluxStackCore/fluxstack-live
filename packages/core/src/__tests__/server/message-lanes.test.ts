// Conexão SSE/HTTP: o POST já foi respondido, e a ordem das mensagens é garantida no servidor.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { AuthenticatedContext } from '../../auth/LiveAuthContext'
import { LiveComponent } from '../../component/LiveComponent'
import { startServer } from './harness'

let log: string[] = []
let release: () => void = () => {}
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms))

class Counter extends LiveComponent<{ n: number }> {
  static componentName = 'Counter'
  static defaultState = { n: 0 }
  static updatableFields = ['n'] as const
  static publicActions = ['add', 'addSlowly', 'stuck', 'who'] as const
  add() {
    return ++this.state.n
  }
  async addSlowly(ms: number) {
    const { n } = this.state
    await wait(ms)
    this.state.n = n + 1
    log.push(`gravou ${this.state.n}`)
  }
  stuck() {
    return new Promise<void>((r) => (release = r))
  }
  who() {
    log.push(`who ${this.$auth.session?.id ?? 'ninguém'}`)
  }
  protected override onDestroy() {
    log.push(`destroy ${this.state.n}`)
  }
}
class Private extends Counter {
  static override componentName = 'Private'
  static override auth = { required: true }
}

type Client = Awaited<ReturnType<Awaited<ReturnType<typeof startServer>>['connect']>>
let app: Awaited<ReturnType<typeof startServer>>
let c: Client
let n = 0
beforeEach(async () => {
  log = []
  vi.spyOn(console, 'log').mockImplementation(() => {})
  app = await startServer({ components: [Counter, Private], rateLimitMaxTokens: 1e6 })
  app.server.useAuth({
    name: 'nomes',
    authenticate: async ({ token }) => {
      await wait(5)
      return token ? new AuthenticatedContext({ id: String(token) }) : null
    },
  })
  c = await app.connect({ ordered: true })
})
afterEach(async () => {
  vi.useRealTimers()
  release()
  await app.server.shutdown()
})

/** Envia sem esperar, como o cliente faz depois do 204. */
const post = (message: object) => {
  const requestId = `p${++n}`
  void c.send({ ...message, requestId })
  return requestId
}
const act = (componentId: string, action: string, payload: unknown = {}) =>
  post({ type: 'CALL_ACTION', componentId, action, payload, expectResponse: true })
const mount = async (component = 'Counter') => {
  const id = post({ type: 'COMPONENT_MOUNT', payload: { component, props: {} } })
  return (await reply(id)).result.componentId as string
}
const reply = async (requestId: string) => {
  await vi.waitFor(() => expect(c.received.some((m) => m.requestId === requestId)).toBe(true), { interval: 1 })
  return c.received.find((m) => m.requestId === requestId)
}
const auth = (token?: string) => post({ type: 'AUTH', payload: { token } })
const stateOf = (id: string) => app.server.registry.getComponent(id)?.getSerializableState() as { n: number }

describe('fila por componente', () => {
  it('actions que leem, esperam e gravam não perdem atualização', async () => {
    const id = await mount()
    const last = Array.from({ length: 10 }, () => act(id, 'addSlowly', 2)).at(-1)!
    await reply(last)
    expect(stateOf(id).n).toBe(10)
  })

  it('uma action presa segura só o próprio componente', async () => {
    const [stuck, free] = [await mount(), await mount()]
    act(stuck, 'stuck')
    const waiting = act(stuck, 'add')
    expect(await reply(act(free, 'add'))).toMatchObject({ success: true, result: 1 })
    expect(await reply(post({ type: 'PING' }))).toMatchObject({ type: 'PONG' })
    expect(stateOf(await mount()).n).toBe(0)
    expect(c.received.some((m) => m.requestId === waiting)).toBe(false)
    release()
    expect(await reply(waiting)).toMatchObject({ success: true, result: 1 })
  })

  it('campo gravado e depois action: na ordem', async () => {
    const id = await mount()
    act(id, 'addSlowly', 5)
    post({ type: 'PROPERTY_UPDATE', componentId: id, property: 'n', payload: { value: 40 } })
    expect((await reply(act(id, 'add'))).result).toBe(41)
  })

  it('o desmonte espera as actions pedidas antes dele', async () => {
    const id = await mount()
    act(id, 'addSlowly', 5)
    act(id, 'addSlowly', 5)
    await reply(post({ type: 'COMPONENT_UNMOUNT', componentId: id }))
    expect(log).toEqual(['gravou 1', 'gravou 2', 'destroy 2'])
  })

  it('com uma action presa, o desmonte acontece depois do prazo', async () => {
    const id = await mount()
    vi.useFakeTimers()
    act(id, 'stuck')
    const after = act(id, 'add')
    const unmount = post({ type: 'COMPONENT_UNMOUNT', componentId: id })
    await vi.advanceTimersByTimeAsync(29_000)
    expect(log).toEqual([])
    await vi.advanceTimersByTimeAsync(1_100)
    expect(log).toEqual(['destroy 0'])
    const answer = (requestId: string) => c.received.find((m) => m.requestId === requestId)
    expect(answer(unmount)).toMatchObject({ success: true })
    expect(answer(after)).toMatchObject({ success: false })
  })

  it('fila cheia recusa na hora, e só para o componente preso', async () => {
    const [stuck, free] = [await mount(), await mount()]
    act(stuck, 'stuck')
    for (let i = 0; i < 100; i++) act(stuck, 'add')
    expect(await reply(act(stuck, 'add'))).toMatchObject({ type: 'ERROR', code: 'RATE_LIMITED' })
    expect(await reply(act(free, 'add'))).toMatchObject({ success: true })
  })

  it('conexão que cai: o que esperava não roda', async () => {
    const id = await mount()
    act(id, 'addSlowly', 5)
    act(id, 'addSlowly', 5)
    await c.close()
    await wait(30)
    expect(log).toEqual(['destroy 0', 'gravou 1'])
  })

  it('no WebSocket nada muda: as actions do componente rodam juntas', async () => {
    c = await app.connect()
    const id = await mount()
    await Promise.all([reply(act(id, 'addSlowly', 5)), reply(act(id, 'addSlowly', 5))])
    expect(stateOf(id).n).toBe(1)
  })
})

describe('AUTH na fila', () => {
  it('login seguido de mount protegido, e logout logo depois', async () => {
    auth('ana')
    const mounting = post({ type: 'COMPONENT_MOUNT', payload: { component: 'Private', props: {} } })
    const { result } = await reply(mounting)
    act(result.componentId, 'who')
    auth()
    const again = post({ type: 'COMPONENT_MOUNT', payload: { component: 'Private', props: {} } })
    expect(await reply(again)).toMatchObject({ success: false, code: 'AUTH_DENIED' })
    expect(log).toEqual(['who ana', 'destroy 0'])
  })

  it('a action pedida antes do logout roda como quem a pediu', async () => {
    await reply(auth('ana'))
    const id = await mount()
    act(id, 'addSlowly', 5)
    act(id, 'who')
    auth('bia')
    await reply(act(id, 'who'))
    expect(log).toEqual(['gravou 1', 'who ana', 'who bia'])
  })

  it('com uma action presa, o login passa; o que estava na fila não roda como o usuário novo', async () => {
    await reply(auth('ana'))
    const id = await mount()
    vi.useFakeTimers()
    act(id, 'stuck')
    const old = act(id, 'who')
    const login = auth('bia')
    const fresh = act(id, 'who')
    await vi.advanceTimersByTimeAsync(2_100)
    const answer = (requestId: string) => c.received.find((m) => m.requestId === requestId)
    expect(answer(login)).toMatchObject({ success: true })
    release()
    await vi.advanceTimersByTimeAsync(10)
    expect(answer(old)).toMatchObject({ type: 'ERROR', code: 'AUTH_DENIED' })
    expect(answer(fresh)).toMatchObject({ success: true })
    expect(log).toEqual(['who bia'])
  })
})
