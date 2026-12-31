# 00 — Overview do monorepo `fluxstack-live`

**Versão de referência:** `@fluxstack/live` **0.13.0** · versões conferidas em **2026-12-31**

## O que é

`@fluxstack/live` é um framework realtime onde **LiveComponents** — classes
server-side com estado reativo — sincronizam automaticamente seu estado para os
clientes via WebSocket, SSE ou HTTP (ver `07`). O modelo é inspirado em Phoenix LiveView, mas **não faz
DOM patching**: é puro *state sync* (server envia deltas de estado; o client
faz merge e re-renderiza via React/Vue/vanilla). Ver `04` para o desmentido do
"DOM patching" que aparece em docs antigas.

## Pacotes e versões reais

| Pacote (dir) | npm | Versão | Papel |
|---|---|---|---|
| `core` | `@fluxstack/live` | **0.13.0** | Engine: LiveComponent, LiveServer, LiveRoom, auth, security, codec, cluster |
| `client` | `@fluxstack/live-client` | **0.13.0** | WebSocket client (vanilla), reconexão, codec binário, rooms, upload |
| `react` | `@fluxstack/live-react` | **0.13.0** | `Live.use()`, Provider, `Live.Boundary`/`Live.Status`, connection pool |
| `elysia` | `@fluxstack/live-elysia` | **0.13.0** | Transport adapter Elysia/Bun |
| `vue` | `@fluxstack/live-vue` | **0.13.0** | Composables Vue 3 |
| `express` | `@fluxstack/live-express` | **0.13.0** | Transport adapter Express |
| `fastify` | `@fluxstack/live-fastify` | **0.13.0** | Transport adapter Fastify |
| `redis` | `@fluxstack/live-redis` | **0.13.0** | `RedisClusterAdapter` + `RedisRoomAdapter` |
| `cli` | `@fluxstack/live-cli` | **0.13.0** | **NOVO** — inspector WS interativo + decoder msgpack |
| `plugin-kit` | `@fluxstack/plugin-kit` | **0.5.0** | **NOVO** — runtime de plugins (usado pelo FluxStack core) |
| `spatial-room` | `@fluxstack/spatial-room` | **0.13.0** | **NOVO** — interest management (grid 2D/3D) p/ jogos |

> Os pacotes `live*` e o `spatial-room` são publicados juntos, na mesma versão; o `plugin-kit` tem versão própria.

## Naturezas de componente (mapa mental)

- **LiveComponent** — classe server-side; estado realtime sincronizado por WS. O trunfo.
- **Singleton** (`static singleton = true`) — uma instância para todos os clients;
  coordenada entre instâncias de servidor via cluster adapter.
- **LiveRoom** — sala tipada (`<TState, TMeta, TEvents>`) com estado compartilhado
  + eventos; broadcast por msgpack binário.

## Regra de build

Dentro do monorepo os pacotes usam uns aos outros pelo `dist/`: depois de editar `packages/*/src/`, refaça o build do que
mudou antes de testar outro pacote que dependa dele. O app FluxStack ao lado lê o código `.ts` direto, no servidor e no
navegador, e não precisa de build; a exceção é `@fluxstack/live/build`, que o `vite.config.ts` dele lê de `node_modules`.

```bash
cd fluxstack-live
bun run build            # todos os pacotes, na ordem
bun run build:core       # um só; também :client, :react, :adapters, :redis, :vue, :cli, :spatial e :plugin-kit
```

## Como navegar as specs

Comece por `01` (component/state) — é o núcleo. `02` cobre rooms+protocolo binário.
`03` é segurança/server/cluster. `04` é client/react. `05` são os pacotes
periféricos. `06` é o plugin-kit. `99` traça o status dos bugs históricos.
