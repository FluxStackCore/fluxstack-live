// As mudanças de uma sala compartilhada (`shareRoomState`): refeitas sobre outro estado, fazem o que quem escreveu quis.
import { describe, expect, it } from 'vitest'
import { applyPatch, diffFields, patchInto, wireDelta } from '../../rooms/RoomPatch'
import { deepAssign } from '../../utils/deepDiff'

type Fields = Record<string, unknown>
const json = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T
/** Como vai para os outros servidores. */
const diff = (prev: Fields, next: Fields) => json(diffFields(prev, next))
const both = (base: Fields, first: Fields, second: Fields) =>
  [first, second].reduce((state, next) => applyPatch(state, diff(base, next) ?? {}), base)

const item = (id: string | number, extra: object = {}) => ({ id, ...extra })

describe('duas escritas ao mesmo tempo, a partir do mesmo estado', () => {
  it('itens novos em uma lista: ficam os dois, com ou sem `id`', () => {
    const ids = { list: [item(1)] }
    expect(both(ids, { list: [item(1), item('a')] }, { list: [item(1), item('b')] })).toEqual({
      list: [item(1), item('a'), item('b')],
    })
    expect(both(ids, { list: [item('a'), item(1)] }, { list: [item('b'), item(1)] })).toEqual({
      list: [item('b'), item('a'), item(1)],
    })
    expect(both({ list: [] }, { list: ['from A'] }, { list: ['from B'] })).toEqual({ list: ['from A', 'from B'] })
    expect(both({ list: ['x'] }, { list: ['x', 'a'] }, { list: ['x', 'b', 'c'] })).toEqual({
      list: ['x', 'a', 'b', 'c'],
    })
  })

  it('lista com tamanho máximo: saem os mais antigos', () => {
    expect(both({ list: ['1', '2', '3'] }, { list: ['2', '3', 'a'] }, { list: ['2', '3', 'b'] })).toEqual({
      list: ['3', 'a', 'b'],
    })
  })

  it('tabuleiro: o que parece andar uma casa é a última que mudou, e a lista vai inteira', () => {
    const board = [null, null, null, null]
    expect(diff({ board }, { board: [null, null, null, 'X'] })).toEqual({ board: [0, [null, null, null, 'X']] })
    expect(both({ board: [] }, { board }, { board })).toEqual({ board })
  })

  it('o mesmo item, campos diferentes: valem os dois; quem foi removido não volta', () => {
    const base = { list: [item(1, { text: 'x', likes: 0 }), item(2)] }
    expect(
      both(
        base,
        { list: [item(1, { text: 'y', likes: 0 }), item(2)] },
        { list: [item(1, { text: 'x', likes: 1 }), item(2)] },
      ),
    ).toEqual({ list: [item(1, { text: 'y', likes: 1 }), item(2)] })
    expect(both(base, { list: [item(2)] }, { list: [item(1, { text: 'x', likes: 1 }), item(2)] })).toEqual({
      list: [item(2)],
    })
  })

  it('mudar a ordem não perde o item que o outro servidor pôs', () => {
    const base = { list: [item(1), item(2), item(3)] }
    expect(both(base, { list: [item(1), item(2), item(3), item('a')] }, { list: [item(3), item(1), item(2)] })).toEqual(
      { list: [item(3), item(1), item(2), item('a')] },
    )
  })

  it('pessoas em um objeto: cada um mexe na sua, e o que saiu não volta pela metade', () => {
    const base = { players: { ana: { x: 1, hp: 9 }, bia: { x: 2, hp: 9 } } }
    const { ana, bia } = base.players
    expect(both(base, { players: { ana: { ...ana, x: 5 }, bia } }, { players: { ana, bia, caio: { x: 0 } } })).toEqual({
      players: { ana: { x: 5, hp: 9 }, bia, caio: { x: 0 } },
    })
    expect(both(base, { players: { bia } }, { players: { ana: { ...ana, hp: 1 }, bia } })).toEqual({
      players: { bia },
    })
  })
})

describe('o que é guardado', () => {
  it('é o que o JSON leva; `undefined` não muda nada e `null` em um objeto tira a chave', () => {
    const prev = { a: { x: 1, y: 2 }, n: 1 }
    const next = { a: { x: null, y: undefined }, n: undefined, d: new Date(0), z: -0, i: Number.NaN }
    const after = applyPatch(prev, diffFields(prev, next) ?? {})
    expect(after).toEqual({ a: { y: 2 }, n: 1, d: '1970-01-01T00:00:00.000Z', z: 0, i: null })
    expect(Object.is((after as Fields).z, 0)).toBe(true)
  })

  it('o que já era `null` em um objeto continua', () => {
    const prev = { game: { winner: null, turn: 1 } }
    expect(applyPatch(prev, diffFields(prev, { game: { winner: null, turn: 2 } }) ?? {})).toEqual({
      game: { winner: null, turn: 2 },
    })
  })

  it('não guarda os objetos de quem chamou nem deixa mudar o protótipo', () => {
    const mine = { list: [{ id: 1, tags: ['a'] }] }
    const after = applyPatch({} as Fields, diffFields({}, mine) ?? {}) as typeof mine
    mine.list[0]!.tags.push('b')
    expect(after.list[0]!.tags).toEqual(['a'])
    const evil = JSON.parse('{"__proto__":{"admin":true},"a":{"__proto__":{"admin":true}}}') as Fields
    const target: Fields = { a: {} }
    const result = applyPatch(target, diffFields(target, evil) ?? {})
    patchInto(target, {}, result)
    expect([(result as { admin?: boolean }).admin, (target.a as { admin?: boolean }).admin]).toEqual([
      undefined,
      undefined,
    ])
    const forged = JSON.parse('{"__proto__":[0,{"admin":true}]}')
    expect((applyPatch({}, forged) as { admin?: boolean }).admin).toBeUndefined()
  })

  it('em `meta`, o que não é JSON fica neste servidor e é avisado', () => {
    const local: string[] = []
    const meta = { password: 'x', timer: () => {}, banned: new Set(['a']), deep: { ok: 1, map: new Map() } }
    const patch = diffFields({}, meta, { onLocal: (field) => local.push(field) }, true)
    expect(applyPatch({}, json(patch) ?? {})).toEqual({ password: 'x', deep: { ok: 1 } })
    expect(local.sort()).toEqual(['banned', 'map', 'timer'])
  })
})

it('sorteio: refazer a mudança sobre o mesmo estado dá o novo estado, na cópia da aplicação e no navegador', () => {
  let seed = 7
  const random = (n: number) => {
    seed = (seed * 1103515245 + 12345) % 2147483648
    return Math.floor((seed / 2147483648) * n)
  }
  const value = (depth: number): unknown => {
    const kind = random(depth > 2 ? 3 : 7)
    if (kind === 0) return random(4)
    if (kind === 1) return `t${random(4)}`
    if (kind === 2) return random(2) === 0
    if (kind === 3) return Array.from({ length: random(4) }, () => value(depth + 1))
    if (kind === 4) {
      const ids = [1, 2, 3, 4, 'a', 'b'].sort(() => random(3) - 1).slice(0, random(5))
      return ids.map((id) => item(id, { v: random(3), n: random(3) ? null : value(depth + 1) }))
    }
    return Object.fromEntries(['x', 'y', 'z'].filter(() => random(2)).map((key) => [key, value(depth + 1)]))
  }
  const fields = () => Object.fromEntries(['p', 'q', 'r'].map((key) => [key, random(6) ? value(0) : null])) as Fields

  let state = fields()
  const visible = structuredClone(state)
  const browser = structuredClone(state)
  for (let i = 0; i < 5000; i++) {
    const next = fields()
    const frozen = JSON.stringify(state)
    const after = applyPatch(state, diff(state, next) ?? {})
    expect(after).toEqual(next)
    const delta = wireDelta(state, after)
    patchInto(visible, state, after)
    if (delta) deepAssign(browser, json(delta))
    expect(JSON.stringify(state)).toBe(frozen)
    expect([visible, browser]).toEqual([after, after])
    state = after
  }
})
