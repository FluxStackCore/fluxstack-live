// Transportes SSE e HTTP long-polling com Fastify REAL em porta de rede.
//
// LiveServer + FastifyTransport (app.listen na porta 0) ⇄ LiveConnection real
// (transport 'sse' / 'http') usando o `fetch` global do Node. As rotas cruas
// vivem num escopo encapsulado cujo parser NÃO consome o corpo; a ponte
// Node ⇄ Fetch lê o corpo cru (JSON ou binário) de `req.raw`.

import { describe, it, expect, afterEach } from 'vitest'
import Fastify, { type FastifyInstance } from 'fastify'
import websocket from '@fastify/websocket'
import net, { type AddressInfo } from 'net'
import { LiveServer, LiveComponent, SseConnectionHub, HttpPollingHub } from '@fluxstack/live'
import type { GenericWebSocket, WebSocketConfig } from '@fluxstack/live'
import { LiveConnection } from '@fluxstack/live-client'
import { FastifyTransport } from '../index'

class NetCounter extends LiveComponent<{ count: number; text: string }> {
  static componentName = 'NetCounter'
  static defaultState = { count: 0, text: '' }
  static publicActions = ['increment', 'echo'] as const

  increment(payload: unknown) {
    const by =
      typeof payload === 'object' && payload !== null && typeof (payload as { by?: unknown }).by === 'number'
        ? (payload as { by: number }).by
        : 1
    this.state.count += by
    return this.state.count
  }

  echo(payload: unknown) {
    const text =
      typeof payload === 'object' && payload !== null ? String((payload as { text?: unknown }).text ?? '') : ''
    this.state.text = text
    return text
  }
}

type Delta = { type: string; payload?: { delta?: Record<string, unknown> } }

const until = async (cond: () => boolean, ms = 5000) => {
  const start = Date.now()
  while (!cond()) {
    if (Date.now() - start > ms) throw new Error('timeout esperando condição')
    await new Promise((r) => setTimeout(r, 10))
  }
}

async function listen(app: FastifyInstance): Promise<number> {
  await app.listen({ port: 0, host: '127.0.0.1' })
  return (app.server.address() as AddressInfo).port
}

describe('FastifyTransport — SSE e HTTP em porta real', () => {
  let app: FastifyInstance | null = null
  let live: LiveServer | null = null
  let conn: LiveConnection | null = null

  afterEach(async () => {
    conn?.destroy()
    conn = null
    await live?.shutdown()
    live = null
    app?.server.closeAllConnections?.()
    await app?.close()
    app = null
  })

  async function start() {
    app = Fastify()
    await app.register(websocket)
    live = new LiveServer({
      transport: new FastifyTransport(app),
      components: [NetCounter as never],
      httpPrefix: false,
      sse: { heartbeatMs: 0 },
      http: { pollTimeoutMs: 300 },
    })
    await live.start()
    const port = await listen(app)
    return { port, live }
  }

  for (const mode of ['sse', 'http'] as const) {
    it(`${mode}: conecta, monta, action, recebe STATE_DELTA e desconectar libera a sessão`, async () => {
      const { port, live } = await start()
      const c = new LiveConnection({
        url: `ws://127.0.0.1:${port}/api/live/ws`,
        transport: mode,
        reconnectInterval: 50,
        heartbeatInterval: 60_000,
      })
      conn = c
      await until(() => c.state.connected && !!c.state.connectionId)
      expect(c.state.transport).toBe(mode)
      const hub = mode === 'sse' ? live.sseHub : live.httpPollingHub
      expect(hub?.size).toBe(1)

      const mount = await c.sendMessageAndWait({
        type: 'COMPONENT_MOUNT',
        componentId: '',
        payload: { component: 'NetCounter', props: {} },
      } as never)
      const componentId = (mount.result as { componentId: string }).componentId
      expect(componentId).toBeTruthy()

      const received: Delta[] = []
      c.registerComponent(componentId, (m) => received.push(m as Delta))

      const res = await c.sendMessageAndWait({
        type: 'CALL_ACTION',
        componentId,
        action: 'increment',
        payload: { by: 7 },
      } as never)
      expect(res.success).toBe(true)
      expect(res.result).toBe(7)
      await until(() => received.some((m) => m.type === 'STATE_DELTA' && m.payload?.delta?.count === 7))

      const text = 'linha 1\nlinha 2\r\nação ✓ "aspas"'
      const echo = await c.sendMessageAndWait({
        type: 'CALL_ACTION',
        componentId,
        action: 'echo',
        payload: { text },
      } as never)
      expect(echo.result).toBe(text)
      await until(() => received.some((m) => m.type === 'STATE_DELTA' && m.payload?.delta?.text === text))

      c.disconnect()
      await until(() => hub?.size === 0)
    })
  }

  it('SSE: token forjado → 404', async () => {
    const { port } = await start()
    const res = await fetch(`http://127.0.0.1:${port}/api/live/sse/send`, {
      method: 'POST',
      headers: { 'x-live-session': 'f'.repeat(64), 'content-type': 'application/json' },
      body: '{"type":"PING"}',
    })
    expect(res.status).toBe(404)
  })

  it('HTTP: token forjado → 404 em send e poll', async () => {
    const { port } = await start()
    const headers = { 'x-live-session': 'forjado', 'content-type': 'application/json' }
    expect(
      (await fetch(`http://127.0.0.1:${port}/api/live/http/send`, { method: 'POST', headers, body: '{}' })).status,
    ).toBe(404)
    expect((await fetch(`http://127.0.0.1:${port}/api/live/http/poll`, { headers })).status).toBe(404)
  })

  it('SSE: cliente que derruba a conexão libera a sessão', async () => {
    const { port, live } = await start()
    const ac = new AbortController()
    const res = await fetch(`http://127.0.0.1:${port}/api/live/sse`, { signal: ac.signal })
    expect(res.headers.get('content-type')).toMatch(/text\/event-stream/)
    const first = new TextDecoder().decode((await res.body!.getReader().read()).value)
    expect(first).toMatch(/^event: session/)
    expect(live.sseHub?.size).toBe(1)
    ac.abort()
    await until(() => live.sseHub?.size === 0)
  })
})

describe('FastifyTransport — rotas cruas com corpo binário', () => {
  let app: FastifyInstance | null = null
  let hub: SseConnectionHub | HttpPollingHub | null = null

  afterEach(async () => {
    hub?.closeAll()
    hub = null
    app?.server.closeAllConnections?.()
    await app?.close()
    app = null
  })

  function recorder() {
    const messages: Array<{ message: unknown; isBinary: boolean }> = []
    const config: Omit<WebSocketConfig, 'path'> = {
      onOpen: () => {},
      onMessage: (_ws, message, isBinary) => {
        messages.push({ message, isBinary })
      },
      onClose: () => {},
    }
    return { config, messages }
  }

  async function openSseToken(port: number, ac: AbortController): Promise<string> {
    const res = await fetch(`http://127.0.0.1:${port}/api/live/sse`, { signal: ac.signal })
    const first = new TextDecoder().decode((await res.body!.getReader().read()).value)
    return /"token":"([0-9a-f]{64})"/.exec(first)![1]!
  }

  it('SSE: POST application/octet-stream chega cru (bytes idênticos, isBinary)', async () => {
    app = Fastify()
    const rec = recorder()
    const h = new SseConnectionHub(rec.config, { heartbeatMs: 0 })
    hub = h
    new FastifyTransport(app).registerRawRoutes(h.routes())
    const port = await listen(app)

    const ac = new AbortController()
    const token = await openSseToken(port, ac)
    // bytes que não são UTF-8 válido: qualquer decodificação em texto os corromperia
    const bytes = new Uint8Array(1024).map((_, i) => (i * 97 + 13) & 0xff)
    const res = await fetch(`http://127.0.0.1:${port}/api/live/sse/send`, {
      method: 'POST',
      headers: { 'x-live-session': token, 'content-type': 'application/octet-stream' },
      body: bytes,
    })
    expect(res.status).toBe(204)
    expect(rec.messages).toHaveLength(1)
    expect(rec.messages[0]!.isBinary).toBe(true)
    expect(new Uint8Array(rec.messages[0]!.message as ArrayBuffer)).toEqual(bytes)
    ac.abort()
  })

  it('HTTP: POST binário e JSON na mesma sessão chegam intactos', async () => {
    app = Fastify()
    const rec = recorder()
    const h = new HttpPollingHub(rec.config, { pollTimeoutMs: 200 })
    hub = h
    new FastifyTransport(app).registerRawRoutes(h.routes())
    const port = await listen(app)

    const { token } = (await (await fetch(`http://127.0.0.1:${port}/api/live/http`)).json()) as { token: string }
    const bytes = new Uint8Array([0xff, 0xfe, 0x00, 0x80, 0xc3])
    const bin = await fetch(`http://127.0.0.1:${port}/api/live/http/send`, {
      method: 'POST',
      headers: { 'x-live-session': token, 'content-type': 'application/octet-stream' },
      body: bytes,
    })
    expect(bin.status).toBe(204)
    const json = await fetch(`http://127.0.0.1:${port}/api/live/http/send`, {
      method: 'POST',
      headers: { 'x-live-session': token, 'content-type': 'application/json' },
      body: '{"type":"PING","t":"ação"}',
    })
    expect(json.status).toBe(204)
    expect(rec.messages[0]!.isBinary).toBe(true)
    expect(new Uint8Array(rec.messages[0]!.message as ArrayBuffer)).toEqual(bytes)
    expect(rec.messages[1]).toEqual({ message: '{"type":"PING","t":"ação"}', isBinary: false })
  })

  it('SSE backpressure pela rede: cliente TCP que para de ler → sessão fechada com 1008', async () => {
    app = Fastify()
    const closed: number[] = []
    const opened: GenericWebSocket[] = []
    const h = new SseConnectionHub(
      {
        onOpen: (ws) => {
          opened.push(ws)
        },
        onMessage: () => {},
        onClose: (_ws, code) => {
          closed.push(code)
        },
      },
      { heartbeatMs: 0, maxBufferedBytes: 64 * 1024 },
    )
    hub = h
    new FastifyTransport(app).registerRawRoutes(h.routes())
    const port = await listen(app)

    // cliente "lento": abre o stream e para de ler o socket
    const CRLF = String.fromCharCode(13, 10)
    const sock = net.connect(port, '127.0.0.1')
    await new Promise<void>((r) => sock.once('connect', () => r()))
    sock.write(
      ['GET /api/live/sse HTTP/1.1', `Host: 127.0.0.1:${port}`, 'Accept: text/event-stream', '', ''].join(CRLF),
    )
    await until(() => opened.length === 1)
    sock.pause()

    try {
      // servidor empurra até 256MB, um frame por vez; sem backpressure na ponte, tudo iria para a
      // memória do Node e a sessão nunca seria fechada
      const frame = 'x'.repeat(8 * 1024) // < maxBufferedBytes: só enche se a ponte parar de ler
      for (let i = 0; i < 32 * 1024 && opened[0]!.readyState === 1; i++) {
        opened[0]!.send(frame)
        await new Promise((r) => setImmediate(r)) // dá tempo à ponte de escoar cada frame
      }
      await until(() => closed.length === 1)
      expect(closed[0]).toBe(1008)
      expect(h.size).toBe(0)
    } finally {
      sock.destroy()
    }
  }, 30_000)

  it('corpo acima do maxMessageSize → 413 pela rede', async () => {
    app = Fastify()
    const rec = recorder()
    const h = new SseConnectionHub(rec.config, { heartbeatMs: 0, maxMessageSize: 100 })
    hub = h
    new FastifyTransport(app).registerRawRoutes(h.routes())
    const port = await listen(app)

    const ac = new AbortController()
    const token = await openSseToken(port, ac)
    const res = await fetch(`http://127.0.0.1:${port}/api/live/sse/send`, {
      method: 'POST',
      headers: { 'x-live-session': token, 'content-type': 'application/octet-stream' },
      body: new Uint8Array(500),
    })
    expect(res.status).toBe(413)
    expect(rec.messages).toHaveLength(0)
    ac.abort()
  })
})

describe('FastifyTransport — headers postos por hooks nas rotas cruas', () => {
  let app: FastifyInstance | null = null
  let live: LiveServer | null = null

  afterEach(async () => {
    await live?.shutdown()
    live = null
    app?.server.closeAllConnections?.()
    await app?.close()
    app = null
  })

  /** Hooks como os do plugin de CORS e do de cookies, e padrões que brigam com os do transporte. */
  async function start() {
    const instance = Fastify()
    app = instance
    instance.addHook('onRequest', async (_req, reply) => {
      reply.header('access-control-allow-origin', '*')
      reply.header('set-cookie', ['a=1', 'b=2'])
      reply.header('cache-control', 'max-age=60')
      reply.header('x-accel-buffering', 'yes')
    })
    instance.addHook('onSend', async (_req, reply) => {
      reply.header('x-on-send', 'sim')
      reply.header('set-cookie', 'c=3')
      reply.header('cache-control', 'max-age=90')
    })
    await instance.register(websocket)
    const transport = new FastifyTransport(instance)
    live = new LiveServer({
      transport,
      httpPrefix: false,
      sse: { heartbeatMs: 0, maxMessageSize: 100 },
      http: { pollTimeoutMs: 20 },
    })
    await live.start()
    transport.registerRawRoutes([
      {
        method: 'GET',
        path: '/quebra',
        handler: () => {
          throw new Error('quebrou')
        },
      },
    ])
    const base = `http://127.0.0.1:${await listen(instance)}`

    /** Faz a request, confere status e headers dos hooks, e devolve a resposta. */
    const check = async (path: string, status: number, init: RequestInit = {}) => {
      const res = await fetch(base + path, init)
      const { headers } = res
      expect({
        path,
        status: res.status,
        cors: headers.get('access-control-allow-origin'),
        cookies: headers.getSetCookie(),
        onSend: headers.get('x-on-send'),
      }).toEqual({ path, status, cors: '*', cookies: ['a=1', 'b=2', 'c=3'], onSend: 'sim' })
      return res
    }
    const post = (token: string, origin = 'http://app.example', body = '{"type":"PING"}'): RequestInit => ({
      method: 'POST',
      headers: { 'x-live-session': token, 'content-type': 'application/json', origin },
      body,
    })
    return { check, post, live }
  }

  it('SSE: no stream, no envio e nos erros, sem trocar os headers do stream', async () => {
    const { check, post } = await start()
    const ac = new AbortController()
    const stream = await check('/api/live/sse', 200, { signal: ac.signal, headers: { origin: 'http://app.example' } })
    expect(stream.headers.get('content-type')).toBe('text/event-stream; charset=utf-8')
    expect(stream.headers.get('cache-control')).toBe('no-cache, no-store, no-transform')
    expect(stream.headers.get('x-accel-buffering')).toBe('no')
    const first = new TextDecoder().decode((await stream.body!.getReader().read()).value)
    const token = /"token":"([0-9a-f]{64})"/.exec(first)![1]!

    const sent = await check('/api/live/sse/send', 204, post(token))
    // o que o transporte não define fica como o hook deixou
    expect(sent.headers.get('cache-control')).toBe('max-age=90')
    await check('/api/live/sse/send', 404, post('forjado'))
    await check('/api/live/sse/send', 403, post(token, 'http://outro.example'))
    await check('/api/live/sse/send', 413, post(token, undefined, 'x'.repeat(500)))
    ac.abort()
  })

  it('HTTP: em todas as rotas, e no 404', async () => {
    const { check, post } = await start()
    const opened = await check('/api/live/http', 200)
    expect(opened.headers.get('cache-control')).toBe('no-cache, no-store')
    const { token } = (await opened.json()) as { token: string }
    await check('/api/live/http/poll', 200, { headers: { 'x-live-session': token } })
    await check('/api/live/http/send', 204, post(token))
    await check('/api/live/http/close', 204, post(token))
    await check('/api/live/http/poll', 404, { headers: { 'x-live-session': token } })
  })

  it('handler que lança: 500 com a mensagem no corpo', async () => {
    const { check } = await start()
    expect(await (await check('/quebra', 500)).json()).toEqual({ error: 'quebrou' })
  })

  it('HEAD no stream não deixa uma sessão aberta', async () => {
    const { check, live } = await start()
    await check('/api/live/sse', 200, { method: 'HEAD' })
    await until(() => live.sseHub?.size === 0)
  })

  it.each(['GET', 'HEAD'])(
    '%s cujo cliente saiu durante um hook assíncrono não deixa uma sessão aberta',
    async (method) => {
      const instance = Fastify()
      app = instance
      let release: (() => void) | undefined
      instance.addHook('onRequest', async () => new Promise<void>((resolve) => (release = resolve)))
      const closed: number[] = []
      const hub = new SseConnectionHub(
        { onOpen() {}, onMessage() {}, onClose: (_ws, code) => void closed.push(code) },
        { heartbeatMs: 0 },
      )
      new FastifyTransport(instance).registerRawRoutes(hub.routes())
      const gone = new Promise((resolve) => instance.server.once('connection', (s) => s.once('close', resolve)))
      const client = net.connect(await listen(instance), '127.0.0.1')
      client.write(`${method} /api/live/sse HTTP/1.1\r\nHost: x\r\n\r\n`)
      await until(() => release !== undefined)
      client.destroy()
      await gone
      release?.()
      await until(() => closed.length === 1)
      expect(hub.size).toBe(0)
    },
  )
})
