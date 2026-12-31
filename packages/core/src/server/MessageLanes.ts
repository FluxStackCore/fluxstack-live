// @fluxstack/live - Ordem das mensagens de uma conexão SSE/HTTP
//
// Nesses transportes a action roda depois que o POST já foi respondido. Cada componente tem a sua
// fila: uma action presa segura só o componente dela, e duas actions `async` do mesmo componente
// nunca rodam juntas (ler, esperar e gravar não perde a atualização da outra).
//
// AUTH e a troca de conexão valem para tudo: esperam o que veio antes e seguram o que vier depois.

/** AUTH não espera para sempre uma action presa: o login precisa responder. */
const GLOBAL_WAIT_MS = 2_000
const GLOBAL_RUN_MS = 30_000
/** O desmonte espera as actions já pedidas; depois disso, desmonta assim mesmo. */
const UNMOUNT_WAIT_MS = 30_000
/** Mensagens paradas por componente, e no total da conexão. */
const MAX_PER_LANE = 100
const MAX_WAITING = 1_000
const MAX_WAITING_BYTES = 16 * 1024 * 1024

export type LaneKind =
  /** Uma por vez, na fila `lane`. */
  | { lane: string; last?: boolean }
  /** Não depende de nenhuma outra (mount: o componente ainda não existe). */
  | 'free'
  /** Uma por vez na conexão inteira. */
  | 'global'

interface Job {
  kind: LaneKind
  bytes: number
  run: () => Promise<void>
  enter?: (() => void) | undefined
}

export class MessageLanes {
  /** Filas com algo rodando; o array são os que esperam. */
  private lanes = new Map<string, Job[]>()
  /** O que chegou durante (ou depois de) uma mensagem global. */
  private held: Job[] = []
  private globalActive = false
  private running = 0
  private waiting = 0
  private waitingBytes = 0
  private closed = false
  private onIdle: (() => void) | undefined
  private timers = new Set<ReturnType<typeof setTimeout>>()

  /**
   * `false` se a fila está cheia: a mensagem não será atendida. `run` nunca rejeita; `enter` é chamado
   * quando nenhuma mensagem global está mais na frente desta.
   */
  add(kind: LaneKind, bytes: number, run: () => Promise<void>, enter?: () => void): boolean {
    if (this.closed) return true
    const lane = typeof kind === 'object' ? this.lanes.get(kind.lane) : undefined
    const mustWait = this.globalActive || lane !== undefined
    if (mustWait) {
      const full = this.waiting >= MAX_WAITING || this.waitingBytes + bytes > MAX_WAITING_BYTES
      // AUTH e desmonte são a saída de quem está travado.
      const essential = (kind === 'global' || (typeof kind === 'object' && kind.last)) && this.waiting < 2 * MAX_WAITING
      if (!essential && (full || (lane && lane.length >= MAX_PER_LANE))) return false
    }
    const job: Job = { kind, bytes, run, enter }
    if (this.globalActive) {
      this.held.push(job)
      this.count(job, 1)
    } else {
      this.start(job)
    }
    return true
  }

  /** Há uma mensagem global em andamento: o que chegar agora espera por ela. */
  get holding(): boolean {
    return this.globalActive
  }

  /** A conexão caiu: o que esperava não roda mais. */
  close(): void {
    this.closed = true
    for (const timer of this.timers) clearTimeout(timer)
    this.timers.clear()
    this.lanes.clear()
    this.held = []
    this.waiting = 0
    this.waitingBytes = 0
  }

  private count(job: Job, by: 1 | -1): void {
    this.waiting += by
    this.waitingBytes += by * job.bytes
  }

  private start(job: Job): void {
    const { kind } = job
    job.enter?.()
    if (kind === 'global') {
      void this.runGlobal(job)
      return
    }
    if (kind === 'free') {
      void this.execute(job)
      return
    }
    const lane = this.lanes.get(kind.lane)
    if (!lane) {
      this.lanes.set(kind.lane, [])
      void this.runLane(kind.lane, job)
      return
    }
    lane.push(job)
    this.count(job, 1)
    if (kind.last) this.after(UNMOUNT_WAIT_MS, () => this.forceLast(kind.lane, lane, job))
  }

  private async execute(job: Job): Promise<void> {
    this.running++
    await job.run()
    this.running--
    if (this.running === 0 && this.waitingInLanes() === 0) this.onIdle?.()
  }

  private waitingInLanes(): number {
    return this.waiting - this.held.length
  }

  private async runLane(name: string, first: Job): Promise<void> {
    const lane = this.lanes.get(name)
    let job: Job | undefined = first
    while (job) {
      await this.execute(job)
      // Fila trocada: o componente foi desmontado à força enquanto esta action seguia.
      if (this.closed || this.lanes.get(name) !== lane) return
      job = lane?.shift()
      if (job) this.count(job, -1)
    }
    this.lanes.delete(name)
  }

  /** A action da frente não terminou: desmonta, e o resto da fila descobre que o componente saiu. */
  private forceLast(name: string, lane: Job[], job: Job): void {
    const index = lane.indexOf(job)
    if (index === -1 || this.lanes.get(name) !== lane) return
    lane.splice(index, 1)
    this.count(job, -1)
    const rest = lane.splice(0)
    this.lanes.set(name, rest)
    void this.runLane(name, job)
  }

  private async runGlobal(job: Job): Promise<void> {
    this.globalActive = true
    if (this.running > 0) {
      await new Promise<void>((resolve) => {
        const timer = this.after(GLOBAL_WAIT_MS, resolve)
        this.onIdle = () => {
          clearTimeout(timer)
          this.timers.delete(timer)
          resolve()
        }
      })
      this.onIdle = undefined
    }
    if (this.closed) return
    // Um `authenticate` que não volta também não pode prender a conexão.
    await new Promise<void>((resolve) => {
      const timer = this.after(GLOBAL_RUN_MS, resolve)
      void job.run().then(() => {
        clearTimeout(timer)
        this.timers.delete(timer)
        resolve()
      })
    })
    if (this.closed) return
    this.globalActive = false
    while (!this.globalActive) {
      const next = this.held.shift()
      if (!next) return
      this.count(next, -1)
      this.start(next)
    }
  }

  private after(ms: number, run: () => void): ReturnType<typeof setTimeout> {
    const timer = setTimeout(() => {
      this.timers.delete(timer)
      run()
    }, ms)
    ;(timer as { unref?: () => void }).unref?.()
    this.timers.add(timer)
    return timer
  }
}
