import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    projects: [
      'packages/plugin-kit',
      'packages/core',
      'packages/redis',
      'packages/elysia',
      'packages/express',
      'packages/fastify',
      'packages/client',
      'packages/react',
      'packages/vue',
      'packages/spatial-room',
      'packages/cli',
      '__tests__',
    ],
  },
})
