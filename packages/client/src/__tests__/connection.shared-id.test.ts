// Singleton usado duas vezes na mesma página: os dois usos têm o mesmo componentId.
import { describe, it, expect } from 'vitest'
import { LiveConnection } from '../connection'
import { clientMessages } from '../protocol'
import type { ClientTransport, ClientTransportHandlers } from '../transports'

describe('dois registros para o mesmo componentId', () => {
  it('os dois recebem, e sair um não cala o outro', async () => {
    let handlers!: ClientTransportHandlers
    const transport: ClientTransport = {
      kind: 'fake',
      isOpen: true,
      isConnecting: false,
      open(h) {
        handlers = h
      },
      send() {},
      close() {},
    }
    const conn = new LiveConnection({ transport: () => transport })
    const got: string[] = []
    const offA = conn.registerComponent('s', () => got.push('a'))
    conn.registerComponent('s', () => got.push('b'))
    const offBinA = conn.registerBinaryHandler('s', () => got.push('bin-a'))
    conn.registerBinaryHandler('s', () => got.push('bin-b'))
    const text = () => handlers.onMessage(JSON.stringify({ type: 'STATE_DELTA', componentId: 's', payload: {} }))
    const binary = () => handlers.onMessage(new Uint8Array([1, 1, 's'.charCodeAt(0), 9]).buffer)

    text()
    binary()
    expect(got).toEqual(['a', 'b', 'bin-a', 'bin-b'])

    got.length = 0
    offA()
    offA()
    offBinA()
    text()
    binary()
    expect(got).toEqual(['b', 'bin-b'])
    conn.destroy()
  })

  it('cada uso recebe, ao registrar, o que chegou desde a resposta do mount dele', async () => {
    let handlers!: ClientTransportHandlers
    const transport: ClientTransport = {
      kind: 'fake',
      isOpen: true,
      isConnecting: false,
      open(h) {
        handlers = h
      },
      send(data) {
        const { requestId } = JSON.parse(String(data))
        server({ type: 'COMPONENT_MOUNTED', requestId, success: true, result: { componentId: 's' } })
      },
      close() {},
    }
    const server = (msg: object) => handlers.onMessage(JSON.stringify(msg))
    const delta = (n: number) => server({ type: 'STATE_DELTA', componentId: 's', payload: { n } })
    const conn = new LiveConnection({ transport: () => transport })
    const mount = () => conn.sendMessageAndWait(clientMessages.mount('m', { component: 'S', props: {} }))
    const got: Record<string, number[]> = { a: [], b: [], c: [] }
    const register = (use: string) => conn.registerComponent('s', (m) => got[use]!.push((m.payload as { n: number }).n))

    await mount()
    delta(1)
    await mount()
    delta(2)
    register('a')
    delta(3)
    register('b')
    delta(4)
    // Sem mount próprio, começa do que vier agora.
    register('c')
    delta(5)
    expect(got).toEqual({ a: [1, 2, 3, 4, 5], b: [2, 3, 4, 5], c: [5] })
    conn.destroy()
  })
})
