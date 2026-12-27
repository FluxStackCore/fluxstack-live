// Tests for $options.deepDiff — deep diff of plain objects in setState()
import { describe, it, expect, vi } from 'vitest'
import { LiveComponent } from '../../component/LiveComponent'
import type { FluxStackWebSocket } from '../../transport/types'

// Minimal mock WS
function createMockWs(): FluxStackWebSocket {
  return {
    send: vi.fn(),
    close: vi.fn(),
    readyState: 1,
    data: {} as any,
    remoteAddress: '127.0.0.1',
  } as any
}

/** Wait for WsSendBatcher microtask flush */
const flush = () => new Promise<void>((r) => queueMicrotask(r))

/** Extract STATE_DELTA payloads from ws.send mock calls */
function extractDeltas(ws: FluxStackWebSocket): any[] {
  const deltas: any[] = []
  for (const call of (ws.send as any).mock.calls) {
    try {
      const parsed = JSON.parse(call[0])
      const messages = Array.isArray(parsed) ? parsed : [parsed]
      for (const msg of messages) {
        if (msg.type === 'STATE_DELTA') {
          deltas.push(msg.payload.delta)
        }
      }
    } catch {}
  }
  return deltas
}

// ===== Components =====

type DeepState = {
  scores: { red: number; blue: number }
  settings: { volume: number; difficulty: string }
  items: string[]
  count: number
  nested: { a: { b: { c: number; d: number } } }
}

class DeepDiffComponent extends LiveComponent<DeepState> {
  static componentName = 'DeepDiffComponent'
  static publicActions = [] as const
  static $options = { deepDiff: true }
  static defaultState: DeepState = {
    scores: { red: 0, blue: 0 },
    settings: { volume: 50, difficulty: 'normal' },
    items: ['a'],
    count: 0,
    nested: { a: { b: { c: 1, d: 2 } } },
  }
}

class ShallowComponent extends LiveComponent<DeepState> {
  static componentName = 'ShallowComponent'
  static publicActions = [] as const
  // Explicit opt-out — deepDiff is now the default (true)
  static $options = { deepDiff: false }
  static defaultState: DeepState = {
    scores: { red: 0, blue: 0 },
    settings: { volume: 50, difficulty: 'normal' },
    items: ['a'],
    count: 0,
    nested: { a: { b: { c: 1, d: 2 } } },
  }
}

describe('ComponentStateManager deepDiff', () => {
  // ===== Deep Diff Enabled =====

  describe('with deepDiff: true', () => {
    it('sends only changed nested fields', async () => {
      const ws = createMockWs()
      const comp = new DeepDiffComponent({}, ws)

      comp.setState({ scores: { red: 0, blue: 5 } })
      await flush()

      const deltas = extractDeltas(ws)
      expect(deltas.length).toBe(1)
      // Only blue changed — red should NOT be in the delta
      expect(deltas[0]).toEqual({ scores: { blue: 5 } })
    })

    it('sends nothing when nested values are identical', async () => {
      const ws = createMockWs()
      const comp = new DeepDiffComponent({}, ws)

      comp.setState({ scores: { red: 0, blue: 0 } })
      await flush()

      const deltas = extractDeltas(ws)
      expect(deltas.length).toBe(0)
    })

    it('handles primitive changes normally', async () => {
      const ws = createMockWs()
      const comp = new DeepDiffComponent({}, ws)

      comp.setState({ count: 42 })
      await flush()

      const deltas = extractDeltas(ws)
      expect(deltas.length).toBe(1)
      expect(deltas[0]).toEqual({ count: 42 })
    })

    it('does not diff primitives that are equal', async () => {
      const ws = createMockWs()
      const comp = new DeepDiffComponent({}, ws)

      comp.setState({ count: 0 }) // same as default
      await flush()

      const deltas = extractDeltas(ws)
      expect(deltas.length).toBe(0)
    })

    it('sends full array on reference change (no deep array diff)', async () => {
      const ws = createMockWs()
      const comp = new DeepDiffComponent({}, ws)

      comp.setState({ items: ['a', 'b'] })
      await flush()

      const deltas = extractDeltas(ws)
      expect(deltas.length).toBe(1)
      expect(deltas[0]).toEqual({ items: ['a', 'b'] })
    })

    it('deep diffs nested objects up to 3 levels', async () => {
      const ws = createMockWs()
      const comp = new DeepDiffComponent({}, ws)

      // Change c (depth 3: nested.a.b.c) — should be diffed
      comp.setState({ nested: { a: { b: { c: 99, d: 2 } } } })
      await flush()

      const deltas = extractDeltas(ws)
      expect(deltas.length).toBe(1)
      expect(deltas[0]).toEqual({ nested: { a: { b: { c: 99 } } } })
    })

    it('maintains internal state correctly after deep diff', async () => {
      const ws = createMockWs()
      const comp = new DeepDiffComponent({}, ws)

      comp.setState({ scores: { red: 10, blue: 0 } })
      await flush()

      // Reset mock to capture only second setState
      ;(ws.send as any).mockClear()

      // Now only change blue — red should still be 10
      comp.setState({ scores: { red: 10, blue: 7 } })
      await flush()

      const deltas = extractDeltas(ws)
      expect(deltas.length).toBe(1)
      expect(deltas[0]).toEqual({ scores: { blue: 7 } })

      // Verify internal state has both values
      expect(comp.getSerializableState().scores).toEqual({ red: 10, blue: 7 })
    })

    it('handles multiple fields changing at once', async () => {
      const ws = createMockWs()
      const comp = new DeepDiffComponent({}, ws)

      comp.setState({
        scores: { red: 1, blue: 0 },
        count: 5,
        settings: { volume: 50, difficulty: 'hard' },
      })
      await flush()

      const deltas = extractDeltas(ws)
      expect(deltas.length).toBe(1)
      expect(deltas[0]).toEqual({
        scores: { red: 1 },
        count: 5,
        settings: { difficulty: 'hard' },
      })
    })

    it('detects key removal in Record<string, T> (issue #3)', async () => {
      // Reproduces the game room scenario: player B leaves,
      // setState replaces the whole players map with the remaining entries.
      type GameState = { players: Record<string, { x: number; y: number }>; hostId: string }
      class GameComponent extends LiveComponent<GameState> {
        static componentName = 'GameComponent'
        static publicActions = [] as const
        static defaultState: GameState = {
          players: {
            A: { x: 0, y: 0 },
            B: { x: 5, y: 5 },
          },
          hostId: 'A',
        }
      }

      const ws = createMockWs()
      const comp = new GameComponent({}, ws)

      // Simulate player B leaving: pass only A in the new players map.
      comp.setState({
        players: { A: { x: 0, y: 0 } },
        hostId: 'A',
      })
      await flush()

      const deltas = extractDeltas(ws)
      expect(deltas.length).toBe(1)
      // B must be marked as removed so the client's deepMerge deletes it.
      expect(deltas[0]).toEqual({ players: { B: null } })

      // Internal state should reflect the removal too.
      expect(comp.getSerializableState().players).toEqual({ A: { x: 0, y: 0 } })
      expect('B' in (comp.getSerializableState() as any).players).toBe(false)
    })

    it('works with functional setState', async () => {
      const ws = createMockWs()
      const comp = new DeepDiffComponent({}, ws)

      comp.setState((prev) => ({
        scores: { red: prev.scores.red + 1, blue: prev.scores.blue },
      }))
      await flush()

      const deltas = extractDeltas(ws)
      expect(deltas.length).toBe(1)
      expect(deltas[0]).toEqual({ scores: { red: 1 } })
    })
  })

  // ===== Shallow Diff (explicit opt-out) =====

  describe('with deepDiff: false (opt-out)', () => {
    it('sends entire object even if nested values are same', async () => {
      const ws = createMockWs()
      const comp = new ShallowComponent({}, ws)

      // New object reference with only blue changed
      comp.setState({ scores: { red: 0, blue: 5 } })
      await flush()

      const deltas = extractDeltas(ws)
      expect(deltas.length).toBe(1)
      // Shallow: the whole object is sent (reference changed)
      expect(deltas[0]).toEqual({ scores: { red: 0, blue: 5 } })
    })

    it('does not send when same reference', async () => {
      const ws = createMockWs()
      const comp = new ShallowComponent({}, ws)

      // Same reference — should be no-op
      const currentScores = comp.getSerializableState().scores
      comp.setState({ scores: currentScores })
      await flush()

      const deltas = extractDeltas(ws)
      expect(deltas.length).toBe(0)
    })
  })

  // ===== Shared Reference Warning (issue #19) =====
  //
  // When setState receives a patch where a plain-object value is the SAME
  // reference as the current state value, deepDiff will short-circuit and
  // the update will be silently dropped — a common footgun when doing
  // shallow clones of room state.
  //
  // In dev mode (NODE_ENV !== 'production') a warning should be emitted
  // via liveWarn so the developer notices immediately.

  describe('shared-reference warning (issue #19)', () => {
    it('warns when patch contains a plain object that is the same reference as current state', async () => {
      const logger = await import('../../debug/LiveLogger')
      const warnSpy = vi.spyOn(logger, 'liveWarn').mockImplementation(() => {})

      const ws = createMockWs()
      const comp = new DeepDiffComponent({}, ws)

      // Grab the SAME reference that's inside state
      const sharedScores = (comp as any)._stateManager._state.scores
      comp.setState({ scores: sharedScores })
      await flush()

      const sharedRefCalls = warnSpy.mock.calls.filter(([, , msg]) =>
        /shared.*reference|same.*reference|shallow.*clone/i.test(msg ?? ''),
      )
      expect(sharedRefCalls.length).toBeGreaterThan(0)
      warnSpy.mockRestore()
    })

    it('does NOT warn when patch contains a new object (correct usage)', async () => {
      const logger = await import('../../debug/LiveLogger')
      const warnSpy = vi.spyOn(logger, 'liveWarn').mockImplementation(() => {})

      const ws = createMockWs()
      const comp = new DeepDiffComponent({}, ws)

      // New object — correct immutable pattern
      comp.setState({ scores: { red: 1, blue: 2 } })
      await flush()

      const sharedRefCalls = warnSpy.mock.calls.filter(([, , msg]) =>
        /shared.*reference|same.*reference|shallow.*clone/i.test(msg ?? ''),
      )
      expect(sharedRefCalls).toHaveLength(0)
      warnSpy.mockRestore()
    })

    it('does NOT warn in production mode', async () => {
      const originalEnv = process.env.NODE_ENV
      process.env.NODE_ENV = 'production'

      const logger = await import('../../debug/LiveLogger')
      const warnSpy = vi.spyOn(logger, 'liveWarn').mockImplementation(() => {})

      const ws = createMockWs()
      const comp = new DeepDiffComponent({}, ws)

      const sharedScores = (comp as any)._stateManager._state.scores
      comp.setState({ scores: sharedScores })
      await flush()

      const sharedRefCalls = warnSpy.mock.calls.filter(([, , msg]) =>
        /shared.*reference|same.*reference|shallow.*clone/i.test(msg ?? ''),
      )
      expect(sharedRefCalls).toHaveLength(0)

      warnSpy.mockRestore()
      process.env.NODE_ENV = originalEnv
    })
  })
})

// ===== Atribuição direta de objeto pelo proxy (auditoria 2026-09-26) =====
// `this.state.tags = { b: 2 }` mandava o objeto inteiro; o cliente faz merge
// profundo do delta, então a chave antiga `a` sobrevivia no cliente.

type TagState = { tags: Record<string, number>; label: string }

class TagComponent extends LiveComponent<TagState> {
  static componentName = 'TagComponent'
  static defaultState: TagState = { tags: { a: 1 }, label: 'x' }
  static publicActions = [] as const
}

describe('proxy set com objeto inteiro', () => {
  it('emite as remoções (null) para chaves que sumiram', async () => {
    const ws = createMockWs()
    const c = new TagComponent({}, ws)
    await flush()
    ;(ws.send as any).mockClear()

    c.state.tags = { b: 2 }
    await flush()

    const deltas = extractDeltas(ws)
    expect(deltas).toHaveLength(1)
    expect(deltas[0]).toEqual({ tags: { a: null, b: 2 } })
    expect(c.state.tags).toEqual({ b: 2 })
  })

  it('objeto igual em valor não emite delta', async () => {
    const ws = createMockWs()
    const c = new TagComponent({}, ws)
    await flush()
    ;(ws.send as any).mockClear()

    c.state.tags = { a: 1 }
    await flush()
    expect(extractDeltas(ws)).toHaveLength(0)
  })

  it('primitivos continuam emitindo o valor direto', async () => {
    const ws = createMockWs()
    const c = new TagComponent({}, ws)
    await flush()
    ;(ws.send as any).mockClear()

    c.state.label = 'y'
    await flush()
    expect(extractDeltas(ws)).toEqual([{ label: 'y' }])
  })
})
