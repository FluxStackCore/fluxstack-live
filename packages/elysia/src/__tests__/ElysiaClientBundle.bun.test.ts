import { expect, test } from 'bun:test'
import { Elysia } from 'elysia'
import { ElysiaTransport } from '../index'

test('serve o cliente do navegador no Bun', async () => {
  const app = new Elysia()
  new ElysiaTransport(app).registerClientBundle()
  const response = await app.handle(new Request('http://localhost/live-client.js'))
  expect(response.status).toBe(200)
  expect(await response.text()).toContain('FluxstackLive')
})
