// @fluxstack/live - Saída do log
//
// Nome de componente, de action, de sala: muito do que vai para o log foi escolhido pelo navegador. Cada registro
// sai numa linha só, ou uma quebra de linha no nome escreveria linhas falsas no log do servidor.

/** Para onde vai o log. Cada mensagem é um registro; só a pilha de um erro ocupa outras linhas. */
export interface LiveLogOutput {
  info(message: string): void
  warn(message: string): void
  error(message: string): void
}

const toConsole: LiveLogOutput = {
  info: (message) => console.log(message),
  warn: (message) => console.warn(message),
  error: (message) => console.error(message),
}
let output = toConsole

/** Sem argumento, volta para o console. */
export function setLogOutput(next: LiveLogOutput = toConsole): void {
  output = next
}

const MAX_LENGTH = 2000
// Controles (quebra de linha, cor do terminal) e os que invertem a ordem do texto na tela
const UNSAFE = /[\p{Cc}\u2028\u2029\u202a-\u202e\u2066-\u2069]/gu

/** Uma linha, com o que não se imprime à mostra: `a\\nb`. */
export function oneLine(text: string): string {
  const cut = text.length > MAX_LENGTH ? `${text.slice(0, MAX_LENGTH)}… (${text.length} chars)` : text
  return cut.replace(UNSAFE, (char) => {
    const known = { '\n': '\\n', '\r': '\\r', '\t': '\\t' }[char]
    return known ?? `\\u${char.charCodeAt(0).toString(16).padStart(4, '0')}`
  })
}

/** Mensagem, pilha e causa. A mensagem pode ter texto do navegador; a pilha, não. */
function describe(detail: unknown): string {
  if (!(detail instanceof Error)) return oneLine(String(detail))
  const { name, message, cause } = detail
  const code = 'code' in detail ? ` [${oneLine(String(detail.code))}]` : ''
  const stack = detail.stack ?? ''
  const at = message ? stack.indexOf(message) : -1
  // Sem a mensagem na pilha (Bun), as linhas dela já são só os lugares do código.
  const frames = at >= 0 ? stack.slice(at + message.length) : stack.replace(/^\S*Error\b.*/, '')
  const from = cause === undefined ? '' : `\n  caused by ${describe(cause)}`
  return `${oneLine(name)}${code}: ${oneLine(message)}${frames.trimEnd()}${from}`
}

const line = (message: string, detail: unknown[]) => [oneLine(message), ...detail.map(describe)].join(' ')

export const logInfo = (message: string, ...detail: unknown[]): void => output.info(line(message, detail))
export const logWarn = (message: string, ...detail: unknown[]): void => output.warn(line(message, detail))
export const logError = (message: string, ...detail: unknown[]): void => output.error(line(message, detail))
