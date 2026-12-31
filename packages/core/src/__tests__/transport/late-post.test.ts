import { expect, it, vi } from 'vitest'
import { SseConnectionHub } from '../../transport/sse'

it('POST cujo corpo termina depois da queda → 404, e a mensagem não é processada', async () => {
  const onMessage = vi.fn()
  const hub = new SseConnectionHub({ onOpen() {}, onMessage, onClose() {} })
  const stream = hub.handleStream(new Request('http://app/api/live/sse')).body!.getReader()
  const first = new TextDecoder().decode((await stream.read()).value)
  const { token } = JSON.parse(first.match(/data: (.*)/)![1]!)

  let finish!: () => void
  const body = new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode('{"type":'))
      finish = () => {
        controller.enqueue(new TextEncoder().encode('"PING"}'))
        controller.close()
      }
    },
  })
  const init = { method: 'POST', headers: { 'x-live-session': token }, body, duplex: 'half' as const }
  const sending = hub.handleSend(new Request('http://app/api/live/sse/send', init))
  await stream.cancel()
  finish()
  expect((await sending).status).toBe(404)
  expect(onMessage).not.toHaveBeenCalled()
})
