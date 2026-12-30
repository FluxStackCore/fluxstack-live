// O componente retomado depois de uma queda tem de fazer tudo que o montado faz.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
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

type Notice = { text?: string | undefined; draft?: string | undefined; n: number }
class Banner extends LiveComponent<Notice> {
  static componentName = 'Banner'
  static defaultState: Notice = { text: 'bem-vindo', draft: undefined, n: 0 }
  static publicActions = ['clear', 'types'] as const
  clear() {
    this.state.text = undefined
    this.state.draft = undefined
    this.state.n++
  }
  types() {
    return [typeof this.state.text, typeof this.state.draft]
  }
}

let app: Awaited<ReturnType<typeof startServer>>
beforeEach(async () => {
  app = await startServer({ components: [Chat, Banner], stateSignature: { renewInterval: 1 } })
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

  it('campo limpo com undefined não volta ao valor padrão', async () => {
    const ana = await app.connect()
    const id = await ana.mount('Banner')
    await ana.call(id, 'clear')
    await vi.waitFor(() => expect(ana.ofType('STATE_SIGNATURE')).not.toEqual([]))
    const { signedState } = ana.ofType('STATE_SIGNATURE').at(-1).payload
    await ana.close()

    const back = await app.connect()
    const payload = { component: 'Banner', signedState }
    await back.send({ type: 'COMPONENT_REHYDRATE', componentId: id, payload, requestId: 'r' })
    expect(back.ofType('STATE_REHYDRATED')[0].payload.state).toEqual({ text: null, n: 1 })
    // O que já nasce `undefined` continua assim.
    const { newComponentId } = back.received.find((m) => m.requestId === 'r').result
    expect((await back.call(newComponentId, 'types')).result).toEqual(['object', 'undefined'])
  })
})
