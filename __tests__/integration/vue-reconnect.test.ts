// useLive (Vue) contra um LiveServer real: usuário logado depois de uma queda.
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import type { LiveServer } from '../../packages/core/src/server/LiveServer'
import { useLive } from '../../packages/vue/src/index'
import { mountWithLive, type Mounted } from '../../packages/vue/src/__tests__/harness'
import {
  MemoryLink,
  limitAuthWait,
  links,
  settle,
  slowAuth,
  startMemoryServer,
  until,
  type CounterState,
} from '../memory-server'

let server: LiveServer
let app: Mounted<any> | null = null
let reply: 'ok' | 'refuse' | 'hang'

async function counter(name: string) {
  const mounted = mountWithLive(
    { transport: () => new MemoryLink(), reconnectInterval: 10, auth: { token: 't' } },
    () => useLive<CounterState>(name, { count: 0, tags: {} }),
  )
  app = mounted
  await until(() => mounted.ctx.connection.state.authenticated)
  await settle()
  // Monta já logado: o estado passa a ter dono.
  await mounted.child.unmount()
  await mounted.child.mount()
  await until(() => mounted.child.mounted.value)
  await mounted.child.call('increment')
  await settle()
  return mounted.child
}

beforeEach(async () => {
  reply = 'ok'
  server = await startMemoryServer()
  server.useAuth(slowAuth(() => reply))
})
afterEach(async () => {
  app?.unmount()
  app = null
  await server.shutdown()
})

describe('Vue: usuário logado depois de uma queda', () => {
  it.each(['Counter', 'Private'])('%s volta de onde estava', async (name) => {
    const live = await counter(name)
    links[0]!.drop()
    await until(() => links.length === 2 && live.mounted.value)
    await settle()
    expect(live.state.count).toBe(1)
    expect(await live.call('increment')).toBe(2)
  })

  it('login recusado: monta do zero em vez de ficar parado', async () => {
    const live = await counter('Counter')
    reply = 'refuse'
    links[0]!.drop()
    await until(() => links.length === 2 && live.mounted.value)
    expect(await live.call('increment')).toBe(1)
  })

  it('login que nunca responde: o componente volta mesmo assim', async () => {
    limitAuthWait(100)
    const live = await counter('Counter')
    reply = 'hang'
    links[0]!.drop()
    await until(() => links.length === 2 && live.mounted.value)
    expect(await live.call('increment')).toBe(1)
  })

  it('outra queda durante a espera do login não perde o estado', async () => {
    const live = await counter('Counter')
    reply = 'hang'
    links[0]!.drop()
    await until(() => !!links[1]?.sent.some((m) => m.type === 'AUTH'))
    await settle()
    reply = 'ok'
    links[1]!.drop()
    await until(() => links.length === 3 && live.mounted.value)
    await settle()
    expect(live.state.count).toBe(1)
  })
})
