// Um POST com várias mensagens: cada uma chega ao servidor como se viesse sozinha.
import { expect, it, vi } from 'vitest'
import { SseConnectionHub } from '../../transport/sse'
import { HttpPollingHub } from '../../transport/http-polling'

const open = async (kind: 'sse' | 'http', options = {}) => {
  const received: unknown[] = []
  const config = {
    onOpen: vi.fn(),
    onClose: vi.fn(),
    onError: vi.fn(),
    onMessage: (_: unknown, message: unknown) => {
      received.push(message)
      if (message === 'quebra') throw new Error('x')
    },
  }
  const hub = kind === 'sse' ? new SseConnectionHub(config, options) : new HttpPollingHub(config, options)
  const request = new Request('http://x/')
  let session: { token: string; batch: number }
  if (hub instanceof SseConnectionHub) {
    const first = await hub.handleStream(request).body!.getReader().read()
    session = JSON.parse(/data: (.*)/.exec(new TextDecoder().decode(first.value))![1]!)
  } else session = (await hub.handleConnect(request).json()) as typeof session
  const send = async (body: string) =>
    (
      await hub.handleSend(
        new Request('http://x/send', { method: 'POST', body, headers: { 'x-live-session': session.token } }),
      )
    ).status
  return { session, send, received, config, hub }
}

it.each(['sse', 'http'] as const)('%s: entrega em ordem, e uma com erro não para as outras', async (kind) => {
  const { session, send, received, config, hub } = await open(kind)
  expect(session.batch).toBeGreaterThan(0)
  expect(await send(JSON.stringify(['{"a":1}', 'quebra', '{"a":2}']))).toBe(204)
  expect(received).toEqual(['{"a":1}', 'quebra', '{"a":2}'])
  expect(config.onError).toHaveBeenCalledOnce()
  expect(await send('{"a":3}')).toBe(204)
  expect(received.at(-1)).toBe('{"a":3}')
  hub.closeAll()
})

it.each(['[1]', '[{"a":1}]', '["a"', JSON.stringify(Array(1001).fill('{}'))])(
  'grupo inválido é recusado inteiro: %#',
  async (body) => {
    const { send, received, hub } = await open('sse')
    expect(await send(body)).toBe(400)
    expect(received).toEqual([])
    hub.closeAll()
  },
)

it('o grupo anunciado cabe no limite de quem configurou um menor', async () => {
  const { session, hub } = await open('http', { maxMessageSize: 5000 })
  expect(session.batch).toBe(5000)
  hub.closeAll()
})
