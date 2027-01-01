// O pacote construído, carregado como um app o carrega: o dist/index.cjs (`require`) e o dist/index.js (`import`).
// Os outros testes importam o fonte e não veem o que só acontece depois do build.
import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { beforeAll, expect, it } from 'vitest'

const root = join(__dirname, '../..')

beforeAll(() => {
  const missing = ['dist/index.cjs', 'dist/index.js'].filter((file) => !existsSync(join(root, file)))
  if (missing.length > 0) {
    throw new Error(`packages/express/${missing.join(' e ')} não existe: rode \`bun run build\` antes deste teste.`)
  }
})

const app = `
async function main() {
  const { expressLive } = await load('@fluxstack/live-express')
  const loaded = await load('express')
  const express = loaded.default ?? loaded
  const found = {}
  for (const [name, options] of Object.entries({
    padrão: {},
    próprio: { clientPath: '/cliente.js' },
    desligado: { clientPath: false },
  })) {
    const { httpServer } = await expressLive(express(), options)
    await new Promise((resolve) => httpServer.listen(0, '127.0.0.1', resolve))
    const url = 'http://127.0.0.1:' + httpServer.address().port
    found[name] = {}
    for (const path of ['/live-client.js', '/cliente.js']) {
      const response = await fetch(url + path)
      const isBundle = (await response.text()).includes('LiveConnection')
      found[name][path] = isBundle ? response.status + ' ' + response.headers.get('content-type').split(';')[0] : response.status
    }
  }
  console.log(JSON.stringify(found))
  process.exit()
}
`

it.each([
  [
    'commonjs',
    `const load = (name) => require(name)
     main()`,
  ],
  [
    'module',
    `const load = (name) => import(name)
     await main()`,
  ],
])('%s: serve /live-client.js, e clientPath vale', async (type, run) => {
  const { stdout } = await promisify(execFile)(process.execPath, [`--input-type=${type}`, '-e', `${app}\n${run}`], {
    cwd: root, // o nome do próprio pacote resolve pelo `exports` do package.json dele
  })
  expect(JSON.parse(stdout)).toEqual({
    padrão: { '/live-client.js': '200 application/javascript', '/cliente.js': 404 },
    próprio: { '/live-client.js': 404, '/cliente.js': '200 application/javascript' },
    desligado: { '/live-client.js': 404, '/cliente.js': 404 },
  })
})
