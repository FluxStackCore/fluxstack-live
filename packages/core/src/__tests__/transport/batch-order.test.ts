// O lote de um tick tem de deixar o navegador igual ao servidor, com as mensagens na ordem em que saíram.
import { describe, it, expect, beforeEach } from 'vitest'
import { getBatcherStats, queuePreSerialized, queueWsMessage, resetBatcherStats } from '../../transport/WsSendBatcher'
import { ComponentStateManager } from '../../component/managers/ComponentStateManager'
import { deepAssign } from '../../utils/deepDiff'
import { createMockWS } from '../helpers'

type State = Record<string, any>
let ws: ReturnType<typeof createMockWS>
let frames: string[]
beforeEach(() => {
  ws = createMockWS()
  frames = []
  ws.send = (frame) => void frames.push(frame as string)
  resetBatcherStats()
})
const flushed = async (): Promise<any[]> => {
  await Promise.resolve()
  return frames.flatMap((frame) => {
    const parsed = JSON.parse(frame)
    return Array.isArray(parsed) ? parsed : [parsed]
  })
}

describe('deltas do mesmo tick', () => {
  it.each<[string, State, (s: ComponentStateManager<State>) => void]>([
    [
      'apagar e recriar um campo',
      { sel: { id: 1, discount: 50 } },
      (m) => {
        m.proxyState.sel = null
        m.proxyState.sel = { id: 2 }
      },
    ],
    [
      'trocar por outro tipo e voltar a ser objeto',
      { sel: { id: 1, discount: 50 } },
      (m) => {
        m.proxyState.sel = 7
        m.proxyState.sel = { id: 2 }
      },
    ],
    [
      'remover e recriar uma chave aninhada',
      { players: { p1: { name: 'velho', banned: true }, p2: {} } },
      (m) => {
        m.setState({ players: { p2: {} } })
        m.setState({ players: { p2: {}, p1: { name: 'novo' } } })
      },
    ],
    [
      'gravar e remover uma chave aninhada',
      { user: null },
      (m) => {
        m.setState({ user: { name: 'Ana', phone: '9' } })
        m.setState({ user: { name: 'Ana' } })
      },
    ],
  ])('%s', async (_name, initial, change) => {
    const browser = structuredClone(initial)
    const manager = new ComponentStateManager<State>({
      componentId: 'c',
      initialState: initial,
      ws,
      emitFn: (type, payload) => queueWsMessage(ws, { type, componentId: 'c', payload }),
      onStateChangeFn: () => {},
    })
    change(manager)
    for (const m of await flushed()) deepAssign(browser, m.payload.delta)
    expect(browser).toEqual(JSON.parse(JSON.stringify(manager.proxyState)))
  })
})

it('evento de sala e estado saem na ordem em que foram enviados', async () => {
  queuePreSerialized(ws, '{"type":"ROOM_EVENT","event":"fim"}')
  queueWsMessage(ws, { type: 'STATE_DELTA', componentId: 'c', payload: { delta: { phase: 1 } } })
  queuePreSerialized(ws, '{"type":"ROOM_EVENT","event":"inicio"}')
  expect((await flushed()).map((m) => m.event ?? m.type)).toEqual(['fim', 'STATE_DELTA', 'inicio'])
})

it('mensagem que não vira JSON não leva as outras junto', async () => {
  queueWsMessage(ws, { type: 'STATE_DELTA', componentId: 'a', payload: { delta: { v: 10n } } })
  queueWsMessage(ws, { type: 'STATE_DELTA', componentId: 'b', payload: { delta: { balance: 100 } } })
  queuePreSerialized(ws, '{"type":"ROOM_EVENT"}')
  expect((await flushed()).map((m) => m.componentId ?? m.type)).toEqual(['b', 'ROOM_EVENT'])
  expect(getBatcherStats().droppedSerializationError).toBe(1)
})
