// `@fluxstack/live-client/testing`: o exemplo da documentação, mais duas conexões e uma queda.
import { LiveComponent, LiveRoom } from '@fluxstack/live'
import { afterEach, describe, expect, it } from 'vitest'
import { testLive, type TestLive } from '../testing'

class PollRoom extends LiveRoom<{ total: number }, Record<string, never>, { voted: { by: string } }> {
  static roomName = 'poll'
  static defaultState = { total: 0 }
}

class LivePoll extends LiveComponent<{ coffee: number; note: string }> {
  static componentName = 'LivePoll'
  static singleton = true
  static defaultState = { coffee: 0, note: '' }
  static publicActions = ['voteCoffee', 'slowVote', 'whoAmI', 'announce'] as const
  static updatableFields = ['note'] as const

  voteCoffee() {
    return ++this.state.coffee
  }
  async slowVote() {
    await new Promise((r) => setTimeout(r, 15))
    this.state.coffee += 10
  }
  whoAmI() {
    return this.$auth.session?.id ?? null
  }
  async announce() {
    const room = this.$room(PollRoom, 'geral')
    await room.join()
    room.emit('voted', { by: String(this.$auth.session?.id) }, { includeSelf: true })
  }
  reset() {
    this.state.coffee = 0
  }
}

class Cart extends LiveComponent<{ items: string[] }> {
  static componentName = 'Cart'
  static defaultState = { items: [] as string[] }
  static publicActions = ['add', 'whoAmI'] as const
  whoAmI() {
    return this.$auth.session?.id ?? null
  }
  add(p: { item: string }) {
    this.state.items = [...this.state.items, p.item]
  }
}

class AdminOnly extends LiveComponent<{ ok: boolean }> {
  static componentName = 'AdminOnly'
  static defaultState = { ok: true }
  static auth = { required: true, roles: ['admin'] }
}

class OwnSetValue extends LiveComponent<{ note: string }> {
  static componentName = 'OwnSetValue'
  static defaultState = { note: '' }
  static updatableFields = ['note'] as const
  override setValue<K extends 'note'>(payload: { key: K; value: { note: string }[K] }) {
    return super.setValue(payload)
  }
}

let live: TestLive
afterEach(() => live?.close())

describe('testLive', () => {
  it('o exemplo da documentação', async () => {
    live = await testLive({ components: [LivePoll], rooms: [PollRoom] })
    const ana = await live.connect({ user: { id: 'ana', roles: ['admin'] } })
    const poll = await ana.mount(LivePoll)

    expect(await poll.call('voteCoffee')).toBe(1)
    expect(poll.state.coffee).toBe(1)
    await expect(poll.call('reset')).rejects.toThrow()
    expect(await poll.call('whoAmI')).toBe('ana')
  })

  it('`set` grava pelo caminho de `$field`: aceita e recusa o que o navegador aceita e recusa', async () => {
    live = await testLive({ components: [LivePoll, OwnSetValue], rooms: [PollRoom] })
    const client = await live.connect()
    const poll = await client.mount(LivePoll)
    await poll.set('note', 'oi') // `setValue` não está em publicActions
    expect(poll.state.note).toBe('oi')
    await expect(poll.set('coffee', 9)).rejects.toMatchObject({ code: 'PROPERTY_REJECTED' })
    // Com um `setValue` próprio fora de publicActions, `$field` é recusado; `set` também.
    await expect((await client.mount(OwnSetValue)).set('note', 'oi')).rejects.toMatchObject({
      code: 'ACTION_NOT_CALLABLE',
    })
  })

  it('o estado já chegou quando a action resolve, mesmo com action lenta', async () => {
    live = await testLive({ components: [LivePoll] })
    const poll = await (await live.connect()).mount(LivePoll)
    await poll.call('slowVote')
    expect(poll.state.coffee).toBe(10)
  })

  it('dois clientes no mesmo singleton, e o anônimo não tem sessão', async () => {
    live = await testLive({ components: [LivePoll, Cart] })
    const ana = await live.connect({ user: { id: 'ana' } })
    const bob = await live.connect()
    const pollAna = await ana.mount(LivePoll)
    const pollBob = await bob.mount(LivePoll)

    await pollAna.call('voteCoffee')
    await pollBob.waitFor((s) => s.coffee === 1)
    expect(await (await ana.mount(Cart)).call('whoAmI')).toBe('ana')
    expect(await (await bob.mount(Cart)).call('whoAmI')).toBeNull()
  })

  it('o login é conferido de verdade', async () => {
    live = await testLive({ components: [AdminOnly] })
    const guest = await live.connect()
    await expect(guest.mount(AdminOnly)).rejects.toThrow()
    const user = await live.connect({ user: { id: 'bia', roles: ['user'] } })
    await expect(user.mount(AdminOnly)).rejects.toThrow()
    const admin = await live.connect({ user: { id: 'ana', roles: ['admin'] } })
    expect((await admin.mount(AdminOnly)).state.ok).toBe(true)

    await admin.login()
    await expect(admin.mount(AdminOnly)).rejects.toThrow()
  })

  it('a queda devolve o componente de onde estava', async () => {
    live = await testLive({ components: [Cart] })
    const ana = await live.connect()
    const cart = await ana.mount(Cart)
    await cart.call('add', { item: 'café' })
    const before = cart.componentId
    await live.settle()

    const back = ana.drop()
    expect(cart.mounted).toBe(false)
    await back

    expect(cart.componentId).not.toBe(before)
    expect(cart.state.items).toEqual(['café'])
    await cart.call('add', { item: 'chá' })
    expect(cart.state.items).toEqual(['café', 'chá'])
  })

  it('fora do ar até voltar: perde o que aconteceu no meio e alcança ao voltar', async () => {
    live = await testLive({ components: [LivePoll] })
    const ana = await live.connect()
    const bob = await live.connect()
    const pollAna = await ana.mount(LivePoll)
    const pollBob = await bob.mount(LivePoll)

    ana.goOffline()
    await pollBob.call('voteCoffee')
    await pollBob.call('voteCoffee')
    await live.settle()
    expect(ana.connected).toBe(false)
    expect(pollAna.state.coffee).toBe(0)

    await ana.goOnline()
    await pollAna.waitFor((s) => s.coffee === 2)
  })

  it('eventos de sala e escrita de campo', async () => {
    live = await testLive({ components: [LivePoll], rooms: [PollRoom] })
    const ana = await (await live.connect({ user: { id: 'ana' } })).mount(LivePoll)

    await ana.call('announce')
    await live.settle()
    expect(ana.events).toContainEqual({ room: 'poll:geral', event: 'voted', data: { by: 'ana' } })

    await ana.set('note', 'oi')
    await ana.waitFor((s) => s.note === 'oi')
    await expect(ana.set('coffee', 99)).rejects.toThrow()
  })

  it('componente montado pelo nome', async () => {
    live = await testLive({ components: [Cart] })
    const cart = await (await live.connect()).mount('Cart')
    await cart.call('add', { item: 'x' })
    expect(cart.state.items).toEqual(['x'])
  })
})
