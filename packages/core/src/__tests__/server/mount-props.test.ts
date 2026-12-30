// O estado inicial enviado pelo navegador segue as mesmas regras das escritas dele.
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest'
import { LiveComponent } from '../../component/LiveComponent'
import { startServer } from './harness'

const defaults = { title: '', tags: ['a'], isAdmin: false, credits: 10 }
type State = typeof defaults

class Open extends LiveComponent<State> {
  static componentName = 'Open'
  static defaultState = defaults
}
class Limited extends Open {
  static override componentName = 'Limited'
  static updatableFields = ['title'] as const
}
class Closed extends Open {
  static override componentName = 'Closed'
  static updatableFields = [] as const
}
class Named extends Open {
  static override componentName = 'Named'
  static updatableFields = ['tags'] as const
  static mountFields = ['title'] as const
}
class OnlyMount extends Open {
  static override componentName = 'OnlyMount'
  static mountFields = ['title'] as const
}

let warn: MockInstance<typeof console.warn>
beforeEach(() => {
  warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
})
afterEach(() => {
  vi.unstubAllEnvs()
  warn.mockRestore()
})

async function mountWith(component: string, props: object) {
  const { server, connect } = await startServer({ components: [Open, Limited, Closed, Named, OnlyMount] })
  const client = await connect()
  const mount = async (p: object) =>
    ({ ...(server.registry.getComponent(await client.mount(component, p))!.state as State) }) as State
  return { state: await mount(props), mount, client, server }
}
const forged = { title: 'oi', tags: ['x'], isAdmin: true, credits: 999 }

describe('props do mount', () => {
  it('só os campos de updatableFields valem; o resto fica no padrão', async () => {
    expect((await mountWith('Limited', forged)).state).toEqual({ ...defaults, title: 'oi' })
    expect((await mountWith('Closed', forged)).state).toEqual(defaults)
  })

  it('mountFields libera no mount campos que o navegador não pode gravar depois', async () => {
    const { state, client } = await mountWith('Named', forged)
    expect(state).toEqual({ ...defaults, title: 'oi', tags: ['x'] })

    const id = await client.mount('Named')
    await client.send({
      type: 'PROPERTY_UPDATE',
      componentId: id,
      property: 'title',
      payload: { value: 'x' },
      requestId: 'p',
    })
    expect(client.received.find((m) => m.requestId === 'p')).toMatchObject({ code: 'PROPERTY_REJECTED' })
    expect((await mountWith('OnlyMount', forged)).state).toEqual({ ...defaults, title: 'oi' })
  })

  it('sem listas, valem as chaves de defaultState; desconhecidas e `$` são descartadas', async () => {
    const { state } = await mountWith('Open', { ...forged, session: { roles: ['admin'] }, $auth: 1, toString: 1 })
    expect(state).toEqual(forged)
  })

  it('avisa uma vez, só quando descarta um valor diferente do padrão', async () => {
    // O React manda o defaultState inteiro em todo mount.
    const { mount } = await mountWith('Limited', { ...defaults, title: 'oi' })
    expect(warn).not.toHaveBeenCalled()

    await mount(forged)
    await mount(forged)
    const texts = warn.mock.calls.map((c) => String(c[0]))
    expect(texts.filter((t) => t.includes("'isAdmin'"))).toHaveLength(1)
    expect(texts.filter((t) => t.includes('mountFields'))).toHaveLength(3)
  })

  it('não avisa em produção', async () => {
    vi.stubEnv('NODE_ENV', 'production')
    expect((await mountWith('Closed', forged)).state).toEqual(defaults)
    expect(warn).not.toHaveBeenCalled()
  })

  it('a re-hidratação devolve o estado inteiro assinado pelo servidor', async () => {
    const { server, client } = await mountWith('Closed', {})
    const id = await client.mount('Closed')
    server.registry.getComponent(id)!.setState({ credits: 3 } as object)
    server.registry.resyncConnection(client.ws)
    const signedState = client.received.filter((m) => m.type === 'STATE_UPDATE' && m.componentId === id).at(-1)
      .payload.signedState
    await client.send({
      type: 'COMPONENT_REHYDRATE',
      componentId: id,
      payload: { component: 'Closed', signedState },
      requestId: 'r',
    })
    const newId = client.received.find((m) => m.requestId === 'r').result.newComponentId
    expect({ ...server.registry.getComponent(newId)!.state }).toEqual({ ...defaults, credits: 3 })
  })
})
