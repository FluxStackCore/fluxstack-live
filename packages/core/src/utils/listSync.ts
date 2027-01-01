// @fluxstack/live - listas com `id` viajam como operações
//
// Uma lista cujos itens têm todos um `id` único vai para o navegador como
// `{ $list: { del, set, order, len } }` em vez da lista inteira. A comparação é com o que foi
// ENVIADO por último (`id -> item serializado`), e não com os objetos vivos do estado: quem altera
// um item no lugar e reatribui uma cópia da lista (`items[3].done = true; items = [...items]`)
// continua sincronizando, porque o item enviado antes não é o de agora.
//
// A conta é feita dentro do `JSON.stringify` da mensagem (`toJSON`), isto é, no instante do envio:
// o que fica guardado é exatamente o que saiu, mesmo que a action mude o item depois de reatribuir.
//
// A regra que mantém isso certo: o que está guardado de uma lista ("a base") só vale enquanto o
// navegador tem exatamente aquilo. Tudo o que muda o campo no navegador por outro caminho, ou que
// impede a entrega do que foi serializado, chama `forget()`. Cada `forget` abre uma época nova, e
// uma troca criada numa época anterior, ainda na fila, vai inteira e não vira base.
//
// Os outros arrays (itens sem `id`, e os de dentro de um objeto) vão inteiros, e de cada um fica o
// texto do último envio (`SentLists.write`): um array que dá o mesmo texto já está no navegador, e
// não vai de novo.

/** O que o navegador recebe no lugar da lista. */
export interface ListOps {
  /** ids que saíram */
  del?: (string | number)[]
  /** itens novos (vão para o fim) e itens alterados (ficam onde estavam) */
  set?: unknown[]
  /** ordem final dos ids, só quando não é "os que ficaram, na ordem de antes, e os novos no fim" */
  order?: (string | number)[]
  /** tamanho final: o navegador confere e pede o estado inteiro se não bater */
  len: number
}

/** O que vai no lugar de uma lista. `text` e `same` só existem quando ela passou a ser a base. */
interface Encoded {
  wire: unknown[] | { $list: ListOps }
  text?: string
  /** O navegador já tem exatamente esta lista. */
  same?: boolean
}

/** Campo -> texto do array que o navegador tem ali, ou os campos do objeto que está ali. */
type SentTexts = Map<string, string | SentTexts>

/**
 * Objetos de um campo em que se procuram arrays. Com mais que isso (um mapa de jogadores) o campo vai sem conferir:
 * escrevê-lo por partes custa o dobro do `JSON.stringify` dele.
 */
const MAX_OBJECTS = 8

/** Um texto maior não fica guardado, e o array vai sempre: a cópia é por componente, isto é, por pessoa conectada. */
const MAX_TEXT_LENGTH = 64 * 1024

/** Quem guarda o que foi enviado deste `STATE_DELTA`. Chave que o JSON não vê. */
const SENT = Symbol('sentLists')

interface DeltaPayload {
  delta: unknown
  [SENT]?: { lists: SentLists; version: number }
}

interface SentList {
  ids: (string | number)[]
  json: Map<string | number, string>
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === 'object' && !Array.isArray(v) && Object.getPrototypeOf(v) === Object.prototype
}

/** Objeto que o JSON escreve campo a campo. */
function hasPlainFields(v: unknown): v is Record<string, unknown> {
  return isPlainObject(v) && typeof v.toJSON !== 'function'
}

/** `null`: algum item sem `id` utilizável, `id` repetido, ou item que não vira JSON. */
function serializeById(list: unknown[]): SentList | null {
  const ids: (string | number)[] = []
  const json = new Map<string | number, string>()
  for (const item of list) {
    if (!isPlainObject(item)) return null
    const id = item.id
    // NaN e Infinity viram `null` no JSON: o navegador não acharia o item.
    if (typeof id !== 'string' && !(typeof id === 'number' && Number.isFinite(id))) return null
    if (json.has(id)) return null
    let text: string | undefined
    try {
      text = JSON.stringify(item)
    } catch {
      return null
    }
    if (text === undefined) return null
    ids.push(id)
    json.set(id, text)
  }
  return { ids, json }
}

function sameOrder(a: (string | number)[], b: (string | number)[]): boolean {
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false
  return true
}

/** O que foi enviado de cada lista de um componente. */
export class SentLists {
  private sent = new Map<string, SentList>()
  /** Quantas vezes cada lista foi esquecida. */
  private epochs = new Map<string, number>()
  /** Quantas vezes todas foram esquecidas de uma vez. */
  private resets = 0
  private texts: SentTexts = new Map()
  /** Uma mensagem de antes do último esquecimento sai inteira, e os seus arrays não ficam guardados. */
  private version = 0

  /** Todos os que recebem este componente entendem operações? Sem isso, a lista vai inteira. */
  constructor(private readonly allowed: () => boolean) {}

  get active(): boolean {
    return this.allowed()
  }

  /** A lista como vai na mensagem: quem serializa decide entre operações e lista inteira. */
  wrap(key: string, list: unknown[]): ListDelta {
    return new ListDelta(this, key, list, this.epoch(key))
  }

  private epoch(key: string): number {
    return this.resets + (this.epochs.get(key) ?? 0)
  }

  /**
   * O navegador passa a ter neste campo algo que não é a base: o campo deixou de ser lista, foi
   * enviado inteiro a quem não entende operações, o navegador o gravou, um delta binário mexeu
   * nele, ou a mensagem que levava a troca não foi entregue.
   */
  forget(key: string): void {
    this.dropBase(key)
    this.texts.delete(key)
    this.version++
  }

  /** Sem base para operações. O texto guardado segue valendo: ele acompanha cada envio que sai daqui. */
  dropBase(key: string): void {
    this.sent.delete(key)
    this.epochs.set(key, (this.epochs.get(key) ?? 0) + 1)
  }

  /** O estado foi enviado por um caminho que não passa por aqui: nenhuma base vale mais. */
  forgetAll(): void {
    this.sent.clear()
    this.resets++
    this.forgetTexts()
  }

  forgetTexts(): void {
    this.texts.clear()
    this.version++
  }

  /**
   * O estado inteiro foi enviado a alguém. Se uma lista mudou sem ser reatribuída (item alterado
   * no lugar), quem recebeu agora tem o que os outros ainda não têm: a próxima troca vai inteira.
   */
  check(state: Record<string, unknown>): void {
    this.forgetTexts()
    for (const [key, sent] of this.sent) {
      const value = state[key]
      const now = Array.isArray(value) ? serializeById(value) : null
      if (!now || !sameOrder(now.ids, sent.ids) || now.ids.some((id) => now.json.get(id) !== sent.json.get(id))) {
        this.sent.delete(key)
      }
    }
  }

  /** @internal Chamado pelo `ListDelta` no instante da serialização. */
  encode(key: string, list: unknown[], epoch: number): Encoded {
    // De uma época anterior: depois desta troca ser criada o campo mudou por outro caminho, e o
    // que sai agora pode chegar antes ou depois disso. Vai inteira e não vira base.
    if (epoch !== this.epoch(key)) return { wire: list }
    const next = this.allowed() ? serializeById(list) : null
    if (!next) {
      this.dropBase(key)
      return { wire: list }
    }
    const prev = this.sent.get(key)
    this.sent.set(key, next)
    const whole = () => ({ wire: list, text: `[${[...next.json.values()].join(',')}]` })
    if (!prev) return whole()
    if (prev.ids.length === 0 || next.ids.length === 0) {
      return prev.ids.length === next.ids.length ? { ...whole(), same: true } : whole()
    }

    const del = prev.ids.filter((id) => !next.json.has(id))
    const expected = prev.ids.filter((id) => next.json.has(id))
    const set: unknown[] = []
    list.forEach((item, index) => {
      const id = next.ids[index] as string | number
      const before = prev.json.get(id)
      if (before === undefined) expected.push(id)
      if (before !== next.json.get(id)) set.push(item)
    })
    // Mais da metade mudou: a lista inteira é do mesmo tamanho, ou quase, e não depende do que havia.
    if (set.length + del.length > next.ids.length / 2) return whole()

    const ops: ListOps = { len: next.ids.length }
    if (del.length > 0) ops.del = del
    if (set.length > 0) ops.set = set
    if (!sameOrder(expected, next.ids)) ops.order = next.ids
    const wire = { $list: ops }
    return { wire, text: JSON.stringify(wire), same: !ops.del && !ops.set && !ops.order }
  }

  /** O `payload` de um STATE_DELTA que, ao ser escrito, deixa de fora o que o navegador já tem. */
  payload(delta: unknown): DeltaPayload {
    return { delta, [SENT]: { lists: this, version: this.version } }
  }

  /** @internal Chamado por `messageText`, na ordem em que as mensagens saem. */
  write(message: object, delta: Record<string, unknown>, version: number): string | null {
    if (version !== this.version) {
      for (const key of Object.keys(delta)) this.texts.delete(key)
      return JSON.stringify(message)
    }
    // Sem a chave `SENT`: com um símbolo no objeto, o `JSON.stringify` do Bun sai do caminho rápido (até 40% a mais).
    if (!this.mayHaveArrays(delta)) return JSON.stringify({ ...message, payload: { delta } })
    const text = this.writeFields(delta, this.texts)
    if (text === null) return null
    return `${JSON.stringify({ ...message, payload: undefined }).slice(0, -1)},"payload":{"delta":${text}}}`
  }

  /** Um contador ou um mapa sem arrays, o caso mais comum, não precisa ser escrito por partes. */
  private mayHaveArrays(delta: Record<string, unknown>): boolean {
    for (const key in delta) {
      const value = delta[key]
      if (this.texts.has(key)) return true
      if (typeof value === 'object' && value !== null && !(hasPlainFields(value) && !hasArrays(value))) return true
    }
    return false
  }

  /** `sent` acompanha o que o navegador faz com `fields`: mescla objetos, e troca todo o resto. */
  private writeFields(fields: Record<string, unknown>, sent: SentTexts): string | null {
    const parts: string[] = []
    let omitted = false
    for (const key of Object.keys(fields)) {
      let value = fields[key]
      let text: string | null | undefined
      if (value instanceof ListDelta) {
        const encoded = value.encode()
        if (encoded.text === undefined) value = value.list
        else {
          text = encoded.same ? null : encoded.text
          sent.delete(key)
        }
      }
      if (Array.isArray(value) && text === undefined) {
        text = JSON.stringify(value)
        if (sent.get(key) === text) text = null
        else if (text.length <= MAX_TEXT_LENGTH) sent.set(key, text)
        else sent.delete(key)
      } else if (text === undefined) {
        const inside = sent.get(key)
        if (hasPlainFields(value) && hasArrays(value)) {
          const nested: SentTexts = inside instanceof Map ? inside : new Map()
          sent.set(key, nested)
          text = this.writeFields(value, nested)
        } else {
          if (inside instanceof Map && hasPlainFields(value)) dropOverwritten(inside, value)
          else if (inside !== undefined) sent.delete(key)
          text = JSON.stringify(value)
        }
      }
      if (text === null) omitted = true
      else if (text !== undefined) parts.push(`${JSON.stringify(key)}:${text}`)
    }
    return omitted && parts.length === 0 ? null : `{${parts.join(',')}}`
  }
}

/** Há algum array em `value`, fora de outro array? `false` também se ele tem objetos demais para procurar. */
function hasArrays(value: Record<string, unknown>): boolean {
  let found = false
  const objects = [value]
  for (let i = 0; i < objects.length; i++) {
    const fields = objects[i] as Record<string, unknown>
    for (const key in fields) {
      const item = fields[key]
      if (typeof item !== 'object' || item === null) continue
      if (Array.isArray(item)) found = true
      else if (hasPlainFields(item) && objects.push(item) > MAX_OBJECTS) return false
    }
  }
  return found
}

/** `fields` vai sem conferir arrays: tudo o que ele troca deixa de ser conhecido. */
function dropOverwritten(sent: SentTexts, fields: Record<string, unknown>): void {
  for (const [key, inside] of sent) {
    if (!(key in fields)) continue
    const value = fields[key]
    if (inside instanceof Map && hasPlainFields(value)) dropOverwritten(inside, value)
    else sent.delete(key)
  }
}

/**
 * Uma lista dentro de um STATE_DELTA. Vira operações ou a lista inteira ao ser serializada; duas
 * trocas da mesma lista juntadas num envio só contam como uma, a última.
 */
export class ListDelta {
  private encoded: Encoded | undefined

  constructor(
    private readonly lists: SentLists,
    private readonly key: string,
    /** A lista como está no estado. */
    readonly list: unknown[],
    private readonly epoch: number,
  ) {}

  /** A mensagem que levava esta troca não saiu (não virou JSON, o envio falhou). */
  lost(): void {
    this.lists.forget(this.key)
  }

  /** @internal Serializada duas vezes (log, outro destino), a segunda repete a primeira. */
  encode(): Encoded {
    this.encoded ??= this.lists.encode(this.key, this.list, this.epoch)
    return this.encoded
  }

  toJSON(): unknown[] | { $list: ListOps } {
    return this.encode().wire
  }
}

/** O texto de uma mensagem. `null`: um STATE_DELTA em que o navegador já tem tudo, e que não precisa sair. */
export function messageText(message: { payload?: unknown }): string | null {
  const payload = message.payload as DeltaPayload | undefined
  const sent = payload?.[SENT]
  if (!sent || !isPlainObject(payload.delta)) return JSON.stringify(message)
  return sent.lists.write(message, payload.delta, sent.version)
}

/** O que uma mensagem que não foi entregue levava deixa de valer como enviado. */
export function listDeltasLost(message: unknown): void {
  const payload = (isPlainObject(message) ? message.payload : undefined) as DeltaPayload | undefined
  payload?.[SENT]?.lists.forgetTexts()
  if (!isPlainObject(payload?.delta)) return
  for (const value of Object.values(payload.delta)) if (value instanceof ListDelta) value.lost()
}
