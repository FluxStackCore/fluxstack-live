// A documentação das rotas chega ao `detail` do Elysia, de onde o Swagger a lê.
import { expect, it } from 'bun:test'
import { Elysia } from 'elysia'
import { LiveServer } from '@fluxstack/live'
import { ElysiaTransport } from '../index'

it('rotas do Live levam resumo e descrição ao Swagger', async () => {
  const app = new Elysia()
  const server = new LiveServer({ transport: new ElysiaTransport(app), sse: true, http: true })
  await server.start()
  const routes = app.routes.filter((r) => ['GET', 'POST'].includes(r.method))
  expect(routes).toHaveLength(10)
  for (const { path, hooks } of routes) {
    expect(hooks.detail?.summary, path).toBeString()
    expect(hooks.detail?.description, path).toBeString()
  }
  await server.shutdown()
})
