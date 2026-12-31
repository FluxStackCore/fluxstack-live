import { afterEach, expect, it } from 'vitest'
import { LiveComponent } from '../../component/LiveComponent'
import { startServer } from './harness'

class Board extends LiveComponent<{ n: number }> {
  static componentName = 'Board'
  static defaultState = { n: 0 }
  static publicActions = ['enter', 'score'] as const
  async enter() {
    await this.$room('board').join()
  }
  score(points: number) {
    this.$room('board').setState({ points })
  }
}

let app: Awaited<ReturnType<typeof startServer>>
afterEach(() => app.server.shutdown())

const updates = (frames: unknown[]) =>
  frames.filter((frame) => JSON.stringify(frame).includes('"points":7') && JSON.stringify(frame).includes('board'))

it('setState on a room, called by an action, reaches everyone once, the caller included', async () => {
  app = await startServer({ components: [Board] })
  const [ana, bob] = [await app.connect(), await app.connect()]
  const [a, b] = [await ana.mount('Board'), await bob.mount('Board')]
  await ana.call(a, 'enter')
  await bob.call(b, 'enter')
  await ana.call(a, 'score', 7)
  await new Promise((resolve) => setTimeout(resolve, 50))
  expect(updates(bob.received)).toHaveLength(1)
  expect(updates(ana.received)).toHaveLength(1)
})
