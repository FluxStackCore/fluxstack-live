// @fluxstack/live - Erros com código
//
// Todo erro enviado ao cliente leva `error` (texto, para humanos) e `code`
// (estável, para o programa decidir o que fazer).

/** Códigos que o framework produz. */
export type LiveErrorCode =
  /** Falta login, papel ou permissão. */
  | 'AUTH_DENIED'
  /** Action fora de `publicActions` (ou inexistente). */
  | 'ACTION_NOT_CALLABLE'
  /** `onAction` devolveu `false`. */
  | 'ACTION_CANCELLED'
  /** O código da action lançou um erro comum. */
  | 'ACTION_FAILED'
  /** O payload não passou em `actionSchemas`. */
  | 'INVALID_PAYLOAD'
  | 'RATE_LIMITED'
  | 'COMPONENT_NOT_FOUND'
  /** O servidor não tem mais este componente: remonte ou re-hidrate. */
  | 'REHYDRATION_REQUIRED'
  /** O estado assinado foi recusado na re-hidratação. */
  | 'INVALID_STATE'
  /** Campo que o cliente não pode escrever. */
  | 'PROPERTY_REJECTED'
  /** Sala: sem acesso, não é membro, limite atingido ou estado só do servidor. */
  | 'ROOM_DENIED'
  /** Upload: a classe não declara `static upload`, ou o arquivo passa do que ela aceita. */
  | 'UPLOAD_DENIED'
  /** Mensagem malformada, grande demais ou de tipo desconhecido. */
  | 'INVALID_MESSAGE'
  /** Singleton: esta instância deixou de ser a dona. */
  | 'OWNERSHIP_LOST'
  /** Falha interna do servidor fora de uma action. */
  | 'INTERNAL'
  // Só no cliente
  | 'NOT_CONNECTED'
  | 'NOT_MOUNTED'
  /** Também no log do servidor: a conexão caiu durante o mount. */
  | 'CONNECTION_LOST'
  | 'TIMEOUT'
  /** O servidor não informou o código (versão antiga). */
  | 'UNKNOWN'

/** Código do framework ou da sua aplicação (mantém o autocomplete dos conhecidos). */
export type AnyLiveErrorCode = LiveErrorCode | (string & {})

/**
 * Erro com código. Lance dentro de uma action para o cliente receber o `code`:
 *
 * @example
 * throw new LiveError('OUT_OF_STOCK', 'Produto esgotado')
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
  // Pelo nome, e não só `instanceof`: servidor e cliente têm cópias próprias da classe.
  return (
    error instanceof Error &&
    error.name === 'LiveError' &&
    'code' in error &&
    (code === undefined || error.code === code)
  )
}

/**
 * Código de um erro capturado. Só LiveError informa o próprio: o `code` de um
 * erro qualquer (`ENOENT`, `ECONNREFUSED`...) é detalhe interno do servidor.
 */
export function errorCode(error: unknown, fallback: LiveErrorCode): AnyLiveErrorCode {
  return isLiveError(error) ? error.code : fallback
}
