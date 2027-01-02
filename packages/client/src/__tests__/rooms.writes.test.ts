// Escrita otimista numa sala: o que a tela mostra enquanto o servidor não responde, e depois (#66).
import { describe, expect, it } from 'vitest'
import { RoomManager, type RoomManagerOptions, type RoomServerMessage } from '../rooms'
import { applyDelta } from '../state'

function openRoom(options: Partial<RoomManagerOptions> = {}) {
  let deliver!: (message: RoomServerMessage) => void
  const sent: { requestId: string; payload: { state: Record<string, unknown> } }[] = []
  const manager = new RoomManager({
    componentId: 'c',
    defaultRoom: 'r',
    sendMessage() {},
    sendMessageAndWait: async () => ({ type: 'ROOM_JOINED', payload: { roomId: 'r', state: {} } }),
    sendWrite: (message) => sent.push(message) > 0,
    onMessage(handler) {
      deliver = handler
      return () => {}
    },
    ...options,
  })
  const room = manager.createHandle('r')
  const push = (message: Partial<RoomServerMessage>) =>
    deliver({
      componentId: 'c',
      roomId: 'r',
      event: '',
      data: undefined,
      timestamp: 0,
      ...message,
    } as RoomServerMessage)
  const events: unknown[] = []
  room.onSystem('state:change', (changes) => events.push(changes))
  return {
    manager,
    room,
    sent,
    events,
    change: (state: object) => push({ type: 'ROOM_STATE', data: { state } }),
    /** A resposta do servidor à escrita `index`. */
    confirm: (index: number, state: object = sent[index]!.payload.state) =>
      push({ type: 'ROOM_STATE', data: { state }, requestId: sent[index]!.requestId }),
    refuse: (index: number) => push({ type: 'ERROR', requestId: sent[index]!.requestId }),
  }
}

describe('enquanto a escrita não é confirmada', () => {
  it('a mudança dos outros fica por baixo, sem aviso, e vale se vier depois da confirmação', () => {
    const { room, events, change, confirm } = openRoom()
    room.setState({ title: 'meu' })
    change({ title: 'antes', n: 1 })
    expect(room.state).toEqual({ title: 'meu', n: 1 })
    confirm(0)
    change({ title: 'depois' })
    expect(room.state).toEqual({ title: 'depois', n: 1 })
    expect(events).toEqual([{ n: 1 }, { title: 'depois' }])
  })

  it('várias escritas: confirmar uma não traz de volta o valor dela', () => {
    const { room, events, confirm } = openRoom()
    for (const title of ['a', 'ab', 'abc']) room.setState({ title })
    confirm(0)
    confirm(1)
    expect(room.state.title).toBe('abc')
    confirm(2)
    expect(room.state.title).toBe('abc')
    expect(events).toEqual([])
  })

  it('recusar uma do meio desfaz só o que era dela', () => {
    const { room, events, confirm, refuse } = openRoom()
    room.setState({ a: 1 })
    room.setState({ a: 2, b: 2 })
    room.setState({ c: 3 })
    refuse(1)
    expect(room.state).toEqual({ a: 1, c: 3 })
    expect(events).toEqual([{ a: 1, b: null }])
    confirm(0)
    confirm(2)
    expect(room.state).toEqual({ a: 1, c: 3 })
  })

  it('o que foi escondido aparece quando a escrita é recusada', () => {
    const { room, events, change, refuse } = openRoom()
    change({ title: 'servidor' })
    room.setState({ title: 'meu' })
    change({ title: 'dela' })
    refuse(0)
    expect(room.state.title).toBe('dela')
    expect(events).toEqual([{ title: 'servidor' }, { title: 'dela' }])
  })

  it('vale o que o servidor aplicou, não o que foi pedido', () => {
    const { room, events, confirm } = openRoom()
    room.setState({ $secret: 1, n: 1 })
    confirm(0, { n: 1 })
    expect(room.state).toEqual({ n: 1 })
    expect(events).toEqual([{ $secret: null }])
  })
})

it('a escrita guarda uma cópia: mudar o objeto depois não muda o que foi enviado', () => {
  const { room, change } = openRoom()
  const list = [1]
  room.setState({ list })
  list.push(2)
  change({ n: 1 })
  expect(room.state).toEqual({ list: [1], n: 1 })
})

it('outro componente: as escritas do anterior são esquecidas, e a tela não muda até o estado novo', async () => {
  const { manager, room, sent, change } = openRoom()
  room.setState({ title: 'meu' })
  manager.setComponentId(null)
  expect(room.state.title).toBe('meu')
  manager.setComponentId('c')
  change({ title: 'servidor' })
  expect(room.state.title).toBe('servidor')
  expect(sent).toHaveLength(1)
})

it.each([
  ['sem `sendWrite`', {}],
  ['com um servidor que não responde', { sendWrite: () => false }],
])('%s: envia como antes, e a mudança seguinte vale', (_name, options) => {
  const messages: unknown[] = []
  const { room, change } = openRoom({ sendWrite: undefined, sendMessage: (m) => void messages.push(m), ...options })
  room.setState({ title: 'meu', cfg: { a: 1 } })
  change({ title: 'dela' })
  expect(room.state).toEqual({ title: 'dela', cfg: { a: 1 } })
  expect(messages).toMatchObject([{ type: 'ROOM_STATE_SET', payload: { state: { title: 'meu', cfg: { a: 1 } } } }])
  expect(messages[0]).not.toHaveProperty('requestId')
})

it('os avisos, aplicados em ordem sobre o que se via, dão sempre o que a tela mostra', () => {
  const { room, change, confirm, refuse } = openRoom()
  let sum: Record<string, unknown> = {}
  room.onSystem('state:change', (changes) => {
    sum = applyDelta(sum, changes)
    expect(room.state).toEqual(sum)
  })
  const write = (changes: Record<string, unknown>) => {
    room.setState(changes)
    sum = structuredClone(room.state)
  }
  change({ cfg: { a: 1, b: 2, deep: { x: 1 } } })
  write({ cfg: { a: 5 } })
  change({ cfg: { b: 3, c: 4 }, list: [1] })
  write({ cfg: { a: 6, deep: { y: 1 } } })
  refuse(0)
  confirm(1, { cfg: { a: 6, b: null, c: null, deep: { x: null, y: 1 } } })
  expect([sum, room.state]).toEqual(Array(2).fill({ cfg: { a: 6, deep: { y: 1 } }, list: [1] }))
})

it('a tela que leu a sala é avisada da escrita dela, da recusa e do que chega; uma confirmação que não muda nada não avisa', () => {
  const redraws: string[] = []
  const { room, change, confirm, refuse } = openRoom({ onState: (roomId) => redraws.push(roomId) })
  room.setState({ title: 'ninguém leu' })
  expect(redraws).toEqual([])

  expect(room.title).toBe('ninguém leu')
  room.setState({ title: 'meu' })
  expect(redraws).toHaveLength(1)
  confirm(0)
  expect(redraws).toHaveLength(1)
  refuse(1)
  expect(room.title).toBe('ninguém leu')
  expect(redraws).toHaveLength(2)
  change({ n: 1 })
  expect(redraws).toEqual(['r', 'r', 'r'])
})
