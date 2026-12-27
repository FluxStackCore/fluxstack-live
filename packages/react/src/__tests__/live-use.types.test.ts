// Contrato de TIPOS do `Live.use()` — checado pelo tsc do pacote
// (`bun x tsc -p packages/react/tsconfig.json --noEmit`). Em runtime o teste
// só confirma que o arquivo carrega; o valor está nas asserções de tipo.
//
// Trava a inferência a partir da classe do servidor: estado, actions públicas
// (e SÓ as públicas), `$room<Room>()` tipado e `$field`/`$set` por chave.

import { describe, it, expect } from 'vitest'
import { LiveComponent } from '@fluxstack/live'
import type { ActionCaller, AnyLiveErrorCode, LiveRoom } from '@fluxstack/live'
import type { Live } from '../components/Live'
import type { FieldBinding } from '../hooks/useLiveComponent'

type Equal<A, B> = (<G>() => G extends A ? 1 : 2) extends <G>() => G extends B ? 1 : 2 ? true : false
type Expect<T extends true> = T

interface CounterState {
  count: number
  label: string
}

declare class ChatRoom extends LiveRoom<
  { topic: string },
  Record<string, unknown>,
  { msg: { text: string }; typing: { user: string } }
> {}

declare class Counter extends LiveComponent<CounterState> {
  static componentName: string
  static defaultState: CounterState
  static publicActions: readonly ['increment', 'rename']
  increment(payload: { by?: number }): Promise<number>
  rename(payload: { label: string }): Promise<void>
  /** não está em publicActions → não pode aparecer no proxy */
  secret(): Promise<string>
}

type CounterProxy = ReturnType<typeof Live.use<typeof Counter>>

type _state = Expect<Equal<CounterProxy['$state'], CounterState>>
type _field = Expect<Equal<CounterProxy['count'], number>>
type _incParams = Expect<Equal<Parameters<CounterProxy['increment']>, [payload: { by?: number }]>>
type _incReturn = Expect<Equal<ReturnType<CounterProxy['increment']>, Promise<number>>>
type _renameReturn = Expect<Equal<ReturnType<CounterProxy['rename']>, Promise<void>>>
type _noSecret = Expect<Equal<'secret' extends keyof CounterProxy ? true : false, false>>
type _fieldBinding = Expect<Equal<ReturnType<CounterProxy['$field']>, FieldBinding>>
type _setKey = Expect<Equal<Parameters<CounterProxy['$set']>[0], keyof CounterState>>

// $room<Room>(id): eventos e estado inferidos da LiveRoom (brand `$events`).
// Função nunca chamada: só o tsc olha para o corpo.
function _roomTypes(proxy: CounterProxy) {
  const handle = proxy.$room<ChatRoom>('chat:lobby')
  handle.on('msg', (data) => {
    type _msg = Expect<Equal<typeof data, { text: string }>>
  })
  // @ts-expect-error — evento inexistente na sala
  handle.on('nao-existe', () => {})
  type _roomState = Expect<Equal<typeof handle.state, { topic: string }>>
}
void _roomTypes

// ===== Actions: o que o navegador enxerga =====
// Pela rede toda action é assíncrona e leva UM payload; o 2º parâmetro do
// método (quem chamou) é preenchido pelo servidor.

declare class Mixed extends LiveComponent<CounterState> {
  static componentName: string
  static defaultState: CounterState
  static publicActions: readonly ['bump', 'total', 'optional', 'byCaller', 'either', 'pick']
  bump(): void
  total(payload: { from: number }): number
  optional(payload?: { by: number }): void
  byCaller(payload: { id: string }, caller: ActionCaller): Promise<boolean>
  either(): string | Promise<string>
  pick<K extends keyof CounterState>(payload: { key: K }): Promise<CounterState[K]>
}
type MixedProxy = ReturnType<typeof Live.use<typeof Mixed>>

type _sync = Expect<Equal<MixedProxy['bump'], () => Promise<void>>>
type _syncReturn = Expect<Equal<MixedProxy['total'], (payload: { from: number }) => Promise<number>>>
type _optional = Expect<Equal<MixedProxy['optional'], (payload?: { by: number }) => Promise<void>>>
type _generic = Expect<
  Equal<MixedProxy['pick'], <K extends keyof CounterState>(payload: { key: K }) => Promise<CounterState[K]>>
>
type _caller = Expect<Equal<MixedProxy['byCaller'], (payload: { id: string }) => Promise<boolean>>>
type _either = Expect<Equal<MixedProxy['either'], () => Promise<string>>>

// Componente só de leitura: sem `publicActions`, o estado continua utilizável.
declare class ReadOnly extends LiveComponent<CounterState> {
  static componentName: string
  static defaultState: CounterState
}
type ReadOnlyProxy = ReturnType<typeof Live.use<typeof ReadOnly>>
type _roState = Expect<Equal<ReadOnlyProxy['count'], number>>
type _roTypo = Expect<Equal<'nao_existe' extends keyof ReadOnlyProxy ? true : false, false>>
type _roDollar = Expect<Equal<ReadOnlyProxy['$state'], CounterState>>

// `publicActions` sem `as const` vira `string[]`: os nomes se perdem, então
// valem os métodos da classe, mas não os internos do LiveComponent.
declare class Loose extends LiveComponent<CounterState> {
  static componentName: string
  static defaultState: CounterState
  static publicActions: string[]
  go(): void
}
type LooseProxy = ReturnType<typeof Live.use<typeof Loose>>
type _looseGo = Expect<Equal<LooseProxy['go'], () => Promise<void>>>
type _looseInternal = Expect<Equal<Extract<keyof LooseProxy, 'setState' | 'destroy' | 'executeAction'>, never>>

// ===== Chamadas pelo nome: mesmos nomes, payloads e retornos das actions =====
function _byName(counter: CounterProxy, mixed: MixedProxy, ro: ReadOnlyProxy) {
  void counter.$call('increment', { by: 1 })
  counter.$fire('rename', { label: 'x' })
  void mixed.$call('bump')
  // @ts-expect-error — action inexistente
  void counter.$call('incremnt', { by: 1 })
  // @ts-expect-error — não está em publicActions
  counter.$fire('secret')
  // @ts-expect-error — payload errado
  void counter.$call('rename', { label: 1 })
  // @ts-expect-error — payload obrigatório
  counter.$fire('rename')
  const response = counter.$callAndWait('increment', { by: 1 }, 5000)
  type _result = Expect<Equal<Awaited<typeof response>['result'], number | undefined>>
  void mixed.$callAndWait('bump', undefined, 5000)
  // sem actions conhecidas, o nome é livre
  void ro.$call('qualquer', 1)
  void ro.$callAndWait<{ ok: boolean }>('qualquer')
}
void _byName

// ===== Broadcasts: nome e dados vêm do 3º genérico da classe =====
interface ChatEvents {
  message: { text: string }
  typing: { user: string }
}
declare class Chat extends LiveComponent<CounterState, {}, ChatEvents> {
  static componentName: string
  static defaultState: CounterState
}
class Sender extends LiveComponent<CounterState, {}, ChatEvents> {
  static componentName = 'Sender'
  static defaultState: CounterState = { count: 0, label: '' }
  send() {
    this.broadcast('message', { text: 'oi' })
    // @ts-expect-error — evento não declarado
    this.broadcast('mesage', { text: 'oi' })
    // @ts-expect-error — dados errados
    this.broadcast('typing', { text: 'oi' })
  }
}
class Untyped extends LiveComponent<CounterState> {
  static componentName = 'Untyped'
  static defaultState: CounterState = { count: 0, label: '' }
  send() {
    this.broadcast('livre', 1)
  }
}
function _broadcasts(
  chat: ReturnType<typeof Live.use<typeof Chat>>,
  counter: CounterProxy,
  sender: typeof Sender,
  untyped: typeof Untyped,
) {
  chat.$onBroadcast((event) => {
    if (event.type === 'message') {
      type _data = Expect<Equal<typeof event.data, { text: string }>>
    }
    // @ts-expect-error — evento não declarado
    if (event.type === 'outro') return
  })
  counter.$onBroadcast((event) => {
    type _any = Expect<Equal<typeof event, { type: string; data: unknown }>>
  })
  return [sender, untyped]
}
void _broadcasts

// ===== Erro com código =====
type _errorCode = Expect<Equal<CounterProxy['$errorCode'], AnyLiveErrorCode | null>>

describe('Live.use() — contrato de tipos', () => {
  it('compila (asserções verificadas pelo tsc)', () => {
    expect(true).toBe(true)
  })
})
