// O estado guarda cópias: nada que o framework escreva aparece no objeto de quem atribuiu, e vice-versa.
import { describe, it, expect } from 'vitest'
import { ComponentStateManager } from '../../component/managers/ComponentStateManager'
import { LiveRoomManager } from '../../rooms/LiveRoomManager'
import { RoomEventBus } from '../../rooms/RoomEventBus'
import { deepAssign } from '../../utils/deepDiff'
import { createMockWS } from '../helpers'

type State = Record<string, any>
function create(initialState: State, options: { deepDiff?: boolean; recursiveProxy?: boolean } = {}) {
  const deltas: State[] = []
  const manager = new ComponentStateManager<State>({
    componentId: 'c1',
    initialState,
    ws: createMockWS(),
    emitFn: (_type, payload) => deltas.push(structuredClone((payload as { delta: State }).delta)),
    onStateChangeFn: () => {},
    ...options,
  })
  return { state: manager.proxyState, manager, deltas }
}

describe.each([
  ['deepDiff', {}],
  ['sem deepDiff', { deepDiff: false }],
  ['recursiveProxy', { recursiveProxy: true }],
])('posse do estado (%s)', (_name, options) => {
  it('uma constante atribuída não recebe o que é gravado depois', () => {
    const EMPTY = { name: '', tags: ['a'] }
    const ana = create({ form: {} }, options)
    ana.state.form = EMPTY
    ana.manager.setState({ form: { name: 'Ana', tags: ['a', 'b'] } })
    ana.state.form.tags.push('c')

    const bia = create({ form: {} }, options)
    bia.manager.setState({ form: EMPTY })
    bia.state.form.name = 'Bia'
    expect(EMPTY).toEqual({ name: '', tags: ['a'] })
  })

  it('mudar o objeto depois de atribuir não muda o estado', () => {
    const { state, manager } = create({ form: null, list: null }, options)
    const form = { x: 0 }
    const list = [{ x: 0 }]
    state.form = form
    manager.setState({ list })
    form.x = 1
    list[0]!.x = 1
    list.push({ x: 2 })
    expect(state.form).toEqual({ x: 0 })
    expect(state.list).toEqual([{ x: 0 }])
  })

  it('a mesma referência, alterada no lugar, é percebida de novo', () => {
    const { state, manager, deltas } = create({ score: {}, list: [] }, options)
    const room = { score: { a: 0 }, list: [1] }
    const mirror = () => {
      state.score = room.score
      manager.setState({ list: room.list })
    }
    mirror()
    deltas.length = 0
    mirror()
    expect(deltas).toEqual([]) // nada mudou, nada é reenviado

    room.score.a = 1
    room.list.push(2)
    mirror()
    expect(deltas).toEqual([{ score: { a: 1 } }, { list: [1, 2] }])
  })

  it('o estado inicial é de cada instância', () => {
    const defaults = { form: { name: '' }, list: [{ ok: false }] }
    const { state } = create({ ...defaults }, options)
    state.form.name = 'Ana'
    state.list[0].ok = true
    expect(defaults).toEqual({ form: { name: '' }, list: [{ ok: false }] })
  })

  it('o que não é objeto plano segue por referência', () => {
    class Money {
      constructor(public cents: number) {}
      format() {
        return `R$ ${this.cents / 100}`
      }
    }
    const { state, manager } = create({ a: null, b: null }, options)
    const price = new Money(150)
    const onDone = () => {}
    const when = new Date(0)
    state.a = { price, when }
    manager.setState({ b: price })
    const target: State = {}
    deepAssign(target, { c: { onDone } })
    expect(state.a.price).toBe(price)
    expect(state.a.when).toBe(when)
    expect(state.b.format()).toBe('R$ 1.5')
    expect(target.c.onDone).toBe(onDone)
  })

  it('referência circular não trava', () => {
    const { state } = create({ a: null }, options)
    const node: State = { id: 1 }
    node.self = node
    node.list = [node, node]
    state.a = node
    expect(state.a.self.self.id).toBe(1)
    expect(state.a).not.toBe(node)
  })
})

it('no mesmo tick, o delta enviado é o que ficou no estado', () => {
  const payloads: { delta: State }[] = []
  const manager = new ComponentStateManager<State>({
    componentId: 'c1',
    initialState: { form: null },
    ws: createMockWS(),
    emitFn: (_type, payload) => payloads.push(payload as { delta: State }),
    onStateChangeFn: () => {},
  })
  const form = { x: 0 }
  manager.proxyState.form = form
  form.x = 1
  expect(payloads[0]!.delta).toEqual({ form: { x: 0 } })
  expect(manager.proxyState.form).toEqual({ x: 0 })
})

describe('recursiveProxy com valores lidos do próprio estado', () => {
  it('filter e spread guardam objetos crus, que continuam sincronizando', () => {
    const { state, manager, deltas } = create(
      { items: [{ id: 1 }, { id: 2, ok: false }], form: { a: { x: 1 } } },
      { recursiveProxy: true },
    )
    state.items = state.items.filter((item: State) => item.id !== 1)
    state.items[0].ok = true
    manager.setState({ form: { ...state.form, b: 1 } })
    state.form.a.x = 2
    expect(deltas.slice(1)).toEqual([{ items: [{ id: 2, ok: true }] }, { form: { b: 1 } }, { form: { a: { x: 2 } } }])
  })
})

describe.each([true, false])('posse do estado de sala (deepDiff %s)', (deepDiff) => {
  it('estado inicial e setState não escrevem no objeto recebido', async () => {
    const manager = new LiveRoomManager(new RoomEventBus())
    const INITIAL = { form: { name: '' } }
    const PATCH = { list: [{ ok: false }] }
    for (const id of ['r1', 'r2']) await manager.joinRoom(`c-${id}`, id, createMockWS(), INITIAL, { deepDiff })
    manager.setRoomState('r1', { form: { name: 'Ana' } })
    manager.setRoomState('r1', PATCH)
    PATCH.list[0]!.ok = true

    expect(INITIAL).toEqual({ form: { name: '' } })
    expect(manager.getRoomState('r1')).toEqual({ form: { name: 'Ana' }, list: [{ ok: false }] })
    expect(manager.getRoomState('r2')).toEqual({ form: { name: '' } })
  })
})

describe('limpar com undefined pelo proxy chega ao navegador', () => {
  it.each([{}, { recursiveProxy: true }])('%o', (options) => {
    const { state, manager, deltas } = create({ error: 'senha errada', user: { name: 'Ana', phone: '9' } }, options)
    state.error = undefined
    state.user = { ...state.user, phone: undefined }
    expect(deltas).toEqual([{ error: null }, { user: { phone: null } }])
    expect(state.error).toBeUndefined()

    state.error = undefined
    manager.setState({ user: { name: undefined } as State })
    expect(deltas).toHaveLength(2)
  })

  it('também numa chave aninhada, com recursiveProxy', () => {
    const { state, deltas } = create({ user: { name: 'Ana', phone: '9' } }, { recursiveProxy: true })
    state.user.phone = undefined
    expect(deltas).toEqual([{ user: { phone: null } }])
  })
})

it('item do estado que muda de posição é reaproveitado, sem ficar em dois lugares', () => {
  const { state, deltas } = create({ items: [{ id: 1 }, { id: 2 }, { id: 3 }] })
  const [, two, three] = state.items
  const added = { id: 4 }
  state.items = [two, three, added, two]
  expect(state.items[0]).toBe(two)
  expect(state.items[1]).toBe(three)
  expect(deltas.at(-1)).toEqual({ items: [{ id: 2 }, { id: 3 }, { id: 4 }, { id: 2 }] })

  two.id = 20
  added.id = 40
  expect(state.items).toEqual([{ id: 20 }, { id: 3 }, { id: 4 }, { id: 2 }])
})
