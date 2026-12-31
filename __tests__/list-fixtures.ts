// Componentes dos testes de listas por operação (#50): cada action é um jeito de mexer numa lista
// que funciona na 0.12.2 e tem de continuar funcionando.
import { LiveComponent } from '../packages/core/src/component/LiveComponent'

export interface Msg {
  id: number | string
  user: string
  text: string
  done?: boolean
}

export const make = (id: number): Msg => ({
  id,
  user: `user-${id % 7}`,
  text: `mensagem número ${id} com um texto de tamanho comum de chat`,
})

export interface ChatState {
  messages: Msg[]
  title: string
  loose: unknown[]
}

export class Chat extends LiveComponent<ChatState> {
  static componentName = 'Chat'
  static defaultState: ChatState = { messages: [], title: '', loose: [] }
  static updatableFields = ['messages', 'title'] as const
  static publicActions = [
    'seed',
    'add',
    'addTwo',
    'edit',
    'remove',
    'addCapped',
    'reverse',
    'burst',
    'editInPlaceThenCopy',
    'pushThenCopy',
    'reverseInPlaceThenCopy',
    'sortInPlaceThenCopy',
    'copyThenEditInPlace',
    'editInPlaceOnly',
    'undoInPlaceThenCopy',
    'pushInPlaceOnly',
    'popInPlaceThenCopy',
    'copy',
    'setIds',
    'viaSetState',
    'binaryTitle',
    'binaryMessages',
    'setLoose',
    'rename',
  ] as const

  private next(): number {
    return this.state.messages.reduce((max, m) => (typeof m.id === 'number' && m.id > max ? m.id : max), -1) + 1
  }

  seed({ n }: { n: number }) {
    this.state.messages = Array.from({ length: n }, (_, i) => make(i))
  }
  add() {
    this.state.messages = [...this.state.messages, make(this.next())]
  }
  /** Três trocas no mesmo instante: o servidor junta os deltas de um componente antes de enviar. */
  addTwo() {
    this.add()
    this.add()
    this.state.messages = this.state.messages.filter((m) => m.id !== 1)
  }
  edit({ id }: { id: number }) {
    this.state.messages = this.state.messages.map((m) => (m.id === id ? { ...m, text: 'editada' } : m))
  }
  remove({ id }: { id: number }) {
    this.state.messages = this.state.messages.filter((m) => m.id !== id)
  }
  addCapped({ max }: { max: number }) {
    this.state.messages = [...this.state.messages, make(this.next())].slice(-max)
  }
  reverse() {
    this.state.messages = [...this.state.messages].reverse()
  }
  /** Muitas trocas, cada uma num envio próprio. */
  burst({ n }: { n: number }) {
    for (let i = 0; i < n; i++) this.add()
  }

  // ── O que a revisão do protótipo mostrou quebrado ──
  editInPlaceThenCopy({ index }: { index: number }) {
    this.state.messages[index]!.done = true
    this.state.messages = [...this.state.messages]
  }
  pushThenCopy() {
    this.state.messages.push(make(this.next()))
    this.state.messages = [...this.state.messages]
  }
  reverseInPlaceThenCopy() {
    this.state.messages.reverse()
    this.state.messages = [...this.state.messages]
  }
  sortInPlaceThenCopy() {
    this.state.messages.sort((a, b) => String(b.text).localeCompare(String(a.text)) || Number(b.id) - Number(a.id))
    this.state.messages = [...this.state.messages]
  }
  /** A ordem contrária: reatribui e altera o item em seguida, na mesma action. */
  copyThenEditInPlace({ index }: { index: number }) {
    this.state.messages = [...this.state.messages]
    this.state.messages[index]!.done = true
  }

  // ── Alterações que não avisam ninguém, para os casos em que o estado inteiro é reenviado ──
  editInPlaceOnly({ index, text }: { index: number; text: string }) {
    this.state.messages[index]!.text = text
  }
  undoInPlaceThenCopy({ index, text }: { index: number; text: string }) {
    this.state.messages[index]!.text = text
    this.state.messages = [...this.state.messages]
  }
  pushInPlaceOnly() {
    this.state.messages.push(make(this.next()))
  }
  popInPlaceThenCopy() {
    this.state.messages.pop()
    this.state.messages = [...this.state.messages]
  }
  copy() {
    this.state.messages = [...this.state.messages]
  }

  setIds({ ids }: { ids: (number | string | null)[] }) {
    // `null` aqui vira NaN: o JSON da chamada não carrega NaN.
    this.state.messages = ids.map((id, i) => ({ ...make(i), id: id === null ? Number.NaN : id }))
  }
  viaSetState() {
    this.setState({ messages: [...this.state.messages, make(this.next())], title: 'com setState' })
  }
  binaryTitle({ title }: { title: string }) {
    this.sendBinaryDelta({ title }, (delta) => new TextEncoder().encode(JSON.stringify(delta)))
  }
  binaryMessages() {
    const messages = [...this.state.messages, make(this.next())]
    this.sendBinaryDelta({ messages }, (delta) => new TextEncoder().encode(JSON.stringify(delta)))
  }
  setLoose({ value }: { value: unknown[] }) {
    this.state.loose = value
  }
  rename({ title }: { title: string }) {
    this.state.title = title
  }
}

export class SharedChat extends Chat {
  static componentName = 'SharedChat'
  static singleton = true
}

/** O mesmo componente com `this.state.x.y = z` detectado (proxy recursivo). */
export class DeepChat extends Chat {
  static componentName = 'DeepChat'
  static $options = { recursiveProxy: true }
}
