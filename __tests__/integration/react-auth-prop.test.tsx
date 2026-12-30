// <LiveComponentsProvider auth>: token que chega depois, muda ou some, sem trocar de conexão.
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest'
import type { Root } from 'react-dom/client'
import type { LiveServer } from '../../packages/core/src/server/LiveServer'
import type { LiveAuthSource } from '../../packages/client/src/connection'
import { LiveComponentsProvider, useLiveComponents } from '../../packages/react/src/LiveComponentsProvider'
import { useLiveComponent } from '../../packages/react/src/hooks/useLiveComponent'
import { _poolSize, _resetPool } from '../../packages/react/src/connectionPool'
import { MemoryLink, byToken, links, settle, startMemoryServer, until, type CounterState } from '../memory-server'
import { container, stubDom } from '../react-dom-stub'

let server: LiveServer
let root: Root
let context: ReturnType<typeof useLiveComponents>
/** Ids que o contador teve na tela: `null` no meio seria a tela piscando. */
let ids: (string | null)[]

function Use() {
  context = useLiveComponents()
  const counter = useLiveComponent<CounterState>('Counter', { count: 0, tags: {} })
  if (ids.at(-1) !== counter.$componentId) ids.push(counter.$componentId)
  return null
}
const render = (auth: LiveAuthSource | undefined, providers = 1) =>
  root.render(
    Array.from({ length: providers }, (_, i) => (
      <LiveComponentsProvider key={i} transport={() => new MemoryLink()} reconnectInterval={10} auth={auth}>
        <Use />
      </LiveComponentsProvider>
    )),
  )
const user = () => context?.$auth.session?.id ?? null
const logins = () => links.flatMap((l) => l.sent.filter((m) => m.type === 'AUTH').map((m) => m.payload.token ?? null))

beforeAll(stubDom)
afterAll(() => vi.unstubAllGlobals())
beforeEach(async () => {
  ids = []
  server = await startMemoryServer()
  server.useAuth(byToken)
  root = (await import('react-dom/client')).createRoot(container())
})
afterEach(async () => {
  root.unmount()
  await settle()
  _resetPool()
  await server.shutdown()
})

it('token que chega depois, muda e some: a mesma conexão, sem piscar', async () => {
  render(undefined)
  await until(() => !!ids.at(-1))
  render({ token: 'ana' })
  await until(() => user() === 'ana')
  render({ token: 'ana' }) // objeto novo, mesmo conteúdo
  await settle()
  render({ token: 'bia' })
  await until(() => user() === 'bia')
  render(undefined)
  await until(() => !context.authenticated)
  await settle()
  expect(logins()).toEqual(['ana', 'bia', null])
  expect([links.length, ids.length]).toEqual([1, 2])
})

it('dois providers que dividem a conexão fazem um login só', async () => {
  render(undefined, 2)
  await until(() => !!ids.at(-1))
  render({ token: 'ana' }, 2)
  await until(() => user() === 'ana')
  await settle()
  expect([logins(), links.length, _poolSize()]).toEqual([['ana'], 1, 1])
})

it('função nova a cada render não refaz o login; cada conexão chama a do último render', async () => {
  for (const token of ['ana', 'bia', 'caio']) {
    render(async () => ({ token }))
    await until(() => user() === 'ana')
    await settle()
  }
  expect(logins()).toEqual(['ana'])
  links[0]!.drop()
  await until(() => user() === 'caio')
  expect(logins()).toEqual(['ana', 'caio'])
})
