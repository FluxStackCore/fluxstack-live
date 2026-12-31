// @fluxstack/live - WebSocket Send Batcher
//
// Batches outgoing WebSocket messages per connection using microtask scheduling.
// Instead of N individual ws.send() calls per tick, accumulates messages and
// sends a single JSON array per connection at the end of the synchronous tick.
//
// STATE_DELTA messages for the same componentId are deduplicated (merged).
//
// Pre-serialized messages (from room broadcasts) bypass JSON.stringify entirely.

import type { GenericWebSocket } from './types'
import { MAX_QUEUE_SIZE } from '../protocol/constants'
import { liveWarn } from '../debug/LiveLogger'
import { errorMessage } from '../utils/errors'
import { listDeltasLost } from '../utils/listSync'

/** Mensagem JSON enfileirada para envio (serializada no flush). */
export interface PendingMessage {
  type: string
  componentId: string
  payload?: unknown
  timestamp?: number | undefined
  userId?: string | undefined
  room?: string | undefined
  requestId?: string | undefined
}

/** `payload.delta` de um STATE_DELTA, quando é um objeto plano. */
function deltaOf(msg: QueueItem): Record<string, unknown> | undefined {
  if (typeof msg === 'string' || msg.type !== 'STATE_DELTA' || !msg.componentId || !isPlainObject(msg.payload))
    return undefined
  const delta = msg.payload.delta
  return isPlainObject(delta) ? delta : undefined
}

// A queued item is either an object (needs serialization) or a pre-serialized string
type QueueItem = PendingMessage | string

// Global per-WS message queues
const wsQueues = new WeakMap<GenericWebSocket, QueueItem[]>()
// Track which WS connections have a flush scheduled
const scheduledFlushes = new WeakSet<GenericWebSocket>()
// Set of WS connections that need flushing (use array since WeakSet isn't iterable)
let pendingWs: GenericWebSocket[] = []
let globalFlushScheduled = false

// ===== Telemetry (fixes #7) =====
//
// Before this was added, the batcher silently dropped messages in three
// places: backpressure (queue full), ws closed between queue and flush,
// and serialization errors inside flushAll. Now every drop increments a
// counter and (for backpressure) emits a one-shot warning per connection
// so operators notice churn.

interface BatcherStats {
  /** Messages dropped because the per-connection queue reached MAX_QUEUE_SIZE. */
  droppedBackpressure: number
  /** Messages dropped because the WebSocket was closed at flush time. */
  droppedClosed: number
  /** Messages dropped because JSON.stringify / ws.send threw during flush. */
  droppedSerializationError: number
}

const stats: BatcherStats = {
  droppedBackpressure: 0,
  droppedClosed: 0,
  droppedSerializationError: 0,
}

/** Connections that have already been warned about backpressure (one-shot). */
const backpressureWarned = new WeakSet<GenericWebSocket>()

/** Read a snapshot of the batcher's drop counters. */
export function getBatcherStats(): Readonly<BatcherStats> {
  return { ...stats }
}

/** Reset counters (test-only). */
export function resetBatcherStats(): void {
  stats.droppedBackpressure = 0
  stats.droppedClosed = 0
  stats.droppedSerializationError = 0
}

function scheduleWs(ws: GenericWebSocket): void {
  if (!scheduledFlushes.has(ws)) {
    scheduledFlushes.add(ws)
    pendingWs.push(ws)

    if (!globalFlushScheduled) {
      globalFlushScheduled = true
      queueMicrotask(flushAll)
    }
  }
}

/**
 * Optional handler invoked when a connection drops a message to backpressure.
 * Dropping the oldest message means the client has now MISSED a STATE_DELTA and
 * its state has silently drifted. The host (LiveServer) can register a handler
 * here to recover — typically by re-sending a full signed snapshot to that WS.
 * Without a handler, the drop is still counted + warned (see recordBackpressureDrop).
 */
let resyncHandler: ((ws: GenericWebSocket) => void) | null = null

/** Register a handler to recover connections whose queue overflowed. */
export function setResyncHandler(handler: ((ws: GenericWebSocket) => void) | null): void {
  resyncHandler = handler
}

/**
 * Record a backpressure drop, warn once per connection, and request a resync.
 * Fixes #7 H7: previously the batcher silently `shift()`-ed the oldest message
 * with no telemetry. Now we also flag the connection for recovery so the client
 * doesn't stay permanently drifted (FP-1 in specs/02-core-rooms-protocol).
 */
function recordBackpressureDrop(ws: GenericWebSocket): void {
  stats.droppedBackpressure++
  if (!backpressureWarned.has(ws)) {
    backpressureWarned.add(ws)
    liveWarn(
      'websocket',
      null,
      `WsSendBatcher backpressure on connection: per-WS queue reached ${MAX_QUEUE_SIZE} messages. ` +
        `Oldest messages are being dropped — client state has drifted and a resync ` +
        `${resyncHandler ? 'was requested' : 'handler is NOT registered (state will stay stale)'}. ` +
        `This warning is one-shot per connection; check server.getBatcherStats() for running totals.`,
    )
  }
  // Request recovery on every drop; the handler is expected to debounce/coalesce.
  if (resyncHandler) {
    try {
      resyncHandler(ws)
    } catch {
      /* never let recovery break the send path */
    }
  }
}

/**
 * Queue a message to be sent on the next microtask flush.
 * Messages are batched per-WS and sent as a JSON array.
 */
export function queueWsMessage(ws: GenericWebSocket, message: PendingMessage): void {
  if (ws?.readyState !== 1) {
    // Fixes #7 H5/H6: previously this was a silent drop. Count it.
    if (ws) stats.droppedClosed++
    return
  }

  let queue = wsQueues.get(ws)
  if (!queue) {
    queue = []
    wsQueues.set(ws, queue)
  }

  // Backpressure: drop oldest messages when queue is full
  if (queue.length >= MAX_QUEUE_SIZE) {
    queue.shift()
    recordBackpressureDrop(ws)
  }

  queue.push(message)
  scheduleWs(ws)
}

/**
 * Queue a pre-serialized JSON string to be sent on the next microtask flush.
 * Bypasses JSON.stringify entirely — used for room broadcasts where the same
 * message is sent to many connections.
 */
export function queuePreSerialized(ws: GenericWebSocket, serialized: string): void {
  if (ws?.readyState !== 1) {
    if (ws) stats.droppedClosed++
    return
  }

  let queue = wsQueues.get(ws)
  if (!queue) {
    queue = []
    wsQueues.set(ws, queue)
  }

  // Backpressure: drop oldest messages when queue is full
  if (queue.length >= MAX_QUEUE_SIZE) {
    queue.shift()
    recordBackpressureDrop(ws)
  }

  queue.push(serialized)
  scheduleWs(ws)
}

/**
 * Flush all pending WS queues. Called once per microtask.
 */
function flushAll(): void {
  globalFlushScheduled = false
  const connections = pendingWs
  pendingWs = []

  for (const ws of connections) {
    flushOne(ws)
  }
}

/**
 * Flush a single WS's queue synchronously.
 *
 * Exposed so `sendBinaryImmediate` can drain any batched messages BEFORE
 * writing the binary frame — otherwise the binary frame would overtake
 * pending JSON state updates on the wire (fixes #7 H8).
 */
function flushOne(ws: GenericWebSocket): void {
  scheduledFlushes.delete(ws)
  const queue = wsQueues.get(ws)
  if (!queue || queue.length === 0) return
  wsQueues.set(ws, [])

  if (ws.readyState !== 1) {
    // Fixes #7 H5: previously the messages were silently discarded when
    // the connection was closed between queue and flush. Count them.
    stats.droppedClosed += queue.length
    return
  }

  const { frame, lost } = serialize(queue)
  if (lost > 0) stats.droppedSerializationError += lost
  if (frame === null) return
  try {
    ws.send(frame)
  } catch (err) {
    for (const item of queue) listDeltasLost(item)
    stats.droppedSerializationError += queue.length - lost
    liveWarn(
      'websocket',
      null,
      `WsSendBatcher flush failed (${queue.length} message${queue.length === 1 ? '' : 's'} dropped): ${errorMessage(err)}`,
    )
  }
}

/** Um frame com a fila inteira, na ordem. Mensagem que não vira JSON (BigInt, circular) sai sozinha. */
function serialize(queue: QueueItem[]): { frame: string | null; lost: number } {
  const items = queue.length === 1 ? queue : deduplicateDeltas(queue)
  const parts: string[] = []
  for (const item of items) {
    try {
      parts.push(typeof item === 'string' ? item : JSON.stringify(item))
    } catch (err) {
      listDeltasLost(item)
      const { type, componentId } = item as PendingMessage
      liveWarn('websocket', componentId, `WsSendBatcher dropped a ${type} that is not JSON: ${errorMessage(err)}`)
    }
  }
  const lost = items.length - parts.length
  if (parts.length === 0) return { frame: null, lost }
  return { frame: parts.length === 1 && queue.length === 1 ? parts[0]! : `[${parts.join(',')}]`, lost }
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === 'object' && !Array.isArray(v) && Object.getPrototypeOf(v) === Object.prototype
}

/**
 * Deep-merge two delta objects. Plain objects are merged recursively;
 * all other values (primitives, arrays, class instances) use last-write-wins.
 *
 * Fixes #22: the previous shallow spread `{ ...a, ...b }` would overwrite an
 * entire nested object (e.g. `players`) when both deltas touched the same key,
 * silently dropping updates from the first delta.
 *
 * Returns null when one delta cannot say what the two say in order: a field that
 * was cleared (or replaced) and is an object again, or a nested key removed later.
 * The client merges, so it would keep what was removed in between.
 */
function mergeDeltas(
  a: Record<string, unknown>,
  b: Record<string, unknown>,
  nested = false,
): Record<string, unknown> | null {
  const result: Record<string, unknown> = { ...a }
  for (const key of Object.keys(b)) {
    const next = b[key]
    const before = a[key]
    if (isPlainObject(next) && key in a) {
      const merged = isPlainObject(before) ? mergeDeltas(before, next, true) : null
      if (!merged) return null
      result[key] = merged
    } else {
      if (nested && next === null && before !== null) return null
      result[key] = next
    }
  }
  return result
}

/**
 * Merge STATE_DELTA messages for the same componentId.
 * Other message types and pre-serialized strings are preserved as-is.
 *
 * Fast path (the common case): if no componentId appears twice in the batch,
 * we return the input array unchanged — zero allocation. Only when a
 * conflict is detected do we clone the conflicting message and switch to
 * the slow path that materialises a new array. This matters because every
 * fanned-out STATE_DELTA broadcast hits this function once per recipient.
 */
function deduplicateDeltas(messages: QueueItem[]): QueueItem[] {
  // Fast path: scan once to detect duplicates. If none, return input as-is.
  const firstSeen = new Set<string>()
  const hasDuplicate = messages.some((msg) => {
    if (!deltaOf(msg)) return false
    const { componentId } = msg as PendingMessage
    if (firstSeen.has(componentId)) return true
    firstSeen.add(componentId)
    return false
  })
  if (!hasDuplicate) return messages

  /** Onde está o delta que ainda aceita os seguintes do mesmo componente. */
  const openDelta = new Map<string, number>()
  const result: QueueItem[] = []
  for (const item of messages) {
    const delta = deltaOf(item)
    if (delta) {
      const msg = item as PendingMessage
      const index = openDelta.get(msg.componentId)
      const target = index === undefined ? undefined : (result[index] as PendingMessage)
      const merged = target && mergeDeltas(deltaOf(target) ?? {}, delta)
      if (merged) {
        // Copia a mensagem: o delta de quem enviou não é alterado.
        result[index!] = { ...target, payload: { delta: merged }, timestamp: msg.timestamp }
        continue
      }
      openDelta.set(msg.componentId, result.length)
    }
    result.push(item)
  }
  return result
}

/**
 * Send a binary message immediately (bypass batching).
 *
 * Fixes #7 H8: before this fix, `queueWsMessage(A); sendBinaryImmediate(B);`
 * sent B before A because queued messages waited for the next microtask
 * while binary writes happened synchronously. That lets a binary state
 * delta overtake the JSON STATE_UPDATE that establishes the keys it
 * references, producing garbage on the client. We now flush the per-WS
 * queue inline before sending the binary frame so ordering matches the
 * caller's intuition.
 */
export function sendBinaryImmediate(ws: GenericWebSocket, data: Uint8Array): void {
  if (!ws) return
  if (ws.readyState !== 1) {
    stats.droppedClosed++
    return
  }
  // Drain any pending batched messages first so they land on the wire
  // before this binary frame. This preserves caller ordering.
  flushOne(ws)
  try {
    ws.send(data)
  } catch (err) {
    stats.droppedSerializationError++
    liveWarn('websocket', null, `WsSendBatcher sendBinaryImmediate failed: ${errorMessage(err)}`)
  }
}

/**
 * Send a message immediately (bypass batching).
 * Used for ACTION_RESPONSE and other request-response patterns
 * where the client is awaiting an immediate response.
 *
 * Like `sendBinaryImmediate`, this flushes any pending batched messages
 * first so ordering is preserved.
 */
export function sendImmediate(ws: GenericWebSocket, data: string): void {
  if (!ws) return
  if (ws.readyState !== 1) {
    stats.droppedClosed++
    return
  }
  flushOne(ws)
  try {
    ws.send(data)
  } catch (err) {
    stats.droppedSerializationError++
    liveWarn('websocket', null, `WsSendBatcher sendImmediate failed: ${errorMessage(err)}`)
  }
}
