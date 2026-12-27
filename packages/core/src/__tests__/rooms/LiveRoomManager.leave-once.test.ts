// onLeave roda uma vez por membro, só para quem é membro, e o prazo de 5 min de
// uma sala vazia recomeça quando alguém volta.
import { describe, it, expect, vi, afterEach } from 'vitest'
import { LiveRoomManager } from '../../rooms/LiveRoomManager'
import { LiveRoom } from '../../rooms/LiveRoom'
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

const ws = { send: () => {}, close: () => {}, readyState: 1, remoteAddress: 'x' } as unknown as GenericWebSocket
const MIN = 60_000

class PresenceRoom extends LiveRoom<{ online: number }> {
  static roomName = 'presence'
  static defaultState = { online: 0 }
  countSeenOnLeave: number[] = []
  onJoin() {
    this.setState({ online: this.state.online + 1 })
  }
  async onLeave() {
    this.countSeenOnLeave.push(this.memberCount)
    this.setState({ online: this.state.online - 1 })
    await Promise.resolve()
  }
}

function setup() {
  const mgr = new LiveRoomManager(new RoomEventBus())
  mgr.roomRegistry = new RoomRegistry()
  mgr.roomRegistry.register(PresenceRoom)
  const room = () => mgr.getRoomInstance('presence:a') as PresenceRoom | undefined
  return { mgr, room }
}

afterEach(() => {
  vi.useRealTimers()
})

describe('saída de sala', () => {
  it('fechar a aba (cleanup + leave do destroy) desconta uma pessoa só', async () => {
    const { mgr, room } = setup()
    for (const id of ['c1', 'c2', 'c3']) await mgr.joinRoom(id, 'presence:a', ws)
    await mgr.cleanupComponent('c3')
    await mgr.leaveRoom('c3', 'presence:a', 'cleanup')
    expect(room()?.state.online).toBe(2)
  })

  it('cleanup e leave concorrentes também descontam uma vez', async () => {
    const { mgr, room } = setup()
    for (const id of ['c1', 'c2']) await mgr.joinRoom(id, 'presence:a', ws)
    await Promise.all([mgr.leaveRoom('c2', 'presence:a'), mgr.cleanupComponent('c2')])
    expect(room()?.state.online).toBe(1)
  })

  it('quem nunca entrou não dispara onLeave', async () => {
    const { mgr, room } = setup()
    await mgr.joinRoom('c1', 'presence:a', ws)
    await mgr.leaveRoom('estranho', 'presence:a')
    expect(room()?.state.online).toBe(1)
  })

  it('memberCount dentro de onLeave já não conta quem saiu', async () => {
    const { mgr, room } = setup()
    for (const id of ['c1', 'c2']) await mgr.joinRoom(id, 'presence:a', ws)
    await mgr.leaveRoom('c2', 'presence:a')
    expect(room()?.countSeenOnLeave).toEqual([1])
  })

  it('voltar durante um onLeave assíncrono não apaga a nova entrada', async () => {
    const { mgr } = setup()
    for (const id of ['c1', 'c2']) await mgr.joinRoom(id, 'presence:a', ws)
    const leaving = mgr.leaveRoom('c2', 'presence:a')
    await Promise.all([leaving, mgr.joinRoom('c2', 'presence:a', ws)])
    expect(mgr.isInRoom('c2', 'presence:a')).toBe(true)
    await mgr.cleanupComponent('c2')
    expect(mgr.getMemberCount('presence:a')).toBe(1)
  })
})

describe('prazo da sala vazia', () => {
  it('sair, voltar e sair de novo dá 5 minutos inteiros', async () => {
    vi.useFakeTimers()
    const { mgr, room } = setup()
    await mgr.joinRoom('c1', 'presence:a', ws)
    await mgr.leaveRoom('c1', 'presence:a')
    await vi.advanceTimersByTimeAsync(4 * MIN)
    await mgr.joinRoom('c1', 'presence:a', ws)
    await mgr.leaveRoom('c1', 'presence:a')
    await vi.advanceTimersByTimeAsync(2 * MIN)
    expect(room()).toBeDefined()
    await vi.advanceTimersByTimeAsync(3 * MIN)
    expect(room()).toBeUndefined()
  })
})
