// M10: ids de sala podem ter ':'. Um evento da sala `chat` não pode chegar a
// quem escuta a sala `chat:vip`.
import { describe, it, expect, vi } from 'vitest'
import { RoomEventBus, createTypedRoomEventBus } from '../../rooms/RoomEventBus'

for (const [name, create] of [
  ['RoomEventBus', () => new RoomEventBus()],
  ['createTypedRoomEventBus', () => createTypedRoomEventBus<Record<string, Record<string, unknown>>>()],
] as const) {
  describe(name, () => {
    it('sala `chat` + evento `vip:chat:message` não chega à sala `chat:vip`', () => {
      const bus = create()
      const handler = vi.fn()
      bus.on('room', 'chat:vip', 'chat:message', 'c1', handler)
      expect(bus.emit('room', 'chat', 'vip:chat:message', {})).toBe(0)
      expect(handler).not.toHaveBeenCalled()
      expect(bus.emit('room', 'chat:vip', 'chat:message', {})).toBe(1)
    })

    it('clearRoom não apaga salas cujo id começa igual', () => {
      const bus = create()
      bus.on('room', 'chat', 'ev', 'c1', () => {})
      bus.on('room', 'chat:vip', 'ev', 'c2', () => {})
      bus.on('room', 'chat2', 'ev', 'c3', () => {})
      expect(bus.clearRoom('room', 'chat')).toBe(1)
      expect(bus.emit('room', 'chat:vip', 'ev', {})).toBe(1)
      expect(bus.emit('room', 'chat2', 'ev', {})).toBe(1)
    })

    it('getStats separa salas com `:` no id', () => {
      const bus = create()
      bus.on('room', 'chat:a', 'message:new', 'c1', () => {})
      bus.on('room', 'chat:b', 'message:new', 'c1', () => {})
      expect(bus.getStats().rooms).toEqual({
        'room:chat:a': { events: { 'message:new': 1 } },
        'room:chat:b': { events: { 'message:new': 1 } },
      })
    })

    it('cancelar um de dois ouvintes iguais não esconde o outro de unsubscribeAll', () => {
      const bus = create()
      const off = bus.on('room', 'a', 'ev', 'c1', () => {})
      bus.on('room', 'a', 'ev', 'c1', () => {})
      off()
      off()
      expect(bus.unsubscribeAll('c1')).toBe(1)
    })
  })
}
