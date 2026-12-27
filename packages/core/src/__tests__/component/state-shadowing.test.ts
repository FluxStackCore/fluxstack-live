// Props vindas do navegador não podem encobrir membros do componente
// (`this.$auth`, `onAction`, `destroy`, campos do servidor sem valor inicial).
import { describe, it, expect } from 'vitest'
import { LiveComponent } from '../../component/LiveComponent'
import type { GenericWebSocket } from '../../transport/types'

const ws = { send() {}, close() {}, readyState: 1, remoteAddress: 'x' } as unknown as GenericWebSocket

class Base extends LiveComponent<{ count: number }> {
  static componentName = 'Base'
  static defaultState = { count: 0 }
  protected onAction(): void | false {
    return false
  }
  guardIsOn() {
    return typeof this.onAction === 'function'
  }
}
class Child extends Base {
  declare count: number
  declare secretFlag: boolean | undefined
  whoAmI() {
    return this.$auth.session?.id
  }
  readFlag() {
    return this.secretFlag
  }
}

const mount = (props: Record<string, unknown>) => new Child(props as Partial<{ count: number }>, ws)

describe('props do cliente × membros do componente', () => {
  it('não forja this.$auth', () => {
    expect(mount({ $auth: { authenticated: true, session: { id: 'admin' } } }).whoAmI()).toBeUndefined()
  })

  it('não desliga métodos herdados de classe intermediária nem da base', () => {
    const c = mount({ onAction: null, destroy: 1, setState: 1 })
    expect(c.guardIsOn()).toBe(true)
    expect(typeof c.destroy).toBe('function')
    expect(typeof c.setState).toBe('function')
  })

  it('não preenche campo do servidor que não é do estado', () => {
    expect(mount({ secretFlag: true }).readFlag()).toBeUndefined()
  })

  it('o atalho this.campo segue valendo para o defaultState', () => {
    const c = mount({ count: 3 })
    expect(c.count).toBe(3)
    c.count = 4
    expect(c.state.count).toBe(4)
  })
})
