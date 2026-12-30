// O componente retomado depois de uma queda tem de fazer tudo que o montado faz.
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { LiveComponent } from '../../component/LiveComponent'
import { startServer } from './harness'

class Chat extends LiveComponent<{ n: number }, {}, { msg: string }> {
  static componentName = 'Chat'
  static defaultState = { n: 0 }
  static publicActions = ['say'] as const
  say(text: string) {
    this.broadcast('msg', text)
  }
}

let app: Awaited<ReturnType<typeof startServer>>
beforeEach(async () => {
  app = await startServer({ components: [Chat] })
})
afterEach(() => app.server.shutdown())

const mountIn = async (client: Awaited<ReturnType<typeof app.connect>>, room: string) => {
  await client.send({ type: 'COMPONENT_MOUNT', payload: { component: 'Chat', props: {}, room }, requestId: 'm' })
  return client.received.find((m) => m.requestId === 'm').result
}

describe('componente retomado depois de uma queda', () => {
  it('broadcast() continua chegando aos outros', async () => {
    const ana = await app.connect()
    const bia = await app.connect()
    const { componentId, signedState } = await mountIn(ana, 'sala')
    await mountIn(bia, 'sala')
    await ana.close()

    const back = await app.connect()
    await back.send({
      type: 'COMPONENT_REHYDRATE',
      componentId,
      payload: { component: 'Chat', signedState, room: 'sala' },
      requestId: 'r',
    })
    const { newComponentId } = back.received.find((m) => m.requestId === 'r').result
    await back.call(newComponentId, 'say', 'voltei')
    await Promise.resolve()
    expect(bia.ofType('BROADCAST').map((m) => m.payload.data)).toEqual(['voltei'])
  })
})
