// `applyDelta`: a função única que aplica uma mudança de estado no cliente, no React, no Vue e no CLI.
import { describe, expect, it, onTestFinished, vi } from 'vitest'
import { computeDeepDiff, deepAssign } from '../../../core/src/utils/deepDiff'
import { applyDelta, applyDeltaInPlace, stateSync } from '../state'

type Apply = (target: Record<string, unknown>, delta: unknown) => Record<string, unknown>
const copy: Apply = (target, delta) => applyDelta(target, delta)
const inPlace: Apply = (target, delta) => {
  applyDeltaInPlace(target, delta)
  return target
}

describe.each([
  ['applyDelta', copy],
  ['applyDeltaInPlace', inPlace],
])('%s', (_name, apply) => {
  it('null no topo é valor; null dentro de um objeto remove a chave', () => {
    const state = { owner: 'ana', users: { a: 1, b: 2 } }
    expect(apply(state, { owner: null, users: { a: null } })).toEqual({ owner: null, users: { b: 2 } })
  })

  it('objetos mesclam em qualquer profundidade', () => {
    const state = { a: { b: { c: 1, d: 2 }, e: 3 } }
    expect(apply(state, { a: { b: { c: 9 } } })).toEqual({ a: { b: { c: 9, d: 2 }, e: 3 } })
  })

  it('lista é trocada inteira, mesmo dentro de um objeto', () => {
    const state = { list: [1, 2, 3], box: { tags: ['a', 'b'] } }
    expect(apply(state, { list: [9], box: { tags: [] } })).toEqual({ list: [9], box: { tags: [] } })
  })

  it('undefined é ignorado; chave nova entra', () => {
    expect(apply({ a: 1 }, { a: undefined, b: 2 })).toEqual({ a: 1, b: 2 })
  })

  it('objeto no lugar de um valor simples, e o contrário, substituem', () => {
    expect(apply({ a: 1, b: { x: 1 } }, { a: { x: 1 }, b: 'texto' })).toEqual({ a: { x: 1 }, b: 'texto' })
  })

  it('o que não é objeto simples (Date, Uint8Array) substitui, não mescla', () => {
    const bytes = new Uint8Array([1, 2])
    const result = apply({ at: new Date(0), raw: new Uint8Array([9]) }, { raw: bytes })
    expect(result.raw).toBe(bytes)
  })

  it('mudança que aponta para si mesma não prende num laço', () => {
    const delta: Record<string, unknown> = { a: { n: 1 } }
    ;(delta.a as Record<string, unknown>).self = delta.a
    const result = apply({ a: { self: {}, keep: true } }, delta)
    expect((result.a as Record<string, unknown>).n).toBe(1)
    expect((result.a as Record<string, unknown>).keep).toBe(true)
  })

  it('mudança que não é objeto não muda nada', () => {
    for (const delta of [null, undefined, 5, 'x', [1, 2]]) expect(apply({ a: 1 }, delta)).toEqual({ a: 1 })
  })
})

describe('applyDelta', () => {
  it('não toca no alvo e reaproveita o que não mudou', () => {
    const state = { a: { n: 1 }, b: { n: 2 }, list: [1] }
    const next = applyDelta(state, { a: { n: 5 } })
    expect(state.a.n).toBe(1)
    expect(next.a).not.toBe(state.a)
    expect(next.b).toBe(state.b)
    expect(next.list).toBe(state.list)
  })

  it('alvo que não é objeto conta como vazio (estado de sala ainda não recebido)', () => {
    expect(applyDelta(undefined as unknown, { a: 1 })).toEqual({ a: 1 })
  })
})

describe('applyDeltaInPlace', () => {
  it('mantém o mesmo objeto, inclusive os de dentro (estado reativo do Vue)', () => {
    const inner = { n: 1 }
    const state = { a: inner }
    applyDeltaInPlace(state, { a: { n: 2 } })
    expect(state.a).toBe(inner)
    expect(inner.n).toBe(2)
  })
})

describe('igual ao servidor', () => {
  /** Estados aleatórios pequenos: números, null, objetos e listas. */
  function randomState(rand: () => number, depth = 0): Record<string, unknown> {
    const out: Record<string, unknown> = {}
    for (const key of ['a', 'b', 'c', 'd']) {
      const pick = rand()
      if (pick < 0.15) continue
      if (pick < 0.3) out[key] = null
      else if (pick < 0.5) out[key] = Math.floor(rand() * 3)
      else if (pick < 0.65) out[key] = [Math.floor(rand() * 3), { n: Math.floor(rand() * 3) }]
      else if (depth < 2) out[key] = randomState(rand, depth + 1)
      else out[key] = 'folha'
    }
    return out
  }

  it('2.000 mudanças aleatórias: o diff do servidor aplicado aqui dá o estado do servidor', () => {
    let seed = 42
    const rand = () => {
      seed = (seed * 1664525 + 1013904223) % 4294967296
      return seed / 4294967296
    }
    for (let round = 0; round < 2000; round++) {
      // No topo as chaves são fixas (o esquema do componente); dentro, entram e saem.
      const base = { a: 0, b: 0, c: 0, d: 0 }
      const server: Record<string, unknown> = { ...base, ...randomState(rand) }
      const client = JSON.parse(JSON.stringify(server)) as Record<string, unknown>
      const reactive = JSON.parse(JSON.stringify(server)) as Record<string, unknown>
      const updates = { ...base, ...randomState(rand) }

      const diff = computeDeepDiff(server, updates, 0, 3)
      if (diff === null) continue
      deepAssign(server, diff)
      const wire = JSON.parse(JSON.stringify(diff)) as unknown
      applyDeltaInPlace(reactive, wire)
      expect(applyDelta(client, wire)).toEqual(server)
      expect(reactive).toEqual(server)
    }
  })
})

describe('lista por operações ($list)', () => {
  const list = () => [
    { id: 1, t: 'a' },
    { id: 'x', t: 'b' },
    { id: 3, t: 'c' },
  ]
  const ops = (o: Record<string, unknown>) => ({ items: { $list: o } })

  it.each([
    ['applyDelta', copy],
    ['applyDeltaInPlace', inPlace],
  ])('%s: remove, troca no lugar, acrescenta no fim e reordena', (_name, apply) => {
    const state = { items: list() }
    const kept = state.items[2]
    const result = apply(
      state,
      ops({
        del: [1],
        set: [
          { id: 'x', t: 'B' },
          { id: 4, t: 'd' },
        ],
        len: 3,
      }),
    ) as typeof state
    expect(result.items).toEqual([
      { id: 'x', t: 'B' },
      { id: 3, t: 'c' },
      { id: 4, t: 'd' },
    ])
    expect(result.items[1]).toBe(kept)
    expect(apply(result, ops({ order: [4, 3, 'x'], len: 3 })).items).toEqual([
      { id: 4, t: 'd' },
      { id: 3, t: 'c' },
      { id: 'x', t: 'B' },
    ])
  })

  it('a mesma operação aplicada duas vezes não muda o resultado', () => {
    const delta = ops({ del: [1], set: [{ id: 4, t: 'd' }], len: 3 })
    const once = applyDelta({ items: list() }, delta)
    expect(applyDelta(once, delta)).toEqual(once)
  })

  it.each([
    ['tamanho final diferente', { del: [1], len: 5 }],
    ['ordem com id desconhecido', { order: [1, 'x', 3, 99], len: 4 }],
    ['ordem que deixa um item de fora', { order: [1, 'x'], len: 2 }],
    ['item novo sem id', { set: [{ t: 'z' }], len: 4 }],
  ])('fora do passo (%s): a lista fica como estava e avisa', (_what, o) => {
    const state = { items: list() }
    let stale = 0
    const result = applyDelta(state, ops(o), () => stale++)
    expect(result.items).toBe(state.items)
    expect(stale).toBe(1)
  })

  it.each([undefined, null, 'texto', 5])('o campo aqui é %s, e não uma lista: avisa e não grava o $list', (current) => {
    let stale = 0
    const result = applyDelta({ items: current }, ops({ len: 0 }), () => stale++)
    expect(result.items).toBe(current)
    expect(stale).toBe(1)
  })

  it('1 e "1" são ids diferentes', () => {
    const state = { items: [{ id: 1 }, { id: '1' }] }
    expect(applyDelta(state, ops({ del: ['1'], len: 1 })).items).toEqual([{ id: 1 }])
  })

  it('só vale no topo do estado e só com a forma exata', () => {
    const nested = { box: { items: [1, 2] } }
    expect(applyDelta(nested, { box: { items: { $list: { len: 0 } } } })).toEqual({
      box: { items: { $list: { len: 0 } } },
    })
    expect(applyDelta({ items: [1] }, { items: { $list: { len: 1 }, outro: true } })).toEqual({
      items: { $list: { len: 1 }, outro: true },
    })
    expect(applyDelta({ cfg: { $list: { a: 1 } } }, { cfg: { $list: { b: 2 } } })).toEqual({
      cfg: { $list: { a: 1, b: 2 } },
    })
  })

  it('operações sobre um campo que aqui é um objeto: não mescla um $list dentro dele, avisa', () => {
    const state = { items: { error: 'fora do ar' } }
    let stale = 0
    const result = applyDelta(state, ops({ set: [{ id: 1 }], len: 1 }), () => stale++)
    expect(result.items).toBe(state.items)
    expect(stale).toBe(1)
  })
})

describe('stateSync', () => {
  it('uma rajada de operações que não encaixam pede o estado uma vez; depois que ele chega, pede de novo', () => {
    let sent = 0
    const sync = stateSync(() => sent++)
    for (let i = 0; i < 50; i++) sync.ask()
    expect(sent).toBe(1)
    sync.arrived()
    sync.ask()
    expect(sent).toBe(2)
  })

  it('o pedido que ficou sem resposta é refeito depois do prazo', async () => {
    let sent = 0
    const sync = stateSync(() => sent++, 20)
    sync.ask()
    sync.ask()
    await new Promise((r) => setTimeout(r, 30))
    sync.ask()
    expect(sent).toBe(2)
  })
})

it('stateSync: sem resposta, pede de novo sozinho; com ela ou ao sair, para', async () => {
  vi.useFakeTimers()
  onTestFinished(() => void vi.useRealTimers())
  let sent = 0
  const wait = (ms: number) => vi.advanceTimersByTimeAsync(ms)
  const sync = stateSync(() => sent++, 20)
  sync.ask()
  await wait(35)
  expect(sent).toBe(2) // ninguém mais mexeu na lista, e a tela não pode ficar errada
  sync.arrived()
  await wait(60)
  expect(sent).toBe(2)
})
