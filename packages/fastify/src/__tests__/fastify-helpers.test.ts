import Fastify from 'fastify'
import { LiveComponent } from '@fluxstack/live'
import { expect, it } from 'vitest'
import { fastifyLive } from '../index'

class Ponto extends LiveComponent<{ x: number }> {
  static override componentName = 'Ponto'
  static override defaultState = { x: 0 }
}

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

it('fastifyLive repassa as opções do LiveServer: origem de fora é recusada', async () => {
  const app = Fastify()
  const { liveServer } = await fastifyLive(app, {
    sse: true,
    allowedOrigins: ['https://meusite.com'],
    components: [Ponto],
  })
  const base = await app.listen({ port: 0, host: '127.0.0.1' })
  const status = async (origin: string) => {
    const response = await fetch(`${base}/api/live/sse`, { headers: { origin } })
    await response.body?.cancel()
    return response.status
  }
  try {
    expect([await status('https://mau.example'), await status('https://meusite.com')]).toEqual([403, 200])
    expect(liveServer.registry.getRegisteredComponentNames()).toContain('Ponto')
  } finally {
    app.server.closeAllConnections()
    await app.close()
  }
})
