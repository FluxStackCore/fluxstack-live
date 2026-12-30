// LiveComponentHandle (cliente vanilla) contra um LiveServer real: a conexão cai
// e o componente tem de voltar sozinho, de onde estava.
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import type { LiveServer } from '../../packages/core/src/server/LiveServer'
import { LiveConnection, type LiveConnectionOptions } from '../../packages/client/src/connection'
import { LiveComponentHandle, type LiveComponentOptions } from '../../packages/client/src/component'
import {
  MemoryLink,
  byToken,
  links,
  settle,
  slowAuth,
  startMemoryServer,
  until,
  type CounterState,
} from '../memory-server'

let server: LiveServer
const open: LiveConnection[] = []

function connection(options: LiveConnectionOptions = {}) {
  const conn = new LiveConnection({ transport: () => new MemoryLink(), reconnectInterval: 10, ...options })
  open.push(conn)
  return conn
}

/** Handle montado, com a assinatura do estado atual já recebida. */
async function counter(conn: LiveConnection, options: LiveComponentOptions<CounterState> = {}, name = 'Counter') {
  const handle = new LiveComponentHandle<CounterState>(conn, name, options)
  if (options.autoMount === false) {
    await until(() => conn.state.connected)
    await handle.mount()
  }
  await until(() => handle.mounted)
  return handle
}

beforeEach(async () => {
  server = await startMemoryServer()
})
afterEach(async () => {
  for (const conn of open.splice(0)) conn.destroy()
  await server.shutdown()
})

describe('LiveComponentHandle e logout', () => {
  it('desmonta, limpa o estado e volta depois do login', async () => {
    server.useAuth(byToken)
    const conn = connection({ auth: { token: 'ana' } })
    await until(() => conn.state.authenticated)
    const handle = await counter(conn, { initialState: { count: 0, tags: {} } }, 'Private')
    await handle.call('increment')
    await until(() => handle.state.count === 1)
    await settle()

    await conn.authenticate({})
    await until(() => !handle.mounted)
    expect(handle.state).toEqual({ count: 0, tags: {} })
    await settle()
    expect(handle.mounted).toBe(false)

    await conn.authenticate({ token: 'ana' })
    await until(() => handle.mounted)
    expect(await handle.call('increment')).toBe(2)
  })
})

describe('LiveComponentHandle depois de uma queda', () => {
  it.each([true, false])('volta de onde estava e as actions funcionam (autoMount: %s)', async (autoMount) => {
    const handle = await counter(connection(), { autoMount })
    const oldId = handle.componentId
    await handle.call('increment')
    await handle.call('increment')
    await settle()

    links[0]!.drop()
    expect(handle.mounted).toBe(false)
    await until(() => handle.mounted)

    expect(handle.componentId).not.toBe(oldId)
    expect(handle.state).toEqual({ count: 2, tags: { a: 1 } })
    expect(await handle.call('increment')).toBe(3)
    await until(() => handle.state.count === 3)
  })

  it('assinatura recusada: monta do zero', async () => {
    const handle = await counter(connection())
    await handle.call('increment')
    await settle()
    const signed = handle.signedState as unknown as { signature: string }
    signed.signature = `${signed.signature.slice(0, -4)}0000`
    links[0]!.drop()
    await until(() => handle.mounted)
    expect(handle.state.count).toBe(0)
    expect(await handle.call('increment')).toBe(1)
  })

  it('usuário logado: espera o AUTH da conexão nova antes de retomar', async () => {
    server.useAuth(slowAuth())
    const conn = connection({ auth: { token: 't' } })
    await until(() => conn.state.authenticated)
    const handle = await counter(conn)
    await handle.call('increment')
    await settle()
    links[0]!.drop()
    await until(() => handle.mounted)
    expect(handle.state.count).toBe(1)
  })

  it('login feito com authenticate() vale também depois da queda', async () => {
    server.useAuth(slowAuth())
    const conn = connection()
    await until(() => conn.state.connected)
    expect(await conn.authenticate({ token: 't' })).toBe(true)
    const handle = await counter(conn)
    await handle.call('increment')
    await settle()
    links[0]!.drop()
    await until(() => handle.mounted)
    expect(conn.state.authenticated).toBe(true)
    expect(handle.state.count).toBe(1)
  })

  it('unmount() explícito não é desfeito pela reconexão', async () => {
    const handle = await counter(connection())
    await handle.unmount()
    links[0]!.drop()
    await until(() => links.length === 2 && links[1]!.isOpen)
    await settle()
    expect(handle.mounted).toBe(false)
  })

  it('o decoder binário acompanha o novo id', async () => {
    const handle = await counter(connection())
    handle.setBinaryDecoder((b) => ({ count: b[0]! }))
    links[0]!.drop()
    await until(() => handle.mounted)
    await handle.call('binary', { count: 42 })
    await until(() => handle.state.count === 42)
  })

  it('singleton usado duas vezes na página: os dois voltam com o estado que mudou na ausência', async () => {
    const conn = connection()
    const first = await counter(conn, {}, 'Board')
    const second = await counter(conn, {}, 'Board')
    const other = await counter(connection(), {}, 'Board')
    links[0]!.drop()
    await other.call('increment')
    await until(() => first.mounted && second.mounted)
    expect([first.state.count, second.state.count]).toEqual([1, 1])

    await first.unmount()
    await other.call('increment')
    await until(() => second.state.count === 2)
    expect(await second.call('increment')).toBe(3)
  })
})
