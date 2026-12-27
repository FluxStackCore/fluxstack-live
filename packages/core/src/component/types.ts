// @fluxstack/live - Component Type Utilities
//
// Type inference system for Live Components (similar to Eden Treaty).

import type { AnyLiveComponent } from './LiveComponent'

/** Qualquer função (checagem estrutural: `never[]` aceita qualquer lista de parâmetros). */
type AnyFunction = (...args: never[]) => unknown

// Utility types for better TypeScript experience
export type ComponentActions<T> = {
  [K in keyof T]: T[K] extends AnyFunction ? T[K] : never
}

export type ComponentProps<T extends AnyLiveComponent> = T extends { state: infer TState } ? TState : never

export type ActionParameters<T, K extends keyof T> = T[K] extends (...args: infer P) => unknown ? P : never

export type ActionReturnType<T, K extends keyof T> = T[K] extends (...args: never[]) => infer R ? R : never

/** Parâmetros que o cliente envia: no máximo UM payload (o servidor preenche o resto). */
type ClientActionArgs<P extends unknown[]> = P extends []
  ? []
  : number extends P['length']
    ? [payload?: P[number]]
    : P extends [infer A, ...unknown[]]
      ? [payload: A]
      : P extends [(infer A)?, ...unknown[]]
        ? [payload?: A]
        : []

/**
 * Uma action vista pelo cliente: sempre assíncrona (passa pela rede), com um só
 * payload. O 2º parâmetro do método (`ActionCaller`) não aparece.
 */
export type ClientAction<F> = F extends (...args: infer P) => infer R
  ? // Já tem a forma do cliente: mantém o tipo original (preserva actions genéricas).
    [P['length'], R] extends [0 | 1, Promise<unknown>]
    ? F
    : (...args: ClientActionArgs<P>) => Promise<Awaited<R>>
  : never

/** Métodos próprios do componente (sem os herdados do `LiveComponent`). */
export type OwnMethodNames<T> = {
  [K in keyof T]: K extends keyof AnyLiveComponent ? never : T[K] extends AnyFunction ? K : never
}[keyof T]

/** Construtor de qualquer aridade (`never[]` aceita qualquer lista de parâmetros). */
type Ctor<I = object> = new (...args: never[]) => I

/**
 * Nomes em `publicActions`. Sem `as const` a lista vira `string[]` e os nomes se
 * perdem: valem então os métodos próprios da classe (o servidor continua barrando
 * o que não estiver na lista).
 */
type PublicActionNames<Names extends string, Instance> = string extends Names ? OwnMethodNames<Instance> : Names

/** Actions públicas de uma CLASSE de componente (`typeof Counter`), como o cliente as chama. */
export type ClientActions<TClass> =
  TClass extends Ctor<infer Instance>
    ? TClass extends { publicActions: readonly (infer Names extends string)[] }
      ? {
          [K in keyof Instance as K extends PublicActionNames<Names, Instance>
            ? Instance[K] extends AnyFunction
              ? K
              : never
            : never]: ClientAction<Instance[K]>
        }
      : {}
    : {}

/** Argumentos de uma action chamada pelo nome (`TActions` vem de `ClientActions`). */
export type ActionCallArgs<TActions, K extends keyof TActions> = TActions[K] extends (...args: infer P) => unknown
  ? P
  : never

/** Retorno (já resolvido) de uma action chamada pelo nome. */
export type ActionCallResult<TActions, K extends keyof TActions> = TActions[K] extends (...args: never[]) => infer R
  ? Awaited<R>
  : never

/**
 * Extract the component's own methods (candidates to `publicActions`).
 * Methods inherited from LiveComponent are left out.
 */
export type ExtractActions<T extends AnyLiveComponent> = {
  [K in keyof T as K extends OwnMethodNames<T> & string ? K : never]: T[K]
}

/**
 * Get all action names from a component
 */
export type ActionNames<T extends AnyLiveComponent> = keyof ExtractActions<T>

/** Argumentos que o cliente envia para uma action (`[]` ou `[payload]`). */
type ActionArgs<T extends AnyLiveComponent, K extends ActionNames<T>> = ExtractActions<T>[K] extends (
  ...args: infer P
) => unknown
  ? ClientActionArgs<P>
  : never

/**
 * Get the payload type for a specific action (`undefined` when it takes none)
 */
export type ActionPayload<T extends AnyLiveComponent, K extends ActionNames<T>> =
  ActionArgs<T, K> extends [] ? undefined : ActionArgs<T, K>[0]

/**
 * Get the return type for a specific action (unwrapped from Promise)
 */
export type ActionReturn<T extends AnyLiveComponent, K extends ActionNames<T>> = ExtractActions<T>[K] extends (
  ...args: never[]
) => infer R
  ? Awaited<R>
  : never

/**
 * Get the state type from a LiveComponent class
 */
// Inferência pelos membros (não por `LiveComponent<infer S>`): independe do TPrivate.
export type InferComponentState<T extends AnyLiveComponent> = T extends { state: infer S } ? S : never

/**
 * Get the private state type from a LiveComponent class
 */
export type InferPrivateState<T extends AnyLiveComponent> = T extends { readonly $private: infer P } ? P : never

/**
 * Type-safe call signature for a component
 */
export type TypedCall<T extends AnyLiveComponent> = <K extends ActionNames<T>>(
  action: K,
  ...args: ActionArgs<T, K>
) => Promise<void>

/**
 * Type-safe callAndWait signature for a component
 */
export type TypedCallAndWait<T extends AnyLiveComponent> = <K extends ActionNames<T>>(
  action: K,
  ...args: ActionArgs<T, K> extends []
    ? [payload?: undefined, timeout?: number]
    : [...ActionArgs<T, K>, timeout?: number]
) => Promise<ActionReturn<T, K>>

/**
 * Type-safe setValue signature for a component
 */
export type TypedSetValue<T extends AnyLiveComponent> = <K extends keyof InferComponentState<T>>(
  key: K,
  value: InferComponentState<T>[K],
) => Promise<void>

/**
 * Return type for useTypedLiveComponent hook
 */
export interface UseTypedLiveComponentReturn<T extends AnyLiveComponent> {
  state: InferComponentState<T>
  loading: boolean
  error: string | null
  connected: boolean
  componentId: string | null
  status: 'synced' | 'disconnected' | 'connecting' | 'reconnecting' | 'loading' | 'mounting' | 'error'
  call: TypedCall<T>
  callAndWait: TypedCallAndWait<T>
  setValue: TypedSetValue<T>
  mount: () => Promise<void>
  unmount: () => Promise<void>
  useControlledField: <K extends keyof InferComponentState<T>>(
    field: K,
    action?: string,
  ) => {
    value: InferComponentState<T>[K]
    setValue: (value: InferComponentState<T>[K]) => void
    commit: (value?: InferComponentState<T>[K]) => Promise<void>
    isDirty: boolean
  }
}
