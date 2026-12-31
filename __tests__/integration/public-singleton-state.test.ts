// `registry.publicSingletonState()`: o estado de um singleton aberto a todos, lido fora de uma
// conexão (FluxStack#117: o primeiro HTML de uma página).
import { afterEach, expect, it } from 'vitest'
import { LiveComponent } from '../../packages/core/src/component/LiveComponent'
import { testLive, type TestLive } from '../../packages/client/src/testing'

class Poll extends LiveComponent<{ coffee: number; voters: string[] }, { secret: string }> {
  static componentName = 'Poll'
  static singleton = true
  static defaultState = { coffee: 0, voters: [] as string[] }
  static publicActions = ['vote'] as const
  vote() {
    this.$private.secret = 'só no servidor'
    this.state.coffee++
    this.state.voters = [...this.state.voters, `v${this.state.coffee}`]
  }
}
class Mine extends LiveComponent<{ n: number }> {
  static componentName = 'Mine'
  static defaultState = { n: 0 }
}
class Staff extends Poll {
  static componentName = 'Staff'
  static auth = { required: true }
}
class ByRule extends Poll {
  static componentName = 'ByRule'
  static auth = { authorize: () => false }
}

let live: TestLive
afterEach(() => live?.close())

it('devolve o estado atual, sem $private, e uma cópia', async () => {
  live = await testLive({ components: [Poll] })
  const registry = live.server.registry
  expect(await registry.publicSingletonState('Poll')).toBeNull()

  const ana = await live.connect()
  const poll = await ana.mount(Poll)
  await poll.call('vote')
  await poll.call('vote')
  const state = await registry.publicSingletonState('Poll')
  expect(state).toEqual({ coffee: 2, voters: ['v1', 'v2'] })

  ;(state as { voters: string[] }).voters.push('de fora')
  expect((await registry.publicSingletonState('Poll'))?.voters).toEqual(['v1', 'v2'])
})

it('o singleton some quando a última conexão sai: volta a ser null', async () => {
  live = await testLive({ components: [Poll] })
  const ana = await live.connect()
  const poll = await ana.mount(Poll)
  await poll.call('vote')
  ana.close()
  await live.settle()
  expect(await live.server.registry.publicSingletonState('Poll')).toBeNull()
})

it('recusa o que não pode ir para um HTML igual para todos', async () => {
  live = await testLive({ components: [Poll, Mine, Staff, ByRule] })
  const registry = live.server.registry
  await expect(registry.publicSingletonState('Mine')).rejects.toThrow(/not a singleton/)
  await expect(registry.publicSingletonState('Staff')).rejects.toThrow(/requires login/)
  await expect(registry.publicSingletonState('ByRule')).rejects.toThrow(/requires login/)
  await expect(registry.publicSingletonState('Nope')).rejects.toThrow(/not found/)
})
