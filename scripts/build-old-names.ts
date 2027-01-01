// Os nomes de antes da 0.15 (`@fluxstack/live-react`, `@fluxstack/spatial-room`...): cada um só repete a entrada do
// `@fluxstack/live` que tomou o lugar dele. É a mesma classe, e não uma cópia: um projeto pode misturar os dois.
//
//   bun scripts/build-old-names.ts [pasta...]
import { copyFileSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

interface OldName {
  entry: string
  esmOnly?: boolean
}
const OLD_NAMES: Record<string, OldName> = {
  client: { entry: 'client' },
  react: { entry: 'react' },
  vue: { entry: 'vue' },
  elysia: { entry: 'elysia', esmOnly: true },
  express: { entry: 'express' },
  fastify: { entry: 'fastify' },
  redis: { entry: 'redis' },
  cli: { entry: 'cli', esmOnly: true },
  'spatial-room': { entry: 'spatial' },
}
const packages = join(import.meta.dir, '../packages')

function repeat(dist: string, file: string, from: string, { esmOnly }: OldName) {
  // `export *` não leva o default.
  const built = Bun.resolveSync(from, dist)
  const hasDefault = /\bas default\b|export default /.test(readFileSync(built, 'utf8'))
  const esm = `export * from '${from}'\n${hasDefault ? `export { default } from '${from}'\n` : ''}`
  writeFileSync(join(dist, `${file}.js`), esm)
  writeFileSync(join(dist, `${file}.d.ts`), esm)
  if (!esmOnly) writeFileSync(join(dist, `${file}.cjs`), `module.exports = require('${from}')\n`)
}

const chosen = process.argv.slice(2)
for (const folder of chosen.length > 0 ? chosen : Object.keys(OLD_NAMES)) {
  const old = OLD_NAMES[folder]
  if (!old) throw new Error(`Não conheço packages/${folder}. Há: ${Object.keys(OLD_NAMES).join(', ')}`)
  const dist = join(packages, folder, 'dist')
  rmSync(dist, { recursive: true, force: true })
  mkdirSync(join(dist, 'testing'), { recursive: true })
  repeat(dist, 'index', `@fluxstack/live/${old.entry}`, old)
  if (folder === 'client') {
    repeat(dist, 'testing/index', '@fluxstack/live/client/testing', old)
    // Este é achado pelo caminho, para ser servido à página.
    copyFileSync(join(packages, 'core/dist/client/live-client.browser.global.js'), join(dist, 'live-client.browser.global.js'))
  } else rmSync(join(dist, 'testing'), { recursive: true })
  if (folder === 'cli') writeFileSync(join(dist, 'inspector.js'), "#!/usr/bin/env node\nimport '@fluxstack/live/cli/inspector'\n")
}
