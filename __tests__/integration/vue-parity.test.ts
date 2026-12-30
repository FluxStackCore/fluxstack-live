// O mesmo comportamento do React onde o conceito existe no Vue.
import { afterEach, beforeEach, expect, it } from 'vitest'
import type { LiveServer } from '../../packages/core/src/server/LiveServer'
import type { LiveAuthSource } from '../../packages/client/src/connection'
import { useLive } from '../../packages/vue/src/index'
import { mountWithLive, ref, type Mounted } from '../../packages/vue/src/__tests__/harness'
import { MemoryLink, byToken, links, settle, startMemoryServer, until, type CounterState } from '../memory-server'

let server: LiveServer
let app: Mounted<ReturnType<typeof counter>> | null = null
const counter = (autoMount = true) =>
  useLive<CounterState>('Counter', { count: 0, tags: { a: 1, b: 2 } }, { autoMount })
const mount = (options: Parameters<typeof mountWithLive>[0] = {}, autoMount = true) =>
  (app = mountWithLive({ transport: () => new MemoryLink(), reconnectInterval: 10, ...options }, () =>
    counter(autoMount),
  ))

beforeEach(async () => {
  server = await startMemoryServer()
  server.useAuth(byToken)
})
afterEach(async () => {
  app?.unmount()
  app = null
  await server.shutdown()
})

it('autoMount: false volta sozinho da queda depois de mount(), e não depois de unmount()', async () => {
  const { child, ctx } = mount({}, false)
  await until(() => ctx.connected.value)
  await settle()
  expect(child.mounted.value).toBe(false)
  await child.mount()
  expect(await child.call('increment')).toBe(1)
  await settle()

  links[0]!.drop()
  expect(ctx.connected.value).toBe(false)
  await until(() => links.length === 2 && child.mounted.value)
  expect(await child.call('increment')).toBe(2)

  await child.unmount()
  links[1]!.drop()
  await until(() => links.length === 3 && ctx.connected.value)
  await settle()
  expect(child.mounted.value).toBe(false)
})

it('estado inteiro reenviado pelo servidor: o item removido some', async () => {
  const { child } = mount()
  await until(() => child.mounted.value)
  links[0]!.deliver({
    type: 'STATE_UPDATE',
    componentId: child.componentId.value,
    payload: { state: { count: 5, tags: { a: 1 } } },
  })
  expect(child.state).toEqual({ count: 5, tags: { a: 1 } })
})

it('auth num ref: a conexão aberta troca de usuário; função é chamada a cada conexão', async () => {
  const auth = ref<LiveAuthSource | undefined>()
  const { ctx } = mount({ auth })
  await until(() => ctx.connected.value)
  auth.value = { token: 'ana' }
  await until(() => ctx.connection.state.auth.session?.id === 'ana')
  auth.value = undefined
  await until(() => !ctx.authenticated.value)
  let n = 0
  auth.value = () => ({ token: `n${++n}` })
  await until(() => ctx.connection.state.auth.session?.id === 'n1')
  links[0]!.drop()
  await until(() => ctx.connection.state.auth.session?.id === 'n2')
  expect(links).toHaveLength(2)
})
