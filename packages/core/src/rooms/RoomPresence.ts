// @fluxstack/live - Room presence: who is in the room
//
// One entry per person, not per tab: `static presence = true` on a LiveRoom keeps it, components
// describe the person with `this.$room(Room, id).presence.set({ ... })`, and every member receives the
// changes. It lives beside `room.state`, never in it: an app that saves the state does not save who was
// online, and the size limit of the state does not count people.

import { computeDeepDiff } from '../utils/deepDiff'
import { generateId } from '../utils/generateId'
import type { IRoomPubSubAdapter } from './adapters'

export interface RoomPresenceOptions {
  /** How long a person whose connection dropped stays in the list, in ms. Default: 5000 */
  graceMs?: number
}

/** A person in the room. `TInfo` is what the components wrote with `presence.set()`. */
export type RoomPerson<TInfo = Record<string, unknown>> = Partial<Omit<TInfo, 'id' | 'tabs' | 'me'>> & {
  /** `$auth.session.id`, or an id made for the visitor who is not logged in. */
  readonly id: string
  /** Connections (browser tabs) of this person in the room. */
  readonly tabs: number
  /** The person this component belongs to. */
  readonly me: boolean
}

/** `null` removes a field. */
export type RoomPersonInfo<TInfo> = { [K in keyof Omit<TInfo, 'id' | 'tabs' | 'me'>]?: TInfo[K & keyof TInfo] | null }

/** `this.$room(Room, id).presence`, on the server. */
export interface RoomPresenceHandle<TInfo = Record<string, unknown>> {
  /** Merges fields into the entry of the person this component belongs to. Join the room first. */
  set(info: RoomPersonInfo<TInfo>): void
  /** Who is in the room now. */
  readonly list: RoomPerson<TInfo>[]
}

export interface PresencePerson {
  key: string
  id: string
}

/** What goes to the clients: `null` removes a person. */
export type PresenceDelta = Record<string, Record<string, unknown> | null>

/** Fields with the time they were written: the last write of any tab or server wins. */
type StampedInfo = Record<string, [value: unknown, at: number]>

interface Share {
  id: string
  tabs: number
  info: StampedInfo
}

interface Seat {
  connection: string
  info: StampedInfo
  /** Dropped: leaves when it fires. */
  timer?: ReturnType<typeof setTimeout>
  /** Dropped, and the person is already back: only its info counts, until the new seat writes its own. */
  replaced?: boolean
}

/** What this server says to the others about the people connected to it. */
interface PeerMessage {
  from: string
  seq: number
  people?: Record<string, Share | null>
  /** `people` is everyone, not only who changed. */
  full?: boolean
  /** Send everyone: `'*'` or the server asked. */
  ask?: string
  /** Shutting down. */
  bye?: boolean
}

interface Peer {
  seq: number
  seen: number
  people: Map<string, Share>
  timer?: ReturnType<typeof setTimeout>
}

const DEFAULT_GRACE_MS = 5000
/** Changes of this window go in one frame: when a server restarts, everyone comes back at once. */
const FLUSH_MS = 50
const MAX_INFO_SIZE = 2048
const PEER_HEARTBEAT_MS = 5000
const PEER_TTL_MS = 15_000
/** Owned by the framework, or unsafe as a key. */
const RESERVED = new Set(['id', 'tabs', 'me', '__proto__'])

function background(timer: ReturnType<typeof setTimeout>): ReturnType<typeof setTimeout> {
  ;(timer as { unref?: () => void }).unref?.()
  return timer
}

export class RoomPresence {
  private readonly graceMs: number
  private readonly seats = new Map<string, { id: string; seats: Map<string, Seat> }>()
  private readonly keys = new Map<string, string>()
  /** What the members already have. */
  private readonly sent = new Map<string, Record<string, unknown>>()
  private readonly dirty = new Set<string>()
  private readonly dirtyHere = new Set<string>()
  private flushTimer: ReturnType<typeof setTimeout> | undefined
  private clock = 0
  private closed = false

  /** This room on this server. A room that closes and opens again is another one. */
  private readonly serverId = generateId()
  private readonly peers = new Map<string, Peer>()
  private readonly channel: string
  private seq = 0
  private heartbeat: ReturnType<typeof setInterval> | undefined
  private unsubscribe: (() => void) | undefined

  constructor(
    roomId: string,
    options: RoomPresenceOptions,
    private readonly send: (delta: PresenceDelta) => void,
    private readonly pubsub?: IRoomPubSubAdapter,
  ) {
    this.graceMs = options.graceMs ?? DEFAULT_GRACE_MS
    // `$` is not allowed in a room name: no browser can speak in this channel.
    this.channel = `$presence:${roomId}`
    if (pubsub) void this.connect(pubsub)
  }

  // ===== People of this server =====

  enter(componentId: string, person: PresencePerson, connection: string): void {
    if (this.closed) return
    this.remove(componentId)
    let here = this.seats.get(person.key)
    if (!here) this.seats.set(person.key, (here = { id: person.id, seats: new Map() }))
    const known = [...here.seats.values()].some((seat) => seat.connection === connection && !seat.timer)
    if (!known) {
      const dropped = this.oldestDropped(person.key)
      for (const seat of here.seats.values()) if (seat.connection === dropped) seat.replaced = true
    }
    here.seats.set(componentId, { connection, info: {} })
    this.keys.set(componentId, person.key)
    this.touch(person.key)
  }

  /** `dropped`: the connection was lost, so the person may be back in a moment. */
  leave(componentId: string, dropped: boolean): void {
    const key = this.keys.get(componentId)
    const seat = key === undefined ? undefined : this.seats.get(key)?.seats.get(componentId)
    if (!seat || seat.timer) return
    if (dropped && this.graceMs > 0 && !this.closed) {
      seat.timer = background(setTimeout(() => this.remove(componentId), this.graceMs))
      return
    }
    this.remove(componentId)
  }

  /** The user of the connection changed. What was written about the previous one goes away. */
  identify(componentId: string, person: PresencePerson, connection: string): boolean {
    const key = this.keys.get(componentId)
    if (key === undefined || key === person.key) return false
    this.enter(componentId, person, connection)
    return true
  }

  set(componentId: string, info: Record<string, unknown>): void {
    const key = this.keys.get(componentId)
    const here = key === undefined ? undefined : this.seats.get(key)
    const seat = here?.seats.get(componentId)
    if (key === undefined || !here || !seat || seat.timer) return

    const json = JSON.stringify(info)
    const copy = JSON.parse(json) as Record<string, unknown>
    const next = { ...seat.info }
    const at = this.now()
    for (const field of Object.keys(copy)) {
      if (RESERVED.has(field)) continue
      const value = copy[field]
      const current = next[field]
      if (value === null) delete next[field]
      // Same data keeps the same reference, so it is not sent again.
      else next[field] = [current && JSON.stringify(current[0]) === JSON.stringify(value) ? current[0] : value, at]
    }
    const size = JSON.stringify(Object.entries(next).map(([field, [value]]) => [field, value])).length
    if (size > MAX_INFO_SIZE) {
      throw new Error(
        `presence.set(): ${size} characters for one person, and the limit is ${MAX_INFO_SIZE}. ` +
          'Every member of the room receives it: keep a name and a status here, and the rest in the room state.',
      )
    }
    seat.info = next
    for (const [id, other] of here.seats) if (other.replaced) this.forgetSeat(key, id)
    this.touch(key)
  }

  list(componentId?: string): RoomPerson[] {
    const mine = componentId === undefined ? undefined : this.keys.get(componentId)
    const people: RoomPerson[] = []
    for (const key of this.allKeys()) {
      const entry = this.entryOf(key)
      if (entry) people.push({ ...entry, me: key === mine } as RoomPerson)
    }
    return people
  }

  /** What a component needs on joining. The next frame brings whatever is not here yet. */
  snapshotFor(componentId: string): { $presence: PresenceDelta; $me: string | null } {
    return { $presence: Object.fromEntries(this.sent), $me: this.keys.get(componentId) ?? null }
  }

  close(): void {
    if (this.closed) return
    this.closed = true
    this.publish({ bye: true })
    clearTimeout(this.flushTimer)
    clearInterval(this.heartbeat)
    for (const { seats } of this.seats.values()) for (const seat of seats.values()) clearTimeout(seat.timer)
    for (const peer of this.peers.values()) clearTimeout(peer.timer)
    this.unsubscribe?.()
  }

  private now(): number {
    return (this.clock = Math.max(Date.now(), this.clock + 1))
  }

  private remove(componentId: string): void {
    const key = this.keys.get(componentId)
    if (key === undefined) return
    this.forgetSeat(key, componentId)
    const here = this.seats.get(key)
    // What is left was waiting for someone who came back and left again.
    if (here && [...here.seats.values()].every((seat) => seat.replaced)) {
      for (const id of [...here.seats.keys()]) this.forgetSeat(key, id)
    }
    this.touch(key)
  }

  private forgetSeat(key: string, componentId: string): void {
    const here = this.seats.get(key)
    clearTimeout(here?.seats.get(componentId)?.timer)
    here?.seats.delete(componentId)
    if (here?.seats.size === 0) this.seats.delete(key)
    this.keys.delete(componentId)
  }

  private oldestDropped(key: string): string | undefined {
    for (const seat of this.seats.get(key)?.seats.values() ?? []) {
      if (seat.timer && !seat.replaced) return seat.connection
    }
    return undefined
  }

  private shareOf(key: string): Share | undefined {
    const here = this.seats.get(key)
    if (!here) return undefined
    const connections = new Set<string>()
    const info: StampedInfo = {}
    for (const seat of here.seats.values()) {
      if (!seat.replaced) connections.add(seat.connection)
      mergeInfo(info, seat.info)
    }
    return { id: here.id, tabs: connections.size, info }
  }

  private allKeys(): Set<string> {
    const keys = new Set(this.seats.keys())
    for (const peer of this.peers.values()) for (const key of peer.people.keys()) keys.add(key)
    return keys
  }

  private entryOf(key: string): Record<string, unknown> | undefined {
    const shares = [this.shareOf(key), ...[...this.peers.values()].map((peer) => peer.people.get(key))]
    const info: StampedInfo = {}
    let id: string | undefined
    let tabs = 0
    for (const share of shares) {
      if (!share) continue
      id ??= share.id
      tabs += share.tabs
      mergeInfo(info, share.info)
    }
    if (id === undefined) return undefined
    const entry: Record<string, unknown> = { id, tabs }
    for (const field of Object.keys(info)) entry[field] = info[field]?.[0]
    return entry
  }

  // ===== Sending =====

  private touch(key: string, here = true): void {
    if (this.closed) return
    this.dirty.add(key)
    if (here) this.dirtyHere.add(key)
    this.flushTimer ??= background(setTimeout(() => this.flush(), FLUSH_MS))
  }

  private flush(): void {
    this.flushTimer = undefined
    const delta: PresenceDelta = {}
    for (const key of this.dirty) {
      const before = this.sent.get(key)
      const entry = this.entryOf(key)
      if (!entry) {
        if (this.sent.delete(key)) delta[key] = null
        continue
      }
      const change = before ? computeDeepDiff(before, entry, 1) : entry
      if (!change) continue
      this.sent.set(key, entry)
      delta[key] = change
    }
    this.dirty.clear()
    if (Object.keys(delta).length > 0) this.send(delta)

    if (this.pubsub && this.dirtyHere.size > 0) {
      const people: Record<string, Share | null> = {}
      for (const key of this.dirtyHere) people[key] = this.shareOf(key) ?? null
      this.publish({ people })
    }
    this.dirtyHere.clear()
  }

  // ===== Other servers =====
  //
  // Each server tells the others about its own people. Pub/sub may lose messages: they are numbered, and
  // whoever misses one asks for everything again. A server that goes silent takes its people with it.

  private async connect(pubsub: IRoomPubSubAdapter): Promise<void> {
    try {
      const unsubscribe = await pubsub.subscribe(this.channel, (_event, data) => this.receive(data as PeerMessage))
      if (this.closed) return unsubscribe()
      this.unsubscribe = unsubscribe
    } catch {
      return
    }
    this.publish({ ask: '*', full: true, people: this.shares() })
    this.heartbeat = setInterval(() => this.beat(), PEER_HEARTBEAT_MS)
    background(this.heartbeat)
  }

  private shares(): Record<string, Share> {
    const people: Record<string, Share> = {}
    for (const key of this.seats.keys()) {
      const share = this.shareOf(key)
      if (share) people[key] = share
    }
    return people
  }

  private publish(message: Omit<PeerMessage, 'from' | 'seq'>): void {
    if (!this.pubsub) return
    if (message.people) this.seq++
    this.pubsub.publish(this.channel, 'presence', { from: this.serverId, seq: this.seq, ...message })?.catch(() => {})
  }

  private beat(): void {
    if (this.seats.size > 0) this.publish({})
    const now = Date.now()
    for (const [id, peer] of this.peers) if (now - peer.seen > PEER_TTL_MS) this.forgetPeer(id)
  }

  private receive(message: PeerMessage): void {
    const { from, seq, people, full, ask, bye } = message
    if (this.closed || from === this.serverId) return
    if (ask === '*' || ask === this.serverId) this.publish({ full: true, people: this.shares() })

    let peer = this.peers.get(from)
    if (bye) {
      // Its people are coming back through another server.
      if (peer) peer.timer ??= background(setTimeout(() => this.forgetPeer(from), this.graceMs))
      return
    }
    if (full && people) {
      if (!peer) this.peers.set(from, (peer = { seq, seen: 0, people: new Map() }))
      for (const key of [...peer.people.keys()]) if (!(key in people)) this.applyShare(peer, key, null)
    } else if (!peer || seq !== peer.seq + (people ? 1 : 0)) {
      // A question alone says nothing about people.
      if (ask === undefined) this.publish({ ask: from })
      return
    }
    peer.seq = seq
    peer.seen = Date.now()
    for (const key of Object.keys(people ?? {})) this.applyShare(peer, key, people?.[key] ?? null)
  }

  private applyShare(peer: Peer, key: string, share: Share | null): void {
    const before = peer.people.get(key)?.tabs ?? 0
    if (share) peer.people.set(key, share)
    else peer.people.delete(key)
    if (share && share.tabs > before) {
      // Dropped here and back there: the same tab.
      const dropped = this.oldestDropped(key)
      for (const [id, seat] of [...(this.seats.get(key)?.seats ?? [])]) {
        if (dropped !== undefined && seat.connection === dropped) this.remove(id)
      }
    }
    this.touch(key, false)
  }

  private forgetPeer(id: string): void {
    const peer = this.peers.get(id)
    if (!peer) return
    clearTimeout(peer.timer)
    this.peers.delete(id)
    for (const key of peer.people.keys()) this.touch(key, false)
  }
}

function mergeInfo(target: StampedInfo, source: StampedInfo): void {
  for (const field of Object.keys(source)) {
    const stamped = source[field]
    const current = target[field]
    if (stamped && (!current || stamped[1] >= current[1])) target[field] = stamped
  }
}
