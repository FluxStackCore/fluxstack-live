// SSE e HTTP: o que espera o POST anterior vai junto no próximo. Um por ida e volta da rede, a fila só cresceria.
import { afterEach, beforeEach, expect, describe, it, vi } from 'vitest'
import { LiveConnection } from '../connection'
import { clientMessages } from '../protocol'
import type { LiveError } from '../errors'

const ROUND_TRIP = 100
let session: Record<string, unknown>
let bodies: unknown[]
let status: number
let conn: LiveConnection

const established = '{"type":"CONNECTION_ESTABLISHED","connectionId":"c"}'
const never = () => new Promise<never>(() => {})

vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
  if (init.method === 'POST') {
    if (String(url).endsWith('/close')) return new Response()
    bodies.push(typeof init.body === 'string' ? JSON.parse(init.body) : init.body)
    await new Promise((resolve) => setTimeout(resolve, ROUND_TRIP))
    return new Response(null, { status })
  }
  if (String(url).endsWith('/poll')) return never()
  if (String(url).endsWith('/http')) return Response.json(session)
  const head = `event: session\ndata: ${JSON.stringify(session)}\n\nevent: message\ndata: ${established}\n\n`
  return new Response(new ReadableStream({ start: (c) => c.enqueue(new TextEncoder().encode(head)) }))
})

const wait = (ms = 0) => vi.advanceTimersByTimeAsync(ms)
const call = (n: number, timeout?: number) =>
  conn.sendMessageAndWait(clientMessages.callAction('x', `a${n}`), timeout).catch((error: LiveError) => error.code)
/** As actions de um POST, sozinhas ou em grupo. */
const actions = (body: unknown) =>
  (Array.isArray(body) ? body.map((frame) => JSON.parse(String(frame))) : [body]).map(
    (m) => (m as { action: string }).action,
  )

beforeEach(() => {
  vi.useFakeTimers()
  session = { token: 't', batch: 1000 }
  bodies = []
  status = 204
})
afterEach(() => {
  conn.destroy()
  vi.useRealTimers()
})

describe.each(['sse', 'http'] as const)('%s', (transport) => {
  const connect = async () => {
    conn = new LiveConnection({ url: 'ws://x/api/live/ws', transport })
    await wait(ROUND_TRIP) // o batimento que abre a conexão
    expect(conn.state.connected).toBe(true)
    bodies = []
  }

  it('o que esperava vai num POST só, em ordem', async () => {
    await connect()
    void call(1)
    await wait(10)
    for (const n of [2, 3, 4]) void call(n)
    await wait(ROUND_TRIP)
    expect(bodies.map(actions)).toEqual([['a1'], ['a2', 'a3', 'a4']])
  })

  it('o grupo respeita o tamanho que o servidor aceita', async () => {
    session.batch = 450
    await connect()
    for (let n = 1; n <= 5; n++) void call(n)
    await wait(ROUND_TRIP * 5)
    expect(bodies.flatMap(actions)).toEqual(['a1', 'a2', 'a3', 'a4', 'a5'])
    expect(bodies.length).toBeGreaterThan(1)
    for (const body of bodies) expect(JSON.stringify(body).length).toBeLessThanOrEqual(450)
  })

  it('arquivo vai sozinho, sem trocar de lugar', async () => {
    await connect()
    void call(1)
    void call(2)
    conn.sendBinaryAndWait(new ArrayBuffer(64), 'b').catch(() => {})
    void call(3)
    await wait(ROUND_TRIP * 4)
    expect(bodies.map((body) => (body instanceof ArrayBuffer ? 'arquivo' : actions(body)))).toEqual([
      ['a1', 'a2'],
      'arquivo',
      ['a3'],
    ])
  })

  it('servidor que não conhece grupos: um por vez', async () => {
    session = { token: 't' }
    await connect()
    for (const n of [1, 2, 3]) void call(n)
    await wait(ROUND_TRIP * 3)
    expect(bodies.map(actions)).toEqual([['a1'], ['a2'], ['a3']])
  })

  it('o pedido que venceu ainda na fila não é enviado: quem repete não executa duas vezes', async () => {
    await connect()
    void call(1)
    await wait(10)
    const late = call(2, 50)
    await wait(60)
    expect(await late).toBe('TIMEOUT')
    void call(3)
    await wait(ROUND_TRIP)
    expect(bodies.flatMap(actions)).toEqual(['a1', 'a3'])
  })

  it('grupo recusado: todos os pedidos dele são avisados', async () => {
    await connect()
    status = 413
    const results = [call(1), call(2)]
    await wait(ROUND_TRIP)
    expect(await Promise.all(results)).toEqual(['INVALID_MESSAGE', 'INVALID_MESSAGE'])
  })
})
