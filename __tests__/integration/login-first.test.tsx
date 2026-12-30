// O login em andamento vem antes do mount, e o pedido sem conexão espera por ela: React, Vue e vanilla.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { StrictMode, useEffect } from 'react'
import type { Root } from 'react-dom/client'
import { LiveComponent } from '../../packages/core/src/component/LiveComponent'
import type { LiveServer } from '../../packages/core/src/server/LiveServer'
import { LiveComponentHandle } from '../../packages/client/src/component'
import { LiveConnection, type LiveAuthSource } from '../../packages/client/src/connection'
import { LiveComponentsProvider, useLiveComponents } from '../../packages/react/src/LiveComponentsProvider'
import { useLiveComponent } from '../../packages/react/src/hooks/useLiveComponent'
import { _resetPool } from '../../packages/react/src/connectionPool'
import { useLive } from '../../packages/vue/src/index'
import { mountWithLive } from '../../packages/vue/src/__tests__/harness'
import { MemoryLink, byToken, limitAuthWait, links, settle, startMemoryServer, until } from '../memory-server'
import { container, stubDom } from '../react-dom-stub'

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms))
/** Quem estava logado em cada `onMount`. */
let seen: (string | null)[]
class Profile extends LiveComponent<{ n: number }> {
  static componentName = 'Profile'
  static defaultState = { n: 0 }
  protected override onMount() {
    seen.push(this.$auth.session?.id ?? null)
  }
}
class Account extends Profile {
  static override componentName = 'Account'
  static auth = { required: true }
}

let server: LiveServer
const cleanups: (() => void)[] = []
beforeAll(stubDom)
afterAll(() => vi.unstubAllGlobals())
beforeEach(async () => {
  seen = []
  server = await startMemoryServer([Profile, Account])
  server.useAuth(byToken)
})
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) cleanup()
  await settle()
  _resetPool()
  await server.shutdown()
})

const transport = () => new MemoryLink()
const connection = (auth?: LiveAuthSource, autoConnect = true) => {
  const conn = new LiveConnection({ transport, auth, autoConnect, reconnectInterval: 10 })
  cleanups.push(() => conn.destroy())
  return conn
}
async function reactRoot(): Promise<Root> {
  const root = (await import('react-dom/client')).createRoot(container())
  cleanups.push(() => root.unmount())
  return root
}
const NAMES = ['Profile', 'Account']
const open = {
  async react(auth: LiveAuthSource) {
    const Use = ({ name }: { name: string }) => {
      useLiveComponent(name, { n: 0 })
      return null
    }
    const root = await reactRoot()
    root.render(
      <LiveComponentsProvider transport={transport} auth={auth}>
        {NAMES.map((name) => (
          <Use key={name} name={name} />
        ))}
      </LiveComponentsProvider>,
    )
  },
  async vue(auth: LiveAuthSource) {
    const app = mountWithLive({ transport, auth }, () => NAMES.map((name) => useLive(name, { n: 0 })))
    cleanups.push(() => app.unmount())
  },
  async vanilla(auth: LiveAuthSource) {
    const conn = connection(auth)
    for (const name of NAMES) new LiveComponentHandle(conn, name)
  },
}

describe.each(Object.keys(open) as (keyof typeof open)[])('%s: mount com login em andamento', (kind) => {
  it('espera o login: onMount já vê o usuário, e nada é recusado', async () => {
    const errors: unknown[] = []
    MemoryLink.afterMessage = (m) => m.type === 'ERROR' && errors.push(m)
    cleanups.push(() => (MemoryLink.afterMessage = null))
    await open[kind](async () => {
      await wait(150)
      return { token: 'ana' }
    })
    await until(() => seen.length === 2)
    await settle()
    expect([seen, errors]).toEqual([['ana', 'ana'], []])
    expect(links[0]!.sent.filter((m) => m.type === 'COMPONENT_MOUNT')).toHaveLength(2)
  })

  it('login que não termina: monta sem ele depois do prazo', async () => {
    limitAuthWait(80)
    await open[kind](() => new Promise(() => {}))
    await until(() => seen.length > 0)
    expect(seen).toEqual([null])
  })
})

it('também espera um authenticate() feito com a conexão aberta', async () => {
  const conn = connection()
  await until(() => conn.state.connected)
  const login = conn.authenticate(async () => {
    await wait(50)
    return { token: 'ana' }
  })
  new LiveComponentHandle(conn, 'Account')
  expect(await login).toBe(true)
  await until(() => seen.length === 1)
  expect(seen).toEqual(['ana'])
})

describe('authenticate() antes de haver conexão', () => {
  it('é usado ao conectar e responde com o resultado de verdade', async () => {
    const conn = connection(undefined, false)
    const login = conn.authenticate({ token: 'ana' })
    new LiveComponentHandle(conn, 'Account')
    conn.connect()
    expect(await login).toBe(true)
    await until(() => seen.length === 1)
    links[0]!.drop()
    await until(() => links.length === 2 && conn.state.auth.session?.id === 'ana')
  })

  it('recusado: false, e a credencial não é repetida', async () => {
    server.useAuth({ name: 'por-token', authenticate: async () => null })
    const conn = connection(undefined, false)
    const login = conn.authenticate({ token: 'x' })
    conn.connect()
    expect(await login).toBe(false)
    links[0]!.drop()
    await until(() => links.length === 2 && conn.state.connected)
    await settle()
    expect(links[1]!.sent.filter((m) => m.type === 'AUTH')).toEqual([])
  })

  it('queda no meio do login: vale na conexão seguinte', async () => {
    const conn = connection()
    await until(() => conn.state.connected)
    const login = conn.authenticate({ token: 'ana' })
    links[0]!.drop()
    expect(await login).toBe(true)
    expect(links).toHaveLength(2)
  })

  it('dois pedidos vão na ordem, cada um com a sua resposta; destroy() encerra os que sobraram', async () => {
    const conn = connection(undefined, false)
    const logins = ['ana', ''].map((token) => conn.authenticate(async () => ({ token, tried: true })))
    logins.push(conn.authenticate({ token: 'bia' }))
    conn.connect()
    expect(await Promise.all(logins)).toEqual([true, false, true])
    expect(conn.state.auth.session?.id).toBe('bia')
    conn.disconnect()
    const last = conn.authenticate({ token: 'caio' })
    conn.destroy()
    expect(await last).toBe(false)
  })

  it('sair sem conexão desiste do login que esperava', async () => {
    const conn = connection(undefined, false)
    const login = conn.authenticate({ token: 'ana' })
    expect(await conn.authenticate({})).toBe(false)
    expect(await login).toBe(false)
    conn.connect()
    await until(() => conn.state.connected)
    await settle()
    expect(links[0]!.sent.filter((m) => m.type === 'AUTH')).toEqual([])
  })

  it.each([false, true])('React: num useEffect ao abrir a tela (StrictMode: %s)', async (strict) => {
    const results: boolean[] = []
    function Login() {
      const { authenticate } = useLiveComponents()
      useEffect(() => {
        void authenticate({ token: 'ana' }).then((ok) => results.push(ok))
      }, [authenticate])
      useLiveComponent('Account', { n: 0 })
      return null
    }
    const page = (
      <LiveComponentsProvider transport={transport}>
        <Login />
      </LiveComponentsProvider>
    )
    ;(await reactRoot()).render(strict ? <StrictMode>{page}</StrictMode> : page)
    await until(() => seen.length === 1)
    await settle()
    expect([results, seen]).toEqual([strict ? [true, true] : [true], ['ana']])
  })
})
