// @fluxstack/live - A room whose state is the same on every server (`shareRoomState`)
//
// One per open room. No server owns it: the store (Redis) keeps an ordered log of changes, and each server shows what
// the log has (`base`) with its own changes not yet in the log on top (`head`), as the browser does with its writes.
// Writing is synchronous; what another server wrote first goes under ours, which are applied again over it.

import { generateId } from '../utils/generateId'
import { errorMessage } from '../utils/errors'
import { isPlainObject } from '../utils/deepDiff'
import type { IRoomPubSubAdapter, SharedRoomReply } from './adapters'
import { applyPatch, diffFields, patchInto, wireDelta, type RoomPatch } from './RoomPatch'

type Fields = Record<string, unknown>

/** What the servers share of a room. Never changed in place. */
export interface SharedDoc {
  state: Fields
  /** `meta` of the class: it goes to the servers, never to a browser. */
  meta: Fields
  /** Browsers may not write. Theirs that reach the log later are ignored, by every server. */
  serverOnly: boolean
  /** A browser wrote some of the state. */
  client: boolean
  /** Something was written since the room opened. */
  written: boolean
  /** Who runs `onCreate` for everybody, and whether it finished. */
  creator: string
  ready: boolean
}

/** One change of the log. */
interface Entry {
  /** Writer, and its number among the changes of this writer. */
  w: string
  q: number
  state?: RoomPatch
  meta?: RoomPatch
  /** The state change came from a browser. */
  client?: boolean
  /** The state is only of the server from now on. If a browser wrote some of it, this takes its place. */
  protect?: Fields
  /** `onCreate` finished. */
  ready?: boolean
  joined?: string
  left?: string
}

interface Write {
  entry: Entry
  /** Written by `onCreate`: void if the room turns out to exist already. */
  seed: boolean
}

interface Message {
  life: string
  version: number
  entries: Entry[]
  members: number | null
}

/** What the room manager does with what comes from the other servers. */
export interface SharedRoomHost {
  /** The object the application reads, changed in place. */
  state: () => Fields
  meta: () => Fields | undefined
  counts: () => { members: number; slots: number; max: number }
  /** Before anything from another server is shown. */
  beforeOthers: () => void
  /** `delta` is what to tell the browsers, if the state changed. */
  changed: (delta: Fields | null) => void
  joinedElsewhere: (componentId: string) => void
  leftElsewhere: (componentId: string) => void
  /** The store answered. `granted`: places this server may use. */
  answered: (granted: number) => void
  /** `undefined` when the store answers again, or why it does not. */
  status: (problem?: string) => void
  /** A field of `meta` that cannot go to the other servers. */
  localMeta: (field: string) => void
}

export interface SharedRoomSeed {
  state: Fields
  meta: Fields
  serverOnly: boolean
  client: boolean
  /** There is an `onCreate` to run before the others may enter. */
  hasCreate: boolean
}

/** With the store down, joining goes on without the other servers. */
const ANSWER_WAIT_MS = 2000
const MAX_RETRY_MS = 5000
const DEFAULT_TIMEOUT_MS = 30_000
/** Entries per request. */
const MAX_BATCH = 500
/** Above this many waiting, as with the store down, they are joined into fewer. */
const MAX_WAITING = 256

export type SharedRoomStore = Required<Pick<IRoomPubSubAdapter, 'syncSharedRoom' | 'subscribeSharedRoom'>>

/** `undefined` when the adapter does not have what `shareRoomState` needs. */
export function sharedRoomStore(adapter: IRoomPubSubAdapter): SharedRoomStore | undefined {
  return adapter.syncSharedRoom && adapter.subscribeSharedRoom ? (adapter as SharedRoomStore) : undefined
}

function applyEntry(doc: SharedDoc, entry: Entry): SharedDoc {
  let next = doc
  if (entry.state && !(entry.client && doc.serverOnly)) {
    const client = doc.client || entry.client === true
    next = { ...next, state: applyPatch(next.state, entry.state), client, written: true }
  }
  if (entry.meta) next = { ...next, meta: applyPatch(next.meta, entry.meta) }
  if (entry.protect && !doc.serverOnly) {
    next = { ...next, serverOnly: true, client: false, state: doc.client ? entry.protect : next.state }
  }
  if (entry.ready) next = { ...next, ready: true }
  return next
}

/** The state of a shared room as an adapter keeps it: a snapshot and the entries after it, all as JSON. */
export function readSharedRoom(snapshot: string, entries: string[]): { state: Fields; written: boolean } {
  const { state, written } = entries.map((text) => JSON.parse(text) as Entry).reduce(applyEntry, parseDoc(snapshot))
  return { state, written }
}

function parseDoc(snapshot: string): SharedDoc {
  const doc = JSON.parse(snapshot) as SharedDoc
  if (!isPlainObject(doc.state) || !isPlainObject(doc.meta)) throw new Error('Unreadable shared room')
  return doc
}

export class SharedRoom {
  /** This room on this server. */
  private readonly writer = generateId()
  private life: string | undefined
  private opening = generateId()
  private version = 0
  private base: SharedDoc
  private head: SharedDoc
  private waiting: Write[] = []
  private seq = 0
  /** Up to here the store may already have them: they cannot change anymore. */
  private sent = 0
  private joinAt = MAX_WAITING
  /** By writer, the last change that `base` has. */
  private seqs: Record<string, number> = {}
  private membersOf = new Map<string, number>()
  private granted = 0
  private compact = false
  private metaHeld = false
  /** Messages that came before the ones they follow. */
  private early: Message[] = []

  private closed = false
  private running: Promise<void> | undefined
  private busy = false
  private asked = false
  private scheduled = false
  private down = false
  private failures = 0
  private lastAnswer = 0
  private answers: ((answered: boolean) => void)[] = []
  private afterWrites: { seq: number; run: () => void }[] = []
  private afterMessages: { run: () => void; checked: boolean }[] = []
  private readyChecks = new Set<() => void>()
  private retryTimer: ReturnType<typeof setTimeout> | undefined
  private beat: ReturnType<typeof setInterval>
  private unsubscribe: (() => void) | undefined
  private finished: Promise<void> | undefined

  constructor(
    private readonly key: string,
    private readonly store: SharedRoomStore,
    seed: SharedRoomSeed,
    private readonly host: SharedRoomHost,
    private readonly timeoutMs = DEFAULT_TIMEOUT_MS,
    /** The room with this id that is closing on this server: only after it may this one open. */
    private readonly previous?: Promise<void>,
  ) {
    const empty: SharedDoc = {
      state: {},
      meta: {},
      serverOnly: seed.serverOnly,
      client: seed.client,
      written: false,
      creator: this.writer,
      ready: !seed.hasCreate,
    }
    const state = applyPatch({}, this.patchOf({}, seed.state) ?? {})
    this.base = { ...empty, state, meta: applyPatch({}, this.metaPatch({}, seed.meta) ?? {}) }
    this.head = this.base
    const every = Math.max(50, Math.floor(timeoutMs / 3))
    this.beat = setInterval(() => {
      if (Date.now() - this.lastAnswer >= every / 2) this.ask()
    }, every)
    ;(this.beat as { unref?: () => void }).unref?.()
  }

  /** Members on the other servers. */
  get membersElsewhere(): number {
    let sum = 0
    for (const members of this.membersOf.values()) sum += members
    return sum
  }

  get serverOnly(): boolean {
    return this.head.serverOnly
  }

  /** Places of the limit this server may use, from the last answer. */
  get places(): number {
    return this.granted
  }

  /** What the browsers of this server have seen. */
  get seen(): Fields {
    return this.head.state
  }

  /** What changed in the state since `seen`. */
  since(seen: Fields): Fields | null {
    return wireDelta(seen, this.head.state)
  }

  /** No other server has this room open, as far as this one knows. */
  get alone(): boolean {
    return this.membersOf.size === 0
  }

  /** Whether `onCreate` of this server writes the state, or it already exists. */
  get isCreator(): boolean {
    return this.head.creator === this.writer
  }

  /**
   * Loads the room. Resolves when `onCreate` may run here: the server that started the room has finished its own, or
   * it is this one. With the store down, this server goes on by itself.
   */
  async open(): Promise<void> {
    if (!(await this.sync())) return
    if (this.head.ready || this.isCreator) return
    await new Promise<void>((resolve) => {
      const check = () => {
        const { creator } = this.head
        if (!this.closed && !this.head.ready && this.membersOf.has(creator)) return
        // It died halfway: the first of the others, in an order all of them know, takes its place.
        const [next] = [this.writer, ...this.membersOf.keys()].sort()
        if (!this.closed && !this.head.ready) {
          if (next !== this.writer) return
          this.base = { ...this.base, creator: this.writer }
          this.head = { ...this.head, creator: this.writer }
        }
        this.readyChecks.delete(check)
        resolve()
      }
      this.readyChecks.add(check)
      check()
    })
  }

  /** `onCreate` finished here. What it did to `meta` is for the server that started the room, as its state writes. */
  created(): void {
    if (this.isCreator) {
      this.metaHeld = false
      this.captureMeta(true)
    } else this.releaseMeta()
    if (!this.head.ready) this.push({ ready: true })
  }

  /** What is done to `meta` from here to `releaseMeta()` stays on this server, and is undone. */
  holdMeta(): void {
    this.captureMeta()
    this.metaHeld = true
  }

  releaseMeta(): void {
    const meta = this.host.meta()
    if (!this.metaHeld || !meta) return
    this.metaHeld = false
    const patch = this.metaPatch(this.head.meta, meta)
    if (patch) patchInto(meta, applyPatch(this.head.meta, patch), this.head.meta)
  }

  /**
   * Resolves when this server has what the others wrote before the call; `false` if the store did not answer in time.
   */
  sync(): Promise<boolean> {
    const answer = new Promise<boolean>((resolve) => this.answers.push(resolve))
    this.ask()
    if (this.down) return Promise.resolve(false)
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.problem(`no answer in ${ANSWER_WAIT_MS}ms`)
        resolve(false)
      }, ANSWER_WAIT_MS)
      void answer.then((answered) => {
        clearTimeout(timer)
        resolve(answered)
      })
    })
  }

  /**
   * Writes some fields of the state. Returns what changed, for the browsers, or `null`.
   * `check` may throw to refuse it, before anything changes.
   */
  write(
    updates: object,
    { client = false, seed = false }: { client?: boolean; seed?: boolean },
    check: (delta: Fields) => void,
  ): Fields | null {
    const state = this.patchOf(this.head.state, updates)
    if (!state) return null
    return this.push(client ? { state, client } : { state }, seed, check)
  }

  /** From now on only the server writes. Returns what changed, for the browsers, or `null`. */
  protect(initialState: Fields): Fields | null {
    if (this.head.serverOnly) return null
    return this.push({ protect: applyPatch({}, this.patchOf({}, initialState) ?? {}) })
  }

  joined(componentId: string): void {
    this.push({ joined: componentId })
  }

  left(componentId: string): void {
    this.push({ left: componentId })
  }

  /** `meta` is changed by assigning to it: looks for what changed, soon after this call. */
  touch(): void {
    if (!this.scheduled) this.ask()
  }

  /** Runs when the others can have what was written here until now: an event must not arrive before its state. */
  afterWriting(run: () => void): void {
    if (this.waiting.length === 0 || this.down) run()
    else this.afterWrites.push({ seq: this.seq, run })
  }

  /**
   * Runs when the messages that arrived until now were applied. With `checked`, only after an answer of the store, which
   * says who of the members may stay.
   */
  afterReading(run: () => void, checked = false): void {
    if (this.early.length === 0 && !checked) run()
    else this.afterMessages.push({ run, checked })
  }

  /** Sends what is waiting and leaves the shared room. */
  close(): Promise<void> {
    return (this.finished ??= this.finish())
  }

  private async finish(): Promise<void> {
    this.captureMeta()
    this.closed = true
    this.down = true
    for (const { run } of this.afterWrites.splice(0)) run()
    clearInterval(this.beat)
    clearTimeout(this.retryTimer)
    for (const answer of this.answers.splice(0)) answer(false)
    for (const check of [...this.readyChecks]) check()
    await this.running
    try {
      // Opened by nobody: there is nothing to leave.
      while (this.life !== undefined) {
        const last = this.waiting.length <= MAX_BATCH
        await this.request(last)
        if (last) break
      }
    } catch {
      // The others take this server as dead when its time is over.
    }
    this.unsubscribe?.()
  }

  // ===== Writing =====

  private patchOf(before: Fields, updates: object, grow = false): RoomPatch | null {
    return diffFields(before, updates, { grow })
  }

  private metaPatch(before: Fields, meta: Fields, grow = false): RoomPatch | null {
    return diffFields(before, meta, { grow, onLocal: (field) => this.host.localMeta(field) }, true)
  }

  private push(change: Omit<Entry, 'w' | 'q'>, seed = false, check?: (delta: Fields) => void): Fields | null {
    const entry: Entry = { w: this.writer, q: this.seq + 1, ...change }
    const before = this.head.state
    const head = applyEntry(this.head, entry)
    const delta = wireDelta(before, head.state)
    if (entry.state && !delta) return null
    if (delta) check?.(delta)
    this.seq++
    this.head = head
    if (delta) patchInto(this.host.state(), before, head.state)
    this.waiting.push({ entry, seed })
    if (this.waiting.length > this.joinAt) this.joinWrites()
    this.ask()
    return delta
  }

  private captureMeta(seed = false): void {
    const meta = this.host.meta()
    if (!meta || this.closed || this.metaHeld) return
    const patch = this.metaPatch(this.head.meta, meta)
    if (!patch) return
    const entry: Entry = { w: this.writer, q: ++this.seq, meta: patch }
    this.head = applyEntry(this.head, entry)
    this.waiting.push({ entry, seed })
  }

  /** Joins neighbouring writes that the store cannot have seen. Join and leave notices are left out. */
  private joinWrites(): void {
    const kept: Write[] = []
    let doc = this.base
    let run: { from: SharedDoc; client: boolean } | undefined
    const flush = () => {
      if (!run) return
      const state = this.patchOf(run.from.state, doc.state, true)
      const meta = this.metaPatch(run.from.meta, doc.meta, true)
      const entry: Entry = { w: this.writer, q: 0 }
      if (state) entry.state = state
      if (meta) entry.meta = meta
      if (run.client) entry.client = true
      if (state || meta) kept.push({ entry, seed: false })
      run = undefined
    }
    for (const write of this.waiting) {
      const { entry, seed } = write
      const fixed = entry.q <= this.sent || seed || entry.protect !== undefined || entry.ready === true
      const client = entry.client === true
      if (fixed || (run && entry.state && run.client !== client)) flush()
      if (fixed) kept.push(write)
      else if (entry.state || entry.meta) run ??= { from: doc, client }
      doc = applyEntry(doc, entry)
    }
    flush()
    let seq = this.sent
    for (const { entry } of kept) if (entry.q === 0 || entry.q > this.sent) entry.q = ++seq
    this.seq = seq
    this.waiting = kept
    this.joinAt = Math.max(MAX_WAITING, kept.length * 2)
    for (const after of this.afterWrites) after.seq = Math.min(after.seq, seq)
  }

  // ===== Talking to the store =====

  private ask(): void {
    this.asked = true
    if (this.scheduled || this.closed || this.retryTimer) return
    this.scheduled = true
    // The writes of a whole action go together.
    queueMicrotask(() => {
      this.scheduled = false
      if (!this.busy && !this.closed) this.running = this.run()
    })
  }

  /** One request at a time: what is written in the meantime goes in the next one. */
  private async run(): Promise<void> {
    this.busy = true
    try {
      await this.requests()
    } finally {
      this.busy = false
    }
  }

  private async requests(): Promise<void> {
    while (this.asked && !this.closed) {
      this.asked = false
      const answers = this.answers.splice(0)
      try {
        await this.request(false)
        this.failures = 0
        for (const answer of answers) answer(true)
      } catch (err) {
        for (const answer of answers) answer(false)
        if (this.closed) return
        this.problem(errorMessage(err))
        const delay = Math.min(MAX_RETRY_MS, 250 * 2 ** this.failures++)
        this.retryTimer = setTimeout(() => {
          this.retryTimer = undefined
          this.ask()
        }, delay)
        ;(this.retryTimer as { unref?: () => void }).unref?.()
        return
      }
    }
  }

  private async request(close: boolean): Promise<void> {
    if (!this.unsubscribe) {
      await this.previous
      const unsubscribe = await this.store.subscribeSharedRoom(this.key, (message) => this.receive(message))
      this.unsubscribe = unsubscribe
    }
    this.captureMeta()
    const { life, version: after } = this
    // Opening, nothing goes with it: what `onCreate` wrote here is void if the room already exists.
    const batch = life === undefined ? [] : this.waiting.slice(0, MAX_BATCH)
    const entries = batch.map(({ entry }) => JSON.stringify(entry))
    const first = batch[0]?.entry.q ?? this.seq + 1
    this.sent = Math.max(this.sent, first + batch.length - 1)
    const reply = await this.store.syncSharedRoom(this.key, {
      writer: this.writer,
      life,
      open:
        life === undefined
          ? { id: this.opening, snapshot: JSON.stringify({ ...this.base, creator: this.writer }), seqs: this.seqs }
          : undefined,
      after,
      entries,
      seq: first,
      wrote:
        batch.some(({ entry }) => entry.state !== undefined || entry.protect !== undefined) ||
        (life === undefined && this.base.written),
      ...this.host.counts(),
      // The version is of the room this server was in: in another one it would erase what that one has.
      snapshot: this.compact && life !== undefined ? { version: after, state: JSON.stringify(this.base) } : undefined,
      timeoutMs: this.timeoutMs,
      close,
    })
    if (close) return
    this.lastAnswer = Date.now()
    if (reply.lost) {
      // The store lost the room, or this server was away for so long that another one took its place.
      this.life = undefined
      this.opening = generateId()
      this.asked = true
      return
    }
    // `closed` in the meantime: the state still has to advance for the last request, but nobody is told.
    this.handle(reply, after, batch)
    this.down = false
    if (this.closed) return
    this.host.status()
    this.host.answered(this.granted)
    if (this.waiting.length > 0) this.asked = true
  }

  private handle(reply: SharedRoomReply, after: number, batch: Write[]): void {
    // A message may have brought more than this answer, which comes by another connection.
    const known = reply.snapshot ? {} : this.seqs
    this.life = reply.life
    this.seqs = {}
    this.membersOf.clear()
    for (const [writer, { members, seq }] of Object.entries(reply.writers)) {
      this.seqs[writer] = Math.max(seq, known[writer] ?? 0)
      if (writer !== this.writer && members !== null) this.membersOf.set(writer, members)
    }
    this.granted = reply.granted
    this.compact = reply.compact
    const entries = reply.entries.map((text) => JSON.parse(text) as Entry)
    if (reply.added > 0) entries.push(...batch.slice(-reply.added).map(({ entry }) => entry))
    const done = reply.writers[this.writer]?.seq ?? 0

    if (reply.snapshot) {
      const doc = parseDoc(reply.snapshot.state)
      this.advance(doc, reply.snapshot.version, entries, done, true)
    } else {
      // What came by message while the answer was on its way is not applied again.
      this.advance(this.base, this.version, entries.slice(this.version - after), done, false)
    }
    this.readEarly(true)
  }

  private advance(doc: SharedDoc, from: number, entries: Entry[], done: number, whole: boolean): void {
    const own = whole && from === 0 && doc.creator === this.writer
    const others = (whole && !own) || entries.some(({ w }) => w !== this.writer)
    if (others && !this.closed) {
      this.host.beforeOthers()
      // What the application changed in `meta` and was not seen yet would be lost under what comes now.
      this.captureMeta()
    }
    this.base = entries.reduce(applyEntry, doc)
    this.version = from + entries.length
    for (const { w, q } of entries) this.seqs[w] = Math.max(q, this.seqs[w] ?? 0)
    const exists = this.base.creator !== this.writer
    this.waiting = this.waiting.filter(({ entry, seed }) => entry.q > done && !(seed && exists))

    if (others) {
      const before = this.head
      this.head = this.waiting.reduce((head, { entry }) => applyEntry(head, entry), this.base)
      const delta = wireDelta(before.state, this.head.state)
      patchInto(this.host.state(), before.state, this.head.state)
      const meta = this.host.meta()
      if (meta) patchInto(meta, before.meta, this.head.meta)
      if (!this.closed) {
        this.host.changed(delta)
        if (!whole) {
          for (const { w, joined, left } of entries) {
            if (w === this.writer) continue
            if (joined !== undefined) this.host.joinedElsewhere(joined)
            if (left !== undefined) this.host.leftElsewhere(left)
          }
        }
      }
    } else if (this.waiting.length === 0) {
      this.head = this.base
    }

    const due = this.afterWrites.filter(({ seq }) => seq <= done)
    this.afterWrites = this.afterWrites.filter(({ seq }) => seq > done)
    for (const { run } of due) run()
    for (const check of [...this.readyChecks]) check()
  }

  private receive(text?: string): void {
    if (this.closed) return
    if (text === undefined) {
      this.ask()
      return
    }
    const end = text.indexOf(' ')
    // Of this one: the answer of the request brings the same.
    const writer = text.slice(0, end)
    if (writer === this.writer) return
    let message: Message
    try {
      message = JSON.parse(text.slice(end + 1)) as Message
    } catch {
      this.ask()
      return
    }
    const last = message.version + message.entries.length - 1
    if (message.life === this.life && last >= this.version) {
      if (message.members === null) this.membersOf.delete(writer)
      else this.membersOf.set(writer, message.members)
    }
    this.early.push(message)
    this.readEarly()
    for (const check of [...this.readyChecks]) check()
  }

  /** `answered`: right after an answer, which has all that came before it. */
  private readEarly(answered = false): void {
    const waits = this.busy && !answered
    this.early.sort((a, b) => a.version - b.version)
    while (this.early[0]) {
      const { life, version, entries } = this.early[0]
      if (life === this.life && version > this.version + 1) break
      // While a request is on its way, the answer tells what this is about.
      if (life !== this.life && waits) break
      this.early.shift()
      if (life !== this.life) this.ask()
      else {
        const done = this.waiting[0] ? this.waiting[0].entry.q - 1 : this.seq
        this.advance(this.base, this.version, entries.slice(this.version + 1 - version), done, false)
      }
    }
    if (this.early.length > 0) {
      // One is missing: the answer brings all of them.
      if (!waits) {
        this.early = []
        this.ask()
      }
      return
    }
    const due = this.afterMessages.filter(({ checked }) => answered || !checked)
    this.afterMessages = this.afterMessages.filter(({ checked }) => !answered && checked)
    for (const { run } of due) run()
  }

  private problem(problem: string): void {
    this.down = true
    this.host.status(problem)
    for (const { run } of this.afterWrites.splice(0)) run()
    const due = this.afterMessages.filter(({ checked }) => !checked)
    this.afterMessages = this.afterMessages.filter(({ checked }) => checked)
    for (const { run } of due) run()
  }
}
