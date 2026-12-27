/**
 * Faixas de versão do npm (`^`, `~`, `>=4 <5`, `1.x`, `a - b`, `||`), só o que
 * o gerenciador de dependências precisa. Fica aqui para o pacote seguir sem
 * dependências. Diferença para o `semver`: uma pré-versão instalada
 * (`1.3.0-beta`) é aceita por `^1.2.0`.
 */

interface Version {
  /** major, minor, patch */
  parts: [number, number, number]
  /** identificadores de pré-versão; vazio = versão final */
  pre: string[]
}

interface Interval {
  min: Version
  minInclusive: boolean
  /** null = sem limite superior */
  max: Version | null
  maxInclusive: boolean
}

interface Partial extends Version {
  /** quantos números foram escritos: `1.x` = 1, `*` = 0 */
  given: number
}

const ANY: Interval = { min: { parts: [0, 0, 0], pre: ['0'] }, minInclusive: true, max: null, maxInclusive: false }

const COMPARATOR =
  /^(\^|~|>=|<=|>|<|=)?v?(\d+|[xX*])(?:\.(\d+|[xX*]))?(?:\.(\d+|[xX*]))?(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/

function comparePre(a: string[], b: string[]): number {
  // Versão final é maior que qualquer pré-versão dela
  if (a.length === 0 || b.length === 0) return b.length - a.length
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const x = a[i]
    const y = b[i]
    if (x === undefined) return -1
    if (y === undefined) return 1
    if (x === y) continue
    const xNumeric = /^\d+$/.test(x)
    const yNumeric = /^\d+$/.test(y)
    if (xNumeric && yNumeric) return Number(x) - Number(y)
    if (xNumeric !== yNumeric) return xNumeric ? -1 : 1
    return x < y ? -1 : 1
  }
  return 0
}

function compare(a: Version, b: Version): number {
  return a.parts[0] - b.parts[0] || a.parts[1] - b.parts[1] || a.parts[2] - b.parts[2] || comparePre(a.pre, b.pre)
}

/** Limite superior exclusivo: a próxima versão ao subir o número `index`. */
function bump(version: Version, index: 0 | 1 | 2): Version {
  const [major, minor, patch] = version.parts
  const parts: Version['parts'] =
    index === 0 ? [major + 1, 0, 0] : index === 1 ? [major, minor + 1, 0] : [major, minor, patch + 1]
  return { parts, pre: ['0'] }
}

function parsePartial(match: RegExpMatchArray): Partial {
  const numbers: number[] = []
  for (const part of [match[2], match[3], match[4]]) {
    if (part === undefined || !/^\d+$/.test(part)) break
    numbers.push(Number(part))
  }
  const [major = 0, minor = 0, patch = 0] = numbers
  return {
    parts: [major, minor, patch],
    pre: numbers.length === 3 && match[5] ? match[5].split('.') : [],
    given: numbers.length,
  }
}

function parseComparator(text: string): Interval | null {
  const match = text.match(COMPARATOR)
  if (!match) return null

  const operator = match[1] ?? '='
  const version = parsePartial(match)
  const { given } = version
  if (given === 0) return operator === '<' || operator === '>' ? null : ANY

  // Último número escrito: `1.2` cobre até antes de 1.3.0
  const last = (given - 1) as 0 | 1 | 2
  const from = (max: Version): Interval => ({ min: version, minInclusive: true, max, maxInclusive: false })

  switch (operator) {
    case '^': {
      const firstNonZero = version.parts.findIndex((n) => n > 0)
      return from(bump(version, firstNonZero === -1 || firstNonZero > last ? last : (firstNonZero as 0 | 1 | 2)))
    }
    case '~':
      return from(bump(version, given === 1 ? 0 : 1))
    case '>=':
      return { ...ANY, min: version }
    case '>':
      return given === 3 ? { ...ANY, min: version, minInclusive: false } : { ...ANY, min: bump(version, last) }
    case '<':
      return { ...ANY, max: given === 3 ? version : { ...version, pre: ['0'] } }
    case '<=':
      return given === 3 ? { ...ANY, max: version, maxInclusive: true } : { ...ANY, max: bump(version, last) }
    default:
      return given === 3
        ? { min: version, minInclusive: true, max: version, maxInclusive: true }
        : from(bump(version, last))
  }
}

function intersect(a: Interval, b: Interval): Interval {
  const byMin = compare(a.min, b.min)
  const lower = byMin > 0 || (byMin === 0 && !a.minInclusive) ? a : b
  let upper = a
  if (a.max === null) {
    upper = b
  } else if (b.max !== null) {
    const byMax = compare(a.max, b.max)
    upper = byMax < 0 || (byMax === 0 && !a.maxInclusive) ? a : b
  }
  return { min: lower.min, minInclusive: lower.minInclusive, max: upper.max, maxInclusive: upper.maxInclusive }
}

function isEmpty({ min, minInclusive, max, maxInclusive }: Interval): boolean {
  if (max === null) return false
  const order = compare(min, max)
  return order > 0 || (order === 0 && !(minInclusive && maxInclusive))
}

/** Uma faixa vira uma lista de intervalos (um por `||`); null se não for semver. */
function parseRange(range: string): Interval[] | null {
  const intervals: Interval[] = []
  for (const alternative of range.split('||')) {
    const comparators = alternative
      .trim()
      .replace(/^(\S+)\s+-\s+(\S+)$/, '>=$1 <=$2')
      .replace(/([<>=~^])\s+/g, '$1')
      .split(/\s+/)
      .filter(Boolean)
    let interval = ANY
    for (const comparator of comparators) {
      const parsed = parseComparator(comparator)
      if (!parsed) return null
      interval = intersect(interval, parsed)
    }
    intervals.push(interval)
  }
  return intervals
}

/**
 * Existe alguma versão aceita pelas duas faixas? Com uma versão exata de um
 * dos lados, responde se ela satisfaz a outra. O que não é semver (git, tag,
 * `workspace:*`) só combina com o texto idêntico.
 */
export function rangesOverlap(a: string, b: string): boolean {
  if (a === b) return true
  const left = parseRange(a)
  const right = parseRange(b)
  if (!left || !right) return false
  return left.some((x) => right.some((y) => !isEmpty(intersect(x, y))))
}
