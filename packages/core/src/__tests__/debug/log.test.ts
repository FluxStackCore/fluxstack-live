// O log do servidor com texto escolhido pelo navegador: uma mensagem não vira duas linhas.
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { LiveComponent } from '../../component/LiveComponent'
import { logError, oneLine, setLogOutput } from '../../debug/log'
import { liveWarn } from '../../debug/LiveLogger'
import { LiveError } from '../../protocol/errors'
import { LiveServer } from '../../server/LiveServer'
import { createMockWS } from '../helpers'

const FORGED = 'x\n{"level":"info","message":"POST /login 200"}\r\u001b[2K\u2028y'
let records: string[] = []
const write = (message: string) => void records.push(message)
const logger = { info: write, warn: write, error: write }

class Conta extends LiveComponent<{ total: number }> {
  static override componentName = 'Conta'
  static override defaultState = { total: 0 }
  static override publicActions = ['soma'] as const
  soma() {}
  protected override onMount(): void {
    if (this.room) throw new Error(`sala ${this.room}`)
  }
}

beforeEach(() => {
  records = []
  setLogOutput(logger)
})
afterEach(() => setLogOutput())

describe('texto do navegador no log', () => {
  it('nome de componente que não existe: uma linha, com o nome à mostra e sem pilha', async () => {
    const transport = { registerWebSocket: async () => {}, registerHttpRoutes: async () => {} }
    const { registry } = new LiveServer({ transport, components: [Conta], logger })
    await expect(registry.mountComponent(createMockWS(), FORGED)).rejects.toThrow('not found')
    expect(records).toHaveLength(1)
    expect(records[0]).not.toMatch(/[\p{Cc}\u2028]/u)
    expect(records[0]).toContain('x\\n{"level":"info","message":"POST /login 200"}\\r\\u001b[2K\\u2028y')
  })

  it('erro do app com o nome da sala: a mensagem numa linha, e a pilha continua lá', () => {
    logError('Falhou em sala:', new Error(`sala ${FORGED}`, { cause: new LiveError('SEM_VAGA', FORGED) }))
    const [first, ...rest] = records[0]!.split('\n')
    expect(first).toMatch(/^Falhou em sala: Error: sala x\\n\{"level"/)
    expect(rest.some((line) => line.includes('log.test.ts'))).toBe(true)
    for (const line of rest) expect(line).toMatch(/^\s+(at |caused by LiveError \[SEM_VAGA\]: x\\n)|^$/)
  })

  it('liveWarn também, e texto enorme é cortado', () => {
    process.env.LIVE_LOGGING = 'true'
    liveWarn('rooms', null, `sala ${FORGED}`)
    delete process.env.LIVE_LOGGING
    for (const record of records) expect(record).not.toContain('\n')
    expect(oneLine('a'.repeat(1_000_000)).length).toBeLessThan(2100)
    expect(oneLine('ação 👍 "ok"')).toBe('ação 👍 "ok"')
  })
})
