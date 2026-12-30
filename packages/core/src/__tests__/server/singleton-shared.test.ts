// Um singleton é de todas as conexões: nada que uma delas faça pode valer pelas outras.
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { LiveComponent } from '../../component/LiveComponent'
import { startServer } from './harness'

let log: string[] = []

class Lobby extends LiveComponent<{ online: number; title: string }> {
  static componentName = 'Lobby'
  static singleton = true
  static defaultState = { online: 0, title: 'oficial' }
  static publicActions = ['fail', 'enter', 'enterRoom', 'rename'] as const
  protected override onClientJoin(id: string, count: number) {
    log.push(`join:${count}`)
    this.state.online++
  }
  protected override onClientLeave(id: string, count: number) {
    log.push(`leave:${count}`)
    this.state.online--
  }
  protected override onDestroy() {
    log.push('destroy')
  }
  fail() {
    throw new Error('cartão recusado')
  }
  async enter() {
    await this.$room('geral').join()
  }
  async enterRoom(p: { id: string }) {
    await this.$room(p.id).join()
    return this.$rooms
  }
  rename(p: { title: string }) {
    this.state.title = p.title
  }
}

let app: Awaited<ReturnType<typeof startServer>>
beforeEach(async () => {
  log = []
  app = await startServer({ components: [Lobby] })
})
afterEach(() => app.server.shutdown())
const stateOf = (id: string) => app.server.registry.getComponent(id)?.getSerializableState()

describe('singleton compartilhado', () => {
  it('(a) dois usos na mesma conexão: desmontar um mantém o outro', async () => {
    const a = await app.connect()
    const id = await a.mount('Lobby')
    expect(await a.mount('Lobby')).toBe(id)
    expect(log).toEqual(['join:1'])

    await a.unmount(id)
    expect((await a.call(id, 'rename', { title: 'novo' })).success).toBe(true)
    expect(log).toEqual(['join:1'])

    await a.unmount(id)
    expect(log).toEqual(['join:1', 'leave:0', 'destroy'])
    expect(stateOf(id)).toBeUndefined()
  })

  it('(a) a conexão que cai com dois usos sai de uma vez', async () => {
    const a = await app.connect()
    const b = await app.connect()
    const id = await a.mount('Lobby')
    await b.mount('Lobby')
    await b.mount('Lobby')
    await b.close()
    expect(app.server.registry.getStats().singletons.Lobby?.connections).toBe(1)
    await a.unmount(id)
    expect(stateOf(id)).toBeUndefined()
  })

  it('(b) onClientLeave roda quando a conexão cai, uma vez só', async () => {
    const a = await app.connect()
    const b = await app.connect()
    const id = await a.mount('Lobby')
    await b.mount('Lobby')
    expect(stateOf(id)).toMatchObject({ online: 2 })
    await b.close()
    expect(log).toEqual(['join:1', 'join:2', 'leave:1'])
    expect(stateOf(id)).toMatchObject({ online: 1 })
    expect(a.ofType('STATE_DELTA').at(-1).payload.delta).toEqual({ online: 1 })
    await a.close()
    expect(log).toEqual(['join:1', 'join:2', 'leave:1', 'leave:0', 'destroy'])
  })

  it('(c) o erro de uma action só chega a quem a chamou', async () => {
    const a = await app.connect()
    const b = await app.connect()
    const id = await a.mount('Lobby')
    await b.mount('Lobby')
    expect((await b.call(id, 'fail')).success).toBe(false)
    expect(a.ofType('ERROR')).toEqual([])
    expect(b.ofType('ERROR')).toMatchObject([
      { componentId: id, payload: { action: 'fail', error: 'cartão recusado' } },
    ])
  })

  it('(d) uma conexão sair não tira o singleton das salas', async () => {
    const a = await app.connect()
    const b = await app.connect()
    const id = await a.mount('Lobby')
    await b.mount('Lobby')
    await a.call(id, 'enter')
    await b.close()
    expect(app.server.roomManager.isInRoom(id, 'geral')).toBe(true)
    await a.close()
    expect(app.server.roomManager.isInRoom(id, 'geral')).toBe(false)
  })

  it('(d) quando quem o criou sai, as salas seguem por outra conexão', async () => {
    const a = await app.connect()
    const b = await app.connect()
    const id = await a.mount('Lobby')
    await b.mount('Lobby')
    await a.call(id, 'enterRoom', { id: 's1' })
    await a.close()

    app.server.roomManager.emitToRoom('s1', 'aviso', 1)
    await Promise.resolve()
    expect(b.ofType('ROOM_EVENT')).toMatchObject([{ roomId: 's1', event: 'aviso' }])
    expect((await b.call(id, 'enterRoom', { id: 's2' })).result).toEqual(['s1', 's2'])
  })

  it('(e) as props do primeiro a montar não definem o estado de todos', async () => {
    const a = await app.connect()
    const id = await a.mount('Lobby', { title: 'invadido', online: 999 })
    expect(stateOf(id)).toEqual({ title: 'oficial', online: 1 })
  })

  it('(e) o estado assinado pelo servidor ainda semeia a instância depois de um restart', async () => {
    const a = await app.connect()
    const id = await a.mount('Lobby')
    await a.call(id, 'rename', { title: 'salvo' })
    const { signedState } = a.ofType('STATE_UPDATE')[0].payload
    const signed = app.server.stateSignature.signState(
      id,
      { online: 0, title: 'salvo', __componentName: 'Lobby' },
      signedState.version + 1,
      { compress: true },
    )
    await a.close()

    const b = await app.connect()
    await b.send({
      type: 'COMPONENT_REHYDRATE',
      componentId: id,
      payload: { component: 'Lobby', signedState: signed },
      requestId: 'r',
    })
    const { result } = b.received.find((m) => m.requestId === 'r')
    expect(stateOf(result.newComponentId)).toMatchObject({ title: 'salvo' })
    // Com outro uso já registrado na página, o STATE_UPDATE não chega a quem re-hidratou.
    expect(result.initialState).toMatchObject({ title: 'salvo' })
  })
})
