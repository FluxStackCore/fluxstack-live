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

interface SentList {
  ids: (string | number)[]
  json: Map<string | number, string>
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === 'object' && !Array.isArray(v) && Object.getPrototypeOf(v) === Object.prototype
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
    this.sent.delete(key)
    this.epochs.set(key, (this.epochs.get(key) ?? 0) + 1)
  }

  /** O estado foi enviado por um caminho que não passa por aqui: nenhuma base vale mais. */
  forgetAll(): void {
    this.sent.clear()
    this.resets++
  }

  /**
   * O estado inteiro foi enviado a alguém. Se uma lista mudou sem ser reatribuída (item alterado
   * no lugar), quem recebeu agora tem o que os outros ainda não têm: a próxima troca vai inteira.
   */
  check(state: Record<string, unknown>): void {
    for (const [key, sent] of this.sent) {
      const value = state[key]
      const now = Array.isArray(value) ? serializeById(value) : null
      if (!now || !sameOrder(now.ids, sent.ids) || now.ids.some((id) => now.json.get(id) !== sent.json.get(id))) {
        this.sent.delete(key)
      }
    }
  }

  /** @internal Chamado pelo `ListDelta` no instante da serialização. */
  encode(key: string, list: unknown[], epoch: number): unknown[] | { $list: ListOps } {
    // De uma época anterior: depois desta troca ser criada o campo mudou por outro caminho, e o
    // que sai agora pode chegar antes ou depois disso. Vai inteira e não vira base.
    if (epoch !== this.epoch(key)) return list
    const next = this.allowed() ? serializeById(list) : null
    if (!next) {
      this.forget(key)
      return list
    }
    const prev = this.sent.get(key)
    this.sent.set(key, next)
    if (!prev || prev.ids.length === 0 || next.ids.length === 0) return list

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
    if (set.length + del.length > next.ids.length / 2) return list

    const ops: ListOps = { len: next.ids.length }
    if (del.length > 0) ops.del = del
    if (set.length > 0) ops.set = set
    if (!sameOrder(expected, next.ids)) ops.order = next.ids
    return { $list: ops }
  }
}

/**
 * Uma lista dentro de um STATE_DELTA. Vira operações ou a lista inteira ao ser serializada; duas
 * trocas da mesma lista juntadas num envio só contam como uma, a última.
 */
export class ListDelta {
  private encoded: unknown[] | { $list: ListOps } | undefined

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

  toJSON(): unknown[] | { $list: ListOps } {
    // Serializada duas vezes (log, outro destino), a segunda repete a primeira.
    this.encoded ??= this.lists.encode(this.key, this.list, this.epoch)
    return this.encoded
  }
}

/** As trocas de lista de uma mensagem que não foi entregue deixam de valer como base. */
export function listDeltasLost(message: unknown): void {
  const payload = isPlainObject(message) ? message.payload : undefined
  const delta = isPlainObject(payload) ? payload.delta : undefined
  if (!isPlainObject(delta)) return
  for (const value of Object.values(delta)) if (value instanceof ListDelta) value.lost()
}
