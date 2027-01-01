// @fluxstack/live-client - campos alterados no navegador e ainda não aceitos pelo servidor ($field, $set)
//
// Todo envio passa por aqui: debounce, blur, $sync, antes de uma action e ao sair.

import { isLiveError } from './errors'

/** Quando o valor sai sozinho. `'blur'` espera o campo perder o foco; `'manual'` só sai no `$sync()`. */
export type FieldTrigger = 'change' | 'blur' | 'manual'

/** Componente montado no servidor que recebe os campos. */
export interface FieldTarget {
  id: string
  room: string | undefined
}

interface PendingField {
  value: unknown
  /** Sala que estava na tela: o texto de uma nunca vai para o componente de outra. */
  room: string | undefined
  trigger: FieldTrigger
  /** Veio de `$field`: aparece na tela mesmo com `optimistic: false`. */
  typed: boolean
  /** Um valor anterior deste campo já tinha saído: este precisa sair também, mesmo igual ao estado. */
  follows: boolean
  timer?: ReturnType<typeof setTimeout>
  /** Já devia ter saído, mas não havia componente ou a conexão caiu. */
  waiting?: boolean
  sending?: Promise<void> | undefined
  /** Quantas vezes saiu sozinho depois de `RATE_LIMITED`. */
  retries?: number
}

/** O servidor não julgou o valor: ele continua na tela e sai na próxima oportunidade. */
const UNDELIVERED = ['CONNECTION_LOST', 'NOT_CONNECTED', 'TIMEOUT', 'RATE_LIMITED']
/** Recusado por excesso de mensagens: tenta de novo em 1, 2, 4, 8 e 16 s; depois, só na próxima oportunidade. */
const RETRY_MS = 1000
const MAX_RETRIES = 5
const undelivered = (error: unknown) => isLiveError(error) && UNDELIVERED.includes(error.code)

/** O componente a que os campos pertencem. */
export interface PendingFieldsHost<K> {
  target(): FieldTarget | null
  send(id: string, key: K, value: unknown): Promise<unknown>
  /** Erro de `$sync()` quando ainda não há para onde enviar. */
  notReady(): Error
  onChange(): void
  onError(error: unknown): void
  /** Um campo enviado depois do último `onError` foi aceito. */
  onRecovered(): void
}

export class PendingFields<K> {
  private readonly fields = new Map<K, PendingField>()
  private lastError: { key: K; error: unknown } | null = null

  constructor(private readonly host: PendingFieldsHost<K>) {}

  get size(): number {
    return this.fields.size
  }

  get(key: K): Readonly<PendingField> | undefined {
    return this.fields.get(key)
  }

  /** Guarda o valor e, com `delay`, agenda o envio. */
  set(key: K, field: Pick<PendingField, 'value' | 'room' | 'trigger' | 'typed'>, delay?: number): void {
    const previous = this.fields.get(key)
    clearTimeout(previous?.timer)
    const next: PendingField = { ...field, follows: !!previous && (previous.follows || !!previous.sending) }
    if (delay !== undefined) next.timer = setTimeout(() => void this.send(key).catch(() => {}), delay)
    this.fields.set(key, next)
    this.host.onChange()
  }

  /** O campo perdeu o foco: envia, ou esquece se a pessoa desfez o que digitou. */
  blur(key: K, current: unknown): void {
    const field = this.fields.get(key)
    if (field?.trigger !== 'blur') return
    if (field.value === current && !field.follows && !field.sending) this.drop(key, field)
    else void this.send(key).catch(() => {})
  }

  /** Rejeita se o servidor recusar o valor ou se ele não puder sair agora. */
  send(key: K): Promise<void> {
    const field = this.fields.get(key)
    if (!field) return Promise.resolve()
    if (field.sending) return field.sending
    clearTimeout(field.timer)
    const target = this.host.target()
    if (!target || target.room !== field.room) {
      field.waiting = true
      return Promise.reject(this.host.notReady())
    }
    // O que já estava a caminho quando outro campo foi recusado não apaga a recusa dele.
    const errorBefore = this.lastError
    field.sending = this.host.send(target.id, key, field.value).then(
      () => {
        this.drop(key, field)
        // Do mesmo campo, vale mesmo que a recusa tenha chegado depois deste envio: era do valor anterior.
        if (this.lastError && (errorBefore === this.lastError || this.lastError.key === key)) {
          this.lastError = null
          this.host.onRecovered()
        }
      },
      (error: unknown) => {
        field.sending = undefined
        const current = this.fields.get(key)
        if (current === field) {
          if (undelivered(error)) field.waiting = true
          else this.drop(key, field)
          if (isLiveError(error, 'RATE_LIMITED')) this.retryLater(key, field)
        }
        // Também a de um valor já trocado: o servidor avisa da recusa à parte, e ela já está em `$error`.
        // De outra sala, ou de um componente que já saiu, não interessa mais.
        if (current && current.room === field.room) {
          this.lastError = { key, error }
          this.host.onError(error)
        }
        throw error
      },
    )
    return field.sending
  }

  private retryLater(key: K, field: PendingField): void {
    const { retries = 0 } = field
    if (retries >= MAX_RETRIES) return
    field.retries = retries + 1
    field.timer = setTimeout(() => void this.send(key).catch(() => {}), RETRY_MS * 2 ** retries)
  }

  /** Envia já o que estava agendado ou esperando. Chamar antes de uma action mantém a ordem no servidor. */
  sendDue(): void {
    for (const [key, field] of this.fields) {
      if (field.waiting || (field.trigger === 'change' && !field.sending)) void this.send(key).catch(() => {})
    }
  }

  /** Envia tudo, inclusive os campos manuais; rejeita com o primeiro erro depois de tentar todos. */
  async sendAll(): Promise<void> {
    const results = await Promise.allSettled([...this.fields.keys()].map((key) => this.send(key)))
    const failed = results.find((result) => result.status === 'rejected')
    if (failed) throw failed.reason
  }

  /** O componente vai sair: entrega por `post` o que falta (menos os manuais) e esquece tudo da sala dele. */
  leave(room: string | undefined, post: (key: K, value: unknown) => void): void {
    for (const [key, field] of this.fields) {
      if (field.room !== room) continue
      if (field.trigger !== 'manual' && !field.sending) post(key, field.value)
      this.drop(key, field)
    }
  }

  /** Esquece, sem enviar, os campos de qualquer sala que não seja `room`. */
  keepOnly(room: string | undefined): void {
    for (const [key, field] of this.fields) if (field.room !== room) this.drop(key, field)
  }

  clear(): void {
    for (const [key, field] of this.fields) this.drop(key, field)
  }

  private drop(key: K, field: PendingField): void {
    clearTimeout(field.timer)
    if (this.fields.get(key) !== field) return
    this.fields.delete(key)
    // O valor do servidor (que pode ter corrigido o digitado) volta a aparecer.
    this.host.onChange()
  }
}
