// Frames que o Elysia converte em primitivo (1, true, null) derrubavam o processo.
// Run with: cd packages/elysia && bun test
import { describe, it, expect } from 'bun:test'
import { Elysia } from 'elysia'
import { LiveServer } from '@fluxstack/live'
import { ElysiaTransport } from '../index'

describe('ElysiaTransport — frames hostis', () => {
  it('responde INVALID_MESSAGE e continua atendendo', async () => {
    const app = new Elysia()
    const server = new LiveServer({ transport: new ElysiaTransport(app) })
    await server.start()
    app.listen(0)
    const ws = new WebSocket(`ws://localhost:${app.server!.port}/api/live/ws`)
    const errors: string[] = []
    ws.onmessage = (e) => {
      const m = JSON.parse(String(e.data))
      if (m.type === 'ERROR') errors.push(m.code)
    }
    await new Promise((r) => {
      ws.onopen = r
    })
    for (const frame of ['1', 'null', 'true', '[]', '"x"', '']) ws.send(frame)
    const start = Date.now()
    while (errors.length < 6 && Date.now() - start < 2000) await new Promise((r) => setTimeout(r, 10))
    expect(errors).toEqual(Array(6).fill('INVALID_MESSAGE'))
    ws.close()
    await server.shutdown()
    app.stop()
  })
})
