// LiveComponentHandle (cliente vanilla) contra um LiveServer real: a conexão cai
// e o componente tem de voltar sozinho, de onde estava.
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { LiveServer } from '../../packages/core/src/server/LiveServer'
import { LiveComponent } from '../../packages/core/src/component/LiveComponent'
import { AuthenticatedContext } from '../../packages/core/src/auth/LiveAuthContext'
import type { GenericWebSocket, WebSocketConfig } from '../../packages/core/src/transport/types'
import { LiveConnection, type LiveConnectionOptions } from '../../packages/client/src/connection'
import { LiveComponentHandle, type LiveComponentOptions } from '../../packages/client/src/component'
import type { ClientTransport, ClientTransportHandlers } from '../../packages/client/src/transports'

type CounterState = { count: number; tags: Record<string, number> }

class Counter extends LiveComponent<CounterState> {
  static componentName = 'Counter'
  static defaultState = { count: 0, tags: { a: 1 } }
  static publicActions = ['increment', 'binary'] as const
  increment() {
    return ++this.state.count
  }
  binary(p: { count: number }) {
    this.sendBinaryDelta({ count: p.count }, (d) => new Uint8Array([d.count!]))
  }
}
class Board extends LiveComponent<CounterState> {
  static componentName = 'Board'
  static singleton = true
  static defaultState = { count: 0, tags: {} }
  static publicActions = ['increment'] as const
  increment() {
    return ++this.state.count
  }
}

let config: WebSocketConfig
let server: LiveServer
let links: MemoryLink[]
const open: LiveConnection[] = []

/** Liga cliente e servidor em memória; `drop()` derruba os dois lados. */
class MemoryLink implements ClientTransport {
  readonly kind = 'memory'
  isOpen = false
  isConnecting = false
  sent: any[] = []
  private handlers!: ClientTransportHandlers
  private socket!: GenericWebSocket
  private queue = Promise.resolve()
  open(handlers: ClientTransportHandlers) {
    links.push(this)
    this.handlers = handlers
    this.isConnecting = true
    setTimeout(() => {
      this.isConnecting = false
      this.isOpen = true
      handlers.onOpen()
      this.socket = {
        readyState: 1,
        remoteAddress: '',
        data: undefined,
        send: (d: string | Uint8Array) => {
          const frame = typeof d === 'string' ? d : new Uint8Array(d).buffer
          setTimeout(() => this.isOpen && handlers.onMessage(frame), 0)
        },
        close: () => this.drop(),
      } as unknown as GenericWebSocket
      void config.onOpen(this.socket)
    }, 0)
  }
  send(data: string | ArrayBuffer) {
    this.sent.push(JSON.parse(String(data)))
    setTimeout(() => {
      if (this.isOpen) void config.onMessage(this.socket, String(data), false)
    }, 0)
  }
  drop() {
    if (!this.isOpen) return
    this.isOpen = false
    ;(this.socket as { readyState: number }).readyState = 3
    void config.onClose(this.socket, 1006, '')
    this.handlers.onClose(1006, 'queda')
  }
  close() {
    this.drop()
  }
}

function connection(options: LiveConnectionOptions = {}) {
  const conn = new LiveConnection({ transport: () => new MemoryLink(), reconnectInterval: 10, ...options })
  open.push(conn)
  return conn
}
const until = async (cond: () => boolean) => {
  const start = Date.now()
  while (!cond()) {
    if (Date.now() - start > 2000) throw new Error('timeout esperando condição')
    await new Promise((r) => setTimeout(r, 2))
  }
}
const settle = () => new Promise((r) => setTimeout(r, 60))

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
  links = []
  server = new LiveServer({
    transport: {
      registerWebSocket: (c) => {
        config = c
      },
      registerHttpRoutes() {},
    },
    components: [Counter, Board],
    stateSignature: { renewInterval: 1 },
  })
  await server.start()
})
afterEach(async () => {
  for (const conn of open.splice(0)) conn.destroy()
  await server.shutdown()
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
    server.useAuth({
      name: 'lento',
      async authenticate() {
        await new Promise((r) => setTimeout(r, 20))
        return new AuthenticatedContext({ id: 'ana' })
      },
    })
    const conn = connection({ auth: { token: 't' } })
    await until(() => conn.state.authenticated)
    const handle = await counter(conn)
    await handle.call('increment')
    await settle()
    links[0]!.drop()
    await until(() => handle.mounted)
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
