// Contrato de TIPOS das actions (`ActionNames`, `ActionPayload`, `TypedCall`...),
// checado pelo tsc do pacote; em runtime só confirma que o arquivo carrega.
import { describe, it, expect } from 'vitest'
import type { LiveComponent } from '../../component/LiveComponent'
import type { ActionNames, ActionPayload, ActionReturn, TypedCall, TypedCallAndWait } from '../../component/types'

type Equal<A, B> = (<G>() => G extends A ? 1 : 2) extends (<G>() => G extends B ? 1 : 2) ? true : false
type Expect<T extends true> = T

declare class Demo extends LiveComponent<{ n: number }> {
  bump(): void
  total(payload: { from: number }): number
  save(payload: { id: string }): Promise<boolean>
  either(): string | Promise<string>
}

type _names = Expect<Equal<ActionNames<Demo>, 'bump' | 'total' | 'save' | 'either'>>
type _noPayload = Expect<Equal<ActionPayload<Demo, 'bump'>, undefined>>
type _payload = Expect<Equal<ActionPayload<Demo, 'save'>, { id: string }>>
type _ret = Expect<Equal<ActionReturn<Demo, 'save'>, boolean>>
type _retSync = Expect<Equal<ActionReturn<Demo, 'total'>, number>>
type _retEither = Expect<Equal<ActionReturn<Demo, 'either'>, string>>

// Nunca chamada: só o tsc olha para o corpo.
function _calls(call: TypedCall<Demo>, callAndWait: TypedCallAndWait<Demo>) {
  void call('bump')
  void call('save', { id: 'a' })
  void callAndWait('either')
  // @ts-expect-error — falta o payload
  void call('save')
  // @ts-expect-error — método interno do LiveComponent
  void call('destroy')
}
void _calls

describe('tipos das actions', () => {
  it('compila (asserções verificadas pelo tsc)', () => {
    expect(true).toBe(true)
  })
})
