import Fastify from 'fastify'
import { expect, it } from 'vitest'
import { fastifyLive } from '../index'

it('fastifyLive aceita sse e http, e serve o cliente do navegador', async () => {
  const app = Fastify()
  await fastifyLive(app, { sse: true, http: true })
  const base = await app.listen({ port: 0, host: '127.0.0.1' })
  try {
    for (const path of ['/api/live/sse', '/api/live/http', '/live-client.js']) {
      const response = await fetch(base + path)
      await response.body?.cancel()
      expect([path, response.status]).toEqual([path, 200])
    }
  } finally {
    app.server.closeAllConnections()
    await app.close()
  }
})
