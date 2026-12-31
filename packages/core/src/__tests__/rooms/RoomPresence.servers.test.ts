// Presença de uma sala aberta em vários servidores: um barramento em memória que pode perder mensagens.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { RoomPresence, type PresenceDelta } from '../../rooms/RoomPresence'
import type { IRoomPubSubAdapter } from '../../rooms/adapters'

class Bus {
  private handlers = new Map<string, Set<(event: string, data: unknown) => void>>()
  lose = false
  adapter(): IRoomPubSubAdapter & { cut: boolean } {
    const adapter = {
      cut: false,
      publish: async (channel: string, event: string, data: unknown) => {
        if (this.lose || adapter.cut) return
        const copy: unknown = JSON.parse(JSON.stringify(data))
        for (const handler of [...(this.handlers.get(channel) ?? [])]) handler(event, copy)
      },
      subscribe: async (channel: string, handler: (event: string, data: unknown) => void) => {
        const set = this.handlers.get(channel) ?? new Set()
        this.handlers.set(channel, set.add(handler))
        return () => void set.delete(handler)
      },
      publishMembership: async () => {},
      publishStateChange: async () => {},
    }
    return adapter
  }
}

const user = (id: string) => ({ key: `u:${id}`, id })
let bus: Bus
let open: RoomPresence[]
function server(sent: PresenceDelta[] = [], roomId = 'doc:a') {
  const adapter = bus.adapter()
  const presence = new RoomPresence(roomId, { graceMs: 5000 }, (delta) => sent.push(delta), adapter)
  open.push(presence)
  return {
    presence,
    adapter,
    sent,
    people: () => presence.list().map((p) => `${p.id} x${p.tabs} ${p.name ?? ''}`.trim()),
  }
}
const tick = (ms = 100) => vi.advanceTimersByTimeAsync(ms)

beforeEach(() => {
  vi.useFakeTimers()
  bus = new Bus()
  open = []
})
afterEach(() => {
  for (const presence of open) presence.close()
  vi.useRealTimers()
})

describe('presença entre servidores', () => {
  it('soma as abas da mesma pessoa e junta o que cada servidor sabe dela', async () => {
    const a = server()
    a.presence.enter('c1', user('ana'), 'conn1')
    a.presence.set('c1', { name: 'Ana' })
    await tick()
    // O segundo servidor abre a sala depois: pergunta e recebe quem já estava.
    const b = server()
    await tick()
    expect(b.people()).toEqual(['ana x1 Ana'])
    b.presence.enter('c2', user('ana'), 'conn2')
    b.presence.set('c2', { typing: true })
    b.presence.enter('c3', user('bia'), 'conn3')
    await tick()
    expect(a.people()).toEqual(['ana x2 Ana', 'bia x1'])
    expect(b.presence.list('c2')).toEqual([
      { id: 'ana', tabs: 2, name: 'Ana', typing: true, me: true },
      { id: 'bia', tabs: 1, me: false },
    ])
    b.presence.leave('c2', false)
    await tick()
    expect(a.presence.list()[0]).toEqual({ id: 'ana', tabs: 1, name: 'Ana', me: false })
  })

  it('caiu num servidor e voltou por outro: ninguém vê a pessoa sair, nem duas abas', async () => {
    const a = server()
    const b = server()
    await tick()
    a.presence.enter('c1', user('ana'), 'conn1')
    a.presence.set('c1', { name: 'Ana' })
    b.presence.enter('w', user('bia'), 'conn9')
    await tick()
    b.sent.length = 0
    a.presence.leave('c1', true)
    await tick(1000)
    b.presence.enter('c2', user('ana'), 'conn2')
    b.presence.set('c2', { name: 'Ana' })
    await tick(6000)
    expect(a.people()).toEqual(['bia x1', 'ana x1 Ana'])
    expect(b.people()).toEqual(['bia x1', 'ana x1 Ana'])
    expect(b.sent.some((delta) => delta['u:ana'] === null)).toBe(false)
  })

  it('mensagem perdida: o batimento seguinte percebe e pede tudo de novo', async () => {
    const a = server()
    const b = server()
    await tick()
    a.presence.enter('c1', user('ana'), 'conn1')
    a.presence.enter('c2', user('bia'), 'conn2')
    await tick()
    bus.lose = true
    a.presence.leave('c2', false)
    await tick()
    bus.lose = false
    expect(b.people()).toEqual(['ana x1', 'bia x1'])
    await tick(5100)
    expect(b.people()).toEqual(['ana x1'])
  })

  it('servidor que morre leva as pessoas dele em até 20 segundos; o que desliga, depois do prazo de volta', async () => {
    const a = server()
    const b = server()
    const c = server()
    await tick()
    a.presence.enter('c1', user('ana'), 'conn1')
    b.presence.enter('c2', user('bia'), 'conn2')
    await tick()
    expect(c.people()).toHaveLength(2)
    a.adapter.cut = true
    await tick(20_100)
    expect(c.people()).toEqual(['bia x1'])
    b.presence.close()
    await tick(4000)
    expect(c.people()).toEqual(['bia x1'])
    await tick(1100)
    expect(c.people()).toEqual([])
  })

  it('salas diferentes não se misturam', async () => {
    const a = server([], 'doc:a')
    const vip = server([], 'doc:vip')
    await tick()
    vip.presence.enter('c1', user('ana'), 'conn1')
    await tick()
    expect(a.people()).toEqual([])
    expect(a.sent).toEqual([])
  })

  it('fechada, não deixa timer', async () => {
    const a = server()
    a.presence.enter('c1', user('ana'), 'conn1')
    a.presence.leave('c1', true)
    await tick(0)
    a.presence.close()
    expect(vi.getTimerCount()).toBe(0)
  })
})
