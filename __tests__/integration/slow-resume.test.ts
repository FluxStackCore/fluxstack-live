// O servidor manda o estado retomado antes de rodar onMount, e o cliente só sabe o id novo quando ele termina.
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { LiveComponent } from '../../packages/core/src/component/LiveComponent'
import type { LiveServer } from '../../packages/core/src/server/LiveServer'
import { LiveConnection } from '../../packages/client/src/connection'
import { MemoryLink, startMemoryServer, until } from '../memory-server'

let onMount: (() => Promise<void>) | undefined
class Loader extends LiveComponent<{ step: number; text: string }> {
  static componentName = 'Loader'
  static defaultState = { step: 0, text: '' }
  protected override async onMount() {
    await onMount?.call(this)
  }
}

let server: LiveServer
let connection: LiveConnection
beforeEach(async () => {
  server = await startMemoryServer([Loader])
  connection = new LiveConnection({ transport: () => new MemoryLink() })
  await until(() => !!connection.state.connectionId)
})
afterEach(async () => {
  vi.restoreAllMocks()
  connection.destroy()
  await server.shutdown()
})

/** Retoma e devolve as mensagens entregues a quem registra o id novo. */
async function resume(onResume: () => Promise<void>) {
  onMount = undefined
  const mount = { component: 'Loader', props: { text: 'escrito' } }
  const mounted = await connection.sendMessageAndWait({ type: 'COMPONENT_MOUNT', payload: mount } as never)
  const { signedState } = mounted.result as { signedState: unknown }
  onMount = onResume
  const payload = { component: 'Loader', signedState }
  const message = { type: 'COMPONENT_REHYDRATE', componentId: 'x', payload }
  const response = await connection.sendMessageAndWait(message as never)
  const types: string[] = []
  const { newComponentId } = response.result as { newComponentId: string }
  connection.registerComponent(newComponentId, (m) => types.push(m.type))
  return types
}

it('com muitas mudanças em onMount, o estado retomado não se perde', async () => {
  const types = await resume(async function (this: Loader) {
    for (let i = 1; i <= 60; i++) {
      await Promise.resolve()
      await Promise.resolve()
      this.state.step = i
    }
  })
  expect(types[0]).toBe('STATE_REHYDRATED')
  expect(types.length).toBeGreaterThan(33)
})

it('com onMount de mais de 5 s, também não', async () => {
  const { now } = Date
  const types = await resume(async () => {
    await new Promise((resolve) => setTimeout(resolve, 20))
    vi.spyOn(Date, 'now').mockImplementation(() => now() + 9000)
  })
  expect(types[0]).toBe('STATE_REHYDRATED')
})
