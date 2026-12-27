// Singleton usado duas vezes na mesma página: os dois usos têm o mesmo componentId.
import { describe, it, expect } from 'vitest'
import { LiveConnection } from '../connection'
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
})
