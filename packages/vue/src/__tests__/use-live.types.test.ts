// Contrato de TIPOS do `useLive` — checado pelo tsc do pacote.
import { describe, it, expect } from 'vitest'
import type { AnyLiveErrorCode, LiveComponent } from '@fluxstack/live'
import type { useLive } from '../index'

type Equal<A, B> = (<G>() => G extends A ? 1 : 2) extends (<G>() => G extends B ? 1 : 2) ? true : false
type Expect<T extends true> = T

interface CounterState { count: number }
declare class Counter extends LiveComponent<CounterState> {
  static componentName: string
  static defaultState: CounterState
  static publicActions: readonly ['add', 'reset']
  add(payload: { by: number }): number
  reset(): void
  secret(): void
}

function _typed(live: ReturnType<typeof useLive<CounterState, typeof Counter>>) {
  const total = live.call('add', { by: 1 })
  type _total = Expect<Equal<typeof total, Promise<number>>>
  void live.call('reset')
  // @ts-expect-error — action inexistente
  void live.call('ad', { by: 1 })
  // @ts-expect-error — não é pública
  void live.call('secret')
  // @ts-expect-error — payload errado
  void live.call('add', { by: '1' })
  type _code = Expect<Equal<typeof live.errorCode.value, AnyLiveErrorCode | null>>
}
void _typed

// Sem a classe, tudo como antes.
function _loose(live: ReturnType<typeof useLive<CounterState>>) {
  const r = live.call<{ ok: boolean }>('qualquer', 1)
  type _r = Expect<Equal<typeof r, Promise<{ ok: boolean }>>>
}
void _loose

describe('useLive — contrato de tipos', () => {
  it('compila (asserções verificadas pelo tsc)', () => {
    expect(true).toBe(true)
  })
})
