// Instala o pacote como quem usa: empacota, cria projetos fora daqui e confere.
//   bun run check:package        (antes: bun run build)
//
// 1. Com React: nada de Vue, Express ou Redis entra junto, e a instalação não reclama.
// 2. Com tudo: cada entrada carrega por `import` e por `require`, e os tipos fecham.
// 3. Os nomes antigos: exportam o que a 0.14 exportava, e é a mesma coisa que o nome novo exporta, não uma cópia.
// 4. O que vai para o navegador não leva nada do servidor.
import { existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { builtinModules } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const ROOT = join(import.meta.dir, '..')
const work = mkdtempSync(join(realpathSync.native(tmpdir()), 'live-pacote-'))
const OLD: Record<string, { name: string; entry: string; esmOnly?: boolean }> = {
  client: { name: '@fluxstack/live-client', entry: 'client' },
  react: { name: '@fluxstack/live-react', entry: 'react' },
  vue: { name: '@fluxstack/live-vue', entry: 'vue' },
  elysia: { name: '@fluxstack/live-elysia', entry: 'elysia', esmOnly: true },
  express: { name: '@fluxstack/live-express', entry: 'express' },
  fastify: { name: '@fluxstack/live-fastify', entry: 'fastify' },
  redis: { name: '@fluxstack/live-redis', entry: 'redis' },
  cli: { name: '@fluxstack/live-cli', entry: 'cli', esmOnly: true },
  'spatial-room': { name: '@fluxstack/spatial-room', entry: 'spatial' },
}
const ENTRIES = ['', '/build', '/client', '/client/testing', ...Object.values(OLD).map(({ entry }) => `/${entry}`)]
const ESM_ONLY = new Set(['/elysia', '/cli'])

async function run(cmd: string[], cwd: string): Promise<string> {
  const child = Bun.spawn(cmd, { cwd, stdout: 'pipe', stderr: 'pipe', stdin: 'ignore' })
  const [out, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited])
  if (code !== 0) throw new Error(`${cmd.join(' ').slice(0, 200)}\n${(out + err).slice(-3000)}`)
  return out + err
}
const problems: string[] = []
function check(what: string, wrong: unknown[]) {
  console.log(`${wrong.length === 0 ? '✓' : '✗'} ${what}${wrong.length === 0 ? '' : `\n    ${wrong.join('\n    ')}`}`)
  if (wrong.length > 0) problems.push(what)
}

async function project(name: string, dependencies: Record<string, string>, overrides: Record<string, string>) {
  const dir = join(work, name)
  mkdirSync(dir)
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name, private: true, type: 'module', dependencies, overrides }))
  return { dir, output: await run(['bun', 'install', '--no-progress'], dir) }
}

try {
  // ─── Empacotar ─────────────────────────────────────────────────────────────
  const tgz: Record<string, string> = {}
  for (const folder of ['core', ...Object.keys(OLD)]) {
    const to = join(work, 'tgz', folder)
    mkdirSync(to, { recursive: true })
    await run(['bun', 'pm', 'pack', '--destination', to], join(ROOT, 'packages', folder))
    tgz[folder] = `file:${join(to, readdirSync(to)[0] ?? '').replaceAll('\\', '/')}`
  }
  const live = tgz['core'] ?? ''

  // ─── 1. Só React ───────────────────────────────────────────────────────────
  const lean = await project('so-react', { '@fluxstack/live': live, react: '^19.0.0' }, {})
  const installed = readdirSync(join(lean.dir, 'node_modules')).filter((name) => !name.startsWith('.'))
  check('com React, só entram o Live e o React', installed.filter((name) => !['@fluxstack', 'react'].includes(name)))
  check('a instalação não avisa de nada', lean.output.match(/^(warn|error).*$/gim) ?? [])
  await run(['node', '--input-type=module', '-e', "await import('@fluxstack/live'); await import('@fluxstack/live/client'); await import('@fluxstack/live/react')"], lean.dir)
  check('motor, cliente e React carregam nesse projeto', [])

  // ─── 2. Tudo ───────────────────────────────────────────────────────────────
  const peers = { react: '^19.0.0', vue: '^3.5.0', elysia: '^1.4.0', express: '^5.0.0', ws: '^8.0.0', fastify: '^5.0.0', '@fastify/websocket': '^11.0.0', ioredis: '^5.0.0' }
  const types = { typescript: '~6.0.3', '@types/react': '^19.0.0', '@types/express': '^5.0.0', '@types/ws': '^8.0.0', '@types/node': '^26.0.0', vite: '^8.0.0' }
  const names = Object.fromEntries(Object.entries(OLD).map(([folder, { name }]) => [name, tgz[folder] ?? '']))
  const full = await project('tudo', { '@fluxstack/live': live, ...names, ...peers, ...types }, { '@fluxstack/live': live })
  const copies = (await run(['node', '-e', `const {readdirSync}=require('fs');const {join}=require('path');const achou=[];(function anda(d,n){for(const e of readdirSync(d,{withFileTypes:true})){if(!e.isDirectory()||n>6)continue;const c=join(d,e.name);if(c.endsWith(join('@fluxstack','live')))achou.push(c);else anda(c,n+1)}})('node_modules',0);console.log(achou.length)`], full.dir)).trim()
  check('uma cópia só do @fluxstack/live', copies === '1' ? [] : [`${copies} cópias`])

  const script = `
    import { createRequire } from 'node:module'
    const require = createRequire(import.meta.url)
    const out = { broken: [], names: {}, different: [] }
    const keys = (m) => Object.keys(m).filter((k) => k !== '__esModule' && k !== 'module.exports').sort()
    for (const e of ${JSON.stringify(ENTRIES)}) {
      for (const load of [(n) => import(n), ...(${JSON.stringify([...ESM_ONLY])}.includes(e) ? [] : [(n) => require(n)])]) {
        try { await load('@fluxstack/live' + e) } catch (error) { out.broken.push(e + ': ' + String(error).slice(0, 200)) }
      }
    }
    for (const { name, entry, esmOnly } of ${JSON.stringify(Object.values(OLD))}) {
      for (const load of [(n) => import(n), ...(esmOnly ? [] : [(n) => require(n)])]) {
        const [old, now] = [await load(name), await load('@fluxstack/live/' + entry)]
        out.names[name] = keys(old)
        for (const key of keys(now)) if (key !== 'default' && old[key] !== now[key]) out.different.push(name + ': ' + key)
      }
    }
    const { LiveError } = await import('@fluxstack/live/client')
    const { LiveError: fromReact } = await import('@fluxstack/live-react')
    if (LiveError !== fromReact) out.different.push('LiveError do React antigo')
    console.log('RESULT' + JSON.stringify(out))
    process.exit()`
  writeFileSync(join(full.dir, 'carregar.mjs'), script)
  const result = JSON.parse((await run(['node', 'carregar.mjs'], full.dir)).split('RESULT')[1] ?? '{}') as {
    broken: string[]
    names: Record<string, string[]>
    different: string[]
  }
  check('cada entrada carrega por import e por require', result.broken)

  const uses = [...ENTRIES.map((entry) => `@fluxstack/live${entry}`), ...Object.values(OLD).map(({ name }) => name)]
  writeFileSync(join(full.dir, 'tipos.ts'), uses.map((name, i) => `import * as m${i} from '${name}'\nexport const k${i}: object = m${i}`).join('\n'))
  const typeErrors: string[] = []
  for (const resolution of ['bundler', 'nodenext']) {
    const module = resolution === 'bundler' ? 'esnext' : 'nodenext'
    await run(['bunx', 'tsc', '--noEmit', '--strict', '--skipLibCheck', '--target', 'es2022', '--lib', 'es2022,dom', '--types', 'node', '--module', module, '--moduleResolution', resolution, 'tipos.ts'], full.dir).catch((error: unknown) => typeErrors.push(`${resolution}: ${String(error).slice(0, 900)}`))
  }
  check('os tipos fecham, com bundler e com Node', typeErrors)

  // ─── 3. Nomes antigos ──────────────────────────────────────────────────────
  const before = await project('na-0-14', { ...Object.fromEntries(Object.values(OLD).map(({ name }) => [name, '^0.14.0'])), ...peers, zustand: '^5.0.0' }, {})
  writeFileSync(
    join(before.dir, 'nomes.mjs'),
    `const r={};for(const n of ${JSON.stringify(Object.values(OLD).map(({ name }) => name))}) r[n]=Object.keys(await import(n)).sort();console.log('RESULT'+JSON.stringify(r));process.exit()`,
  )
  const published = JSON.parse((await run(['node', 'nomes.mjs'], before.dir)).split('RESULT')[1] ?? '{}') as Record<string, string[]>
  check(
    'os nomes antigos exportam tudo o que a 0.14 exportava',
    Object.entries(published).flatMap(([name, keys]) => keys.filter((key) => !result.names[name]?.includes(key)).map((key) => `${name}: ${key}`)),
  )
  check('e é a mesma coisa que o nome novo exporta', result.different)

  // ─── 4. Navegador ──────────────────────────────────────────────────────────
  const leaks: string[] = []
  const sizes: string[] = []
  for (const entry of ['client', 'react', 'vue']) {
    writeFileSync(join(full.dir, `${entry}-tela.ts`), `import * as m from '@fluxstack/live/${entry}'\nconsole.log(m)`)
    const built = await Bun.build({ entrypoints: [join(full.dir, `${entry}-tela.ts`)], target: 'browser', minify: true, external: ['react', 'react/jsx-runtime', 'vue'], define: { 'process.env.NODE_ENV': '"production"' } })
    const code = (await built.outputs[0]?.text()) ?? ''
    sizes.push(`${entry} ${Math.round(Bun.gzipSync(code).length / 1024)} KB`)
    for (const name of builtinModules) if (new RegExp(`(from|require\\()\\s*["'](node:)?${name}["']`).test(code)) leaks.push(`${entry}: ${name}`)
    if (/class LiveServer|LIVE_STATE_SECRET/.test(code)) leaks.push(`${entry}: o servidor`)
  }
  check(`nada do servidor vai para o navegador (${sizes.join(', ')}, com gzip)`, leaks)
  check('o inspector vem como comando', existsSync(join(full.dir, 'node_modules/.bin', process.platform === 'win32' ? 'fluxstack-inspect.exe' : 'fluxstack-inspect')) ? [] : ['node_modules/.bin/fluxstack-inspect'])
} finally {
  rmSync(work, { recursive: true, force: true, maxRetries: 5 })
}
if (problems.length > 0) process.exit(1)
console.log('Tudo certo')
