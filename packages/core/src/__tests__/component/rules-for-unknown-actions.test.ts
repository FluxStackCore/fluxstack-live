import { describe, expect, it } from 'vitest'
import { LiveComponent } from '../../component/LiveComponent'
import { LiveServer } from '../../server/LiveServer'

const transport = { registerWebSocket() {}, registerHttpRoutes() {} }
const start = (...components: never[]) => new LiveServer({ transport, components })
const rule = { roles: ['admin'] }

class Panel extends LiveComponent<Record<string, never>> {
  static componentName = 'Panel'
  static defaultState = {}
  static publicActions = ['delete', 'list'] as readonly string[]
  static actionAuth = { delete: rule } as Record<string, typeof rule>
  delete() {}
  list() {}
  hidden() {}
}

describe('a rule for an action that does not exist', () => {
  it('a wrong name in actionAuth is an error, with the names that exist', () => {
    class Typo extends Panel {
      static override actionAuth = { delte: rule }
    }
    expect(() => start(Typo as never)).toThrow(/Panel.*actionAuth.*'delte'.*delete, list/s)
  })

  it('so is a wrong name in actionSchemas, or a method that is not public', () => {
    class Schema extends Panel {
      static override actionSchemas = { lst: { parse: (value: unknown) => value } } as never
    }
    class Hidden extends Panel {
      static override actionAuth = { hidden: rule }
    }
    expect(() => start(Schema as never)).toThrow(/actionSchemas.*'lst'/s)
    expect(() => start(Hidden as never)).toThrow(/actionAuth.*'hidden'/s)
  })

  it('right names, no rules, and a subclass with fewer actions than the inherited rules are fine', () => {
    class Fewer extends Panel {
      static override publicActions = ['list'] as readonly string[]
    }
    expect(() => start(Panel as never)).not.toThrow()
    expect(() => start(Fewer as never)).not.toThrow()
  })
})
