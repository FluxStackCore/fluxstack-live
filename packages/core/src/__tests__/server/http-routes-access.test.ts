// As rotas HTTP mostram ids e publicam em qualquer sala: só para quem o app autorizar.
import { afterEach, describe, expect, it, vi } from 'vitest'
import { LiveServer } from '../../server/LiveServer'
import type { HttpRequest, HttpRouteDefinition, RawHttpRoute } from '../../transport/types'

let server: LiveServer

async function start(options: Partial<ConstructorParameters<typeof LiveServer>[0]> = {}) {
  const routes: HttpRouteDefinition[] = []
  const raw: RawHttpRoute[] = []
  server = new LiveServer({
    transport: {
      registerWebSocket() {},
      registerHttpRoutes: (r) => void routes.push(...r),
      registerRawRoutes: (r) => void raw.push(...r),
    },
    ...options,
  })
  await server.start()
  return { routes, raw }
}

const request = (headers: HttpRequest['headers'] = {}): HttpRequest => ({
  params: { roomId: 'chat:vip' },
  query: {},
  body: { event: 'chat:message', data: 'oi' },
  headers,
})

afterEach(() => server.shutdown())

describe('rotas HTTP do LiveServer', () => {
  it('sem authorizeHttp, todas respondem 403 e nada chega à sala', async () => {
    const { routes } = await start()
    const emit = vi.spyOn(server.roomManager, 'emitToRoom')
    expect(routes).toHaveLength(4)
    for (const route of routes) expect((await route.handler(request())).status, route.path).toBe(403)
    expect(emit).not.toHaveBeenCalled()
  })

  it('authorizeHttp decide pelo pedido, inclusive de forma assíncrona', async () => {
    const { routes } = await start({ authorizeHttp: async (req) => req.headers.authorization === 'Bearer certo' })
    const emit = vi.spyOn(server.roomManager, 'emitToRoom')
    for (const route of routes) {
      expect((await route.handler(request({ authorization: 'Bearer errado' }))).status).toBe(403)
      expect((await route.handler(request({ authorization: 'Bearer certo' }))).status ?? 200, route.path).toBe(200)
    }
    expect(emit).toHaveBeenCalledWith('chat:vip', 'chat:message', 'oi')
  })

  it('toda rota tem resumo, descrição e grupo para a documentação', async () => {
    const { routes, raw } = await start({ sse: true, http: true })
    expect(raw).toHaveLength(6)
    for (const { path, metadata } of [...routes, ...raw]) {
      expect(metadata, path).toEqual({
        summary: expect.any(String),
        description: expect.any(String),
        tags: ['Live'],
      })
    }
  })
})
