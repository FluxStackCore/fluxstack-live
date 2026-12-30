// onRoomJoin / onRoomLeave: uma vez por entrada e por saída, de onde quer que ela venha.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { LiveComponent } from '../../component/LiveComponent'
import { LiveRoom } from '../../rooms/LiveRoom'
import { startServer } from './harness'

let log: string[] = []
class Vip extends LiveRoom {
  static roomName = 'vip'
  override onJoin(ctx: { payload?: unknown }) {
    return ctx.payload === 'senha' ? undefined : false
  }
}
class Panel extends LiveComponent<{ room: string }> {
  static componentName = 'Panel'
  static defaultState = { room: '' }
  static publicActions = ['enter', 'leave', 'enterVip', 'bounce'] as const
  protected override onMount() {
    log.push('mount')
  }
  protected override onRoomJoin(roomId: string) {
    log.push(`join ${roomId}`)
    this.state.room = roomId
  }
  protected override onRoomLeave(roomId: string) {
    log.push(`leave ${roomId}`)
  }
  protected override onDisconnect() {
    log.push('disconnect')
  }
  protected override onDestroy() {
    log.push('destroy')
  }
  async enter(id: string) {
    await this.$room(id).join()
    log.push('depois do join')
  }
  async leave(id: string) {
    await this.$room(id).leave()
  }
  async enterVip(password: string) {
    await this.$room(Vip, '1').join(password)
  }
  async bounce(id: string) {
    await Promise.all([this.$room(id).join(), this.$room(id).leave(), this.$room(id).join()])
  }
}
class Broken extends Panel {
  static override componentName = 'Broken'
  protected override onRoomJoin(): void {
    throw new Error('quebrou')
  }
  protected override async onRoomLeave() {
    throw new Error('quebrou depois')
  }
}

let app: Awaited<ReturnType<typeof startServer>>
beforeEach(async () => {
  log = []
  app = await startServer({ components: [Panel, Broken], rooms: [Vip] })
})
afterEach(() => app.server.shutdown())
const tick = () => new Promise((r) => setTimeout(r, 0))

describe('hooks de sala', () => {
  it('entrar e sair pelo servidor; repetir não chama de novo', async () => {
    const c = await app.connect()
    const id = await c.mount('Panel')
    await c.call(id, 'enter', 's')
    await c.call(id, 'enter', 's')
    await c.call(id, 'leave', 's')
    await c.call(id, 'leave', 's')
    expect(log).toEqual(['mount', 'join s', 'depois do join', 'depois do join', 'leave s'])
  })

  it('entrar e sair pelo navegador', async () => {
    const c = await app.connect()
    const id = await c.mount('Panel')
    for (const type of ['ROOM_JOIN', 'ROOM_JOIN', 'ROOM_LEAVE', 'ROOM_LEAVE']) {
      await c.send({ type, componentId: id, roomId: 's', payload: {} })
    }
    expect(log).toEqual(['mount', 'join s', 'leave s'])
  })

  it('a sala do mount vem depois do onMount, e a mudança de estado chega ao navegador', async () => {
    const c = await app.connect()
    await c.send({ type: 'COMPONENT_MOUNT', payload: { component: 'Panel', props: {}, room: 's' } })
    await tick()
    expect(log).toEqual(['mount', 'join s'])
    expect(c.ofType('STATE_DELTA').map((m) => m.payload.delta)).toEqual([{ room: 's' }])
  })

  it('entrada recusada não chama', async () => {
    const c = await app.connect()
    const id = await c.mount('Panel')
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    await c.call(id, 'enterVip', 'errada')
    expect(log).toEqual(['mount'])
    await c.call(id, 'enterVip', 'senha')
    expect(log).toEqual(['mount', 'join vip:1'])
  })

  it('unmount e queda: sai de cada sala uma vez, antes do onDestroy', async () => {
    const [a, b] = [await app.connect(), await app.connect()]
    const [idA, idB] = [await a.mount('Panel'), await b.mount('Panel')]
    await a.call(idA, 'enter', 's1')
    await a.call(idA, 'enter', 's2')
    await b.call(idB, 'enter', 's1')

    log = []
    await a.unmount(idA)
    await tick()
    expect(log).toEqual(['leave s1', 'leave s2', 'destroy'])

    log = []
    await b.close()
    await tick()
    expect(log).toEqual(['disconnect', 'leave s1', 'destroy'])
  })

  it('entrar, sair e entrar sem esperar termina dentro, com entradas e saídas alternadas', async () => {
    const c = await app.connect()
    const id = await c.mount('Panel')
    await c.call(id, 'bounce', 's')
    const calls = log.slice(1)
    expect(calls.at(-1)).toBe('join s')
    calls.forEach((call, i) => expect(call).toBe(i % 2 ? 'leave s' : 'join s'))
  })

  it('erro no hook não impede a entrada, a saída nem a limpeza', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    const c = await app.connect()
    const id = await c.mount('Broken')
    expect(await c.call(id, 'enter', 's')).toMatchObject({ success: true })
    expect(app.server.roomManager.isInRoom(id, 's')).toBe(true)
    await c.unmount(id)
    await tick()
    expect(app.server.roomManager.getMemberCount('s')).toBe(0)
    expect(log).toContain('destroy')
    expect(error).toHaveBeenCalledTimes(2)
    error.mockRestore()
  })
})
