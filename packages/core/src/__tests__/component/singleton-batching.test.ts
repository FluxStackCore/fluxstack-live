// As mudanças de um singleton no mesmo tick saem juntas, escritas uma vez para todas as conexões (#81).
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { LiveComponent, type LiveComponentClass } from '../../component/LiveComponent'
import { MAX_QUEUE_SIZE } from '../../protocol/constants'
import { getBatcherStats, queuePreSerialized, resetBatcherStats } from '../../transport/WsSendBatcher'
import { deepAssign } from '../../utils/deepDiff'
import type { ComponentRegistry } from '../../component/ComponentRegistry'
import { startServer } from '../server/harness'
import { spyOnConsole } from '../helpers'
import { memoryCluster } from './memory-cluster'

type Row = { id: number; v: number }
interface State {
  n: number
  a: number
  b: unknown
  o: Record<string, unknown> | null
  rows: Row[]
}
class Shared extends LiveComponent<State> {
  static componentName = 'Shared'
  static singleton = true
  static updatableFields = ['n'] as const
  static publicActions = ['sameField', 'threeFields', 'bad', 'failAfterWrite'] as const
  static defaultState: State = {
    n: 0,
    a: 0,
    b: 0,
    o: { k: 1, l: 1 },
    rows: [1, 2, 3, 4, 5, 6].map((id) => ({ id, v: 0 })),
  }
  async sameField() {
    for (let i = 0; i < 10; i++) this.state.n++
    return this.state.n
  }
  threeFields() {
    this.state.n++
    this.state.a++
    this.state.b = 'x'
  }
  bad({ nested }: { nested: 'top' | 'nested' | 'list' | 'circular' }) {
    const circular: Record<string, unknown> = {}
    circular.self = circular
    this.state.a++
    if (nested === 'list') this.state.rows = [...this.state.rows, { id: 7, v: 10n as unknown as number }]
    else this.state.b = { top: 10n, nested: { deep: [{ x: 10n }] }, circular }[nested]
  }
  failAfterWrite() {
    this.state.n++
    throw new Error('recusada')
  }
  say(type: string) {
    this.emit(type, {})
  }
  setRow(id: number, v: number) {
    this.state.rows = this.state.rows.map((row) => (row.id === id ? { id, v } : row))
  }
}
/** Muda o estado quando alguém entra e quando a instância termina. */
class Counted extends Shared {
  static override componentName = 'Counted'
  protected override onClientJoin() {
    this.setRow(4, this.state.a++)
  }
  protected override onDisconnect() {
    this.state.a = -1
  }
}
/** Sem `deepDiff`, cada objeto trocado vai inteiro. */
class Whole extends Shared {
  static override componentName = 'Whole'
  static override $options = { deepDiff: false }
}

type App = Awaited<ReturnType<typeof startServer>>
type Client = Awaited<ReturnType<App['connect']>>
const apps: App[] = []
let consoleSpy: ReturnType<typeof spyOnConsole>
beforeEach(() => {
  consoleSpy = spyOnConsole()
})
afterEach(async () => {
  for (const app of apps.splice(0)) await app.server.shutdown()
  consoleSpy.restore()
})

async function start(component: LiveComponentClass = Shared, cluster?: ReturnType<ReturnType<typeof memoryCluster>>) {
  const app = await startServer({ components: [component], ...(cluster ? { cluster } : {}) })
  apps.push(app)
  return app
}
const json = <T>(value: T): T => JSON.parse(JSON.stringify(value))
/** O que a tela tem, aplicando as mensagens na ordem em que chegaram. */
function screen(client: Client): State {
  let state = {} as State
  for (const { type, payload } of client.received) {
    if (type === 'STATE_UPDATE') state = json(payload.state)
    if (type !== 'STATE_DELTA') continue
    const { rows, ...delta } = payload.delta
    deepAssign(state, delta)
    const ops = rows?.$list
    if (!ops) {
      if (rows) state.rows = rows
      continue
    }
    const kept = state.rows.filter(({ id }) => !ops.del?.includes(id))
    for (const row of ops.set ?? []) {
      const index = kept.findIndex(({ id }) => id === row.id)
      if (index === -1) kept.push(row)
      else kept[index] = row
    }
    state.rows = ops.order ? ops.order.map((id: number) => kept.find((row) => row.id === id)) : kept
  }
  return state
}
const types = (client: Client) => client.received.map((m) => m.type)
const deltas = (client: Client) => client.ofType('STATE_DELTA').map((m) => m.payload.delta)
const flush = () => new Promise((resolve) => setTimeout(resolve, 0))

/** Duas pessoas no singleton, e a instância para mudar o estado no meio de um tick. */
async function setup(component: LiveComponentClass = Shared, cluster?: ReturnType<ReturnType<typeof memoryCluster>>) {
  const app = await start(component, cluster)
  const open = async () => {
    const client = await app.connect()
    client.ws.data.listOps = true
    const id = await client.mount(component.componentName!)
    return { client, id }
  }
  const [{ client: ana, id }, { client: bia }] = [await open(), await open()]
  await flush()
  const shared = app.server.registry.getComponent(id) as unknown as Shared
  for (const client of [ana, bia]) vi.spyOn(client.ws, 'send')
  const clear = () => {
    for (const client of [ana, bia]) {
      client.received.splice(0, client.received.length, {
        type: 'STATE_UPDATE',
        payload: { state: json(shared.state) },
      })
      vi.mocked(client.ws.send).mockClear()
    }
  }
  clear()
  return { ...app, registry: app.server.registry, ana, bia, id, shared, clear }
}

describe('um tick, uma mensagem', () => {
  it.each([
    ['sameField', { n: 10 }],
    ['threeFields', { n: 1, a: 1, b: 'x' }],
  ])('%s', async (action, delta) => {
    const { ana, bia, id } = await setup()
    await ana.call(id, action)
    await flush()
    expect([deltas(ana), deltas(bia)]).toEqual([[delta], [delta]])
    expect(bia.ws.send).toHaveBeenCalledTimes(1)
  })

  it('a mudança chega antes da resposta da action, e antes do erro dela', async () => {
    const { ana, bia, id } = await setup()
    await ana.call(id, 'sameField')
    await ana.call(id, 'failAfterWrite')
    await flush()
    expect(types(ana).slice(1)).toEqual(['STATE_DELTA', 'ACTION_RESPONSE', 'STATE_DELTA', 'ERROR', 'ACTION_RESPONSE'])
    expect(types(bia).slice(1)).toEqual(['STATE_DELTA', 'STATE_DELTA'])
  })

  it('é escrita uma vez, com uma ou com três conexões', async () => {
    const { connect, bia, id, shared } = await setup()
    const written = vi.fn(() => 'valor')
    class Value {
      toJSON = written
    }
    const count = async () => {
      written.mockClear()
      shared.state.b = new Value()
      await flush()
      return written.mock.calls.length
    }
    const three = await connect()
    await three.mount('Shared')
    const withThree = await count()
    await three.close()
    await bia.unmount(id)
    expect(await count()).toBe(withThree)
  })

  it('uma mensagem do próprio componente, e a assinatura, saem na ordem em que foram pedidas', async () => {
    const { ana, bia, id, registry, shared } = await setup()
    shared.state.n = 1
    shared.say('AVISO')
    shared.state.n = 2
    ;(
      registry as unknown as { renewSignedState: ComponentRegistry['cleanup'] & ((id: string) => void) }
    ).renewSignedState(id)
    shared.state.n = 3
    await flush()
    for (const client of [ana, bia]) {
      expect(types(client).slice(1, 6)).toEqual([
        'STATE_DELTA',
        'AVISO',
        'STATE_DELTA',
        'STATE_SIGNATURE',
        'STATE_DELTA',
      ])
      expect(deltas(client)).toEqual([{ n: 1 }, { n: 2 }, { n: 3 }])
    }
  })

  it('remover e recriar uma chave no mesmo tick não deixa a antiga na tela', async () => {
    const { ana, bia, shared } = await setup()
    shared.state.o = { k: 1 }
    shared.state.o = { k: 1, l: { z: 1 } }
    shared.state.o = { l: { y: 1 } }
    shared.state.o = null
    shared.state.o = { l: { x: 1 } }
    await flush()
    for (const client of [ana, bia]) expect(screen(client)).toEqual(json(shared.state))
  })
})

describe('quem entra, sai ou perde mensagens no meio do tick', () => {
  it('quem entra em qualquer instante fica igual aos outros, com listas por operações', async () => {
    const { ana, bia, shared, connect } = await setup(Counted)
    for (let wait = 0; wait < 40; wait++) {
      const late = await connect()
      late.ws.data.listOps = true
      const mounting = late.mount('Counted')
      for (let i = 0; i < wait; i++) await Promise.resolve()
      shared.setRow(1, wait)
      shared.state.n++
      await Promise.resolve()
      shared.setRow(2, wait)
      await mounting
      shared.setRow(3, wait)
      await flush()
      for (const client of [ana, bia, late]) expect([wait, screen(client)]).toEqual([wait, json(shared.state)])
      await late.close()
    }
    expect(JSON.stringify(deltas(bia))).toContain('$list')
  })

  it('quem saiu não recebe o que mudou depois', async () => {
    const { ana, bia, id, registry, shared } = await setup()
    shared.state.n = 1
    registry.unmountComponent(id, bia.ws)
    shared.state.n = 2
    await flush()
    expect(deltas(bia)).toEqual([{ n: 1 }])
    expect(deltas(ana)).toEqual([{ n: 1 }, { n: 2 }])
  })

  it('quem perdeu a mensagem por fila cheia recebe o estado inteiro, e não fica para trás', async () => {
    const { ana, bia, shared } = await setup()
    resetBatcherStats()
    shared.setRow(1, 1)
    for (let i = 0; i < MAX_QUEUE_SIZE; i++) queuePreSerialized(bia.ws, '{"type":"ROOM_EVENT"}')
    expect(getBatcherStats().droppedBackpressure).toBe(1)
    await Promise.resolve()
    shared.state.n = 5
    shared.setRow(2, 2)
    await flush()
    shared.setRow(3, 3)
    await flush()
    for (const client of [ana, bia]) expect(screen(client)).toEqual(json(shared.state))
  })

  it('o estado inteiro pedido por um não esconde dele as mudanças seguintes do tick', async () => {
    const { ana, bia, id, shared } = await setup()
    shared.setRow(1, 1)
    const asking = bia.send({ type: 'COMPONENT_SYNC', componentId: id })
    shared.setRow(2, 2)
    await asking
    await flush()
    for (const client of [ana, bia]) expect(screen(client)).toEqual(json(shared.state))
  })
})

describe('valor que não vira JSON', () => {
  it.each(['top', 'nested', 'list', 'circular'])('%s: a action falha, e o que mudou antes chega', async (nested) => {
    const { ana, bia, id, shared } = await setup()
    const response = await ana.call(id, 'bad', { nested })
    expect(response).toMatchObject({ success: false, error: expect.stringMatching(/BigInt|circular/i) })
    await flush()
    expect(deltas(bia)).toEqual([{ a: 1 }])
    shared.setState({ b: 0, rows: [{ id: 1, v: 9 }] })
    await flush()
    for (const client of [ana, bia]) expect(screen(client)).toEqual(json(shared.state))
  })

  it('o que deixa de ser JSON depois de atribuído não leva os outros campos junto', async () => {
    const { bia, shared } = await setup()
    shared.state.n = 1
    shared.state.b = { x: 1 }
    ;(shared.state.b as Record<string, unknown>).x = 10n
    shared.state.a = 1
    await flush()
    expect(deltas(bia)).toEqual([{ n: 1, a: 1 }])
  })

  it('o mesmo objeto em dois lugares não é circular', async () => {
    const { bia, shared } = await setup()
    const item = { x: 1 }
    shared.state.b = { first: item, second: [item, new Date(0)] }
    await flush()
    expect(deltas(bia)).toEqual([{ b: { first: item, second: [item, '1970-01-01T00:00:00.000Z'] } }])
  })
})

describe('em cluster', () => {
  /** Ana e Bia no servidor A, que é o dono; Caio no B. */
  async function clustered(component: LiveComponentClass = Shared) {
    const cluster = memoryCluster()
    const calls: string[] = []
    const real = cluster('A')
    const a = await setup(component, {
      ...real,
      saveState(...args) {
        calls.push('saveState')
        return real.saveState(...args)
      },
      saveSingletonState(...args) {
        calls.push('saveSingletonState')
        return real.saveSingletonState(...args)
      },
      publishDelta(...args) {
        calls.push('publishDelta')
        return real.publishDelta(...args)
      },
      onActionForward: (handler) =>
        real.onActionForward(async (request) => {
          const response = await handler(request)
          calls.push('response')
          return response
        }),
    })
    const b = await start(component, cluster('B'))
    const caio = await b.connect()
    await caio.mount(component.componentName!)
    calls.length = 0
    return { ...a, b, caio, cluster, calls }
  }

  it('dez escritas são uma publicação, com o estado guardado antes', async () => {
    const { ana, caio, id, calls, cluster } = await clustered()
    await ana.call(id, 'sameField')
    expect(calls).toEqual(['saveState', 'saveSingletonState', 'publishDelta'])
    expect(cluster.states.get(id)?.state).toMatchObject({ n: 10 })
    await vi.waitFor(() => expect(deltas(caio)).toEqual([{ n: 10 }]))
  })

  it('a chamada de outro servidor é respondida depois de a mudança ser publicada', async () => {
    const { caio, id, calls } = await clustered()
    expect((await caio.call(id, 'sameField')).result).toBe(10)
    await caio.send({ type: 'PROPERTY_UPDATE', componentId: id, property: 'n', payload: { value: 1 } })
    expect(calls.filter((call) => !call.startsWith('save'))).toEqual([
      'publishDelta',
      'response',
      'publishDelta',
      'response',
    ])
  })

  it('com todas as conexões já fechadas, a mudança chega ao outro servidor', async () => {
    const { ana, bia, caio, shared } = await clustered()
    for (const { ws } of [ana, bia]) (ws as { readyState: number }).readyState = 3
    shared.state.n = 7
    await vi.waitFor(() => expect(deltas(caio)).toEqual([{ n: 7 }]))
  })

  it('a última conexão sai logo depois da mudança: ela fica guardada', async () => {
    const { ana, bia, id, registry, shared, cluster, calls } = await clustered()
    shared.state.n = 7
    registry.unmountComponent(id, bia.ws)
    registry.unmountComponent(id, ana.ws)
    expect(calls).toContain('publishDelta')
    await vi.waitFor(() => expect(cluster.owners.get('Shared')?.instanceId).not.toBe('A'))
    expect(cluster.singletonStates.get('Shared')).toMatchObject({ n: 7 })
  })

  it('o que a instância muda ao terminar ainda chega ao outro servidor', async () => {
    const { ana, bia, caio } = await clustered(Counted)
    await ana.close()
    await bia.close()
    await vi.waitFor(() => expect(deltas(caio).at(-1)).toEqual({ a: -1 }))
  })

  it('o servidor que para publica o que ainda não tinha saído', async () => {
    const { server, shared, cluster } = await clustered()
    shared.state.n = 7
    await server.shutdown()
    expect(cluster.singletonStates.get('Shared')).toMatchObject({ n: 7 })
  })

  it('posse perdida com uma mudança pendente: ela não vai por cima do estado do novo dono', async () => {
    const { ana, id, shared, cluster, calls } = await clustered()
    const theirs = { ...json(Shared.defaultState), n: 100 }
    cluster.owners.set('Shared', { instanceId: 'C', componentId: id })
    cluster.states.set(id, { instanceId: 'C', state: theirs })
    cluster.singletonStates.set('Shared', theirs)
    shared.state.n = 1
    cluster.lost.get('A')!('Shared')
    shared.state.n = 2
    await vi.waitFor(() => expect(screen(ana)).toEqual(theirs))
    expect(calls).toEqual([])
    expect(cluster.states.get(id)?.state).toEqual(theirs)
    expect(cluster.singletonStates.get('Shared')).toEqual(theirs)
  })

  it.each([Shared, Whole])('o outro servidor mostra o que o dono tem, com ou sem deepDiff (%#)', async (component) => {
    const { b, caio, shared } = await clustered(component)
    shared.state.o = { k: 1, l: 2, m: 3 }
    shared.state.o = { l: 5 }
    shared.state.n = 1
    shared.state.o = { l: 6, z: { y: 1 } }
    await vi.waitFor(() => expect(screen(caio).o).toMatchObject({ l: 6, z: { y: 1 } }))
    // Quem monta lá recebe o estado que aquele servidor formou com os deltas.
    const dora = await b.connect()
    await dora.mount(component.componentName!)
    expect(screen(dora)).toEqual(json(shared.state))
  })
})

describe('mudanças ao acaso', () => {
  it.each([Shared, Whole])('todas as telas terminam iguais ao servidor (%#)', async (component) => {
    let seed = 7
    const int = (n: number) => {
      seed = (seed * 1103515245 + 12345) & 0x7fffffff
      return Math.floor((seed / 0x7fffffff) * n)
    }
    const cluster = memoryCluster()
    const { ana, bia, shared, connect } = await setup(component, cluster('A'))
    const alone = await setup(component)
    const b = await start(component, cluster('B'))
    await (await b.connect()).mount(component.componentName!)
    const object = () =>
      Object.fromEntries(['k', 'l', 'm'].filter(() => int(3)).map((k) => [k, int(2) ? int(3) : { [k]: int(3) }]))
    const rows = () => Array.from({ length: int(7) }, (_, id) => ({ id: int(2) ? id : id + 10, v: int(2) }))
    for (let step = 0; step < 300; step++) {
      for (const target of [shared, alone.shared]) {
        for (let i = int(5); i >= 0; i--) {
          const what = int(7)
          if (what === 0) target.state.n = int(5)
          else if (what === 1) target.state.o = object()
          else if (what === 2) target.setState({ o: object(), a: int(3) })
          else if (what === 3) target.state.o = null
          else if (what === 4) target.state.rows = rows()
          else if (what === 5) target.say('AVISO')
          else await Promise.resolve()
        }
      }
      const late = step % 20 === 0 ? await connect() : null
      if (late) {
        late.ws.data.listOps = true
        await late.mount(component.componentName!)
      }
      // Sem deepDiff o navegador faz merge e guarda as chaves que saíram, hoje e antes: zera o campo.
      if (component === Whole) for (const target of [shared, alone.shared]) target.setState({ o: null })
      await flush()
      for (const client of [ana, bia, ...(late ? [late] : [])]) {
        expect([step, screen(client)]).toEqual([step, json(shared.state)])
      }
      for (const client of [alone.ana, alone.bia]) {
        expect([step, screen(client)]).toEqual([step, json(alone.shared.state)])
      }
      await late?.close()
    }
    const dora = await b.connect()
    await vi.waitFor(async () => {
      await dora.mount(component.componentName!)
      expect(screen(dora)).toEqual(json(shared.state))
    })
    // São 300 rodadas: leva uns 4 s, perto demais do limite padrão de 5 s.
  }, 30_000)
})
