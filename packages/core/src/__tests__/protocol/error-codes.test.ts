// Todo erro que chega ao cliente leva um `code` estável; o texto (`error`) é para humanos.
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { LiveComponent, LiveError, LiveServer, isLiveError } from '../../index'
import type { GenericWebSocket, LiveTransport, WebSocketConfig } from '../../index'
import { createMockWS, spyOnConsole } from '../helpers'

class Shop extends LiveComponent<{ n: number }> {
  static componentName = 'Shop'
  static defaultState = { n: 0 }
  static publicActions = ['buy', 'crash', 'admin', 'typed', 'veto', 'cancelledOrder'] as const
  static actionAuth = { admin: { roles: ['admin'] } }
  static actionSchemas = {
    typed: { safeParse: () => ({ success: false, error: { message: 'ruim' } }) },
  }
  buy() {
    throw new LiveError('OUT_OF_STOCK', 'Acabou')
  }
  crash() {
    throw Object.assign(new Error('boom'), { code: 'ENOENT' })
  }
  admin() {
    return 1
  }
  typed() {
    return 1
  }
  veto() {
    return 1
  }
  cancelledOrder() {
    throw new Error('order was cancelled')
  }
  hidden() {
    return 1
  }
  protected override onAction(action: string) {
    if (action === 'veto') return false
  }
}

class Limited extends LiveComponent<{ n: number }> {
  static componentName = 'Limited'
  static defaultState = { n: 0 }
  static publicActions = ['hit'] as const
  static actionRateLimit = { maxCalls: 1, windowMs: 60_000 }
  hit() {
    return 1
  }
}

class Members extends LiveComponent<{ n: number }> {
  static componentName = 'Members'
  static defaultState = { n: 0 }
  static auth = { required: true }
}

class FakeTransport implements LiveTransport {
  ws!: WebSocketConfig
  registerWebSocket(config: WebSocketConfig) {
    this.ws = config
  }
  registerHttpRoutes() {}
}

describe('código dos erros enviados ao cliente', () => {
  let spy: ReturnType<typeof spyOnConsole>
  let transport: FakeTransport
  let server: LiveServer
  let ws: GenericWebSocket & { _messages: string[] }
  let seq = 0

  beforeEach(async () => {
    spy = spyOnConsole()
    transport = new FakeTransport()
    server = new LiveServer({
      transport,
      components: [Shop, Limited, Members],
      stateSignature: { secret: 'x'.repeat(40) },
    })
    await server.start()
    ws = createMockWS()
    await transport.ws.onOpen(ws)
  })
  afterEach(async () => {
    await server.shutdown()
    spy.restore()
  })

  async function request(message: Record<string, unknown>) {
    const requestId = `r${++seq}`
    await transport.ws.onMessage(ws, JSON.stringify({ ...message, requestId }), false)
    const found = ws._messages.flatMap((m) => [JSON.parse(m)].flat()).find((m) => m.requestId === requestId)
    expect(found, 'sem resposta').toBeDefined()
    return found
  }
  async function mount(component: string): Promise<string> {
    const res = await request({ type: 'COMPONENT_MOUNT', componentId: 'tmp', payload: { component, props: {} } })
    expect(res.success).toBe(true)
    return res.result.componentId
  }
  const call = (componentId: string, action: string) =>
    request({ type: 'CALL_ACTION', componentId, action, payload: {}, expectResponse: true })

  it('actions', async () => {
    const id = await mount('Shop')
    expect(await call(id, 'buy')).toMatchObject({ success: false, code: 'OUT_OF_STOCK', error: 'Acabou' })
    expect(await call(id, 'admin')).toMatchObject({ success: false, code: 'AUTH_DENIED' })
    expect(await call(id, 'hidden')).toMatchObject({ success: false, code: 'ACTION_NOT_CALLABLE' })
    expect(await call(id, 'setState')).toMatchObject({ success: false, code: 'ACTION_NOT_CALLABLE' })
    expect(await call(id, 'typed')).toMatchObject({ success: false, code: 'INVALID_PAYLOAD' })
    expect(await call(id, 'veto')).toMatchObject({ success: false, code: 'ACTION_CANCELLED' })
    expect(await call('outro', 'buy')).toMatchObject({ success: false, code: 'REHYDRATION_REQUIRED' })
  })

  it('erro comum da action vira ACTION_FAILED (o code do Node não vaza)', async () => {
    const id = await mount('Shop')
    expect(await call(id, 'crash')).toMatchObject({ success: false, code: 'ACTION_FAILED', error: 'boom' })
  })

  it('limite de chamadas por action', async () => {
    const id = await mount('Limited')
    expect(await call(id, 'hit')).toMatchObject({ success: true })
    expect(await call(id, 'hit')).toMatchObject({ success: false, code: 'RATE_LIMITED' })
  })

  it('montagem', async () => {
    const mountMsg = (component: string) =>
      request({ type: 'COMPONENT_MOUNT', componentId: 'tmp', payload: { component, props: {} } })
    expect(await mountMsg('NaoExiste')).toMatchObject({ success: false, code: 'COMPONENT_NOT_FOUND' })
    expect(await mountMsg('Members')).toMatchObject({ success: false, code: 'AUTH_DENIED' })
  })

  it('escrita de propriedade proibida', async () => {
    const id = await mount('Shop')
    expect(
      await request({ type: 'PROPERTY_UPDATE', componentId: id, property: 'nope', payload: { value: 1 } }),
    ).toMatchObject({ success: false, code: 'PROPERTY_REJECTED' })
  })

  it('mensagem inválida e sala de componente alheio', async () => {
    expect(await request({ type: 'NOPE' })).toMatchObject({ code: 'INVALID_MESSAGE' })
    expect(await request({ type: 'CALL_ACTION' })).toMatchObject({ code: 'INVALID_MESSAGE' })
    expect(await request({ type: 'ROOM_JOIN', componentId: 'alheio', roomId: 'r', payload: {} })).toMatchObject({
      code: 'COMPONENT_NOT_FOUND',
    })
  })

  it('o evento ERROR do componente também leva o code, e "was cancelled" no texto do dev não o silencia', async () => {
    const id = await mount('Shop')
    await call(id, 'cancelledOrder')
    await new Promise((r) => setTimeout(r, 20))
    const events = ws._messages
      .flatMap((m) => [JSON.parse(m)].flat())
      .filter((m) => m.type === 'ERROR' && m.payload?.action)
    expect(events.map((e) => e.payload)).toContainEqual({
      action: 'cancelledOrder',
      error: 'order was cancelled',
      code: 'ACTION_FAILED',
    })
  })
})

describe('isLiveError', () => {
  it('reconhece por code, e não aceita erro comum', () => {
    const err: unknown = new LiveError('RATE_LIMITED', 'calma')
    expect(isLiveError(err)).toBe(true)
    expect(isLiveError(err, 'RATE_LIMITED')).toBe(true)
    expect(isLiveError(err, 'AUTH_DENIED')).toBe(false)
    expect(isLiveError(new Error('x'))).toBe(false)
    expect(isLiveError(null)).toBe(false)
  })
})
