// @fluxstack/live - Room Event Bus (Pub/Sub server-side)

import { logError } from '../debug/log'

type EventHandler<T = unknown> = (data: T) => void

interface RoomSubscription {
  roomType: string
  roomId: string
  event: string
  /**
   * Handler guardado com o payload apagado: o barramento despacha por chave
   * (tipo:sala:evento), então quem assinou `evento` recebe o dado de `evento`.
   */
  handler: EventHandler<unknown>
  componentId: string
}

/**
 * Ids de sala têm `:` (`chat:vip`) e o evento vem do cliente: com `:` como
 * separador, `chat` + `vip:msg` e `chat:vip` + `msg` dariam a mesma chave.
 */
const KEY_SEPARATOR = '\0'
const roomPrefix = (roomType: string, roomId: string) => `${roomType}${KEY_SEPARATOR}${roomId}${KEY_SEPARATOR}`
const eventKey = (roomType: string, roomId: string, event: string) => roomPrefix(roomType, roomId) + event

/** O índice reverso aponta para a chave enquanto o componente tiver algum ouvinte nela. */
function removeSubscription(
  subscriptions: Map<string, Set<RoomSubscription>>,
  componentIndex: Map<string, Set<string>>,
  key: string,
  subscription: RoomSubscription,
): void {
  const subs = subscriptions.get(key)
  if (!subs?.delete(subscription)) return
  if (subs.size === 0) subscriptions.delete(key)
  const { componentId } = subscription
  for (const sub of subs) if (sub.componentId === componentId) return
  const keys = componentIndex.get(componentId)
  keys?.delete(key)
  if (keys?.size === 0) componentIndex.delete(componentId)
}

function collectStats(subscriptions: Map<string, Set<RoomSubscription>>) {
  const rooms: Record<string, { events: Record<string, number> }> = {}
  let total = 0
  for (const subs of subscriptions.values()) {
    const [first] = subs
    if (!first) continue
    const room = (rooms[`${first.roomType}:${first.roomId}`] ??= { events: {} })
    room.events[first.event] = subs.size
    total += subs.size
  }
  return { totalSubscriptions: total, rooms }
}

export function createTypedRoomEventBus<TRoomEvents extends object>() {
  const subscriptions = new Map<string, Set<RoomSubscription>>()
  /** Reverse index: componentId -> Set of subscription keys for O(1) unsubscribeAll */
  const componentIndex = new Map<string, Set<string>>()

  return {
    on<K extends keyof TRoomEvents, E extends keyof TRoomEvents[K]>(
      roomType: K,
      roomId: string,
      event: E,
      componentId: string,
      handler: EventHandler<TRoomEvents[K][E]>,
    ): () => void {
      const key = eventKey(roomType as string, roomId, event as string)

      if (!subscriptions.has(key)) {
        subscriptions.set(key, new Set())
      }

      const subscription: RoomSubscription = {
        roomType: roomType as string,
        roomId,
        event: event as string,
        handler: handler as EventHandler<unknown>,
        componentId,
      }

      subscriptions.get(key)!.add(subscription)

      // Update reverse index
      if (!componentIndex.has(componentId)) {
        componentIndex.set(componentId, new Set())
      }
      componentIndex.get(componentId)!.add(key)

      return () => removeSubscription(subscriptions, componentIndex, key, subscription)
    },

    emit<K extends keyof TRoomEvents, E extends keyof TRoomEvents[K]>(
      roomType: K,
      roomId: string,
      event: E,
      data: TRoomEvents[K][E],
      excludeComponentId?: string,
    ): number {
      const key = eventKey(roomType as string, roomId, event as string)
      const subs = subscriptions.get(key)

      if (!subs || subs.size === 0) return 0

      let notified = 0
      for (const sub of subs) {
        if (excludeComponentId && sub.componentId === excludeComponentId) continue

        try {
          sub.handler(data)
          notified++
        } catch (error) {
          logError(`[RoomEventBus] Error in handler [${key}]:`, error)
        }
      }

      return notified
    },

    unsubscribeAll(componentId: string): number {
      const keys = componentIndex.get(componentId)
      if (!keys) return 0

      let removed = 0

      for (const key of keys) {
        const subs = subscriptions.get(key)
        if (!subs) continue

        for (const sub of subs) {
          if (sub.componentId === componentId) {
            subs.delete(sub)
            removed++
          }
        }

        if (subs.size === 0) {
          subscriptions.delete(key)
        }
      }

      componentIndex.delete(componentId)
      return removed
    },

    clearRoom<K extends keyof TRoomEvents>(roomType: K, roomId: string): number {
      const prefix = roomPrefix(roomType as string, roomId)
      let removed = 0

      for (const key of subscriptions.keys()) {
        if (key.startsWith(prefix)) {
          const subs = subscriptions.get(key)
          if (subs) {
            // Clean reverse index for all affected components
            for (const sub of subs) {
              componentIndex.get(sub.componentId)?.delete(key)
            }
            removed += subs.size
          }
          subscriptions.delete(key)
        }
      }

      return removed
    },

    getStats(): { totalSubscriptions: number; rooms: Record<string, { events: Record<string, number> }> } {
      return collectStats(subscriptions)
    },
  }
}

export class RoomEventBus {
  private subscriptions = new Map<string, Set<RoomSubscription>>()
  /** Reverse index: componentId -> Set of subscription keys for O(1) unsubscribeAll */
  private componentIndex = new Map<string, Set<string>>()

  /** `T` é o payload esperado do evento (o barramento é indexado por string). */
  on<T = unknown>(
    roomType: string,
    roomId: string,
    event: string,
    componentId: string,
    handler: EventHandler<T>,
  ): () => void {
    const key = eventKey(roomType, roomId, event)

    if (!this.subscriptions.has(key)) {
      this.subscriptions.set(key, new Set())
    }

    const subscription: RoomSubscription = {
      roomType,
      roomId,
      event,
      handler: handler as EventHandler<unknown>,
      componentId,
    }
    this.subscriptions.get(key)!.add(subscription)

    // Update reverse index
    if (!this.componentIndex.has(componentId)) {
      this.componentIndex.set(componentId, new Set())
    }
    this.componentIndex.get(componentId)!.add(key)

    return () => removeSubscription(this.subscriptions, this.componentIndex, key, subscription)
  }

  emit(roomType: string, roomId: string, event: string, data: unknown, excludeComponentId?: string): number {
    const key = eventKey(roomType, roomId, event)
    const subs = this.subscriptions.get(key)

    if (!subs || subs.size === 0) return 0

    let notified = 0
    for (const sub of subs) {
      if (excludeComponentId && sub.componentId === excludeComponentId) continue

      try {
        sub.handler(data)
        notified++
      } catch (error) {
        logError(`[RoomEventBus] Error in handler [${key}]:`, error)
      }
    }

    return notified
  }

  unsubscribeAll(componentId: string): number {
    const keys = this.componentIndex.get(componentId)
    if (!keys) return 0

    let removed = 0

    for (const key of keys) {
      const subs = this.subscriptions.get(key)
      if (!subs) continue

      for (const sub of subs) {
        if (sub.componentId === componentId) {
          subs.delete(sub)
          removed++
        }
      }

      if (subs.size === 0) {
        this.subscriptions.delete(key)
      }
    }

    this.componentIndex.delete(componentId)
    return removed
  }

  clearRoom(roomType: string, roomId: string): number {
    const prefix = roomPrefix(roomType, roomId)
    let removed = 0

    for (const key of this.subscriptions.keys()) {
      if (key.startsWith(prefix)) {
        const subs = this.subscriptions.get(key)
        if (subs) {
          // Clean reverse index for all affected components
          for (const sub of subs) {
            this.componentIndex.get(sub.componentId)?.delete(key)
          }
          removed += subs.size
        }
        this.subscriptions.delete(key)
      }
    }

    return removed
  }

  getStats() {
    return collectStats(this.subscriptions)
  }
}

export type { EventHandler, RoomSubscription }
