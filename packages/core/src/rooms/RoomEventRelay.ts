// @fluxstack/live - Room events between servers (`relayRoomEvents`)
//
// One per open room. It uses a channel of its own, and not the one where the room already publishes events,
// membership and state: there a third-party adapter cannot tell an event called `$state:update` from a state change.

import { generateId } from '../utils/generateId'
import { errorMessage } from '../utils/errors'
import type { IRoomPubSubAdapter } from './adapters'

interface RelayMessage {
  from: string
  data?: unknown
}

/** With the pub/sub down, joining goes on without the events of the other servers. */
const READY_WAIT_MS = 2000
const RETRY_MS = 5000

export class RoomEventRelay {
  /** Until the subscription is active, or the wait is over: events sent before that do not arrive. */
  ready: Promise<void> | undefined
  /** This room on this server, for adapters that deliver to whoever published. */
  private readonly from = generateId()
  private readonly channel: string
  private closed = false
  private unsubscribe: (() => void) | undefined
  private retryTimer: ReturnType<typeof setTimeout> | undefined

  /**
   * @param hasClass - Rooms with and without a class do not hear each other, even with the same id: anyone may join
   *   the plain one and emit anything in it.
   * @param onStatus - `undefined` when it starts listening, or why it is not listening.
   */
  constructor(
    roomId: string,
    hasClass: boolean,
    private readonly pubsub: IRoomPubSubAdapter,
    private readonly deliver: (event: string, data: unknown) => void,
    private readonly onStatus: (problem?: string) => void,
  ) {
    // `$` is not allowed in a room name: no browser can speak in this channel.
    this.channel = `$events:${hasClass ? 'class' : 'plain'}:${roomId}`
    this.ready = new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        if (!this.closed) onStatus(`no answer in ${READY_WAIT_MS}ms`)
        resolve()
      }, READY_WAIT_MS)
      void this.connect().then(() => {
        clearTimeout(timer)
        resolve()
      })
    }).then(() => {
      this.ready = undefined
    })
  }

  publish(event: string, data: unknown): void {
    if (event.startsWith('$')) return
    const message: RelayMessage = { from: this.from, data }
    this.pubsub.publish(this.channel, event, message)?.catch(() => {})
  }

  close(): void {
    this.closed = true
    clearTimeout(this.retryTimer)
    this.unsubscribe?.()
    this.unsubscribe = undefined
  }

  private async connect(): Promise<void> {
    try {
      const unsubscribe = await this.pubsub.subscribe(this.channel, (event, data) => this.receive(event, data))
      if (this.closed) return unsubscribe()
      this.unsubscribe = unsubscribe
      this.onStatus()
    } catch (err) {
      if (this.closed) return
      this.onStatus(errorMessage(err))
      this.retryTimer = setTimeout(() => void this.connect(), RETRY_MS)
      ;(this.retryTimer as { unref?: () => void }).unref?.()
    }
  }

  private receive(event: string, message: unknown): void {
    // `$` is for what the framework says: another server cannot say it through here.
    if (this.closed || typeof event !== 'string' || event.startsWith('$')) return
    const { from, data } = (message ?? {}) as Partial<RelayMessage>
    if (from === undefined || from === this.from) return
    this.deliver(event, data)
  }
}
