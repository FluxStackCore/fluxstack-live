// $room do componente: o que ele acha ($rooms) é o que o servidor sabe, e o
// cliente fica sabendo das entradas e saídas feitas no servidor.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { LiveRoomManager } from '../../rooms/LiveRoomManager'
import { LiveRoom, type RoomJoinContext } from '../../rooms/LiveRoom'
import { RoomRegistry } from '../../rooms/RoomRegistry'
import { RoomEventBus } from '../../rooms/RoomEventBus'
import { LiveComponent } from '../../component/LiveComponent'
import { setLiveComponentContext } from '../../component/context'
import { createMockWS } from '../helpers'

type Events = { msg: string }
let joinDelay: Promise<void> | undefined

class SecretRoom extends LiveRoom<{ online: number }, { password: string }, Events> {
  static roomName = 'secret'
  static defaultState = { online: 0 }
  static defaultMeta = { password: 'certa' }
  async onJoin(ctx: RoomJoinContext) {
    await joinDelay
    if (ctx.payload !== this.meta.password) return false
    this.setState({ online: this.state.online + 1 })
    return undefined
  }
  onLeave() {
    this.setState({ online: this.state.online - 1 })
  }
}
class OpenRoom extends LiveRoom<{ secret: string }, {}, Events> {
  static roomName = 'open'
  static defaultState = { secret: 'x' }
}

class Comp extends LiveComponent<{ n: number }> {
  static componentName = 'Comp'
  static defaultState = { n: 0 }
  secret() {
    return this.$room(SecretRoom, '1')
  }
}

let mgr: LiveRoomManager
let bus: RoomEventBus
const ID = 'secret:1'
const make = (options?: { room?: string }) => {
  const ws = createMockWS()
  const comp = new Comp({}, ws, options)
  const sent = (type: string) =>
    ws._messages.map((m) => JSON.parse(m) as { type: string; roomId?: string }).filter((m) => m.type === type)
  return { comp, ws, sent }
}

beforeEach(() => {
  joinDelay = undefined
  bus = new RoomEventBus()
  mgr = new LiveRoomManager(bus)
  mgr.roomRegistry = new RoomRegistry()
  mgr.roomRegistry.register(SecretRoom)
  mgr.roomRegistry.register(OpenRoom)
  setLiveComponentContext({ roomEvents: bus, roomManager: mgr })
  vi.spyOn(console, 'warn').mockImplementation(() => {})
})
afterEach(() => vi.restoreAllMocks())

describe('$rooms reflete o servidor', () => {
  it('$room(id).join() recusado não marca como dentro, e a senha certa entra depois', async () => {
    const { comp } = make()
    await comp.$room(ID).join()
    expect(comp.$rooms).toEqual([])
    expect(console.warn).toHaveBeenCalledWith(expect.stringContaining('Join rejected by room'))
    expect(await comp.secret().join('certa')).toEqual({})
    expect(mgr.isInRoom(comp.id, ID)).toBe(true)
    expect(comp.$rooms).toEqual([ID])
  })

  it('sala sem classe: $rooms já mostra a sala logo depois de join() sem await', () => {
    const { comp } = make()
    void comp.$room('livre').join()
    expect(comp.$rooms).toEqual(['livre'])
  })

  it('join + leave antes de a entrada terminar deixa fora', async () => {
    const { comp } = make()
    const entering = comp.secret().join('certa')
    await comp.secret().leave()
    await entering
    expect(comp.$rooms).toEqual([])
    expect(mgr.isInRoom(comp.id, ID)).toBe(false)
  })

  it('leave + join rápido deixa dentro', async () => {
    const { comp } = make()
    await comp.secret().join('certa')
    const leaving = comp.secret().leave()
    await comp.secret().join('certa')
    await leaving
    expect(comp.$rooms).toEqual([ID])
    expect(mgr.isInRoom(comp.id, ID)).toBe(true)
  })
})

describe('componente destruído', () => {
  it('durante um join assíncrono: não vira membro fantasma', async () => {
    let open!: () => void
    joinDelay = new Promise((resolve) => {
      open = resolve
    })
    const { comp, sent } = make()
    const entering = comp.secret().join('certa')
    comp.destroy()
    open()
    await entering
    await vi.waitFor(() => expect(mgr.getMemberCount(ID)).toBe(0))
    expect(mgr.getRoomState(ID)).toEqual({ online: 0 })
    expect(sent('ROOM_JOINED')).toEqual([])
  })

  it('uma action que continua depois do destroy não entra mais em salas', async () => {
    const { comp } = make()
    const room = comp.secret()
    comp.destroy()
    expect(await room.join('certa')).toMatchObject({ rejected: true })
    expect(mgr.getMemberCount(ID)).toBe(0)
  })

  it('A6: sai também das salas em que o cliente entrou por ROOM_JOIN', async () => {
    const { comp, ws } = make()
    await mgr.joinRoom(comp.id, 'livre', ws)
    comp.destroy()
    expect(mgr.isInRoom(comp.id, 'livre')).toBe(false)
  })
})

describe('avisos ao cliente', () => {
  it('saída feita no servidor manda ROOM_LEFT', async () => {
    const { comp, sent } = make()
    await comp.secret().join('certa')
    await comp.secret().leave()
    expect(sent('ROOM_LEFT')).toMatchObject([{ roomId: ID, componentId: comp.id }])
  })

  it('sala sem classe também avisa entrada e saída', async () => {
    const { comp, sent } = make()
    await comp.$room('livre').join()
    await comp.$room('livre').leave()
    expect(sent('ROOM_JOINED')).toMatchObject([{ roomId: 'livre' }])
    expect(sent('ROOM_LEFT')).toMatchObject([{ roomId: 'livre' }])
  })
})

describe('eventos de quem não está na sala', () => {
  it('emit e setState fora da sala avisam uma vez no console', async () => {
    const { comp } = make()
    comp.$room('livre').emit('oi', 1)
    comp.$room('livre').emit('oi', 2)
    expect(console.warn).toHaveBeenCalledTimes(1)
    expect(console.warn).toHaveBeenCalledWith(expect.stringMatching(/Comp.*livre.*join/))
  })

  it('depois de sair, o ouvinte para de receber; ao voltar, recebe de novo', async () => {
    const { comp } = make()
    const got: string[] = []
    await comp.secret().join('certa')
    comp.secret().on('msg', (m) => got.push(m))
    await comp.secret().leave()
    mgr.emitToRoom(ID, 'msg', 'fora')
    await comp.secret().join('certa')
    mgr.emitToRoom(ID, 'msg', 'dentro')
    expect(got).toEqual(['dentro'])
  })

  it('quem foi recusado não escuta a sala', async () => {
    await make().comp.secret().join('certa') // a sala segue viva com outra pessoa
    const { comp } = make()
    const got: string[] = []
    comp.secret().on('msg', (m) => got.push(m))
    await comp.secret().join('errada')
    mgr.emitToRoom(ID, 'msg', 'segredo')
    expect(got).toEqual([])
  })

  it('entrar, escutar, sair, entrar e escutar de novo não dobra a mensagem', async () => {
    const { comp } = make()
    const got: string[] = []
    const enter = async () => {
      await comp.secret().join('certa')
      comp.secret().on('msg', (m) => got.push(m))
    }
    await enter()
    await comp.secret().leave()
    await enter()
    mgr.emitToRoom(ID, 'msg', 'oi')
    expect(got).toEqual(['oi'])
  })

  it('dois ouvintes na mesma estadia recebem os dois', async () => {
    const { comp } = make()
    const got: string[] = []
    await comp.secret().join('certa')
    comp.secret().on('msg', () => got.push('1'))
    comp.secret().on('msg', () => got.push('2'))
    mgr.emitToRoom(ID, 'msg', 'oi')
    expect(got).toEqual(['1', '2'])
  })
})

describe('sala padrão vinda do cliente (M11)', () => {
  it('payload.room não coloca o componente numa LiveRoom', async () => {
    const { comp } = make({ room: 'open:1' })
    await Promise.resolve()
    expect(mgr.isInRoom(comp.id, 'open:1')).toBe(false)
    expect(comp.$rooms).toEqual([])
    expect(() => comp.$room.on('msg', () => {})).toThrow(/open:1/)
    expect(comp.$room.state).toEqual({})
    expect(console.warn).toHaveBeenCalledWith(expect.stringContaining('open:1'))
  })

  it('a sala padrão sem classe continua entrando sozinha', () => {
    const { comp } = make({ room: 'livre' })
    expect(mgr.isInRoom(comp.id, 'livre')).toBe(true)
    expect(comp.$rooms).toEqual(['livre'])
  })
})
