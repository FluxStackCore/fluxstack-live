import { describe, it, expect, afterEach, vi } from 'vitest'
import { LiveComponent } from '../../component/LiveComponent'
import { setLogOutput } from '../../debug/log'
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

class Draft extends LiveComponent<State> {
  static componentName = 'Draft'
  static defaultState = { name: '', role: 'user' }
  static publicActions = ['setValue', 'read'] as const
  read() {
    return { ...this.state }
  }
}

class Note extends LiveComponent<{ text: string; owner: string }> {
  static componentName = 'Note'
  static defaultState = { text: '', owner: 'sistema' }
  static publicActions = ['read'] as const
  static updatableFields = ['text'] as const
  static actionRateLimit = { maxCalls: 3, windowMs: 60_000, perAction: true }
  protected onAction(action: string, payload: unknown) {
    if (action === 'setValue' && (payload as { value: unknown }).value === 'proibido') return false
  }
  read() {
    return { ...this.state }
  }
}

class OwnSetValue extends LiveComponent<{ text: string }> {
  static componentName = 'OwnSetValue'
  static defaultState = { text: '' }
  static updatableFields = ['text'] as const
  static publicActions = [] as const
  override setValue<K extends 'text'>(payload: { key: K; value: { text: string }[K] }) {
    return super.setValue(payload)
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

  it('sem updatableFields o navegador não grava campo nenhum, e a recusa traz a linha a escrever', async () => {
    app = await startServer({ components: [Draft, Profile] })
    const client = await app.connect()
    const id = await client.mount('Draft')

    const byAction = await client.call(id, 'setValue', { key: 'name', value: 'Ana' })
    expect(byAction).toMatchObject({ success: false, code: 'PROPERTY_REJECTED' })
    expect(byAction.error).toContain("the browser cannot write 'name' of 'Draft'")
    expect(byAction.error).toContain("static updatableFields = ['name'] as const")

    await client.send({
      type: 'PROPERTY_UPDATE',
      componentId: id,
      property: 'name',
      payload: { value: 'Ana' },
      requestId: 'p',
    })
    expect(client.received.find((m) => m.requestId === 'p')).toMatchObject({ code: 'PROPERTY_REJECTED' })
    expect((await client.call(id, 'read')).result).toEqual({ name: '', role: 'user' })

    const other = await client.mount('Profile')
    const refused = await client.call(other, 'setValue', { key: 'role', value: 'admin' })
    expect(refused.error).toContain("static updatableFields = ['name', 'role'] as const")
  })

  it('updatableFields basta: `setValue` não precisa estar em publicActions', async () => {
    app = await startServer({ components: [Note] })
    const client = await app.connect()
    const id = await client.mount('Note')
    expect(await client.call(id, 'setValue', { key: 'text', value: 'oi' })).toMatchObject({ success: true })
    // Os outros campos continuam fechados, e a recusa diz a linha a escrever, e não para abrir a action.
    for (const key of ['owner', '__proto__', 'constructor', '$secret', '', 7, ['owner'], undefined]) {
      expect(await client.call(id, 'setValue', { key, value: 'eu' })).toMatchObject({
        success: false,
        code: 'PROPERTY_REJECTED',
      })
    }
    expect(await client.call(id, 'setValue', null)).toMatchObject({ code: 'PROPERTY_REJECTED' })
    expect((await client.call(id, 'read')).result).toEqual({ text: 'oi', owner: 'sistema' })
  })

  it('a escrita passa pelas mesmas regras das actions: onAction e limite', async () => {
    app = await startServer({ components: [Note] })
    const client = await app.connect()
    const id = await client.mount('Note')
    expect(await client.call(id, 'setValue', { key: 'text', value: 'proibido' })).toMatchObject({
      code: 'ACTION_CANCELLED',
    })
    await client.call(id, 'setValue', { key: 'text', value: 'a' })
    await client.call(id, 'setValue', { key: 'text', value: 'b' })
    expect(await client.call(id, 'setValue', { key: 'text', value: 'c' })).toMatchObject({ code: 'RATE_LIMITED' })
  })

  it('um `setValue` próprio é uma action comum: só com publicActions', async () => {
    app = await startServer({ components: [OwnSetValue] })
    const client = await app.connect()
    const id = await client.mount('OwnSetValue')
    expect(await client.call(id, 'setValue', { key: 'text', value: 'oi' })).toMatchObject({
      code: 'ACTION_NOT_CALLABLE',
    })
  })

  it('uma action do servidor continua gravando qualquer campo', async () => {
    app = await startServer({ components: [Profile] })
    const client = await app.connect()
    const id = await client.mount('Profile')
    await client.call(id, 'promote')
    expect((await client.call(id, 'read')).result.role).toBe('admin')
  })
})

describe('gravação recusada em produção', () => {
  afterEach(() => {
    vi.unstubAllEnvs()
    setLogOutput()
  })

  it('vai para o log uma vez por componente e campo, só com campo que existe', async () => {
    vi.stubEnv('NODE_ENV', 'production')
    const warnings: string[] = []
    setLogOutput({ info: () => {}, warn: (message) => warnings.push(message), error: () => {} })
    app = await startServer({ components: [Draft] })
    const client = await app.connect()
    const id = await client.mount('Draft')
    const refused = () => warnings.filter((line) => line.includes('refused'))

    await client.call(id, 'setValue', { key: 'name', value: 'Ana' })
    await client.call(id, 'setValue', { key: 'name', value: 'Bia' })
    expect(refused()).toHaveLength(1)
    expect(refused()[0]).toContain("'name' of 'Draft'")
    expect(refused()[0]).toContain("static updatableFields = ['name'] as const")

    await client.call(id, 'setValue', { key: 'role', value: 'admin' })
    expect(refused()).toHaveLength(2)

    // O nome vem do navegador: o que não é campo do estado não ocupa o log
    for (let i = 0; i < 50; i++) await client.call(id, 'setValue', { key: `inventado${i}`, value: 1 })
    await client.call(id, 'setValue', { key: '$secreto', value: 1 })
    expect(refused()).toHaveLength(2)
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
