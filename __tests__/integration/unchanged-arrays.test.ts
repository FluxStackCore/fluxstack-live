// Um array que o navegador já tem não vai de novo (#82). A comparação é com o que foi enviado, e não com o estado:
// quem altera um item no lugar e atribui uma cópia continua sincronizando.
import { afterEach, describe, expect, it } from 'vitest'
import { LiveComponent } from '../../packages/core/src/component/LiveComponent'
import type { GenericWebSocket } from '../../packages/core/src/transport/types'
import { memoryCluster } from '../../packages/core/src/__tests__/component/memory-cluster'
import { testLive, type TestComponent, type TestLive } from '../../packages/client/src/testing'

interface State {
  nums: unknown[]
  empty: number[]
  rows: { id: number; v: number }[]
  obj: { t: unknown[]; k: { z: number; deep?: unknown[] } } | null
  players: Record<string, { inv: number[] }>
  title: string
}
const snapshot = (): State => ({
  nums: [1, 2, 3],
  empty: [],
  rows: [
    { id: 1, v: 1 },
    { id: 2, v: 2 },
  ],
  obj: { t: [1, 2], k: { z: 1, deep: [{ a: 1 }] } },
  players: { ana: { inv: [1] }, bia: { inv: [] } },
  title: '',
})
const encode = (delta: unknown) => new TextEncoder().encode(JSON.stringify(delta))

class Board extends LiveComponent<State> {
  static componentName = 'Board'
  static publicActions = ['refresh', 'run', 'runAsync'] as const
  static updatableFields = ['nums'] as const
  static defaultState = snapshot()

  refresh() {
    this.setState(snapshot())
  }
  run() {
    change(this)
  }
  async runAsync() {
    await change(this)
  }
}
class SharedBoard extends Board {
  static override componentName = 'SharedBoard'
  static singleton = true
}
/** O que a próxima action faz. */
let change: (board: Board) => unknown = () => {}

let live: TestLive
afterEach(() => live?.close())

type Screen = TestComponent<State>
const server = (screen: Screen) =>
  JSON.parse(JSON.stringify(live.server.registry.getComponent(screen.componentId!)!.getSerializableState())) as State

async function open(component: typeof Board, options: Parameters<typeof testLive>[0] | object = {}) {
  live = await testLive({ components: [component], ...options })
  const client = await live.connect()
  const board = await client.mount(component)
  board.handle.setBinaryDecoder((bytes) => JSON.parse(new TextDecoder().decode(bytes)))
  const deltas: unknown[] = []
  board.onStateChange((_state, delta) => deltas.push(delta))
  /** Uma action, e as mudanças que ela causou na tela, que tem de terminar igual ao servidor. */
  const act = async (what: 'refresh' | ((board: Board) => unknown)) => {
    deltas.length = 0
    if (what === 'refresh') await board.call('refresh')
    else {
      change = what
      await board.call('runAsync')
    }
    await live.settle()
    expect(board.state).toEqual(server(board))
    return [...deltas]
  }
  return { client, board, act }
}

describe.each([
  ['componente comum', Board],
  ['singleton', SharedBoard],
])('%s', (_name, component) => {
  /** Com tudo já enviado uma vez: a primeira atribuição depois do mount ainda vai. */
  async function sent() {
    const opened = await open(component)
    await opened.act('refresh')
    expect(await opened.act('refresh')).toEqual([])
    return opened
  }

  it('o mesmo conteúdo não sai de novo', async () => {
    const { act } = await open(component)
    expect(await act('refresh')).toHaveLength(1)
    expect(await act('refresh')).toEqual([])
    expect(await act('refresh')).toEqual([])
    expect(await act((b) => b.setState({ ...snapshot(), nums: [1, 2, 4] }))).toEqual([{ nums: [1, 2, 4] }])
    expect(await act((b) => b.setState({ ...snapshot(), nums: [1, 2, 4], title: 'x' }))).toEqual([{ title: 'x' }])
  })

  it.each<[string, (board: Board) => void, (board: Board) => void]>([
    [
      'item alterado no lugar, no topo',
      (b) => void (b.state.rows[0]!.v = 9),
      (b) => void (b.state.rows = [...b.state.rows]),
    ],
    ['push', (b) => void b.state.nums.push(4), (b) => void (b.state.nums = [...b.state.nums])],
    ['reverse', (b) => void b.state.nums.reverse(), (b) => void (b.state.nums = [...b.state.nums])],
    [
      'dentro de um objeto',
      (b) => void (b.state.obj!.t[0] = 9),
      (b) => b.setState({ obj: { ...b.state.obj!, t: [...b.state.obj!.t] } }),
    ],
  ])('%s e cópia: chega, e desfazer também', async (_what, inPlace, copy) => {
    const { act } = await sent()
    expect(
      await act((b) => {
        inPlace(b)
        copy(b)
      }),
    ).toHaveLength(1)
    // O mesmo caminho, com um tick entre alterar e atribuir.
    expect(
      await act(async (b) => {
        b.setState(snapshot())
        await new Promise((r) => setTimeout(r, 0))
        inPlace(b)
        await new Promise((r) => setTimeout(r, 0))
        copy(b)
      }),
    ).toHaveLength(2)
    expect(await act('refresh')).toHaveLength(1)
    expect(await act('refresh')).toEqual([])
  })

  it('alterado no lugar depois de atribuído, e desfeito depois do envio', async () => {
    const { act } = await sent()
    await act(async (b) => {
      b.state.nums = [1, 2, 3]
      b.state.nums[0] = 99
      await new Promise((r) => setTimeout(r, 0))
      b.state.nums[0] = 1
      b.state.nums = [...b.state.nums]
    })
  })

  it('várias trocas no tick, com mensagens que não se juntam: vale a última', async () => {
    const { act } = await sent()
    await act((b) => {
      b.state.obj = { t: [7], k: { z: 1 } }
      b.state.obj = null
      b.state.obj = { t: [1, 2], k: { z: 1 } }
    })
    await act((b) => {
      b.state.obj = { t: [7], k: { z: 1 } }
      b.state.obj = { t: [1, 2], k: { z: 1 } }
    })
    expect(
      await act((b) => {
        b.state.nums = [1]
        b.state.nums = [1, 2, 3]
      }),
    ).toEqual([])
  })

  it('o que saiu e voltou com o mesmo conteúdo é enviado', async () => {
    const { act } = await sent()
    await act((b) => b.setState({ players: { bia: { inv: [] } } }))
    expect(await act('refresh')).toEqual([{ players: { ana: { inv: [1] } } }])
    for (const other of [null, 5, 'x', { a: 1 }]) {
      await act((b) => void (b.state.nums = other as never))
      expect(await act('refresh')).toEqual([{ nums: [1, 2, 3] }])
    }
    await act((b) => void (b.state.obj = null))
    expect(await act('refresh')).toHaveLength(1)
    await act((b) => b.setState({ obj: { t: [1, 2], k: 5 as never } }))
    expect(await act('refresh')).toEqual([{ obj: { k: { z: 1, deep: [{ a: 1 }] } } }])
  })

  it('Date, Map e instâncias: o que muda no JSON vai, mesmo sem trocar de referência', async () => {
    const { act } = await sent()
    class Point {
      constructor(public x: number) {}
    }
    const date = new Date(0)
    const point = new Point(1)
    await act((b) => b.setState({ nums: [date, point] }))
    date.setTime(1000)
    expect(await act((b) => b.setState({ nums: [date, point] }))).toEqual([
      { nums: [new Date(1000).toJSON(), { x: 1 }] },
    ])
    point.x = 2
    expect(await act((b) => b.setState({ nums: [date, point] }))).toHaveLength(1)
    expect(await act((b) => b.setState({ nums: [new Date(2000), new Point(2)] }))).toHaveLength(1)
  })

  it('depois de o navegador gravar o campo, aceito ou recusado, a próxima atribuição corrige a tela', async () => {
    const { board, act } = await sent()
    await board.set('nums', [7])
    expect(await act('refresh')).toEqual([{ nums: [1, 2, 3] }])
    await board.set('obj', { t: [7], k: { z: 7 } }).catch(() => {})
    await board.set('empty', [7]).catch(() => {})
    await act('refresh')
    expect(board.state).toEqual(snapshot())
  })

  it('mensagem que não vira JSON: o que ela levava é enviado de novo', async () => {
    const { act } = await sent()
    await act(async (b) => {
      try {
        b.setState({ nums: [5], obj: { t: [5], k: snapshot().obj!.k }, title: 10n as never })
      } catch {
        // No singleton a action já recebe o erro aqui.
      }
      await new Promise((r) => setTimeout(r, 0))
      b.state.title = 'fim'
    }).catch(() => {})
    await act((b) => b.setState({ ...snapshot(), nums: [5], obj: { t: [5], k: snapshot().obj!.k } }))
    await act('refresh')
  })

  it('o que não se compara vai sempre: texto grande, e objeto com muitos outros dentro', async () => {
    const { act } = await sent()
    const big = () => ({ nums: Array.from({ length: 30_000 }, (_, i) => i) })
    const many = () => ({
      players: Object.fromEntries(Array.from({ length: 20 }, (_, i) => [`p${i}`, { inv: [i] }])),
    })
    for (const make of [big, many]) {
      await act((b) => b.setState(make()))
      expect(await act((b) => b.setState(make()))).toHaveLength(1)
      // E o que estava guardado antes dele não vale mais.
      expect(await act('refresh')).toHaveLength(1)
      expect(await act('refresh')).toEqual([])
    }
  })

  it('cliente que não entende operações também não recebe de novo', async () => {
    const { board, act } = await open(component)
    const instance = live.server.registry.getComponent(board.componentId!) as unknown as { ws: GenericWebSocket }
    instance.ws.data.listOps = false
    await act('refresh')
    expect(await act('refresh')).toEqual([])
  })
})

it('componente comum: delta binário e reconexão', async () => {
  const { client, board, act } = await open(Board)
  await act('refresh')
  await act((b) => {
    b.state.nums = [4]
    b.sendBinaryDelta({ nums: [5] }, encode)
  })
  expect(await act((b) => void (b.state.nums = [4]))).toEqual([{ nums: [4] }])
  await act('refresh')
  // Um quadro binário de outro campo, com uma troca ainda na fila.
  await act((b) => {
    b.state.nums = [4]
    b.sendBinaryDelta({ title: 'x' }, encode)
  })
  expect(await act('refresh')).toMatchObject([{ nums: [1, 2, 3] }])
  await client.drop()
  await live.settle()
  expect(await act('refresh')).toHaveLength(1)
  expect(await act('refresh')).toEqual([])
  expect(board.state).toEqual(snapshot())
})

it('singleton: quem entra com uma alteração pendente no lugar fica igual aos outros', async () => {
  const { board, act } = await open(SharedBoard)
  await act('refresh')
  await act('refresh')
  const instance = live.server.registry.getComponent(board.componentId!) as unknown as Board
  instance.state.nums[0] = 50
  const late = await (await live.connect()).mount(SharedBoard)
  expect(late.state.nums).toEqual([50, 2, 3])
  await act('refresh')
  expect(late.state).toEqual(snapshot())
})

it('singleton em cluster: as telas daqui não recebem de novo, e o outro servidor continua igual', async () => {
  const cluster = memoryCluster()
  const { board, act } = await open(SharedBoard, { cluster: cluster('A') })
  const other = await testLive({ components: [SharedBoard], cluster: cluster('B') })
  try {
    await act('refresh')
    expect(await act('refresh')).toEqual([])
    // O estado guardado leva a alteração no lugar, que as telas daqui não têm.
    const instance = live.server.registry.getComponent(board.componentId!) as unknown as Board
    instance.state.nums[0] = 50
    instance.state.title = 'x'
    await live.settle()
    const late = await (await other.connect()).mount(SharedBoard)
    expect(late.state.nums).toEqual([50, 2, 3])
    instance.state.nums = [1, 2, 3]
    await late.waitFor((state) => state.nums[0] === 1)
    await live.settle()
    expect(board.state).toEqual(server(board))
  } finally {
    await other.close()
  }
})

it('um delta montado pelo componente, numa mensagem que não se junta à anterior', async () => {
  const { act } = await open(Board)
  await act('refresh')
  await act((b) => {
    b.setState({ nums: [5], obj: null })
    const { emit } = b as unknown as { emit(type: string, payload: unknown): void }
    emit.call(b, 'STATE_DELTA', { delta: { nums: [6], obj: { t: [], k: { z: 0 } } } })
    // A tela fica diferente do servidor de propósito, até a action seguinte.
  }).catch(() => {})
  await act((b) => b.setState({ nums: [5], obj: { t: [], k: { z: 0 } } }))
})

describe('ao acaso', () => {
  let seed = 1
  const int = (n: number) => {
    seed = (seed * 1664525 + 1013904223) % 4294967296
    return Math.floor((seed / 4294967296) * n)
  }
  const nums = () => Array.from({ length: int(4) }, () => int(3))
  const rows = () => Array.from({ length: int(4) }, (_, id) => ({ id, v: int(2) }))
  const obj = (): State['obj'] => ({ t: nums(), k: int(4) ? { z: int(2), deep: rows() } : { z: 1 } })
  const players = () =>
    Object.fromEntries(['a', 'b', 'c'].filter(() => int(4)).map((name) => [name, { inv: nums() }])) as State['players']

  async function mess(board: Board) {
    const { state } = board
    for (let i = int(6); i >= 0; i--) {
      const what = int(13)
      if (what === 0) state.nums = nums()
      else if (what === 1) state.rows = rows()
      else if (what === 2) board.setState({ obj: obj() })
      else if (what === 3) state.obj = obj()
      else if (what === 4) state.obj = null
      else if (what === 5) state.nums = null as never
      else if (what === 6) state.nums?.push(int(3))
      else if (what === 7 && state.obj) state.obj.t[0] = int(3)
      else if (what === 8 && state.rows[0]) state.rows[0].v = int(3)
      else if (what === 9) await new Promise((r) => setTimeout(r, 0))
      else if (what === 10) board.sendBinaryDelta({ nums: nums(), obj: obj() }, encode)
      else if (what === 11)
        (board as unknown as { emit(t: string, p: unknown): void }).emit('STATE_DELTA', { delta: { nums: nums() } })
      else board.setState({ nums: nums(), obj: obj(), players: players() })
    }
    // Nada fica alterado no lugar: daqui em diante as telas têm de estar iguais.
    const now = JSON.parse(JSON.stringify(state)) as State
    // O `emit` acima muda só o navegador, e trocar `null` por `null` não manda nada.
    now.nums ??= nums()
    board.setState({ nums: now.nums, rows: now.rows, obj: now.obj, players: now.players })
  }

  it.each([Board, SharedBoard])(
    'todas as telas iguais ao servidor em cada rodada (%#)',
    { timeout: 60_000 },
    async (component) => {
      for (seed = 1; seed < 50; ) {
        const start = seed
        const { client, board } = await open(component)
        const screens = [board]
        change = mess
        for (let round = 0; round < 40; round++) {
          const dice = int(12)
          if (dice === 0) await board.set('nums', nums())
          else if (dice === 1) await board.set('rows', []).catch(() => {})
          else if (dice === 2) await client.drop()
          else if (dice === 3 && component === SharedBoard && screens.length < 3) {
            const working = board.call('runAsync')
            const late = await (await live.connect()).mount(component)
            late.handle.setBinaryDecoder((bytes) => JSON.parse(new TextDecoder().decode(bytes)))
            screens.push(late)
            await working
          }
          await Promise.all(screens.map((screen) => screen.call('runAsync')))
          await board.call('runAsync')
          await live.settle()
          for (const screen of screens) expect([start, round, screen.state]).toEqual([start, round, server(board)])
        }
        await live.close()
        seed = start + 9
      }
    },
  )
})
