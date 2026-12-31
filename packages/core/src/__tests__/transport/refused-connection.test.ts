import { afterEach, describe, expect, it, vi } from 'vitest'
import { LiveServer } from '../../server/LiveServer'
import type { RawHttpRoute } from '../../transport/types'

let server: LiveServer
afterEach(async () => {
  vi.restoreAllMocks()
  await server.shutdown()
})

describe.each(['/api/live/sse', '/api/live/http'])('%s', (path) => {
  async function open(origin?: string) {
    const get = routes.find((r) => r.method === 'GET' && r.path === path)!
    return get.handler(new Request(`http://app${path}`, { headers: origin ? { origin } : {} }))
  }
  const routes: RawHttpRoute[] = []

  it('servidor lotado responde 503, e origem recusada 403: só a segunda é definitiva para o cliente', async () => {
    routes.length = 0
    server = new LiveServer({
      transport: {
        registerWebSocket() {},
        registerHttpRoutes() {},
        registerRawRoutes: (added) => void routes.push(...added),
      },
      sse: true,
      http: true,
      allowedOrigins: ['http://app'],
      connection: { maxConnections: 1 },
    })
    await server.start()
    expect((await open('http://outro')).status).toBe(403)
    expect((await open('http://app')).status).toBe(200)
    expect((await open('http://app')).status).toBe(503)
  })
})
