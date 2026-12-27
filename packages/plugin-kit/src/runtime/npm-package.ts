import { resolve } from 'path'

/** Nome do pacote npm dono do caminho, ou null se ele não está em `node_modules`. */
export function npmPackageName(path: string): string | null {
  const segments = resolve(path).split(/[\\/]+/)
  const index = segments.lastIndexOf('node_modules')
  const first = index === -1 ? undefined : segments[index + 1]
  if (!first) return null
  return first.startsWith('@') ? `${first}/${segments[index + 2] ?? ''}` : first
}
