import { defineConfig, type Options } from 'tsup'

// Um pacote só. O código de cada parte mora na pasta dela (packages/react, packages/express...), e aqui cada uma vira
// uma entrada de `@fluxstack/live`. Entre si, as partes se importam pelo nome publicado, que fica de fora do arquivo
// montado: assim há uma cópia só de cada classe, e `instanceof` vale entre elas.
const shared: Options = {
  target: 'es2022',
  sourcemap: true,
  splitting: false,
  tsconfig: 'tsconfig.build.json',
  dts: true,
  external: [/^@fluxstack\/live(\/|$)/, 'react', 'react/jsx-runtime', 'vue', 'elysia', 'express', 'fastify', '@fastify/websocket', 'ioredis', 'ws', 'vite'],
}

export default defineConfig([
  {
    ...shared,
    entry: { index: 'src/index.ts', 'build/index': 'src/build/index.ts' },
    format: ['esm', 'cjs'],
    treeshake: true,
  },
  {
    ...shared,
    entry: {
      'client/index': '../client/src/index.ts',
      'client/testing': '../client/src/testing/index.ts',
      'vue/index': '../vue/src/index.ts',
      'express/index': '../express/src/index.ts',
      'fastify/index': '../fastify/src/index.ts',
      'redis/index': '../redis/src/index.ts',
      'spatial/index': '../spatial-room/src/index.ts',
    },
    format: ['esm', 'cjs'],
  },
  {
    ...shared,
    entry: { 'react/index': '../react/src/index.ts' },
    format: ['esm', 'cjs'],
    // Pequeno, e pedi-lo à parte só daria trabalho a quem instala.
    noExternal: [/^zustand/],
    // Tudo aqui é do navegador (Provider, hooks). O esbuild tira o 'use client' dos arquivos ao juntá-los; sem ele,
    // importar num server component quebra com "createContext is not a function".
    banner: { js: "'use client';" },
  },
  {
    ...shared,
    entry: {
      'elysia/index': '../elysia/src/index.ts',
      'cli/index': '../cli/src/index.ts',
      // O shebang vem do próprio arquivo.
      'cli/inspector': '../cli/src/inspector.ts',
    },
    format: ['esm'],
  },
  // Para uma página sem bundler: `window.FluxstackLive`, com tudo dentro.
  {
    entry: { 'client/live-client.browser': '../client/src/index.ts' },
    format: ['iife'],
    globalName: 'FluxstackLive',
    sourcemap: true,
    target: 'es2020',
    tsconfig: 'tsconfig.build.json',
    noExternal: [/./],
  },
])
