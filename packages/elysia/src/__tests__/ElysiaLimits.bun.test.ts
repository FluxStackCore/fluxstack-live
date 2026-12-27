// allowedOrigins e maxPayloadLength contra um servidor Elysia real.
// Run with: cd packages/elysia && bun test
import { describe, it, expect, afterEach } from 'bun:test'
import { Elysia } from 'elysia'
import { LiveServer, type LiveServerOptions } from '@fluxstack/live'
import { ElysiaTransport, type ElysiaTransportOptions } from '../index'

const MB = 1024 * 1024
let stop = async () => {}
afterEach(() => stop())

async function start(
  app: InstanceType<typeof Elysia>,
  options: Partial<LiveServerOptions> = {},
  transport: ElysiaTransportOptions = {},
) {
  const server = new LiveServer({ transport: new ElysiaTransport(app as never, transport), ...options })
  await server.start()
  app.listen(0)
  stop = async () => {
    await server.shutdown()
    await app.stop(true)
  }
  return `ws://127.0.0.1:${app.server!.port}`
}

/** Conecta e devolve a primeira coisa que acontecer: mensagem do servidor ou código de fechamento. */
function connect(url: string, origin?: string) {
  const ws = new WebSocket(url, { headers: origin ? { origin } : {} } as never)
  const events: (string | number)[] = []
  ws.onmessage = (e) => events.push(JSON.parse(String(e.data)).type)
  ws.onclose = (e) => events.push(e.code)
  const next = async () => {
    const start = Date.now()
    while (events.length === 0 && Date.now() - start < 3000) await Bun.sleep(5)
    return events.shift()
  }
  return { ws, next }
}

describe.each([[true], [false]])('allowedOrigins (aot: %p)', (aot) => {
  it('aceita a origem da lista e recusa as outras', async () => {
    const url = `${await start(new Elysia({ aot }), { allowedOrigins: ['https://app.com'] })}/api/live/ws`
    const allowed = connect(url, 'https://app.com')
    expect(await allowed.next()).toBe('CONNECTION_ESTABLISHED')
    expect(await connect(url, 'https://mal.com').next()).toBe(4003)
    expect(await connect(url).next()).toBe(4003)
    allowed.ws.close()
  })
})

describe('maxPayloadLength', () => {
  /** Conexão cortada por tamanho: 1006 no Bun 1.4.0, 1009 (mensagem grande demais) nos mais novos. */
  const CUT = [1006, 1009]

  async function sendOf(url: string, bytes: number) {
    const client = connect(`${url}/api/live/ws`)
    expect(await client.next()).toBe('CONNECTION_ESTABLISHED')
    client.ws.send(JSON.stringify({ type: 'PING', pad: 'x'.repeat(bytes) }))
    const outcome = await client.next()
    client.ws.close()
    return outcome
  }

  it('por padrão o Bun corta acima de 4MB, antes de chegar ao LiveServer', async () => {
    const url = await start(new Elysia())
    expect(CUT).toContain((await sendOf(url, 5 * MB)) as number)
    expect(await sendOf(url, 3 * MB)).toBe('PONG')
  })

  it('a opção do adapter vale', async () => {
    const url = await start(new Elysia(), { maxMessageSize: 8 * MB }, { maxPayloadLength: 8 * MB })
    expect(await sendOf(url, 5 * MB)).toBe('PONG')
  })

  it('sem a opção, respeita o limite que o app já definiu', async () => {
    const url = await start(new Elysia({ websocket: { maxPayloadLength: 1000 } }))
    expect(CUT).toContain((await sendOf(url, 2000)) as number)
    expect(await sendOf(url, 500)).toBe('PONG')
  })
})
