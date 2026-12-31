// Entradas e saídas simultâneas com hooks assíncronos: ninguém vira membro
// fantasma, nenhuma sala some com gente dentro e nada trava.
import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest'
import { LiveRoomManager } from '../../rooms/LiveRoomManager'
import { LiveRoom, type RoomJoinContext, type RoomLeaveContext } from '../../rooms/LiveRoom'
import { RoomRegistry } from '../../rooms/RoomRegistry'
import { RoomEventBus } from '../../rooms/RoomEventBus'
import type { GenericWebSocket } from '../../transport/types'

vi.mock('../../transport/WsSendBatcher', () => ({
  queueWsMessage: vi.fn(),
  queuePreSerialized: vi.fn(),
  sendImmediate: vi.fn(),
  setResyncHandler: vi.fn(),
  sendBinaryImmediate: vi.fn(),
}))

const newWs = () =>
  ({ send: () => {}, close: () => {}, readyState: 1, remoteAddress: 'x' }) as unknown as GenericWebSocket
const ws = newWs()
const MIN = 60_000

/** Promise resolvida pelo teste. */
function gate() {
  let open!: () => void
  const promise = new Promise<void>((resolve) => {
    open = resolve
  })
  return { promise, open }
}
const tick = async () => {
  for (let i = 0; i < 20; i++) await Promise.resolve()
}

type Hooks = {
  create?: (room: SlowRoom) => unknown
  join?: (room: SlowRoom, ctx: RoomJoinContext) => unknown
  leave?: (room: SlowRoom, ctx: RoomLeaveContext) => unknown
  destroy?: (room: SlowRoom) => unknown
}
let hooks: Hooks = {}
let log: string[] = []

class SlowRoom extends LiveRoom<{ online: number }> {
  static roomName = 'slow'
  static defaultState = { online: 0 }
  static $options = { maxMembers: 2 }
  get manager() {
    return this._manager
  }
  async onCreate() {
    await hooks.create?.(this)
    log.push('created')
  }
  async onJoin(ctx: RoomJoinContext) {
    log.push(`join:${ctx.componentId}`)
    if ((await hooks.join?.(this, ctx)) === false) return false
    this.setState({ online: this.state.online + 1 })
    return undefined
  }
  async onLeave(ctx: RoomLeaveContext) {
    await hooks.leave?.(this, ctx)
    this.setState({ online: this.state.online - 1 })
    log.push(`left:${ctx.componentId}`)
  }
  async onDestroy() {
    return (await hooks.destroy?.(this)) as void | false
  }
}

const ID = 'slow:1'
let mgr: LiveRoomManager
const online = () => mgr.getRoomState<{ online: number }>(ID).online
const join = (id: string) => mgr.joinRoom(id, ID, ws)

beforeEach(() => {
  hooks = {}
  log = []
  mgr = new LiveRoomManager(new RoomEventBus())
  mgr.roomRegistry = new RoomRegistry()
  mgr.roomRegistry.register(SlowRoom)
  vi.spyOn(console, 'warn').mockImplementation(() => {})
})
afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe('entradas simultâneas', () => {
  it('a instância existe logo depois de joinRoom() sem await', () => {
    void join('a')
    expect(mgr.getRoomInstance(ID)).toBeInstanceOf(SlowRoom)
    expect(mgr.getRoomState(ID)).toEqual({ online: 0 })
  })

  it('duas entradas do mesmo componente contam uma pessoa', async () => {
    await Promise.all([join('a'), join('a')])
    expect(online()).toBe(1)
    expect(mgr.getMemberCount(ID)).toBe(1)
  })

  it('entrar de novo numa sala em que já está não roda onJoin e passa a usar o ws atual', async () => {
    await join('a')
    const other = newWs()
    expect(await mgr.joinRoom('a', ID, other)).toMatchObject({ state: { online: 1 } })
    expect(log.filter((l) => l === 'join:a')).toHaveLength(1)
  })

  it('ninguém passa pelo onJoin antes de onCreate terminar', async () => {
    const g = gate()
    hooks.create = () => g.promise
    const both = Promise.all([join('a'), join('b')])
    await tick()
    expect(log).toEqual([])
    g.open()
    await both
    expect(log).toEqual(['created', 'join:a', 'join:b'])
  })

  it('onCreate que falha recusa todos os que esperavam, e a próxima entrada recria a sala', async () => {
    hooks.create = () => Promise.reject(new Error('banco fora'))
    const results = await Promise.all([join('a'), join('b')])
    expect(results.map((r) => r.rejected)).toEqual([true, true])
    expect(mgr.getStats()).toMatchObject({ totalRooms: 0 })
    hooks = {}
    expect((await join('a')).rejected).toBeUndefined()
  })

  it('criador recusado não apaga a sala de quem está entrando', async () => {
    const g = gate()
    hooks.join = async (_room, ctx) => {
      if (ctx.componentId === 'a') return false
      await g.promise
      return undefined
    }
    const a = join('a')
    const b = join('b')
    expect((await a).rejected).toBe(true)
    g.open()
    expect((await b).rejected).toBeUndefined()
    expect(mgr.isInRoom('b', ID)).toBe(true)
  })

  it('maxMembers vale para entradas simultâneas', async () => {
    const results = await Promise.all(['a', 'b', 'c', 'd'].map(join))
    expect(mgr.getMemberCount(ID)).toBe(2)
    expect(results.filter((r) => r.rejected).map((r) => r.rejected && r.reason)).toEqual([
      'Room is full',
      'Room is full',
    ])
  })

  it('um onJoin lento não atrasa a entrada dos outros', async () => {
    hooks.join = (_room, ctx) => (ctx.componentId === 'lento' ? new Promise(() => {}) : undefined)
    void join('lento')
    expect((await join('b')).rejected).toBeUndefined()
  })
})

describe('sair durante a entrada', () => {
  it('leave logo depois do join sai da sala e desconta a pessoa', async () => {
    const entering = join('a')
    await mgr.leaveRoom('a', ID)
    await entering
    expect(mgr.isInRoom('a', ID)).toBe(false)
    expect(online()).toBe(0)
  })

  it('leave e join em seguida deixa dentro, com uma pessoa', async () => {
    await join('a')
    const leaving = mgr.leaveRoom('a', ID)
    await join('a')
    await leaving
    expect(mgr.isInRoom('a', ID)).toBe(true)
    expect(online()).toBe(1)
    expect(log).toEqual(['created', 'join:a', 'left:a', 'join:a'])
  })

  it('conexão que cai com a entrada em andamento não deixa membro fantasma', async () => {
    const g = gate()
    hooks.join = () => g.promise
    const entering = join('a')
    const cleaning = mgr.cleanupComponent('a')
    g.open()
    await Promise.all([entering, cleaning])
    expect(mgr.getMemberCount(ID)).toBe(0)
    expect(online()).toBe(0)
    expect(mgr.getComponentRooms('a')).toEqual([])
  })
})

describe('conexão já fechada', () => {
  it('ROOM_JOIN que esperava autorização quando a conexão caiu não vira membro', async () => {
    const closed = { ...newWs(), readyState: 3 } as unknown as GenericWebSocket
    expect((await mgr.joinRoom('a', 'livre', closed)).rejected).toBe(true)
    expect(mgr.getStats()).toMatchObject({ totalRooms: 0 })
  })
})

describe('hooks que não terminam ou chamam a própria sala', () => {
  it('onJoin travado: a saída desiste de esperar e a pessoa não vira membro depois', async () => {
    vi.useFakeTimers()
    const g = gate()
    hooks.join = () => g.promise
    const entering = join('a')
    const leaving = mgr.leaveRoom('a', ID)
    await vi.advanceTimersByTimeAsync(MIN)
    await leaving
    g.open()
    expect((await entering).rejected).toBe(true)
    expect(mgr.getMemberCount(ID)).toBe(0)
    expect(console.warn).toHaveBeenCalledWith(expect.stringContaining(ID))
  })

  it('onCreate travado: a entrada é recusada e a sala volta a funcionar', async () => {
    vi.useFakeTimers()
    hooks.create = () => new Promise(() => {})
    const entering = join('a')
    await vi.advanceTimersByTimeAsync(MIN)
    expect(await entering).toEqual({ rejected: true, reason: 'Room initialization timed out' })
    hooks = {}
    expect((await join('a')).rejected).toBeUndefined()
  })

  it('onJoin que tira outro componente da própria sala (sessão única) não trava', async () => {
    await join('velha')
    hooks.join = (room) => room.manager.leaveRoom('velha', ID)
    expect((await join('nova')).rejected).toBeUndefined()
    expect(mgr.isInRoom('velha', ID)).toBe(false)
  })

  it('hook que chama leave/join de si mesmo ou emite na própria sala não trava', async () => {
    hooks.join = async (room, ctx) => {
      await Promise.resolve()
      room.emit('entrando' as never, {} as never)
      await room.manager.leaveRoom(ctx.componentId, ID)
    }
    expect((await join('a')).rejected).toBeUndefined()
    hooks = {
      leave: async (room, ctx) => {
        await Promise.resolve()
        await room.manager.joinRoom(ctx.componentId, ID, ws)
      },
    }
    await mgr.leaveRoom('a', ID)
    expect(mgr.isInRoom('a', ID)).toBe(true)
  })

  it('onCreate que coloca um bot na própria sala não trava', async () => {
    hooks.create = async (room) => {
      await Promise.resolve()
      await room.manager.joinRoom('bot', ID, ws)
    }
    await join('a')
    expect(mgr.getMemberCount(ID)).toBe(2)
  })
})

describe('sala vazia', () => {
  it('quem entra durante um onDestroy assíncrono cai numa sala nova, e continua nela', async () => {
    vi.useFakeTimers()
    await join('a')
    const old = mgr.getRoomInstance(ID)
    const g = gate()
    hooks.destroy = () => g.promise
    await mgr.leaveRoom('a', ID)
    await vi.advanceTimersByTimeAsync(5 * MIN)
    const entering = join('b')
    await tick()
    g.open()
    await entering
    await tick()
    expect(mgr.isInRoom('b', ID)).toBe(true)
    expect(mgr.getRoomInstance(ID)).not.toBe(old)
    expect(online()).toBe(1)
  })

  it('o prazo da sala vazia não chama onDestroy com alguém ainda entrando', async () => {
    vi.useFakeTimers()
    await join('a')
    await mgr.leaveRoom('a', ID)
    const g = gate()
    hooks.join = () => g.promise
    const destroyed = vi.fn()
    hooks.destroy = destroyed
    const entering = join('b')
    await vi.advanceTimersByTimeAsync(5 * MIN)
    expect(destroyed).not.toHaveBeenCalled()
    g.open()
    await entering
    expect(mgr.isInRoom('b', ID)).toBe(true)
  })

  it('onDestroy que cancela mantém a sala para quem esperava', async () => {
    vi.useFakeTimers()
    await join('a')
    const old = mgr.getRoomInstance(ID)
    const g = gate()
    hooks.destroy = async () => {
      await g.promise
      return false
    }
    await mgr.leaveRoom('a', ID)
    await vi.advanceTimersByTimeAsync(5 * MIN)
    const entering = join('b')
    g.open()
    await entering
    expect(mgr.getRoomInstance(ID)).toBe(old)
    expect(mgr.isInRoom('b', ID)).toBe(true)
  })

  it('o prazo vence durante uma entrada: a sala não some', async () => {
    vi.useFakeTimers()
    await join('a')
    await mgr.leaveRoom('a', ID)
    const g = gate()
    hooks.join = () => g.promise
    const entering = join('b')
    await vi.advanceTimersByTimeAsync(5 * MIN)
    g.open()
    await entering
    expect(mgr.isInRoom('b', ID)).toBe(true)
  })

  it('recusa numa sala vazia não a deixa para sempre na memória', async () => {
    vi.useFakeTimers()
    await join('a')
    await mgr.leaveRoom('a', ID)
    const g = gate()
    hooks.join = async () => {
      await g.promise
      return false
    }
    const entering = join('b')
    await vi.advanceTimersByTimeAsync(5 * MIN)
    g.open()
    await entering
    await vi.advanceTimersByTimeAsync(5 * MIN)
    expect(mgr.getStats()).toMatchObject({ totalRooms: 0 })
  })
})

describe('avisos e limite por conexão', () => {
  it('erro lançado em onJoin aparece no console do servidor com a mensagem original', async () => {
    hooks.join = () => {
      throw new Error('coluna inexistente')
    }
    expect((await join('a')).rejected).toBe(true)
    expect(console.warn).toHaveBeenCalledWith(expect.stringContaining('coluna inexistente'))
  })

  it('desconexão avisa as outras instâncias do cluster', async () => {
    const publishMembership = vi.fn(async () => {})
    mgr = new LiveRoomManager(new RoomEventBus(), { publishMembership } as never)
    await mgr.joinRoom('a', 'livre', ws)
    await mgr.cleanupComponent('a')
    expect(publishMembership).toHaveBeenLastCalledWith('livre', 'leave', 'a')
  })

  it('sair libera a sala no limite da conexão, a menos que outro componente dela siga dentro', async () => {
    const conn = { ...newWs(), data: { rooms: new Set(['livre']) } } as unknown as GenericWebSocket
    await mgr.joinRoom('a', 'livre', conn)
    await mgr.joinRoom('b', 'livre', conn)
    await mgr.leaveRoom('a', 'livre')
    expect(conn.data.rooms?.has('livre')).toBe(true)
    await mgr.leaveRoom('b', 'livre')
    expect(conn.data.rooms?.has('livre')).toBe(false)
  })
})

describe('estado só do servidor (A8)', () => {
  it('a proteção liga quando um componente a exige, mesmo se o cliente criou a sala antes', async () => {
    await mgr.joinRoom('cliente', 'mesa', ws, { pot: -5 })
    mgr.setRoomStateFromClient('mesa', { trapaca: true }, 'cliente')
    const result = await mgr.joinRoom('jogo', 'mesa', ws, { pot: 100 }, { serverOnlyState: true })
    expect(mgr.isServerOnlyState('mesa')).toBe(true)
    expect(result).toEqual({ state: { pot: 100 } })
  })

  it('estado gravado pelo servidor não é descartado', async () => {
    await mgr.joinRoom('s1', 'mesa', ws, undefined, {})
    mgr.setRoomState('mesa', { pot: 30 })
    await mgr.joinRoom('s2', 'mesa', ws, undefined, { serverOnlyState: true })
    expect(mgr.getRoomState('mesa')).toEqual({ pot: 30 })
  })
})
