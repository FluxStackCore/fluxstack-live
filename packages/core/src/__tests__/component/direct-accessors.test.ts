// `this.campo` e `this.state.campo` são o mesmo valor, também com `recursiveProxy` (#77).
import { describe, expect, it } from 'vitest'
import { LiveComponent } from '../../component/LiveComponent'
import { deepAssign } from '../../utils/deepDiff'
import { createMockWS } from '../helpers'

interface State {
  user: { name: string; phone?: string }
  items: number[]
  count: number
}

class Shallow extends LiveComponent<State> {
  static componentName = 'Shallow'
  static defaultState: State = { user: { name: 'a', phone: '9' }, items: [1, 3], count: 0 }
  declare user: State['user']
  declare items: State['items']
  declare count: number
}
class Recursive extends Shallow {
  static override componentName = 'Recursive'
  static $options = { recursiveProxy: true }
}

const plain = (state: unknown) => JSON.parse(JSON.stringify(state)) as State

/** Roda `change` e devolve o estado do navegador e quantas mensagens ele recebeu. */
async function afterChange(Component: typeof Shallow, change: (component: Shallow) => void) {
  const ws = createMockWS()
  const component = new Component({}, ws)
  const browser = plain(component.state)
  change(component)
  await Promise.resolve() // o envio em lote sai na microtask seguinte
  const messages = ws._messages.flatMap((frame) => JSON.parse(frame) as { payload: { delta: unknown } }[])
  for (const { payload } of messages) deepAssign(browser, payload.delta)
  return { browser, server: plain(component.state), messages: messages.length }
}

describe('com recursiveProxy, a forma curta também envia as mudanças de dentro', () => {
  it.each<[string, (c: Shallow) => void, Partial<State>]>([
    ['campo de um objeto', (c) => void (c.user.name = 'b'), { user: { name: 'b', phone: '9' } }],
    ['delete', (c) => void delete c.user.phone, { user: { name: 'a' } }],
    ['push', (c) => void c.items.push(2), { items: [1, 3, 2] }],
    ['sort', (c) => void c.items.sort((a, b) => b - a), { items: [3, 1] }],
  ])('%s', async (_, change, expected) => {
    const { browser, server } = await afterChange(Recursive, change)
    expect(server).toMatchObject(expected)
    expect(browser).toEqual(server)
  })

  it('devolve sempre o mesmo objeto, o de this.state, e atribuí-lo de volta não envia nada', async () => {
    const { messages } = await afterChange(Recursive, (c) => {
      expect(c.user).toBe(c.user)
      expect(c.user).toBe(c.state.user)
      expect(c.items).toBe(c.state.items)
      const { user } = c
      c.user = user
    })
    expect(messages).toBe(0)
  })
})

it('sem recursiveProxy nada muda: o objeto do estado, sem proxy, e a mudança de dentro não é enviada', async () => {
  const { browser, messages } = await afterChange(Shallow, (c) => {
    expect(c.user).toBe(c.state.user)
    expect(() => structuredClone(c.user)).not.toThrow()
    c.user.name = 'b'
  })
  expect(messages).toBe(0)
  expect(browser.user.name).toBe('a')
})
