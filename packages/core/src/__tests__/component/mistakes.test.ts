// Erros de configuração que só apareceriam quando alguém usasse a tela.
import { afterEach, beforeEach, expect, it, vi, type MockInstance } from 'vitest'
import { LiveComponent } from '../../component/LiveComponent'
import { LiveServer, type LiveServerOptions } from '../../server/LiveServer'

const transport = {
  registerWebSocket: () => {},
  registerHttpRoutes: () => {},
  start: async () => {},
  shutdown: async () => {},
} as unknown as LiveServerOptions['transport']

class One extends LiveComponent<{ n: number }> {
  static override componentName = 'Same'
  static override defaultState = { n: 0 }
  static override updatableFields = [] as const
  static override publicActions = ['save', 'sve'] as const
  save() {}
}
class Two extends LiveComponent<{ n: number }> {
  static override componentName = 'Same'
  static override defaultState = { n: 0 }
  static override updatableFields = [] as const
}

let warn: MockInstance
beforeEach(() => {
  warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
})
afterEach(() => void vi.restoreAllMocks())

const warnings = async (options: Omit<LiveServerOptions, 'transport'>) => {
  const server = new LiveServer({ transport, ...options })
  await server.start()
  await server.shutdown()
  return warn.mock.calls.map((call) => String(call[0])).filter((text) => text.startsWith('[live] '))
}

it('action que não existe na classe', async () => {
  const [text, ...rest] = await warnings({ components: [One] })
  expect(text).toContain("'Same': publicActions has 'sve'")
  expect(rest).toEqual([])
})

it('duas classes com o mesmo nome', async () => {
  expect((await warnings({ components: [Two, One] })).join()).toContain('two classes, Two and One')
})

it('a mesma classe registrada duas vezes não é engano', async () => {
  expect(await warnings({ components: [Two, Two] })).toEqual([])
})

it('pasta de componentes que não existe', async () => {
  expect((await warnings({ componentsPath: './nao-existe-aqui' })).join()).toContain('componentsPath does not exist')
})
