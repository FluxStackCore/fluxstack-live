// Cluster Adapter Integration Tests
//
// Tests cross-instance singleton coordination using 2 ComponentRegistries
// with real Redis (Docker: redis on port 16379).
//
// Verifies:
//   1. Singleton ownership claim (first server wins)
//   2. Remote proxy creation (second server gets proxy)
//   3. Action forwarding (proxy → owner via Redis pub/sub)
//   4. State delta broadcasting (owner → proxy via Redis pub/sub)
//   5. Cleanup & singleton release

import { describe, it, expect, beforeAll, beforeEach, afterEach } from 'vitest'
import Redis from 'ioredis'
import { ComponentRegistry } from '../../packages/core/src/component/ComponentRegistry'
import { LiveComponent } from '../../packages/core/src/component/LiveComponent'
import { setLiveComponentContext } from '../../packages/core/src/component/context'
import { StateSignatureManager } from '../../packages/core/src/security/StateSignature'
import { LiveAuthManager } from '../../packages/core/src/auth/LiveAuthManager'
import { RoomEventBus } from '../../packages/core/src/rooms/RoomEventBus'
import { LiveRoomManager } from '../../packages/core/src/rooms/LiveRoomManager'
import { RedisClusterAdapter } from '../../packages/redis/src/RedisClusterAdapter'
import { createMockWS, spyOnConsole } from '../../packages/core/src/__tests__/helpers'
import { REDIS_TEST_PORT, redisAvailable } from '../../packages/redis/src/__tests__/redis-available'

/** Sem Redis local: pula. Na CI: falha (ver redis-available.ts). */
const REDIS_UP = await redisAvailable()

// ===== Test Singleton Component =====

class CounterSingleton extends LiveComponent<{ count: number }> {
  static componentName = 'CounterSingleton'
  static defaultState = { count: 0 }
  static singleton = true
  static publicActions = ['increment', 'decrement', 'set'] as const

  increment() {
    const count = (this.state as any).count + 1
    this.setState({ count })
    return { count }
  }

  decrement() {
    const count = (this.state as any).count - 1
    this.setState({ count })
    return { count }
  }

  set(payload: { count: number }) {
    this.setState({ count: payload.count })
    return { count: payload.count }
  }
}

class ListSingleton extends LiveComponent<{ items: { id: number; done: boolean }[] }> {
  static componentName = 'ListSingleton'
  static defaultState = { items: [] as { id: number; done: boolean }[] }
  static singleton = true
  static publicActions = ['add', 'editInPlaceThenCopy'] as const

  add() {
    this.state.items = [...this.state.items, { id: this.state.items.length, done: false }]
  }
  editInPlaceThenCopy() {
    this.state.items[0]!.done = true
    this.state.items = [...this.state.items]
  }
}

// ===== Helper: create a test registry with cluster adapter =====

function createMocks() {
  return {
    debugger: {
      trackComponentMount: () => {},
      trackComponentUnmount: () => {},
      trackConnection: () => {},
      trackDisconnection: () => {},
      trackAction: () => {},
      trackStateChange: () => {},
      trackActionCall: () => {},
      trackActionResult: () => {},
      trackActionError: () => {},
      trackRoomEmit: () => {},
      isEnabled: false,
      enabled: false,
    },
    performanceMonitor: {
      initializeComponent: () => {},
      recordRenderTime: () => {},
      recordActionTime: () => {},
      removeComponent: () => {},
    },
  }
}

function createTestRegistryWithCluster(cluster: RedisClusterAdapter) {
  const roomEvents = new RoomEventBus()
  const roomManager = new LiveRoomManager(roomEvents)
  const authManager = new LiveAuthManager()
  const stateSignature = new StateSignatureManager({ secret: 'test-secret-32chars-minimum-ok!' })

  setLiveComponentContext({ roomEvents, roomManager })

  const { debugger: debugger_, performanceMonitor } = createMocks()

  const registry = new ComponentRegistry({
    authManager,
    debugger: debugger_ as any,
    stateSignature,
    performanceMonitor: performanceMonitor as any,
    cluster,
  })

  registry.registerComponentClass('CounterSingleton', CounterSingleton as any)

  return { registry, stateSignature, authManager }
}

// ===== Utility =====

function wait(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/**
 * Espera uma condição (sync ou async) virar verdadeira. Substitui os sleeps
 * fixos: sob carga (suíte inteira em paralelo) 200ms de propagação Redis não
 * bastavam e os testes oscilavam.
 */
async function waitFor(cond: () => boolean | Promise<boolean>, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await cond()) return
    await wait(20)
  }
  throw new Error(`waitFor: condição não satisfeita em ${timeoutMs}ms`)
}

// ===== Tests =====

const REDIS_PORT = REDIS_TEST_PORT
const REDIS_HOST = '127.0.0.1'

describe.skipIf(!REDIS_UP)('Cluster Sync - Integration (Real Redis)', () => {
  let redisA: Redis
  let redisB: Redis
  let clusterA: RedisClusterAdapter
  let clusterB: RedisClusterAdapter
  let registryA: ComponentRegistry
  let registryB: ComponentRegistry
  let consoleSpy: ReturnType<typeof spyOnConsole>

  beforeAll(async () => {
    // Verify Redis is reachable
    const testRedis = new Redis({ host: REDIS_HOST, port: REDIS_PORT, lazyConnect: true })
    try {
      await testRedis.connect()
      await testRedis.ping()
      await testRedis.disconnect()
    } catch {
      throw new Error(
        `Redis not available at ${REDIS_HOST}:${REDIS_PORT}. ` +
          `Run: docker run -d --name fluxstack-test-redis -p ${REDIS_PORT}:6379 redis:7-alpine`,
      )
    }
  })

  beforeEach(async () => {
    consoleSpy = spyOnConsole()

    // Create 2 separate Redis connections (simulating 2 servers)
    redisA = new Redis({ host: REDIS_HOST, port: REDIS_PORT, db: 15 })
    redisB = new Redis({ host: REDIS_HOST, port: REDIS_PORT, db: 15 })

    // Flush test db
    await redisA.flushdb()

    // Create cluster adapters
    clusterA = new RedisClusterAdapter({
      redis: redisA,
      prefix: 'test:cluster:',
      stateTtl: 60,
      singletonTtl: 10,
      heartbeatInterval: 60_000, // long interval — we control timing manually
      actionTimeout: 5_000,
    })

    clusterB = new RedisClusterAdapter({
      redis: redisB,
      prefix: 'test:cluster:',
      stateTtl: 60,
      singletonTtl: 10,
      heartbeatInterval: 60_000,
      actionTimeout: 5_000,
    })

    // Start cluster adapters (subscribes to Redis channels)
    await clusterA.start()
    await clusterB.start()

    // Create registries
    const a = createTestRegistryWithCluster(clusterA)
    const b = createTestRegistryWithCluster(clusterB)
    registryA = a.registry
    registryB = b.registry

    // Small delay to let Redis subscriptions establish
    await wait(100)
  })

  afterEach(async () => {
    // Cleanup
    registryA.cleanup()
    registryB.cleanup()

    await clusterA.shutdown()
    await clusterB.shutdown()

    // Flush and disconnect
    try {
      await redisA.flushdb()
    } catch {}
    redisA.disconnect()
    redisB.disconnect()

    consoleSpy.restore()
  })

  // ── Test 1: Singleton Ownership ───────────────────────

  it('first server should claim singleton ownership', async () => {
    const ws1 = createMockWS()
    const result = await registryA.mountComponent(ws1, 'CounterSingleton')

    expect(result.componentId).toBeDefined()
    expect(result.initialState).toEqual({ count: 0 })

    // Verify it's a real local component
    const component = registryA.getComponent(result.componentId)
    expect(component).toBeDefined()

    // Verify Redis has the claim
    const owner = await clusterA.getSingletonOwner('CounterSingleton')
    expect(owner).not.toBeNull()
    expect(owner!.instanceId).toBe(clusterA.instanceId)
  })

  // ── Test 2: Remote Proxy ──────────────────────────────

  it('second server should create remote proxy for existing singleton', async () => {
    // Server A mounts singleton (becomes owner)
    const wsA = createMockWS()
    const resultA = await registryA.mountComponent(wsA, 'CounterSingleton')
    expect(resultA.componentId).toBeDefined()

    // Poll Redis until A's claim is visible to anyone (B will see it on
    // mount). Without this, under CI load B can race the SET NX EX and
    // claim its own ownership, producing two separate componentIds.
    // Bounded by 2s — way more than enough in practice, fails clearly
    // if the cluster adapter is genuinely broken.
    const deadline = Date.now() + 2000
    let visibleViaB: string | undefined
    while (Date.now() < deadline) {
      // Probe: does B's cluster adapter see A's singleton claim yet?
      const claim = await (clusterB as any).getSingletonClaim?.('CounterSingleton').catch(() => null)
      if (claim?.componentId === resultA.componentId) {
        visibleViaB = claim.componentId
        break
      }
      await wait(50)
    }
    // Fallback: if the cluster adapter doesn't expose getSingletonClaim,
    // a generous wait is still better than the original 50ms.
    if (!visibleViaB) await wait(500)

    // Server B mounts same singleton (should get proxy)
    const wsB = createMockWS()
    const resultB = await registryB.mountComponent(wsB, 'CounterSingleton')

    expect(resultB.componentId).toBeDefined()
    // Proxy should have the same componentId as the owner
    expect(resultB.componentId).toBe(resultA.componentId)
    // Component should NOT be in registryB's local components
    expect(registryB.getComponent(resultB.componentId)).toBeUndefined()

    // Stats should show remote singleton
    const stats = registryB.getStats()
    expect(stats.remoteSingletons).toBeDefined()
    expect(stats.remoteSingletons['CounterSingleton']).toBeDefined()
    expect(stats.remoteSingletons['CounterSingleton'].ownerInstanceId).toBe(clusterA.instanceId)
  })

  // ── Test 3: Action Forwarding ─────────────────────────

  it('should forward actions from proxy to owner via Redis', async () => {
    // Server A mounts singleton (owner)
    const wsA = createMockWS()
    const resultA = await registryA.mountComponent(wsA, 'CounterSingleton')

    await waitFor(async () => (await clusterB.getSingletonOwner('CounterSingleton')) !== null)

    // Server B mounts proxy
    const wsB = createMockWS()
    const resultB = await registryB.mountComponent(wsB, 'CounterSingleton')

    // Execute action on Server B (should be forwarded to Server A)
    const actionResult = await registryB.handleMessage(wsB, {
      type: 'CALL_ACTION',
      componentId: resultB.componentId,
      action: 'increment',
      payload: {},
      expectResponse: true,
      timestamp: Date.now(),
    })

    expect(actionResult).not.toBeNull()
    expect(actionResult!.success).toBe(true)
    expect(actionResult!.result).toEqual({ count: 1 })

    // Verify state changed on owner (Server A)
    const component = registryA.getComponent(resultA.componentId)
    expect(component).toBeDefined()
    expect((component!.getSerializableState() as any).count).toBe(1)
  })

  // ── Test 4: State Delta Broadcasting ──────────────────

  it('should broadcast state deltas from owner to proxy clients', async () => {
    // Server A mounts singleton (owner)
    const wsA = createMockWS()
    const resultA = await registryA.mountComponent(wsA, 'CounterSingleton')

    await waitFor(async () => (await clusterB.getSingletonOwner('CounterSingleton')) !== null)

    // Server B mounts proxy
    const wsB = createMockWS()
    await registryB.mountComponent(wsB, 'CounterSingleton')

    // Clear messages so we can track new ones
    wsB._messages.length = 0

    // Execute action on owner directly (state changes → delta published)
    await registryA.executeAction(resultA.componentId, 'increment', {})

    // Espera a propagação via Redis pub/sub
    await waitFor(() => wsB._messages.some((m) => m.includes('"STATE_DELTA"')))

    // Server B's WS should have received the STATE_DELTA
    const deltaMessages = wsB._messages
      .map((m) => {
        try {
          return JSON.parse(m)
        } catch {
          return null
        }
      })
      .filter((m) => m?.type === 'STATE_DELTA')

    expect(deltaMessages.length).toBeGreaterThanOrEqual(1)
    expect(deltaMessages[0].componentId).toBe(resultA.componentId)
    expect(deltaMessages[0].payload.delta).toBeDefined()
    expect(deltaMessages[0].payload.delta.count).toBe(1)
  })

  // ── Listas por operação (#50): em cluster, a lista vai inteira ──

  it('lista com id: em cluster vai inteira, mesmo com clientes que entendem operações', async () => {
    registryA.registerComponentClass('ListSingleton', ListSingleton as any)
    registryB.registerComponentClass('ListSingleton', ListSingleton as any)
    const wsA = createMockWS({ listOps: true })
    const wsB = createMockWS({ listOps: true })
    const { componentId } = await registryA.mountComponent(wsA, 'ListSingleton')
    await waitFor(async () => (await clusterB.getSingletonOwner('ListSingleton')) !== null)
    await registryB.mountComponent(wsB, 'ListSingleton')
    wsA._messages.length = 0
    wsB._messages.length = 0

    for (let i = 0; i < 3; i++) await registryA.executeAction(componentId, 'add', {})
    await registryA.executeAction(componentId, 'editInPlaceThenCopy', {})

    const lists = (ws: typeof wsA) =>
      ws._messages
        .map((m) => JSON.parse(m))
        .filter((m) => m?.type === 'STATE_DELTA')
        .map((m) => m.payload.delta.items)
    await waitFor(() => lists(wsB).length === 4)
    const expected = [
      { id: 0, done: true },
      { id: 1, done: false },
      { id: 2, done: false },
    ]
    for (const ws of [wsA, wsB]) {
      expect(lists(ws).every((items) => Array.isArray(items))).toBe(true)
      expect(lists(ws).at(-1)).toEqual(expected)
    }
    // Quem entra depois, na outra instância, recebe o estado que ela montou com os deltas.
    const wsC = createMockWS({ listOps: true })
    const late = await registryB.mountComponent(wsC, 'ListSingleton')
    expect((late.initialState as { items: unknown }).items).toEqual(expected)
  })

  // ── Test 5: Multiple Actions ──────────────────────────

  it('should handle multiple forwarded actions in sequence', async () => {
    const wsA = createMockWS()
    const resultA = await registryA.mountComponent(wsA, 'CounterSingleton')

    await waitFor(async () => (await clusterB.getSingletonOwner('CounterSingleton')) !== null)

    const wsB = createMockWS()
    const resultB = await registryB.mountComponent(wsB, 'CounterSingleton')

    // Forward 3 increments from B to A
    for (let i = 0; i < 3; i++) {
      const r = await registryB.handleMessage(wsB, {
        type: 'CALL_ACTION',
        componentId: resultB.componentId,
        action: 'increment',
        payload: {},
        expectResponse: true,
        timestamp: Date.now(),
      })
      expect(r!.success).toBe(true)
    }

    // Verify owner state
    const component = registryA.getComponent(resultA.componentId)
    expect((component!.getSerializableState() as any).count).toBe(3)
  })

  // ── Test 6: Singleton Release ─────────────────────────

  it('should release singleton claim when last connection leaves', async () => {
    const wsA = createMockWS()
    const resultA = await registryA.mountComponent(wsA, 'CounterSingleton')

    // Verify claim exists
    let owner = await clusterA.getSingletonOwner('CounterSingleton')
    expect(owner).not.toBeNull()

    // Unmount (last connection)
    registryA.unmountComponent(resultA.componentId, wsA)

    // Release é assíncrono (saveState → release → deleteState em sequência).
    // Polling em vez de sleep fixo: sob carga 100ms não bastava (flaky).
    const deadline = Date.now() + 3000
    do {
      owner = await clusterA.getSingletonOwner('CounterSingleton')
      if (owner === null) break
      await wait(25)
    } while (Date.now() < deadline)
    expect(owner).toBeNull()
  })

  it('publicSingletonState numa instância sem cliente local devolve o estado do singleton que vive na outra', async () => {
    const wsA = createMockWS()
    const { componentId } = await registryA.mountComponent(wsA, 'CounterSingleton')
    await registryA.executeAction(componentId, 'set', { count: 7 })
    await waitFor(async () => (await registryB.publicSingletonState('CounterSingleton'))?.count === 7)

    registryA.unmountComponent(componentId, wsA)
    await waitFor(async () => (await clusterA.getSingletonOwner('CounterSingleton')) === null)
    expect(await registryB.publicSingletonState('CounterSingleton')).toBeNull()
  })

  // ── stateVersion (#56): quem assume depois não herda estado de outra versão ──

  it.each([
    ['outra versão: começa do defaultState', 2, 0],
    ['mesma versão: recupera o estado', 1, 42],
  ])('singleton assumido por outra instância, %s', async (_what, versionOnB, expected) => {
    class VersionA extends CounterSingleton {
      static componentName = 'Versioned'
      static stateVersion = 1
    }
    class VersionB extends CounterSingleton {
      static componentName = 'Versioned'
      static stateVersion = versionOnB
    }
    registryA.registerComponentClass('Versioned', VersionA as any)
    registryB.registerComponentClass('Versioned', VersionB as any)

    const wsA = createMockWS()
    const resultA = await registryA.mountComponent(wsA, 'Versioned')
    await registryA.executeAction(resultA.componentId, 'set', { count: 42 })
    await waitFor(async () => (await clusterA.loadSingletonState('Versioned'))?.count === 42)
    registryA.unmountComponent(resultA.componentId, wsA)
    await waitFor(async () => (await clusterA.getSingletonOwner('Versioned')) === null)

    const resultB = await registryB.mountComponent(createMockWS(), 'Versioned')
    expect(resultB.initialState).toEqual({ count: expected })
  })

  // ── Test 7: Failover — Claim After Release (with state recovery) ──

  it('second server can claim singleton after first releases and recover state', async () => {
    // Server A creates singleton and mutates state
    const wsA = createMockWS()
    const resultA = await registryA.mountComponent(wsA, 'CounterSingleton')
    await registryA.executeAction(resultA.componentId, 'set', { count: 42 })

    await waitFor(async () => (await clusterA.loadSingletonState('CounterSingleton'))?.count === 42)

    // Server A releases (graceful shutdown) — espera o claim sumir de fato
    // (polling; sleep fixo de 100ms era flaky sob carga)
    registryA.unmountComponent(resultA.componentId, wsA)
    const deadline = Date.now() + 3000
    while (Date.now() < deadline && (await clusterA.getSingletonOwner('CounterSingleton')) !== null) {
      await wait(25)
    }

    // Server B claims it — should recover state { count: 42 }
    const wsB = createMockWS()
    const resultB = await registryB.mountComponent(wsB, 'CounterSingleton')

    // Should be a local component (not proxy)
    const component = registryB.getComponent(resultB.componentId)
    expect(component).toBeDefined()

    // State should be recovered from Redis
    expect((component!.getSerializableState() as any).count).toBe(42)

    // Verify new claim is by B
    const owner = await clusterB.getSingletonOwner('CounterSingleton')
    expect(owner).not.toBeNull()
    expect(owner!.instanceId).toBe(clusterB.instanceId)
  })

  // ── Test 10: Crash Recovery — Owner Dies, State Survives ──

  it('should recover singleton state after owner crash (simulated TTL expiry)', async () => {
    // Server A creates singleton and mutates state
    const wsA = createMockWS()
    const resultA = await registryA.mountComponent(wsA, 'CounterSingleton')
    await registryA.executeAction(resultA.componentId, 'increment', {})
    await registryA.executeAction(resultA.componentId, 'increment', {})
    await registryA.executeAction(resultA.componentId, 'increment', {})

    await waitFor(async () => (await clusterA.loadSingletonState('CounterSingleton'))?.count === 3)

    // Verify state is { count: 3 }
    const comp = registryA.getComponent(resultA.componentId)
    expect((comp!.getSerializableState() as any).count).toBe(3)

    // Simulate owner crash: destroy registry without graceful unmount
    // (no releaseSingleton called, claim will expire via TTL)
    registryA.cleanup()

    // Manually delete the singleton claim to simulate TTL expiry
    // (in production this happens after singletonTtl seconds)
    await clusterA.releaseSingleton('CounterSingleton')
    await waitFor(async () => (await clusterB.getSingletonOwner('CounterSingleton')) === null)

    // Server B comes along and mounts the singleton
    const wsB = createMockWS()
    const resultB = await registryB.mountComponent(wsB, 'CounterSingleton')

    // Should be a local component (B is now owner)
    const componentB = registryB.getComponent(resultB.componentId)
    expect(componentB).toBeDefined()

    // State should be recovered from singleton-state key: { count: 3 }
    expect((componentB!.getSerializableState() as any).count).toBe(3)
  })

  // ── Test 8: Connection Cleanup ────────────────────────

  it('should clean up remote proxy on connection close', async () => {
    const wsA = createMockWS()
    await registryA.mountComponent(wsA, 'CounterSingleton')

    await waitFor(async () => (await clusterB.getSingletonOwner('CounterSingleton')) !== null)

    const wsB = createMockWS()
    await registryB.mountComponent(wsB, 'CounterSingleton')

    // Verify proxy exists
    let stats = registryB.getStats()
    expect(Object.keys(stats.remoteSingletons).length).toBe(1)

    // Simulate B disconnect
    registryB.cleanupConnection(wsB)

    // Proxy should be cleaned up
    stats = registryB.getStats()
    expect(Object.keys(stats.remoteSingletons).length).toBe(0)
  })

  // ── Test 9: Multiple Proxy Clients ────────────────────

  it('should handle multiple proxy clients on same server', async () => {
    const wsA = createMockWS()
    const resultA = await registryA.mountComponent(wsA, 'CounterSingleton')

    await waitFor(async () => (await clusterB.getSingletonOwner('CounterSingleton')) !== null)

    // Two clients on server B
    const wsB1 = createMockWS()
    const wsB2 = createMockWS()
    const resultB1 = await registryB.mountComponent(wsB1, 'CounterSingleton')
    const resultB2 = await registryB.mountComponent(wsB2, 'CounterSingleton')

    // Both should get same componentId
    expect(resultB1.componentId).toBe(resultA.componentId)
    expect(resultB2.componentId).toBe(resultA.componentId)

    // Stats should show 2 connections
    const stats = registryB.getStats()
    expect(stats.remoteSingletons['CounterSingleton'].connections).toBe(2)

    // Disconnect one — proxy should remain
    registryB.cleanupConnection(wsB1)
    const stats2 = registryB.getStats()
    expect(stats2.remoteSingletons['CounterSingleton'].connections).toBe(1)

    // Disconnect last — proxy should be removed
    registryB.cleanupConnection(wsB2)
    const stats3 = registryB.getStats()
    expect(Object.keys(stats3.remoteSingletons).length).toBe(0)
  })
})
