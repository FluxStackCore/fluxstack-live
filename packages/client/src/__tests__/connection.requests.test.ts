// O que acontece com pedidos e callbacks quando algo sai do esperado.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { LiveConnection, MOUNT_TIMEOUT_MS, type LiveAuthSource } from '../connection'
import { clientMessages } from '../protocol'
import { LiveError } from '../errors'
import type { ClientTransport, ClientTransportHandlers } from '../transports'

type Sent = { type: string; requestId?: string; componentId?: string; payload?: unknown }
let sent: Sent[]
let handlers: ClientTransportHandlers
let conn: LiveConnection

function connect(auth?: LiveAuthSource) {
  const transport = (): ClientTransport => {
    let open = false
    return {
      kind: 'fake',
      get isOpen() {
        return open
      },
      isConnecting: false,
      open(h) {
        handlers = h
        open = true
        h.onOpen()
      },
      send: (data) => void sent.push(JSON.parse(String(data))),
      close() {
        open = false
      },
    }
  }
  conn = new LiveConnection({ transport, auth, reconnectInterval: 10, autoConnect: false })
  conn.connect()
  establish()
}
const server = (msg: object) => handlers.onMessage(JSON.stringify(msg))
const establish = () => server({ type: 'CONNECTION_ESTABLISHED', connectionId: 'c' })
const wait = (ms = 0) => vi.advanceTimersByTimeAsync(ms)
const dropAndReturn = async () => {
  handlers.onClose(1006, '')
  await wait(20)
  establish()
  await wait()
}
/** Credenciais de cada AUTH enviado. */
const logins = () => sent.filter((m) => m.type === 'AUTH').map((m) => m.payload)
const answerLogin = async (authenticated: boolean) => {
  const { requestId } = sent.filter((m) => m.type === 'AUTH').at(-1)!
  server({ type: 'AUTH_RESPONSE', requestId, success: authenticated, payload: { authenticated } })
  await wait()
}

beforeEach(() => {
  vi.useFakeTimers()
  sent = []
})
afterEach(() => {
  conn.destroy()
  vi.restoreAllMocks()
  vi.useRealTimers()
})

describe('credenciais', () => {
  it('função é chamada de novo a cada conexão', async () => {
    let nonce = 0
    connect(async () => ({ nonce: ++nonce }))
    await wait()
    await dropAndReturn()
    expect(logins()).toEqual([{ nonce: 1 }, { nonce: 2 }])
  })

  it('authenticate() aceita função e a guarda para as próximas conexões', async () => {
    let nonce = 0
    connect()
    const login = conn.authenticate(() => ({ nonce: ++nonce }))
    await wait()
    await answerLogin(true)
    expect(await login).toBe(true)
    await dropAndReturn()
    expect(logins()).toEqual([{ nonce: 1 }, { nonce: 2 }])
  })

  it('objeto é reenviado como está', async () => {
    connect({ token: 't' })
    await dropAndReturn()
    expect(logins()).toEqual([{ token: 't' }, { token: 't' }])
  })

  it('avisa no console quando o login automático é recusado', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    connect({ token: 't' })
    await answerLogin(false)
    expect(warn).toHaveBeenCalledOnce()
    expect(warn.mock.calls[0]![0]).toContain('pass a function')
  })

  it('função que falha ou não devolve nada: segue sem login e sem prender ninguém', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    connect(() => {
      throw new Error('sem carteira')
    })
    await conn.whenAuthSettled()
    expect([logins(), warn.mock.calls.length]).toEqual([[], 1])
    conn.destroy()
    connect(() => undefined)
    await conn.whenAuthSettled()
    expect([logins(), warn.mock.calls.length]).toEqual([[], 1])
  })

  it('função lenta não entra com a resposta na conexão seguinte', async () => {
    const answers: ((auth: { n: number }) => void)[] = []
    connect(() => new Promise((resolve) => answers.push(resolve)))
    await dropAndReturn()
    answers[0]!({ n: 1 })
    answers[1]!({ n: 2 })
    await wait()
    expect(logins()).toEqual([{ n: 2 }])
  })

  it('função lenta não desfaz um login feito depois dela', async () => {
    let answer!: (auth: { token: string }) => void
    connect(() => new Promise((resolve) => (answer = resolve)))
    void conn.setAuth({ token: 'novo' })
    answer({ token: 'velho' })
    await wait()
    expect(logins()).toEqual([{ token: 'novo' }])
  })

  it('logout sem conexão: a próxima não entra de novo com o token antigo', async () => {
    connect({ token: 't' })
    handlers.onClose(1006, '')
    expect(await conn.authenticate({})).toBe(false)
    await wait(20)
    establish()
    await wait()
    expect(logins()).toEqual([{ token: 't' }])
  })

  it('setAuth sem conexão vale na próxima', async () => {
    connect({ token: 'a' })
    handlers.onClose(1006, '')
    await conn.setAuth({ token: 'b' })
    await wait(20)
    establish()
    await wait()
    expect(logins()).toEqual([{ token: 'a' }, { token: 'b' }])
  })
})

describe('mount que passa do prazo', () => {
  it.each([
    ['mount', clientMessages.mount('x', { component: 'C' }), { componentId: 'tarde' }],
    ['rehydrate', { type: 'COMPONENT_REHYDRATE' as const, componentId: 'x', payload: {} }, { newComponentId: 'tarde' }],
  ])('%s: a resposta tardia desmonta o componente no servidor', async (_, message, result) => {
    connect()
    const request = conn.sendMessageAndWait(message, MOUNT_TIMEOUT_MS).catch((e: LiveError) => e.code)
    await wait(MOUNT_TIMEOUT_MS)
    expect(await request).toBe('TIMEOUT')
    server({ type: 'MESSAGE_RESPONSE', requestId: sent.at(-1)!.requestId, success: true, result })
    await wait()
    expect(sent.at(-1)).toMatchObject({ type: 'COMPONENT_UNMOUNT', componentId: 'tarde' })
  })
})

describe('envio que o transporte não entregou', () => {
  it('rejeita na hora o pedido dele, e só ele', async () => {
    connect()
    const results: string[] = []
    for (const name of ['a', 'b'])
      conn
        .sendMessageAndWait(clientMessages.callAction('x', name))
        .catch((e: LiveError) => results.push(`${name}:${e.code}`))
    const lost = sent.at(-1)
    handlers.onSendFailed!(JSON.stringify(lost), new LiveError('INVALID_MESSAGE', 'Send failed: HTTP 413'))
    await wait()
    expect(results).toEqual(['b:INVALID_MESSAGE'])
  })
})

describe('callback do app que lança erro', () => {
  it('não descarta o resto do lote nem os outros componentes', () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    connect()
    const got: unknown[] = []
    conn.registerComponent('a', () => {
      throw new Error('bug do app')
    })
    conn.registerComponent('b', (m) => got.push(m.payload))
    handlers.onMessage(
      JSON.stringify([
        { type: 'STATE_DELTA', componentId: 'a', payload: 1 },
        { type: 'STATE_DELTA', componentId: 'b', payload: 2 },
      ]),
    )
    expect(got).toEqual([2])
    expect(conn.state.error).toBeNull()
    expect(error).toHaveBeenCalledOnce()
  })
})
