// #50, de ponta a ponta e ao acaso: servidor e clientes de verdade, com tudo o que muda uma lista
// no navegador misturado. Trocas e alterações no lugar, campo que vira `null` ou objeto e volta,
// delta binário, mensagem que não vira JSON, delta montado à mão, escrita do navegador (aceita e
// recusada), pedido de estado inteiro, queda, gente entrando e saindo, cliente antigo no meio.
// Depois de cada rodada, toda tela tem de estar igual ao servidor, e nenhuma pode ter precisado
// pedir o estado inteiro para isso.
import { afterEach, expect, it } from 'vitest'
import { LiveComponent } from '../../packages/core/src/component/LiveComponent'
import { LiveComponentHandle } from '../../packages/client/src/component'
import { testLive, type TestClient, type TestLive } from '../../packages/client/src/testing'

type Item = { id: number | string; n: number; when?: Date; sub?: { a?: number | undefined; b: number[] } | undefined }
type Field = Item[] | null | { error: string }
type State = { items: Field; other: Field; title: string; big: number | bigint }

const rng = (seed: number) => () => {
  seed = (seed * 1664525 + 1013904223) % 4294967296
  return seed / 4294967296
}
let rand = rng(1)
let next = 0
const pick = (n: number) => Math.floor(rand() * n)
const weird = ['__proto__', 'constructor', '1', '2', 'a b', '\u2028', '\ud800', '']
const fresh = (list: Item[]): Item => {
  let id: number | string = pick(4)
    ? next++
    : pick(2)
      ? String(next++)
      : pick(3)
        ? (weird[pick(weird.length)] as string)
        : -next++ / 7
  if (list.some((i) => i.id === id)) id = next++
  return { id, n: pick(4), when: new Date(pick(3)), sub: { a: pick(2) ? undefined : 1, b: [pick(3), Number.NaN] } }
}
const encode = (delta: unknown) => new TextEncoder().encode(JSON.stringify(delta))

class Fuzz extends LiveComponent<State> {
  static componentName = 'Fuzz'
  static defaultState: State = { items: [], other: [], title: '', big: 0 }
  static updatableFields = ['items'] as const
  static publicActions = ['go', 'bin'] as const

  /** A lista que havia antes de o campo virar `null` ou um objeto: é para ela que ele volta. */
  private kept: Record<string, Item[]> = {}
  private back(key: 'items' | 'other'): Item[] {
    return (this.kept[key] ?? []).map((item) => ({ ...item }))
  }

  async go({ steps, pause }: { steps: number; pause: boolean }) {
    for (let i = 0; i < steps; i++) {
      const key = pick(3) ? 'items' : 'other'
      const value = this.state[key]
      if (!Array.isArray(value)) {
        // O campo estava em `null` ou num objeto de erro: volta a ser lista.
        const list = this.back(key)
        this.state[key] = pick(2) ? list : [...list, fresh(list)]
        continue
      }
      const l = value
      const at = pick(l.length || 1)
      const k = pick(16)
      if (k === 0) l.push(fresh(l))
      else if (k === 1) l.splice(at, 1)
      else if (k === 2 && l[at]) l[at].n = pick(3)
      else if (k === 3) l.reverse()
      else if (k === 4) l.splice(at, 0, fresh(l))
      else if (k === 5 && l[at]) l[at].sub = undefined
      else if (k === 6 && l[at]?.when instanceof Date) l[at].when.setTime(pick(3))
      else if (k === 7) this.setState({ [key]: l.filter((_, j) => j !== at), title: `t${pick(9)}` } as Partial<State>)
      else if (k === 8 && pick(6) === 0) this.state[key] = []
      else if (k === 9) this.state[key] = [...l, fresh(l)]
      else if (k === 10) {
        this.kept[key] = l.map((item) => ({ ...item }))
        this.state[key] = pick(2) ? null : { error: 'fora do ar' }
      } else if (k === 11) {
        // Esta mensagem não vira JSON e se perde; a seguinte desfaz o BigInt.
        // (Num singleton o envio é na hora e lança aqui mesmo.)
        try {
          this.setState({ [key]: [...l, fresh(l)], big: 10n } as Partial<State>)
        } catch {}
        this.state.big = 0
      } else if (k === 12 && pick(3) === 0) this.emit('STATE_DELTA', { delta: { [key]: l.slice(0, at) } })
      else if (l[at]) this.state[key] = l.map((x, j) => (j === at ? { ...x, n: pick(3) } : x))
      if (pause && pick(2)) await new Promise((r) => setTimeout(r, 0))
      const now = this.state[key]
      if (pick(2) && Array.isArray(now)) this.state[key] = [...now]
    }
    // Sem alteração no lugar pendente ao fim da action: daqui em diante todos têm de estar iguais.
    for (const key of ['items', 'other'] as const) {
      const now = this.state[key]
      this.state[key] = Array.isArray(now) ? [...now] : this.back(key)
    }
    this.state.big = 0
  }
  async bin() {
    await new Promise((r) => setTimeout(r, 0))
    const items = Array.isArray(this.state.items) ? this.state.items : []
    this.sendBinaryDelta({ items: [...items, fresh(items)] }, encode)
  }
}
class SharedFuzz extends Fuzz {
  static componentName = 'SharedFuzz'
  static singleton = true
}

let live: TestLive
afterEach(() => live?.close())

interface User {
  client: TestClient
  handle: LiveComponentHandle<State>
}

it.each([
  ['Fuzz', 1],
  ['Fuzz', 2],
  ['SharedFuzz', 3],
  ['SharedFuzz', 4],
  ['SharedFuzz', 5],
] as const)('%s, semente %i: 60 rodadas', { timeout: 60_000 }, async (name, seed) => {
  rand = rng(seed)
  next = 0
  live = await testLive({ components: [Fuzz, SharedFuzz] })

  /** Pedidos de estado inteiro que partiram dos clientes por conta própria: uma operação não encaixou. */
  let outOfStep = 0
  let deliberate = false
  const join = async (old = false): Promise<User> => {
    const client = await live.connect()
    const send = client.connection.sendMessage.bind(client.connection)
    client.connection.sendMessage = (message) => {
      if (message.type === 'COMPONENT_SYNC' && !deliberate) outOfStep++
      return send(message)
    }
    if (old) {
      // Cliente da 0.12.2: não diz que entende operações.
      const original = client.connection.sendMessageAndWait.bind(client.connection)
      client.connection.sendMessageAndWait = (message, timeout) => {
        if ('payload' in message && message.payload && typeof message.payload === 'object') {
          delete (message.payload as { listOps?: boolean }).listOps
        }
        return original(message, timeout)
      }
    }
    const handle = new LiveComponentHandle<State>(client.connection, name, { autoMount: false })
    await handle.mount()
    handle.setBinaryDecoder((bytes) => JSON.parse(new TextDecoder().decode(bytes)) as Partial<State>)
    return { client, handle }
  }
  const users = [await join()]
  const call = (user: User, action: string, payload?: unknown) => user.handle.call(action, payload).catch(() => {})

  for (let round = 0; round < 60; round++) {
    const user = users[pick(users.length)] as User
    const work = call(user, 'go', { steps: 1 + pick(5), pause: !!pick(2) })
    const dice = pick(14)
    if (dice === 0 && users.length < 4) users.push(await join(name === 'SharedFuzz' && pick(3) === 0))
    if (dice === 1 && users.length > 1) {
      await work
      users.splice(users.indexOf(user), 1)
      user.client.close()
    }
    if (dice === 2 && user.handle.componentId) {
      deliberate = true
      await user.client.connection.sendMessage({ type: 'COMPONENT_SYNC', componentId: user.handle.componentId })
      deliberate = false
    }
    if (dice === 3 && user.handle.componentId) {
      const write = {
        type: 'PROPERTY_UPDATE',
        componentId: user.handle.componentId,
        payload: { value: [{ id: 1, n: 1 }] },
      }
      // Aceita em `items`, recusada em `other`.
      await user.client.connection
        .sendMessageAndWait({ ...write, property: pick(2) ? 'items' : 'other' } as never)
        .catch(() => {})
    }
    if (dice === 4) {
      await work
      await live.settle()
      await (users[0] as User).client.drop()
    }
    await work
    if (dice === 5 && name === 'Fuzz') await call(users[0] as User, 'bin')
    // Uma action sem passos em cada componente: reatribui as listas, e nada fica pendente.
    for (const each of name === 'Fuzz' ? users : [users[0] as User]) await call(each, 'go', { steps: 0, pause: false })
    await live.settle()
    for (const each of users) {
      const state = live.server.registry.getComponent(each.handle.componentId ?? '')?.getSerializableState()
      expect(each.handle.state, `rodada ${round}`).toEqual(JSON.parse(JSON.stringify(state)))
    }
    // Igual no fim não basta: uma tela que saiu do passo e pediu o estado inteiro também acaba igual.
    expect(outOfStep, `rodada ${round}: operação que não encaixou`).toBe(0)
  }
})
