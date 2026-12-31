// #50, regressões da revisão. A causa comum: o navegador mudou o campo por um caminho que não
// atualizou o que o servidor guarda como "enviado por último", e a operação seguinte foi calculada
// sobre uma lista que o navegador não tinha. Cada teste é um desses caminhos.
import { afterEach, describe, expect, it } from 'vitest'
import { LiveComponent } from '../../packages/core/src/component/LiveComponent'
import { LiveComponentHandle } from '../../packages/client/src/component'
import { testLive, type TestClient, type TestComponent, type TestLive } from '../../packages/client/src/testing'

type Item = { id: number | string; t: string }
const seed = (n = 6): Item[] => Array.from({ length: n }, (_, i) => ({ id: i, t: `t${i}` }))
interface State {
  items: Item[] | null | { error: string }
  total: number | bigint
}

class Rows extends LiveComponent<State> {
  static componentName = 'Rows'
  static defaultState: State = { items: [], total: 0 }
  static updatableFields = ['total'] as const
  static publicActions = [
    'seed',
    'edit',
    'fail',
    'reload',
    'replace',
    'editWithBigInt',
    'zero',
    'jsonThenBinary',
    'byHand',
    'editInPlace',
  ] as const
  private get list() {
    return this.state.items as Item[]
  }
  seed() {
    this.state.items = seed()
  }
  replace({ items }: { items: Item[] }) {
    this.state.items = items
  }
  edit({ id, t }: { id: number; t: string }) {
    this.state.items = this.list.map((i) => (i.id === id ? { ...i, t } : i))
  }
  fail() {
    this.state.items = { error: 'fora do ar' }
  }
  /** "Carregando" e depois o resultado. */
  async reload() {
    const rows = this.list
    this.state.items = null
    await new Promise((r) => setTimeout(r, 5))
    this.state.items = [...rows, { id: 99, t: 'novo' }]
  }
  /** A mensagem desta troca não vira JSON e é descartada no envio. */
  editWithBigInt({ id, t }: { id: number; t: string }) {
    this.setState({ items: this.list.map((i) => (i.id === id ? { ...i, t } : i)), total: 10n })
  }
  zero() {
    this.state.total = 0
  }
  /** Duas trocas da lista no mesmo instante: a primeira em JSON, a segunda em binário. */
  jsonThenBinary() {
    this.edit({ id: 5, t: 'json' })
    const items = this.list.map((i) => (i.id === 1 ? { ...i, t: 'binario' } : i))
    this.sendBinaryDelta({ items }, (d) => new TextEncoder().encode(JSON.stringify(d)))
  }
  /** O componente monta o próprio delta, sem passar pelo estado. */
  byHand({ items }: { items: Item[] }) {
    this.edit({ id: 0, t: 'antes' })
    this.emit('STATE_DELTA', { delta: { items } })
  }
  editInPlace({ id, t }: { id: number; t: string }) {
    const item = this.list.find((i) => i.id === id)
    if (item) item.t = t
  }
}
class SharedRows extends Rows {
  static componentName = 'SharedRows'
  static singleton = true
}
/** Reatribui e altera no lugar quando alguém entra, antes de o estado da montagem sair. */
class JoinRows extends Rows {
  static componentName = 'JoinRows'
  static singleton = true
  protected override onClientJoin() {
    this.state.items = seed()
    ;(this.state.items as Item[])[1]!.t = 'no lugar'
  }
}

let live: TestLive
afterEach(() => live?.close())

const onServer = (c: { componentId: string | null }) =>
  JSON.parse(
    JSON.stringify((live.server.registry.getComponent(c.componentId ?? '')?.getSerializableState() as State).items),
  ) as unknown

async function expectEqual(c: TestComponent<State>) {
  await live.settle()
  expect(c.state.items).toEqual(onServer(c))
}

/** Cliente da 0.12.2: não diz que entende operações. */
async function mountAsOldClient(client: TestClient, name: string) {
  const { connection } = client
  const original = connection.sendMessageAndWait.bind(connection)
  connection.sendMessageAndWait = (message, timeout) => {
    if ('payload' in message && message.payload && typeof message.payload === 'object') {
      delete (message.payload as { listOps?: boolean }).listOps
    }
    return original(message, timeout)
  }
  const handle = new LiveComponentHandle<State>(connection, name, { autoMount: false })
  await handle.mount()
  return handle
}

describe.each([
  ['Rows', Rows],
  ['SharedRows', SharedRows],
] as const)('%s: o campo muda por um caminho que não é uma troca de lista', (_name, Component) => {
  async function start() {
    live = await testLive({ components: [Rows, SharedRows, JoinRows] })
    const c = await (await live.connect()).mount(Component)
    await c.call('seed')
    await c.call('edit', { id: 2, t: 'já por operações' })
    await live.settle()
    return c
  }

  it('lista, objeto de erro, lista: o campo volta a ser a lista, sem um $list dentro do objeto', async () => {
    const c = await start()
    await c.call('fail')
    expect(c.state.items).toEqual({ error: 'fora do ar' })
    const items = seed()
    items[0]!.t = 'x'
    await c.call('replace', { items })
    await expectEqual(c)
    for (let i = 0; i < 5; i++) await c.call('edit', { id: i, t: `v${i}` })
    await expectEqual(c)
    expect(Array.isArray(c.state.items)).toBe(true)
  })

  it('lista, null ("carregando"), lista: quando a action termina a lista já chegou', async () => {
    const c = await start()
    await c.call('reload')
    expect(c.state.items).toEqual(onServer(c))
    expect(c.state.items).toHaveLength(7)
  })

  it('mensagem que não vira JSON (BigInt) não conta como enviada: a troca seguinte acerta a tela', async () => {
    const c = await start()
    await c.call('editWithBigInt', { id: 1, t: 'perdido no envio' }).catch(() => {})
    await c.call('zero')
    await c.call('replace', { items: (onServer(c) as Item[]).map((i) => (i.id === 2 ? { ...i, t: 'z' } : i)) })
    await expectEqual(c)
    expect((c.state.items as Item[])[1]?.t).toBe('perdido no envio')
  })

  it('troca em JSON e delta binário da mesma lista no mesmo instante', async () => {
    const c = await start()
    c.handle.setBinaryDecoder((bytes) => JSON.parse(new TextDecoder().decode(bytes)) as Partial<State>)
    await c.call('jsonThenBinary')
    await live.settle()
    await c.call('edit', { id: 1, t: 't1' })
    await expectEqual(c)
  })

  it('componente que emite o próprio STATE_DELTA com a lista', async () => {
    const c = await start()
    const byHand = seed(4).map((i) => ({ ...i, t: 'à mão' }))
    await c.call('byHand', { items: byHand })
    await live.settle()
    expect(c.state.items).toEqual(byHand)
    // O servidor tem outra lista; a próxima troca tem de levar a dele inteira.
    await c.call('edit', { id: 3, t: 'depois' })
    await expectEqual(c)
  })

  it('o navegador tenta gravar a lista e é recusado: a troca seguinte vai inteira', async () => {
    const c = await start()
    const deltas: unknown[] = []
    c.onStateChange((_state, delta) => delta && deltas.push(delta))
    await expect(c.set('items', [{ id: 'falso', t: 'x' }])).rejects.toThrow()
    await c.call('edit', { id: 3, t: 'depois' })
    await expectEqual(c)
    expect(Array.isArray((deltas.at(-1) as { items: unknown }).items)).toBe(true)
  })
})

describe('singleton', () => {
  it('cliente antigo entra, recebe uma troca inteira e sai: as operações seguintes partem dessa troca', async () => {
    live = await testLive({ components: [SharedRows] })
    const current = await (await live.connect()).mount(SharedRows)
    await current.call('seed')
    await live.settle()
    const old = await live.connect()
    await mountAsOldClient(old, 'SharedRows')
    await current.call('edit', { id: 1, t: 'marcado' }) // vai inteira, por causa do cliente antigo
    old.close()
    await live.settle()

    await current.call('edit', { id: 1, t: 't1' }) // desfaz: igual ao que havia antes de o antigo entrar
    await expectEqual(current)
    expect((current.state.items as Item[])[1]?.t).toBe('t1')
    await current.call('edit', { id: 3, t: 'outra' })
    await expectEqual(current)
  })

  it('onClientJoin reatribui e altera no lugar antes de o estado da montagem sair', async () => {
    live = await testLive({ components: [JoinRows] })
    const c = await (await live.connect()).mount(JoinRows)
    await live.settle()
    expect((c.state.items as Item[])[1]?.t).toBe('no lugar')
    await c.call('edit', { id: 1, t: 't1' })
    await expectEqual(c)
  })

  it('cinco telas: null e lista de novo não custam nenhum estado inteiro', async () => {
    live = await testLive({ components: [SharedRows] })
    const all: TestComponent<State>[] = []
    for (let i = 0; i < 5; i++) all.push(await (await live.connect()).mount(SharedRows))
    await all[0]!.call('seed')
    await live.settle()
    let whole = 0
    for (const c of all) c.onStateChange((_state, delta) => void (delta === null && whole++))
    await all[0]!.call('reload')
    for (const c of all) await expectEqual(c)
    expect(whole).toBe(0)
  })
})

describe('navegador fora do passo', () => {
  it('uma rajada de 30 operações que não encaixam pede o estado inteiro uma vez só', async () => {
    live = await testLive({ components: [Rows] })
    const ana = await live.connect()
    const c = await ana.mount(Rows)
    await c.call('seed')
    await c.call('edit', { id: 0, t: 'a' })
    await live.settle()

    let asked = 0
    const send = ana.connection.sendMessage.bind(ana.connection)
    ana.connection.sendMessage = (message) => {
      if (message.type === 'COMPONENT_SYNC') asked++
      return send(message)
    }
    const deliver = (delta: unknown) =>
      (c.handle as unknown as { handleServerMessage(m: unknown): void }).handleServerMessage({
        type: 'STATE_DELTA',
        componentId: c.componentId,
        payload: { delta },
      })
    for (let i = 0; i < 30; i++) deliver({ items: { $list: { del: [i], len: 40 + i } } })
    expect(asked).toBe(1)

    await c.waitFor(() => asked === 1)
    await expectEqual(c)
    // Chegou o estado inteiro: se sair do passo outra vez, pede de novo.
    deliver({ items: { $list: { len: 99 } } })
    expect(asked).toBe(2)
    await expectEqual(c)
  })
})
