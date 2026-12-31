// Queda que o servidor não percebe: a conexão velha continuava na sala e a pessoa contava duas vezes.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { LiveComponent } from '../../component/LiveComponent'
import { LiveRoom } from '../../rooms/LiveRoom'
import { startServer } from './harness'

const left: string[] = []
class Lobby extends LiveRoom {
  static roomName = 'lobby'
  static defaultState = {}
  static $options = { maxMembers: 1 }
  onLeave() {
    left.push(this.id)
  }
}
class Screen extends LiveComponent<{ joined: boolean }> {
  static componentName = 'Screen'
  static defaultState = { joined: false }
  static publicActions = ['enter'] as const
  async enter() {
    return !('rejected' in (await this.$room(Lobby, 'a').join()))
  }
}

const boot = () => startServer({ components: [Screen as never], rooms: [Lobby as never] })
let app: Awaited<ReturnType<typeof boot>>
beforeEach(async () => {
  left.length = 0
  vi.useFakeTimers()
  app = await boot()
})
afterEach(async () => {
  await app.server.shutdown()
  vi.useRealTimers()
})

async function inRoom() {
  const client = await app.connect()
  await client.call(await client.mount('Screen'), 'enter')
  return { client, token: client.ofType('CONNECTION_ESTABLISHED')[0].resumeToken as string }
}
const members = () => app.server.roomManager.getMemberCount('lobby:a')

describe('conexão substituída', () => {
  it('quem volta com o token tira a própria conexão velha da sala e consegue entrar', async () => {
    const old = await inRoom()
    const closed = vi.spyOn(old.client.ws, 'close')
    const back = await app.connect()
    await back.send({ type: 'CONNECTION_REPLACE', token: old.token })
    expect(members()).toBe(0)
    expect(closed).toHaveBeenCalled()

    const again = await back.call(await back.mount('Screen'), 'enter')
    expect(again.result).toBe(true)
    // O fechamento atrasado da velha não mexe em quem voltou.
    await old.client.close()
    expect(members()).toBe(1)
    expect(left).toEqual(['lobby:a'])
  })

  it('token errado, vazio ou da própria conexão não derruba ninguém', async () => {
    const old = await inRoom()
    const other = await app.connect()
    for (const token of ['x', '', undefined, 1, old.client.ws.data.connectionId]) {
      await other.send({ type: 'CONNECTION_REPLACE', token })
    }
    await old.client.send({ type: 'CONNECTION_REPLACE', token: old.token })
    expect(members()).toBe(1)
  })

  it('cada conexão tem um token secreto próprio', async () => {
    const [a, b] = [await inRoom(), await app.connect()]
    expect(a.token).toMatch(/^[0-9a-f]{64}\./)
    expect(b.ofType('CONNECTION_ESTABLISHED')[0].resumeToken).not.toBe(a.token)
  })

  it('o visitante volta como a mesma pessoa, e um token alterado não o faz passar por outro', async () => {
    const [a, b] = [await inRoom(), await inRoom()]
    const visitor = (client: { ws: { data: { visitorId?: string } } }) => client.ws.data.visitorId
    const before = visitor(a.client)
    const back = await app.connect()
    await back.send({ type: 'CONNECTION_REPLACE', token: a.token })
    expect(visitor(back)).toBe(before)
    expect(back.ofType('RESUME_TOKEN')[0].resumeToken.split('.')[1]).toBe(before)

    const thief = await app.connect()
    const [secret, , signature] = b.token.split('.')
    await thief.send({ type: 'CONNECTION_REPLACE', token: `${secret}.${before}.${signature}` })
    expect(visitor(thief)).not.toBe(before)
    expect(thief.ofType('RESUME_TOKEN')).toEqual([])
  })
})

describe('conexão muda', () => {
  it('quem mandava batimento e sumiu sai da sala em cerca de 2 minutos', async () => {
    const { client } = await inRoom()
    await client.send({ type: 'PING', every: 30_000 })
    await vi.advanceTimersByTimeAsync(100_000)
    expect(members()).toBe(1)
    await vi.advanceTimersByTimeAsync(60_000)
    expect(members()).toBe(0)
  })

  it('quem continua mandando fica, mesmo com o relógio da aba lento (1 por minuto)', async () => {
    const { client } = await inRoom()
    for (let i = 0; i < 10; i++) {
      await client.send({ type: 'PING', every: 30_000 })
      await vi.advanceTimersByTimeAsync(60_000)
    }
    expect(members()).toBe(1)
  })

  it('intervalo maior escolhido pelo cliente é respeitado; cliente antigo, sem intervalo, não é cobrado', async () => {
    const { client } = await inRoom()
    await client.send({ type: 'PING' })
    await vi.advanceTimersByTimeAsync(3_600_000)
    expect(members()).toBe(1)
    await client.send({ type: 'PING', every: 300_000 })
    await vi.advanceTimersByTimeAsync(900_000)
    expect(members()).toBe(1)
  })
})
