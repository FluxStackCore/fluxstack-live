import { afterEach, expect, it } from 'vitest'
import { LiveComponent } from '../../component/LiveComponent'
import { startServer } from './harness'

class Notes extends LiveComponent<{ n: number }> {
  static componentName = 'Notes'
  static defaultState = { n: 0 }
  static publicActions = ['say'] as const
  say(text: string) {
    this.broadcast('note', text)
  }
}

let app: Awaited<ReturnType<typeof startServer>>
afterEach(() => app.server.shutdown())

it('broadcast(): uma vez por página, com a sala, mesmo com dois componentes nela', async () => {
  app = await startServer({ components: [Notes] })
  const [page, other] = [await app.connect(), await app.connect()]
  const mount = async (client: typeof page, room: string, requestId: string) => {
    await client.send({ type: 'COMPONENT_MOUNT', payload: { component: 'Notes', props: {}, room }, requestId })
    return client.received.find((m) => m.requestId === requestId).result.componentId
  }
  await mount(page, 'a', '1')
  await mount(page, 'a', '2')
  await mount(page, 'b', '3')
  await other.call(await mount(other, 'a', '4'), 'say', 'oi')
  await Promise.resolve()
  expect(page.ofType('BROADCAST').map(({ room, payload }) => [room, payload.data])).toEqual([['a', 'oi']])
})
