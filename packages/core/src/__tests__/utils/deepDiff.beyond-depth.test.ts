// Chaves removidas abaixo de `deepDiffDepth` sobreviviam ao merge, no servidor e no cliente.
import { describe, it, expect } from 'vitest'
import { LiveComponent } from '../../component/LiveComponent'
import { LiveRoomManager } from '../../rooms/LiveRoomManager'
import { RoomEventBus } from '../../rooms/RoomEventBus'
import { computeDeepDiff, deepAssign } from '../../utils/deepDiff'
import { createMockWS } from '../helpers'

type Bag = Record<string, unknown>
const nested = (leaf: Bag) => ({ game: { player: { bag: { items: leaf } } } })

/** Aplica o delta como um cliente: passa por JSON e pelo merge. */
function applyOnWire(prev: Bag, delta: unknown): Bag {
  const client = structuredClone(prev)
  deepAssign(client, JSON.parse(JSON.stringify(delta)))
  return client
}

describe('remoção abaixo do limite de profundidade', () => {
  const before = nested({ sword: { dmg: 1, gems: { ruby: 1, onyx: 1 } }, potion: 1 })
  const after = nested({ sword: { dmg: 1, gems: { ruby: 1 } } })

  it.each([0, 1, 2, 3, 100])('maxDepth %i: servidor e cliente chegam ao novo estado', (maxDepth) => {
    const server = structuredClone(before)
    const delta = computeDeepDiff(server, after, 0, maxDepth)
    expect(applyOnWire(before, delta)).toEqual(after)
    deepAssign(server, delta)
    expect(server).toEqual(after)
  })

  it('não altera o objeto recebido', () => {
    const input = structuredClone(after)
    computeDeepDiff(before, input, 0, 3)
    expect(input).toEqual(after)
  })

  it('objeto repetido no estado novo também perde as chaves removidas', () => {
    const shared = { hp: 1 }
    const prev = { a: { u: { hp: 2, buff: 1 }, v: { hp: 2, buff: 1 } } }
    const delta = computeDeepDiff(prev, { a: { u: shared, v: shared } })
    expect(applyOnWire(prev, delta)).toEqual({ a: { u: { hp: 1 }, v: { hp: 1 } } })
  })

  it('referência circular abaixo do limite não trava', () => {
    const cyclic: Bag = { x: 1 }
    cyclic.self = cyclic
    const old: Bag = { x: 1, y: 2 }
    old.self = old
    expect(() => computeDeepDiff(nested(old), nested(cyclic), 0, 3)).not.toThrow()
  })

  it('setState e atribuição no componente', async () => {
    class Inventory extends LiveComponent<typeof before> {
      static componentName = 'Inventory'
      static defaultState = before
    }
    for (const write of [
      (c: Inventory) => c.setState(after as unknown as typeof before),
      (c: Inventory) => {
        c.state.game = after.game as unknown as (typeof before)['game']
      },
    ]) {
      const ws = createMockWS()
      const component = new Inventory({}, ws)
      write(component)
      await new Promise((r) => setTimeout(r, 0))
      expect(component.getSerializableState()).toEqual(after)
      const delta = JSON.parse(ws._messages[0]!).payload.delta
      expect(applyOnWire(before, delta)).toEqual(after)
    }
  })

  it('estado de sala', async () => {
    const manager = new LiveRoomManager(new RoomEventBus())
    await manager.joinRoom('c1', 'r1', createMockWS(), structuredClone(before))
    manager.setRoomState('r1', after)
    expect(manager.getRoomState('r1')).toEqual(after)
  })
})
