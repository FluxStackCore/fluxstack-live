// Um Redis de mentira para `shareRoomState`: o mesmo que SYNC_ROOM_LUA (packages/redis) faz, em memória. Com `net`, cada
// resposta e cada mensagem chega quando o teste quiser, ou não chega.
import type { IRoomPubSubAdapter, SharedRoomReply, SharedRoomRequest } from '../../rooms/adapters'

interface Saved {
  life: string | undefined
  version: number
  snapshot: { version: number; state: string }
  log: string[]
  writers: Map<string, { until: number; members: number; slots: number; seq: number }>
}

export interface Net {
  /** Uma resposta (`answer`) ou mensagem. Chamadas de um mesmo `link` têm de sair em ordem. */
  deliver: (link: string, run: () => void, fail?: () => void) => void
}

const now: Net = { deliver: (_link, run) => run() }

export class SharedRoomStoreFake {
  readonly rooms = new Map<string, Saved>()
  readonly listeners = new Map<string, Map<string, (message?: string) => void>>()
  private readonly dead = new Set<string>()
  requests = 0
  private links = 0
  private lives = 0

  constructor(
    private readonly net: Net = now,
    /** Compacta a cada tantas mudanças. */
    private readonly compactAt = 200,
  ) {}

  /** O servidor morre: nada mais sai dele, e nada chega. */
  kill(name: string) {
    this.dead.add(name)
    for (const listeners of this.listeners.values()) {
      for (const id of [...listeners.keys()]) if (id.startsWith(`${name}:`)) listeners.delete(id)
    }
  }

  /** O adapter de um servidor. Só tem o que `shareRoomState` usa. */
  adapter(name = `s${this.links++}`): IRoomPubSubAdapter {
    return {
      publish: async () => {},
      subscribe: async () => () => {},
      publishMembership: async () => {},
      publishStateChange: async () => {},
      subscribeSharedRoom: async (key, handler) => {
        const listeners = this.listeners.get(key) ?? new Map()
        this.listeners.set(key, listeners)
        const id = `${name}:${this.links++}`
        listeners.set(id, handler)
        return () => listeners.delete(id)
      },
      syncSharedRoom: (key, request) =>
        new Promise((resolve, reject) => {
          if (this.dead.has(name)) return
          this.requests++
          const reply = this.sync(key, request)
          this.net.deliver(
            `${name} answers`,
            () => resolve(reply),
            () => reject(new Error('answer lost')),
          )
        }),
    }
  }

  sync(key: string, request: SharedRoomRequest): SharedRoomReply {
    const { writer, life, open, after, entries, seq, members, slots, max, snapshot, timeoutMs, close } = request
    const time = Date.now()
    let room = this.rooms.get(key)
    if (open) {
      const used = [...(room?.writers ?? [])].some(([id, { until }]) => id !== writer && until > time)
      if (!room?.life || (!room.life.startsWith(`${open.id}:`) && !used)) {
        const writers: Saved['writers'] = new Map()
        for (const [id, last] of Object.entries(open.seqs))
          writers.set(id, { until: 0, members: 0, slots: 0, seq: last })
        room = {
          life: `${open.id}:${++this.lives}`,
          version: 0,
          snapshot: { version: 0, state: open.snapshot },
          log: [],
          writers,
        }
        this.rooms.set(key, room)
      }
    } else if (!room || room.life !== life) {
      return { lost: true, life: '', version: 0, entries: [], added: 0, granted: 0, writers: {}, compact: false }
    }

    const known = room.writers.get(writer)
    const me = known ?? { until: 0, members: -1, slots: 0, seq: 0 }
    const before = room.version
    const added = entries.filter((_, i) => seq + i > me.seq)
    me.seq = Math.max(me.seq, entries.length > 0 ? seq + entries.length - 1 : 0)
    room.log.push(...added)
    room.version += added.length

    let taken = 0
    for (const [id, other] of room.writers) {
      if (other.until <= time) Object.assign(other, { until: 0, members: 0, slots: 0 })
      else if (id !== writer) taken += other.slots
    }
    const granted = max > 0 ? Math.min(slots, Math.max(0, max - taken)) : slots
    const counted = me.members
    Object.assign(me, { until: time + timeoutMs, members, slots: Math.max(granted, members) })
    room.writers.set(writer, me)
    const openLife = room.life as string
    if (close) {
      room.writers.delete(writer)
      if (![...room.writers.values()].some(({ until }) => until > time)) room.life = undefined
    }

    if (added.length > 0 || close || counted !== members) {
      const head = JSON.stringify({ life: openLife, version: before + 1, members: close ? null : members })
      const message = `${writer} ${head.slice(0, -1)},"entries":[${added.join(',')}]}`
      for (const id of this.listeners.get(key)?.keys() ?? []) {
        this.net.deliver(`${id} messages`, () => this.listeners.get(key)?.get(id)?.(message))
      }
    }
    if (snapshot && snapshot.version > room.snapshot.version && snapshot.version <= before) {
      room.log.splice(0, snapshot.version - room.snapshot.version)
      room.snapshot = snapshot
    }

    const whole = open !== undefined || after < room.snapshot.version
    const from = whole ? room.snapshot.version : after
    return {
      life: openLife,
      version: room.version,
      snapshot: whole ? room.snapshot : undefined,
      entries: room.log.slice(from - room.snapshot.version, room.log.length - added.length),
      added: added.length,
      granted,
      writers: Object.fromEntries(
        [...room.writers].map(([id, { until, members, seq }]) => [id, { members: until ? members : null, seq }]),
      ),
      compact: added.length > 0 && room.log.length >= this.compactAt,
    }
  }
}
