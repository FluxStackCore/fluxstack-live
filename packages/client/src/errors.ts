// @fluxstack/live-client - Erros com código
//
// Mesma forma do LiveError do servidor. A classe é repetida aqui porque o pacote
// do servidor não pode entrar no bundle do navegador (só os tipos são importados).

import type { AnyLiveErrorCode, WebSocketResponse } from '@fluxstack/live'

/**
 * Erro de uma chamada ao servidor. Decida pelo `code`; `message` é para humanos.
 *
 * @example
 * try {
 *   await cart.buy({ id })
 * } catch (error) {
 *   if (isLiveError(error, 'OUT_OF_STOCK')) showSoldOut()
 *   else throw error
 * }
 */
export class LiveError extends Error {
  override readonly name = 'LiveError'
  readonly code: AnyLiveErrorCode

  constructor(code: AnyLiveErrorCode, message: string, options?: { cause?: unknown }) {
    super(message, options)
    this.code = code
  }
}

/** `error` é um LiveError (e, se informado, com este `code`)? */
export function isLiveError(error: unknown, code?: AnyLiveErrorCode): error is LiveError {
  return (
    error instanceof Error &&
    error.name === 'LiveError' &&
    'code' in error &&
    (code === undefined || error.code === code)
  )
}

/** LiveError a partir de uma resposta de falha do servidor. */
export function responseError(response: WebSocketResponse, fallbackMessage: string): LiveError {
  return new LiveError(response.code || 'UNKNOWN', response.error || fallbackMessage)
}
