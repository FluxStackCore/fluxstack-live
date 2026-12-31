import { afterEach, expect, it, vi } from 'vitest'
import { LiveComponent } from '../../component/LiveComponent'
import { startServer } from './harness'

class Hub extends LiveComponent<{ n: number }> {
  static componentName = 'Hub'
  static singleton = true
  static defaultState = { n: 0 }
  static publicActions = ['notify', 'listen'] as const
  async listen() {
    await this.$room('fixa').join()
    this.$room('fixa').on('oi', () => this.state.n++)
  }
  notify(count: number) {
    for (let i = 0; i < count; i++) this.$room(`user:${i}`).emit('aviso', i)
  }
}

let app: Awaited<ReturnType<typeof startServer>>
afterEach(async () => {
  vi.restoreAllMocks()
  await app.server.shutdown()
})

it('falar com uma sala por usuário não enche a memória do singleton, nem o tira das salas dele', async () => {
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  app = await startServer({ components: [Hub] })
  const client = await app.connect()
  const id = await client.mount('Hub')
  await client.call(id, 'listen')
  await client.call(id, 'notify', 3000)
  const hub = app.server.registry.getComponent(id) as unknown as {
    state: { n: number }
    _roomProxyManager: { roomHandles: Map<string, unknown>; warnedRooms: Set<string> }
  }
  expect(hub._roomProxyManager.roomHandles.size).toBeLessThanOrEqual(500)
  expect(hub._roomProxyManager.warnedRooms.size).toBeLessThanOrEqual(500)
  app.server.roomManager.emitToRoom('fixa', 'oi', 1)
  expect(hub.state.n).toBe(1)
})
