import { describe, it, expect, afterEach } from 'vitest'
import { LiveComponent } from '../../component/LiveComponent'
import { startServer } from './harness'

type State = { name: string; role: string }

class Profile extends LiveComponent<State> {
  static componentName = 'Profile'
  static defaultState = { name: '', role: 'user' }
  static publicActions = ['setValue', 'promote', 'read'] as const
  static updatableFields = ['name'] as const
  promote() {
    this.setValue({ key: 'role', value: 'admin' })
  }
  read() {
    return { ...this.state }
  }
}

class Scoreboard extends LiveComponent<{ score: number }> {
  static componentName = 'Scoreboard'
  static singleton = true
  static defaultState = { score: 0 }
  static publicActions = ['add'] as const
  add() {
    this.sendBinaryDelta({ score: this.state.score + 1 }, () => new Uint8Array([1]))
  }
}

let app: Awaited<ReturnType<typeof startServer>>
afterEach(() => app.server.shutdown())

describe('setValue chamado pelo cliente', () => {
  it('respeita updatableFields', async () => {
    app = await startServer({ components: [Profile] })
    const client = await app.connect()
    const id = await client.mount('Profile')

    expect(await client.call(id, 'setValue', { key: 'role', value: 'admin' })).toMatchObject({
      success: false,
      code: 'PROPERTY_REJECTED',
    })
    expect(await client.call(id, 'setValue', { key: 'name', value: 'Ana' })).toMatchObject({ success: true })
    expect((await client.call(id, 'read')).result).toEqual({ name: 'Ana', role: 'user' })
  })

  it('uma action do servidor continua gravando qualquer campo', async () => {
    app = await startServer({ components: [Profile] })
    const client = await app.connect()
    const id = await client.mount('Profile')
    await client.call(id, 'promote')
    expect((await client.call(id, 'read')).result.role).toBe('admin')
  })
})

describe('sendBinaryDelta num singleton', () => {
  it('chega a todas as conexões', async () => {
    app = await startServer({ components: [Scoreboard] })
    const first = await app.connect()
    const second = await app.connect()
    const id = await first.mount('Scoreboard')
    await second.mount('Scoreboard')
    await second.call(id, 'add')
    await new Promise((r) => setTimeout(r, 20))
    for (const client of [first, second]) {
      expect(client.ofType('STATE_DELTA').map((m) => m.payload.delta)).toEqual([{ score: 1 }])
    }
  })
})
