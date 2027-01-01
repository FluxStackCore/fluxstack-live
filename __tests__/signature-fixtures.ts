// Componentes e ferramentas dos testes da assinatura renovada como remendo (#60).
import { LiveComponent } from '../packages/core/src/component/LiveComponent'
import type { ClientTransport, ClientTransportHandlers } from '../packages/client/src/transports'

const WORDS = 'casa rio mesa pedra vento noite livro porta janela fogo água lua 😀 🎉 café ação "aspas" \\ 日本'.split(
  ' ',
)
/** Sequência fixa: o teste é o mesmo a cada execução. */
export function random(seed = 7) {
  let value = seed
  const next = () => {
    value = (value * 1103515245 + 12345) & 0x7fffffff
    return (value >> 8) / 0x800000
  }
  const int = (max: number) => Math.floor(next() * max)
  const text = (words = 9) => Array.from({ length: words }, () => WORDS[int(WORDS.length)]).join(' ')
  return { int, text }
}

export interface Item {
  id: number
  user: string
  text: string
}
export interface ItemsState {
  items: Item[]
  title: string
}

export const makeItems = (n: number, seed?: number): Item[] => {
  const { int, text } = random(seed)
  return Array.from({ length: n }, (_, id) => ({ id, user: `user-${id % 7}`, text: `${text()} ${int(1e9)}` }))
}

export class Items extends LiveComponent<ItemsState> {
  static componentName = 'Items'
  static defaultState: ItemsState = { items: [], title: '' }
  static publicActions = ['seed', 'edit', 'replaceAll', 'rename', 'renameInPlaceToo'] as const
  seed(p: { n: number }) {
    this.state.items = makeItems(p.n)
  }
  edit(p: { id: number; text: string }) {
    this.state.items = this.state.items.map((item) => (item.id === p.id ? { ...item, text: p.text } : item))
  }
  replaceAll(p: { seed: number }) {
    this.state.items = makeItems(this.state.items.length, p.seed)
  }
  rename(p: { title: string }) {
    this.state.title = p.title
  }
  /** O item muda no lugar: o navegador não recebe a troca, mas o estado assinado a tem. */
  renameInPlaceToo(p: { title: string }) {
    this.state.items[0]!.text = p.title
    this.state.title = p.title
  }
}

export class SharedItems extends Items {
  static componentName = 'SharedItems'
  static singleton = true
}

/** Uma mensagem do servidor ou do navegador, já lida. */
export interface Message {
  type: string
  componentId?: string
  payload?: any
}

/** Vê o que passa por um transporte; `lose` decide o que se perde no caminho até o cliente. */
export function watched(inner: ClientTransport, received: Message[], sent: Message[], lose?: (m: Message) => boolean) {
  const open = inner.open.bind(inner)
  const send = inner.send.bind(inner)
  inner.open = (handlers: ClientTransportHandlers) =>
    open({
      ...handlers,
      onMessage: (data: string | ArrayBuffer) => {
        if (typeof data !== 'string') return handlers.onMessage(data)
        const messages = [JSON.parse(data)].flat() as Message[]
        const arrived = messages.filter((m) => !lose?.(m))
        received.push(...arrived)
        for (const m of arrived) handlers.onMessage(JSON.stringify(m))
      },
    })
  inner.send = (data: string | ArrayBuffer) => {
    if (typeof data === 'string') sent.push(JSON.parse(data) as Message)
    return send(data)
  }
  return inner
}

export const signaturesIn = (messages: Message[]) => messages.filter((m) => m.type === 'STATE_SIGNATURE')
export const patchesIn = (messages: Message[]) => signaturesIn(messages).filter((m) => m.payload.patch)
export const bytesOf = (messages: Message[]) =>
  messages.reduce((sum, m) => sum + Buffer.byteLength(JSON.stringify(m)), 0)

/** `localStorage` com limite, contado como os navegadores contam. */
export class QuotaStorage implements Storage {
  readonly items = new Map<string, string>()
  constructor(public quota = Number.POSITIVE_INFINITY) {}
  get length() {
    return this.items.size
  }
  get used() {
    let used = 0
    for (const [key, value] of this.items) used += key.length + value.length
    return used
  }
  key(i: number) {
    return [...this.items.keys()][i] ?? null
  }
  getItem(key: string) {
    return this.items.get(key) ?? null
  }
  setItem(key: string, value: string) {
    const old = this.items.get(key)
    const after = this.used - (old === undefined ? 0 : key.length + old.length) + key.length + value.length
    if (after > this.quota) throw new Error('QuotaExceededError')
    this.items.set(key, value)
  }
  removeItem(key: string) {
    this.items.delete(key)
  }
  clear() {
    this.items.clear()
  }
}
