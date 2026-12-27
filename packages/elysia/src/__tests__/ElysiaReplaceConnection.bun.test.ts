// Quem volta de uma queda encerra a própria conexão velha num servidor real.
// Run with: cd packages/elysia && bun test
import { expect, it } from 'bun:test'
import { Elysia } from 'elysia'
import { LiveServer } from '@fluxstack/live'
import { ElysiaTransport } from '../index'

async function boot() {
  const app = new Elysia()
  const server = new LiveServer({ transport: new ElysiaTransport(app as never), sse: true })
  await server.start()
  app.listen(0)
  const stop = async () => {
    await server.shutdown()
    await app.stop(true)
  }
  return { host: `127.0.0.1:${app.server!.port}`, stop }
}

function openWs(host: string) {
  const ws = new WebSocket(`ws://${host}/api/live/ws`)
  const token = new Promise<string>((done) => {
    ws.onmessage = (e) => {
      const msg = JSON.parse(String(e.data))
      if (msg.type === 'CONNECTION_ESTABLISHED') done(msg.resumeToken)
    }
  })
  const closed = new Promise<number>((done) => {
    ws.onclose = (e) => done(e.code)
  })
  return { ws, token, closed }
}

it('WebSocket: a velha fecha com 4000 e a nova segue aberta', async () => {
  const { host, stop } = await boot()
  const old = openWs(host)
  const token = await old.token
  const fresh = openWs(host)
  await fresh.token
  fresh.ws.send(JSON.stringify({ type: 'CONNECTION_REPLACE', token }))
  expect(await old.closed).toBe(4000)
  expect(fresh.ws.readyState).toBe(WebSocket.OPEN)
  fresh.ws.close()
  await stop()
})

it('SSE: o stream velho termina', async () => {
  const { host, stop } = await boot()
  const stream = await fetch(`http://${host}/api/live/sse`)
  const reader = stream.body!.getReader()
  let text = ''
  while (!text.includes('resumeToken')) text += new TextDecoder().decode((await reader.read()).value)
  const token = /"resumeToken":"([0-9a-f]+)"/.exec(text)![1]
  const fresh = openWs(host)
  await fresh.token
  fresh.ws.send(JSON.stringify({ type: 'CONNECTION_REPLACE', token }))
  let ended = false
  while (!ended) ended = (await reader.read()).done
  expect(ended).toBe(true)
  fresh.ws.close()
  await stop()
})
