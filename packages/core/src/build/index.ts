// @fluxstack/live/build - Build utilities
//
// Vite plugin to strip server code from Live Component imports.
// Ensures server-side logic never reaches the browser.
//
// Usage in vite.config.ts:
//   import { liveStripPlugin } from '@fluxstack/live/build'
//
//   export default defineConfig({
//     plugins: [liveStripPlugin({ serverDir: 'src/server/live' })]
//   })

import { readFileSync, readdirSync, writeFileSync, mkdirSync, existsSync } from 'fs'
import { resolve, relative, dirname, join, basename, extname, isAbsolute } from 'path'
import type { Plugin, ModuleNode } from 'vite'
export const BUILD_VERSION = '0.1.0'

// ===== Types =====

export interface LiveStripPluginOptions {
  /** Import prefix that triggers stripping. Default: '@server/live/' */
  importPrefix?: string
  /** Resolve server files relative to this base path. Default: auto-detected from Vite config */
  serverDir?: string
  /** Directory for generated stubs (relative to Vite root). Default: '.live-stubs' */
  stubDir?: string
  /** Enable verbose logging. Default: false */
  verbose?: boolean
}

// ===== Metadata Extraction =====

interface ComponentMeta {
  className: string
  componentName: string
  defaultState: string
  publicActions: string
}

const COMPONENT_NAME = /static\s+(?:override\s+)?(?:readonly\s+)?componentName\s*=\s*['"]([^'"]+)['"]/

/** Components sit next to their tests; importing a test outside its runner fails. */
const isComponentFile = (file: string): boolean => /\.[jt]s$/.test(file) && !/\.(d|test|spec)\.[jt]s$/.test(file)

/**
 * Exported components of a file: those that extend `LiveComponent`, and those that extend a base
 * of the project and declare `componentName`.
 */
function findComponents(src: string): { className: string; body: string }[] {
  const found: { className: string; body: string }[] = []
  for (const match of src.matchAll(/export\s+class\s+(\w+)\s+extends\s+([\w.]+)/g)) {
    const start = findOutside(src, match.index + match[0].length, (c) => c === '{')
    if (start === -1) continue
    const body = blankComments(src.slice(start, blockEnd(src, start)))
    if (match[2] === 'LiveComponent' || COMPONENT_NAME.test(body)) found.push({ className: match[1]!, body })
  }
  return found
}

/** Read a server .ts file and pull out the 3 static fields we need. */
function extractMeta(filePath: string): ComponentMeta[] {
  const results: ComponentMeta[] = []

  for (const { className, body } of findComponents(readFileSync(filePath, 'utf-8'))) {
    const name = body.match(COMPONENT_NAME)?.[1] ?? className
    const actions = extractActions(body)
    const state = extractDefaultState(body)
    // Os componentes anteriores do arquivo vão no mesmo stub: `Base.publicActions` existe no navegador.
    const before = results.map(stubClass).join('\n')
    assertStandalone(state, before, `${className}.defaultState`, filePath)
    assertStandalone(actions, before, `${className}.publicActions`, filePath)

    results.push({ className, componentName: name, defaultState: state, publicActions: actions })
  }

  return results
}

const QUOTES = new Set(['"', "'", '`'])
/** A `/` after one of these (or at the start) opens a regular expression, not a division. */
const BEFORE_REGEX = /(?:^|[(,=:[!&|?{};+*%~^<>-]|\breturn)\s*$/

/** End of the string, comment or regular expression starting at `i`; `i` itself when it is code. */
function skipInert(s: string, i: number): number {
  const c = s[i]!
  if (QUOTES.has(c)) {
    let j = i + 1
    while (j < s.length && s[j] !== c) {
      if (s[j] === '\\') j += 2
      else if (c === '`' && s[j] === '$' && s[j + 1] === '{') j = blockEnd(s, j + 1)
      else if (c !== '`' && s[j] === '\n') return j
      else j++
    }
    return j + 1
  }
  if (c !== '/') return i
  if (s[i + 1] === '/') {
    const end = s.indexOf('\n', i)
    return end === -1 ? s.length : end
  }
  if (s[i + 1] === '*') {
    const end = s.indexOf('*/', i + 2)
    return end === -1 ? s.length : end + 2
  }
  if (!BEFORE_REGEX.test(s.slice(Math.max(0, i - 20), i))) return i
  let inClass = false
  for (let j = i + 1; j < s.length && s[j] !== '\n'; j++) {
    if (s[j] === '\\') j++
    else if (s[j] === '[') inClass = true
    else if (s[j] === ']') inClass = false
    else if (s[j] === '/' && !inClass) return j + 1
  }
  return i
}

/** Position after the block that opens at `start`. Braces in strings and comments do not count. */
function blockEnd(s: string, start: number): number {
  let depth = 0
  let i = start
  while (i < s.length) {
    const next = skipInert(s, i)
    if (next !== i) {
      i = next
      continue
    }
    if (s[i] === '{') depth++
    else if (s[i] === '}' && --depth === 0) return i + 1
    i++
  }
  return s.length
}

/**
 * First character outside types and brackets for which `stop` is true. Type arguments such as
 * `LiveComponent<{ count: number }>` are skipped, so their braces are not taken for a body.
 */
function findOutside(s: string, from: number, stop: (c: string, i: number) => boolean): number {
  let depth = 0
  let i = from
  while (i < s.length) {
    const next = skipInert(s, i)
    if (next !== i) {
      i = next
      continue
    }
    const c = s[i]!
    if (s.startsWith('=>', i)) {
      i += 2
      continue
    }
    if (depth === 0 && stop(c, i)) return i
    if ('<({['.includes(c)) depth++
    else if ('>)}]'.includes(c)) depth--
    i++
  }
  return -1
}

/** Same text with comments blanked, so that commented-out fields are not read. */
function blankComments(s: string): string {
  let out = ''
  let i = 0
  while (i < s.length) {
    const end = Math.max(skipInert(s, i), i + 1)
    const isComment = s[i] === '/' && (s[i + 1] === '/' || s[i + 1] === '*') && end > i + 1
    const piece = s.slice(i, end)
    out += isComment ? piece.replace(/[^\n]/g, ' ') : piece
    i = end
  }
  return out
}

/** The list of `static publicActions = [...]`, up to the bracket that closes it. */
function extractActions(classBody: string): string {
  const m = classBody.match(/static\s+(?:override\s+)?(?:readonly\s+)?publicActions\b/)
  if (!m) return '[]'
  const equals = findOutside(classBody, m.index! + m[0].length, (c) => c === '=')
  const start = skipBlank(classBody, equals + 1)
  if (equals === -1 || classBody[start] !== '[') return '[]'
  const end = findOutside(classBody, start + 1, (c) => c === ']')
  return end === -1 ? '[]' : stripAsCasts(classBody.slice(start, end + 1))
}

/** Pull out `static defaultState = { ... }` and strip TS type casts. */
function extractDefaultState(classBody: string): string {
  const m = classBody.match(/static\s+(?:override\s+)?(?:readonly\s+)?defaultState\b/)
  if (!m) return '{}'
  // An optional annotation (`: State`, `: { list: string[] }`) comes before the `=`.
  const equals = findOutside(classBody, m.index! + m[0].length, (c) => c === '=')
  if (equals === -1) return '{}'

  const start = equals + 1 + classBody.slice(equals + 1).search(/\S/)
  const end =
    classBody[start] === '{'
      ? blockEnd(classBody, start)
      : findOutside(classBody, start, (c) => c === ';' || c === '\n' || c === '}')
  return stripAsCasts(classBody.slice(start, end === -1 ? undefined : end))
}

/** The value is copied as text into the browser stub, so it can only depend on what the stub has before it. */
function assertStandalone(value: string, before: string, field: string, filePath: string): void {
  try {
    // Hidden here because they exist where the build runs, and not in the browser.
    new Function(
      'process',
      'Bun',
      'Buffer',
      'require',
      'module',
      'global',
      'globalThis',
      `${before}\nreturn (${value}\n)`,
    )()
  } catch (error) {
    throw new Error(
      `[live-strip] ${filePath}: ${field} cannot be sent to the browser ` +
        `(${error instanceof Error ? error.message : String(error)}). ` +
        'Write its values inline, without imported constants or helper functions.',
    )
  }
}

/** First position from `i` on that is not whitespace or a comment. */
function skipBlank(s: string, i: number): number {
  for (;;) {
    if (/\s/.test(s[i] ?? '')) i++
    else if (s.startsWith('//', i) || s.startsWith('/*', i)) i = skipInert(s, i)
    else return i
  }
}

/** Words that come before a type. */
const TYPE_OPERATORS = new Set(['keyof', 'typeof', 'readonly', 'unique', 'infer', 'abstract', 'new', 'asserts'])

/**
 * End of the type that starts at `from`. Follows the grammar of types, because no character alone ends
 * one: a union goes on in the next line, and `)`, `]`, `:` or `+` may come right after.
 */
function typeEnd(s: string, from: number): number {
  let i = skipBlank(s, from)
  if (s[i] === '|' || s[i] === '&') i = skipBlank(s, i + 1)

  const groupEnd = (open: number) => {
    const close = findOutside(s, open + 1, (c) => ')]}>'.includes(c))
    return close === -1 ? s.length : close + 1
  }
  if (s[i] === '<') return typeEnd(s, groupEnd(i)) // <T>(x: T) => T
  if (s[i] === '(') {
    i = groupEnd(i)
    const arrow = skipBlank(s, i)
    if (s.startsWith('=>', arrow)) return typeEnd(s, arrow + 2)
  } else if (s[i] === '[' || s[i] === '{') i = groupEnd(i)
  else if (QUOTES.has(s[i] ?? '')) i = skipInert(s, i)
  else {
    // A name, a keyword or a number, such as `-1` or `1e-7`.
    const word = /^-?\s*(?:[\d.]+e[+-]\d+|[\p{ID_Continue}$]*)/iu.exec(s.slice(i))![0]
    i += word.length
    const operand = skipBlank(s, i)
    if (TYPE_OPERATORS.has(word) && /^[\p{ID_Start}$_'"`([{<]/u.test(s.slice(operand))) return typeEnd(s, operand)
  }

  // Foo.Bar, Foo<X>, X[], X['key'], import('x').Y. A bracket in the next line is not part of the type.
  for (;;) {
    const [suffix, last] = /^(?:\s*\.\s*[\p{ID_Continue}$]+|[ \t]*([<[(]))/u.exec(s.slice(i)) ?? []
    if (!suffix) break
    i = last ? groupEnd(i + suffix.length - 1) : i + suffix.length
  }

  const next = skipBlank(s, i)
  const sameLine = !s.slice(i, next).includes('\n')
  if (sameLine && /^is\s/.test(s.slice(next))) return typeEnd(s, next + 2)
  if (sameLine && /^extends\s/.test(s.slice(next))) {
    const question = skipBlank(s, typeEnd(s, next + 'extends'.length))
    if (s[question] !== '?') return question
    const colon = skipBlank(s, typeEnd(s, question + 1))
    return s[colon] === ':' ? typeEnd(s, colon + 1) : colon
  }
  const isUnion = (s[next] === '|' || s[next] === '&') && s[next + 1] !== s[next]
  return isUnion ? typeEnd(s, next + 1) : i
}

/**
 * Remove `as <Type>` casts, handling nested generics/brackets.
 *
 * Critical: the scan must skip over string literals, template literals, and
 * comments so that user data like `'Use as dicas!'` is never treated as a
 * cast site (issue #33).
 */
function stripAsCasts(s: string): string {
  let out = ''
  let i = 0

  while (i < s.length) {
    const c = s[i]!

    // Strings, comments and regular expressions cannot contain a cast.
    const next = skipInert(s, i)
    if (next !== i) {
      out += s.slice(i, next)
      i = next
      continue
    }

    // Detect ` as ` (with surrounding whitespace) at the current position.
    // Whitespace on both sides guarantees `as` is a standalone token — it
    // cannot be a substring of an identifier like `class` or `wasnt`.
    if (/\s/.test(c) && s.startsWith('as', i + 1) && /\s/.test(s[i + 3] ?? '')) {
      i = typeEnd(s, i + 3)
      continue
    }

    out += c
    i++
  }

  return out
}

// ===== Component Discovery & Code Generation =====

export interface GenerateLiveComponentsOptions {
  /** Directory to scan for LiveComponent subclasses. */
  componentsDir: string
  /**
   * Output file path for the generated registration module.
   * Default: `<componentsDir>/auto-generated-components.ts`
   */
  outFile?: string
  /**
   * Import path prefix used in the generated imports.
   * Default: relative imports (`./FileName`)
   */
  importPrefix?: string
}

/**
 * Scan a directory for `LiveComponent` subclasses and generate a TypeScript
 * module that imports them all and exports a `liveComponentClasses` array.
 *
 * The generated file is suitable for passing to `LiveServer({ components })`.
 *
 * Skips writing when the component list hasn't changed (avoids triggering
 * hot-reload loops in dev).
 *
 * @returns number of components found, or -1 if `componentsDir` doesn't exist.
 *
 * @example
 * ```ts
 * import { generateLiveComponentsFile } from '@fluxstack/live/build'
 *
 * // Minimal — generates auto-generated-components.ts next to the components
 * generateLiveComponentsFile({
 *   componentsDir: join(process.cwd(), 'app', 'server', 'live'),
 * })
 *
 * // Full control
 * generateLiveComponentsFile({
 *   componentsDir: join(process.cwd(), 'app', 'server', 'live'),
 *   outFile: join(process.cwd(), 'core', 'server', 'live', 'auto-generated-components.ts'),
 *   importPrefix: '@app/server/live',
 * })
 * ```
 */
export function generateLiveComponentsFile(options: GenerateLiveComponentsOptions): number {
  const { componentsDir, outFile = join(componentsDir, 'auto-generated-components.ts'), importPrefix } = options

  // Compute the import path for each component
  // When outFile is in a different directory (e.g. inside the lib's temp/),
  // calculate relative path from outFile back to componentsDir
  const outDir = dirname(outFile)
  const resolveImport = importPrefix
    ? (fileName: string) => `${importPrefix}/${fileName}`
    : (fileName: string) => {
        const rel = relative(outDir, componentsDir).replace(/\\/g, '/')
        const prefix = rel === '' ? '.' : rel
        return `${prefix}/${fileName}`
      }

  // The folder was deleted: a registry generated before would still import its files
  const hasFolder = existsSync(componentsDir)
  if (!hasFolder && !existsSync(outFile)) return -1

  const components: { className: string; fileName: string }[] = []

  for (const file of hasFolder ? readdirSync(componentsDir) : []) {
    if (!file.endsWith('.ts') || !isComponentFile(file)) continue
    for (const { className } of findComponents(readFileSync(join(componentsDir, file), 'utf-8'))) {
      components.push({ className, fileName: basename(file, extname(file)) })
    }
  }

  components.sort((a, b) => a.className.localeCompare(b.className))

  const imports = components.map((c) => `import { ${c.className} } from "${resolveImport(c.fileName)}"`).join('\n')

  const entries = components.map((c) => `  ${c.className},`).join('\n')

  const generated = `// Auto-generated Live Components Registration
// Generated by @fluxstack/live — DO NOT EDIT MANUALLY
// Generated at: ${new Date().toISOString()}

${imports}

// Component classes array for LiveServer({ components }) option
export const liveComponentClasses = [
${entries}
]
`
  // Only write if the component list changed — avoids triggering hot-reload loops in dev
  if (existsSync(outFile)) {
    const existing = readFileSync(outFile, 'utf-8')
    // Compare ignoring the timestamp line
    const strip = (s: string) => s.replace(/^\/\/ Generated at:.*$/m, '')
    if (strip(existing) === strip(generated)) return hasFolder ? components.length : -1
  }

  // Ensure output directory exists
  if (!existsSync(outDir)) mkdirSync(outDir, { recursive: true })

  writeFileSync(outFile, generated)
  return hasFolder ? components.length : -1
}

// ===== Stub Generation =====

function buildStub(metas: ComponentMeta[]): string {
  if (!metas.length) return 'export {}'
  return metas.map((m) => `export ${stubClass(m)}`).join('\n\n')
}

function stubClass(m: ComponentMeta): string {
  return (
    `class ${m.className} {\n` +
    `  static componentName = '${m.componentName}'\n` +
    `  static defaultState = ${m.defaultState}\n` +
    `  static publicActions = ${m.publicActions}\n` +
    `}`
  )
}

// ===== Internals exposed for testing =====
// Not part of the public API. Subject to change without notice.
export const _internals = { extractMeta, extractDefaultState, stripAsCasts, buildStub }

// ===== Plugin =====

const SERVER_CLASS = /\bextends\s+Live(?:Component|Room)\b/

/** O `LiveComponent` ou o `LiveRoom` do arquivo é o da lib, e não uma classe do projeto com o mesmo nome. */
const importsServerBase = (code: string): boolean =>
  [...code.matchAll(/import\s*\{([^}]*)\}\s*from\s*['"]@fluxstack\/live['"]/g)].some((found) =>
    /(?:^|,)\s*Live(?:Component|Room)\b/.test(found[1]!),
  )

function norm(p: string) {
  return p.replace(/\\/g, '/')
}

/**
 * Vite plugin to strip server-only code from Live Component imports.
 *
 * When client code imports from `@server/live/MyComponent`, this plugin
 * intercepts and redirects to a tiny stub that exports only:
 * - static componentName
 * - static defaultState
 * - static publicActions
 *
 * This ensures server logic never reaches the browser bundle.
 */
export function liveStripPlugin(options: LiveStripPluginOptions = {}): Plugin {
  const { importPrefix = '@server/live/', stubDir: stubDirName = '.live-stubs', verbose = false } = options

  let projectRoot: string
  let stubDir: string
  let liveDir: string
  const nameToFile = new Map<string, string>()
  const fileToName = new Map<string, string>()
  const cache = new Map<string, string>()

  const log = verbose ? (msg: string) => console.log(`[live-strip] ${msg}`) : () => {}

  function writeStub(name: string, serverPath: string): string {
    const stubPath = join(stubDir, `${name}.js`)
    const content = buildStub(extractMeta(serverPath))
    // Um build pode rodar com o dev aberto, sobre a mesma pasta: só grava o que mudou ou sumiu.
    const known = cache.get(name) === content && existsSync(stubPath)
    if (!known && !(existsSync(stubPath) && readFileSync(stubPath, 'utf-8') === content)) {
      // Garante o diretório antes de escrever. No build RSC multi-ambiente,
      // configResolved roda por ambiente e o stubDir pode não ter sido criado
      // no contexto atual — sem isto, writeFileSync falha com ENOENT.
      if (!existsSync(dirname(stubPath))) mkdirSync(dirname(stubPath), { recursive: true })
      writeFileSync(stubPath, content, 'utf-8')
      log(`Generated stub: ${name}`)
    }
    cache.set(name, content)
    return stubPath
  }

  /** Component name when `source` reaches the live folder by another path (relative, or an alias already applied). */
  function nameFromPath(source: string, importer: string): string | null {
    const path = source.startsWith('.') ? resolve(dirname(importer), source) : source
    if (!isAbsolute(path)) return null
    const name = norm(relative(liveDir, path))
    return name.startsWith('..') || isAbsolute(name) ? null : name.replace(/\.ts$/, '')
  }

  return {
    name: 'fluxstack-live-strip',
    enforce: 'pre',

    // Os stubs são gravados durante as requisições. Vigiados, contariam como edição e o
    // Vite recarregaria os módulos do SSR no meio delas. Quem muda um stub é a edição do
    // componente no servidor, tratada em handleHotUpdate.
    config: () => ({ server: { watch: { ignored: [`**/${stubDirName}/**`] } } }),

    configResolved(config) {
      projectRoot = config.configFile ? dirname(config.configFile) : resolve(config.root, '../..')
      // stubDir ANCORADO no config.root do client (estável). No build RSC há
      // múltiplos ambientes (rsc/ssr/client) com config.root DIFERENTES — se o
      // stubDir variar, um ambiente escreve o stub e outro não o acha (ENOENT).
      // Detecta o client root: se config.root já aponta pro client (tem index.html
      // ou /src), usa ele; senão deriva do projectRoot + clientDir.
      liveDir = resolve(projectRoot, options.serverDir ?? 'app/server/live')
      const appClient = join(projectRoot, 'app', 'client')
      const isClientRoot = config.root.replace(/[\\/]+$/, '').endsWith('client') || !existsSync(appClient)
      const clientRoot = isClientRoot ? config.root : appClient
      stubDir = join(clientRoot, stubDirName)
      if (!existsSync(stubDir)) mkdirSync(stubDir, { recursive: true })
    },

    resolveId(source, importer, resolveOptions) {
      if (!importer) return null

      const imp = norm(importer)
      const fromClient = imp.includes('/client/')
      // Everything in the browser bundle, wherever the importer lives (a folder shared with the server, for example).
      // Not in Vitest: with jsdom, the tests of the server components also run in the client environment.
      const forBrowser =
        !process.env.VITEST && (this.environment ? this.environment.config.consumer === 'client' : !resolveOptions?.ssr)
      if (!fromClient && !forBrowser) return null

      const byPrefix = source.startsWith(importPrefix)
      const name = byPrefix ? source.replace(importPrefix, '') : nameFromPath(source, importer)
      if (!name) return null

      // Resolve the server-side source file
      const serverBase =
        byPrefix && !options.serverDir
          ? resolve(projectRoot, source.replace('@server/', 'app/server/'))
          : resolve(liveDir, name)
      const ts = serverBase.endsWith('.ts') ? serverBase : serverBase + '.ts'

      // These imports used to load the file itself: one without components (constants, types) still does.
      if (!(byPrefix && fromClient) && (!existsSync(ts) || !extractMeta(ts).length)) return null

      nameToFile.set(name, ts)
      fileToName.set(norm(ts), name)

      return writeStub(name, ts)
    },

    // Fora da pasta conhecida, o arquivo inteiro iria para o navegador, com o que houver nele, e a tela não abriria.
    transform(code, id) {
      const file = norm(id.split('?')[0]!)
      if (process.env.VITEST || file.includes('/node_modules/') || !SERVER_CLASS.test(code)) return null
      const forBrowser = this.environment ? this.environment.config.consumer === 'client' : false
      if (!forBrowser || !importsServerBase(code)) return null
      const folder = norm(relative(projectRoot, dirname(file))) || '.'
      this.error(
        `[live-strip] ${norm(relative(projectRoot, file))} is server code, and it would go to the browser. ` +
          `liveStripPlugin() knows the components in '${norm(relative(projectRoot, liveDir))}'. If yours are in ` +
          `another folder, say which: liveStripPlugin({ serverDir: '${folder}' }). If you only need the type, use 'import type'.`,
      )
    },

    handleHotUpdate({ file, server }): ModuleNode[] | void {
      const name = fileToName.get(norm(file))
      if (!name) return

      const serverPath = nameToFile.get(name)!
      const oldContent = cache.get(name)
      const newContent = buildStub(extractMeta(serverPath))

      if (newContent === oldContent) return []

      writeStub(name, serverPath)

      const stubPath = norm(join(stubDir, `${name}.js`))
      const mods = server.moduleGraph.getModulesByFile(stubPath)
      if (mods?.size) {
        const arr = [...mods]
        arr.forEach((m) => server.moduleGraph.invalidateModule(m))
        server.config.logger.info(`[live-strip] HMR: ${name} metadata changed`, { timestamp: true })
        return arr
      }
    },

    // Os stubs ficam: outro ambiente do mesmo build, outro build ou o dev aberto podem estar lendo.
  }
}
