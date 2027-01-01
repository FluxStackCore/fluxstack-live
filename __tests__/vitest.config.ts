import { defineConfig } from 'vitest/config'
import path from 'path'

const monorepoRoot = path.resolve(__dirname, '..')

export default defineConfig({
  resolve: {
    alias: [
      {
        find: 'ioredis',
        replacement: path.join(monorepoRoot, 'packages', 'redis', 'node_modules', 'ioredis', 'built', 'index.js'),
      },
      // Core e client pelo código-fonte: o dist pode estar velho.
      {
        find: /^@fluxstack\/live\/client$/,
        replacement: path.join(monorepoRoot, 'packages', 'client', 'src', 'index.ts'),
      },
      { find: /^@fluxstack\/live$/, replacement: path.join(monorepoRoot, 'packages', 'core', 'src', 'index.ts') },
    ],
  },
  test: {
    name: 'integration',
    globals: true,
    environment: 'node',
    include: ['**/*.test.{ts,tsx}'],
    // integração faz imports dinâmicos pesados e fala com Redis real:
    // 5s (padrão) estoura quando a suíte inteira roda em paralelo
    testTimeout: 20_000,
    server: {
      deps: {
        fallbackCJS: true,
      },
    },
  },
})
