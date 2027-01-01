// @fluxstack/live-client - State Persistence
//
// Utilities for persisting and recovering component state via localStorage.

import { isRecord, isSignedState } from './protocol'
import type { SignedState } from '@fluxstack/live'

const STORAGE_KEY_PREFIX = 'fluxstack_component_'
/** Largest this origin may make `localStorage`, in characters, with an uncompressed record in it. Browsers allow 2.5 to 5 million. */
const ROOM_FOR_LARGE = 1024 * 1024
const STATE_MAX_AGE = 24 * 60 * 60 * 1000 // 24 hours
/** Idade máxima de um signedState persistido para tentar re-hidratar (mesma regra do hook React). */
export const REHYDRATE_MAX_AGE = 60 * 60 * 1000 // 1 hora

/** Sem `localStorage` (SSR, Node, workers): persistência vira no-op silencioso. */
const hasStorage = (): boolean => typeof localStorage !== 'undefined'

export interface PersistenceKeyParts {
  component: string
  room?: string | undefined
  userId?: string | undefined
  /** Estado inicial (props) com que o componente é montado. */
  props?: unknown
  /** Identidade escolhida pelo app, no lugar de `props`. */
  persistKey?: string | undefined
}

/**
 * Nome do registro persistido (passe como `name` às funções abaixo).
 *
 * Só o nome do componente não basta: `<Item id=1>` e `<Item id=2>` dividiriam o
 * registro e abrir o item 2 retomaria o 1. Entram a sala, o usuário e o estado
 * inicial. Use `persistKey` quando o estado inicial muda a cada carga (valor
 * aleatório, data) ou para separar dois componentes idênticos na mesma página.
 */
export function persistenceKey({ component, room, userId, props, persistKey }: PersistenceKeyParts): string {
  let identity: string
  try {
    identity = JSON.stringify([
      room ?? null,
      userId ?? null,
      persistKey ?? null,
      persistKey === undefined ? props : null,
    ])
  } catch {
    identity = JSON.stringify([room ?? null, userId ?? null, persistKey ?? null, null])
  }
  return `${component}:${hash53(identity)}`
}

/** cyrb53: hash curto e síncrono, só para nomear registros (não é criptográfico). */
function hash53(text: string): string {
  let a = 0xdeadbeef
  let b = 0x41c6ce57
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i)
    a = Math.imul(a ^ c, 2654435761)
    b = Math.imul(b ^ c, 1597334677)
  }
  a = Math.imul(a ^ (a >>> 16), 2246822507) ^ Math.imul(b ^ (b >>> 13), 3266489909)
  b = Math.imul(b ^ (b >>> 16), 2246822507) ^ Math.imul(a ^ (a >>> 13), 3266489909)
  return (4294967296 * (2097151 & b) + (a >>> 0)).toString(36)
}

/** Remove registros vencidos: as chaves variam por uso e se acumulariam. */
function pruneExpired(): void {
  for (let i = localStorage.length - 1; i >= 0; i--) {
    const key = localStorage.key(i)
    if (key?.startsWith(STORAGE_KEY_PREFIX)) getPersistedState(true, key.slice(STORAGE_KEY_PREFIX.length))
  }
}

export interface PersistedState {
  componentName: string
  /** Estado assinado pelo servidor (`SignedState`); validar com `isSignedState` antes de reenviar. */
  signedState: unknown
  room?: string | undefined
  userId?: string | undefined
  lastUpdate: number
}

/** Quanto a origem inteira ocupa, com este registro: o que sobra é dos outros componentes e do app. */
function fitsAsLarge(key: string, record: string): boolean {
  let used = key.length + record.length
  for (let i = 0; i < localStorage.length; i++) {
    const other = localStorage.key(i)
    if (other !== null && other !== key) used += other.length + (localStorage.getItem(other)?.length ?? 0)
  }
  return used <= ROOM_FOR_LARGE
}

/**
 * `false`: o navegador não gravou, e o registro anterior, se houver, continua lá. Com persistência
 * desligada ou sem `localStorage` não há o que gravar, e é `true`. `large`: o texto sem compressão
 * (ver `signatureReader`), gravado só se o navegador ficar com bastante espaço livre.
 */
export function persistState(
  enabled: boolean,
  name: string,
  signedState: unknown,
  room?: string,
  userId?: string,
  large = false,
): boolean {
  if (!enabled || !hasStorage()) return true
  try {
    const key = `${STORAGE_KEY_PREFIX}${name}`
    // Só ao criar um registro; as renovações (até uma por segundo) não varrem nada.
    if (localStorage.getItem(key) === null) pruneExpired()
    const record = JSON.stringify({
      componentName: name,
      signedState,
      room,
      userId,
      lastUpdate: Date.now(),
    })
    if (large && !fitsAsLarge(key, record)) return false
    localStorage.setItem(key, record)
    return true
  } catch (e) {
    if (typeof console !== 'undefined') {
      console.warn(`[fluxstack] Failed to persist state for '${name}':`, e instanceof Error ? e.message : e)
    }
    return false
  }
}

export function getPersistedState(enabled: boolean, name: string): PersistedState | null {
  if (!enabled || !hasStorage()) return null
  try {
    const stored = localStorage.getItem(`${STORAGE_KEY_PREFIX}${name}`)
    if (!stored) return null
    const parsed: unknown = JSON.parse(stored)
    // localStorage é entrada não confiável: confere a forma antes de usar.
    if (!isRecord(parsed) || typeof parsed.lastUpdate !== 'number') {
      localStorage.removeItem(`${STORAGE_KEY_PREFIX}${name}`)
      return null
    }
    if (Date.now() - parsed.lastUpdate > STATE_MAX_AGE) {
      localStorage.removeItem(`${STORAGE_KEY_PREFIX}${name}`)
      return null
    }
    return {
      componentName: typeof parsed.componentName === 'string' ? parsed.componentName : name,
      signedState: parsed.signedState,
      room: typeof parsed.room === 'string' ? parsed.room : undefined,
      userId: typeof parsed.userId === 'string' ? parsed.userId : undefined,
      lastUpdate: parsed.lastUpdate,
    }
  } catch {
    return null
  }
}

export function clearPersistedState(enabled: boolean, name: string): void {
  if (!enabled || !hasStorage()) return
  try {
    localStorage.removeItem(`${STORAGE_KEY_PREFIX}${name}`)
  } catch {}
}

/**
 * signedState persistido pronto para `COMPONENT_REHYDRATE`, ou `null`.
 * Descarta (e apaga) o que estiver velho demais (`maxAge`, padrão 1 h) ou com
 * forma inválida — a mesma regra que o hook React aplica antes de re-hidratar.
 */
export function getRehydratableState(
  enabled: boolean,
  name: string,
  maxAge: number = REHYDRATE_MAX_AGE,
): { signedState: SignedState; room?: string | undefined; userId?: string | undefined } | null {
  const persisted = getPersistedState(enabled, name)
  if (!persisted) return null
  if (Date.now() - persisted.lastUpdate > maxAge || !isSignedState(persisted.signedState)) {
    clearPersistedState(enabled, name)
    return null
  }
  return { signedState: persisted.signedState, room: persisted.room, userId: persisted.userId }
}

/** The record of one component in `localStorage`. */
export interface SavedState {
  /** What is worth resuming from, or `null`. */
  read(): { signedState: SignedState; room?: string | undefined; userId?: string | undefined } | null
  /** `false`: the browser did not save it. See `persistState`. */
  write(signed: SignedState, large?: boolean): boolean
  clear(): void
}

/** The functions above, for the component that `parts` identifies. */
export function savedState(parts: PersistenceKeyParts): SavedState {
  const name = persistenceKey(parts)
  return {
    read: () => getRehydratableState(true, name),
    write: (signed, large) => persistState(true, name, signed, parts.room, parts.userId, large),
    clear: () => clearPersistedState(true, name),
  }
}
