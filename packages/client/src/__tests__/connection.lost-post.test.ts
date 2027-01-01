// SSE e HTTP: cada mensagem é um POST, que pode falhar com a conexão de volta aberta.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { LiveConnection } from '../connection'
import { clientMessages } from '../protocol'
import type { LiveError } from '../errors'

/** Resposta de cada POST; os GETs que abrem a conexão sempre funcionam. */
let post: (type: string) => Response | Promise<never>
let opened: number[]
let posted: string[]
/** O primeiro poll de cada conexão traz o CONNECTION_ESTABLISHED. */
let polled = false
let conn: LiveConnection

const established = '{"type":"CONNECTION_ESTABLISHED","connectionId":"c","confirmsRoomWrites":true}'
/** Fica pendente até a conexão ser fechada. */
const hang = (signal?: AbortSignal | null) =>
  new Promise<never>((_, reject) => signal?.addEventListener('abort', () => reject(new Error('aborted'))))

vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
  if (init.method === 'POST') {
    if (String(url).endsWith('/close')) return new Response()
    const { type } = JSON.parse(String(init.body)) as { type: string }
    posted.push(type)
    return post(type)
  }
  if (String(url).endsWith('/poll')) {
    if (polled) return hang(init.signal)
    polled = true
    return Response.json({ frames: [{ t: established }] })
  }
  opened.push(Date.now())
  polled = false
  if (String(url).endsWith('/http')) return Response.json({ token: 't' })
  const head = `event: session\ndata: {"token":"t"}\n\nevent: message\ndata: ${established}\n\n`
  return new Response(
    new ReadableStream({
      start: (c) => c.enqueue(new TextEncoder().encode(head)),
    }),
  )
})

const wait = (ms = 0) => vi.advanceTimersByTimeAsync(ms)
const offline = () => Promise.reject(new TypeError('Failed to fetch'))
const status = (code: number) => new Response(null, { status: code })

beforeEach(() => {
  vi.useFakeTimers()
  vi.spyOn(Math, 'random').mockReturnValue(0.5)
  opened = []
  posted = []
  post = () => status(204)
})
afterEach(() => {
  conn.destroy()
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe.each(['sse', 'http'] as const)('POST perdido: %s', (transport) => {
  const connect = async () => {
    conn = new LiveConnection({ url: 'ws://x/api/live/ws', transport })
    await wait()
    expect(conn.state.connected).toBe(true)
  }
  const call = () =>
    conn.sendMessageAndWait(clientMessages.callAction('x', 'salvar')).catch((error: LiveError) => error.code)

  it.each([
    ['falha de rede', offline],
    ['502', () => status(502)],
    ['404 (sessão perdida)', () => status(404)],
  ])('%s: rejeita na hora e reconecta', async (_, failure) => {
    await connect()
    post = failure
    const result = call()
    await wait()
    expect([await result, conn.state.connected]).toEqual(['CONNECTION_LOST', false])
    post = () => status(204)
    await wait(1000)
    expect([conn.state.connected, opened.length]).toEqual([true, 2])
  })

  it.each([
    [413, 'INVALID_MESSAGE'],
    [429, 'RATE_LIMITED'],
  ])('%i: rejeita só o pedido, com a conexão aberta', async (code, expected) => {
    await connect()
    post = () => status(code)
    const result = call()
    await wait()
    expect([await result, conn.state.connected, opened.length]).toEqual([expected, true, 1])
  })

  it.each([
    [413, 'INVALID_MESSAGE'],
    [429, 'RATE_LIMITED'],
  ])('%i: a escrita numa sala que não chegou é recusada ao componente', async (code, expected) => {
    await connect()
    const received: unknown[] = []
    conn.registerComponent('x', (message) => received.push(message))
    post = () => status(code)
    expect(conn.sendRoomWrite({ ...clientMessages.roomStateSet('x', 'r', { a: 1 }), requestId: 'w' })).toBe(true)
    await wait()
    expect(received).toMatchObject([{ type: 'ERROR', componentId: 'x', requestId: 'w', code: expected }])
  })

  it('escrita sem resposta: o componente é avisado no prazo, uma vez só', async () => {
    await connect()
    const received: unknown[] = []
    conn.registerComponent('x', (message) => received.push(message))
    conn.sendRoomWrite({ ...clientMessages.roomStateSet('x', 'r', { a: 1 }), requestId: 'w' })
    await wait(29_000)
    expect(received).toEqual([])
    await wait(1_000)
    expect(received).toMatchObject([{ type: 'ERROR', requestId: 'w', code: 'TIMEOUT' }])
    await wait(30_000)
    expect(received).toHaveLength(1)
  })

  it('todo envio falha: as tentativas vão se espaçando', async () => {
    post = offline
    conn = new LiveConnection({ url: 'ws://x/api/live/ws', transport })
    await wait(60_000)
    const gaps = opened.slice(1).map((at, i) => Math.round((at - opened[i]!) / 1000))
    expect(gaps).toEqual([1, 2, 4, 8, 16, 16])
  })
})

it('a espera é sorteada entre metade e uma vez e meia', async () => {
  post = offline
  for (const [random, delay] of [
    [0, 500],
    [0.999, 1499],
  ] as const) {
    opened = []
    vi.spyOn(Math, 'random').mockReturnValue(random)
    conn = new LiveConnection({ url: 'ws://x/api/live/ws', transport: 'sse' })
    await wait(delay - 5)
    expect(opened).toHaveLength(1)
    await wait(10)
    expect(opened).toHaveLength(2)
    conn.destroy()
  }
})
