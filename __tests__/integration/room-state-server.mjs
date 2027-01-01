// Abre um servidor do teste room-state-redis neste processo, a partir do código-fonte (o dist pode estar velho).
import { runnerImport } from 'vite'

const path = (name) => new URL(name, import.meta.url).pathname
await runnerImport(path('./room-state-server.ts'), {
  resolve: {
    alias: [
      { find: /^@fluxstack\/live$/, replacement: path('../../packages/core/src/index.ts') },
      { find: /^@fluxstack\/live-client$/, replacement: path('../../packages/client/src/index.ts') },
    ],
  },
  logLevel: 'error',
})
