# 05 — Adapters, Redis, Vue, CLI & Spatial-Room

**Pacotes:** `elysia`/`express`/`fastify`, `redis`, `vue`, `cli`, `spatial-room`.
**Estado:** `cli` e `spatial-room` são **novos e não documentados** fora desta spec.

---

## 1. Conhecimento

### 1.1 Transport adapters — `LiveTransport` / `GenericWebSocket`

Adapters implementam `LiveTransport`: `registerWebSocket(config)`,
`registerHttpRoutes(routes)`, `registerClientBundle(path)`, `shutdown()`. Eles
**não são puro pass-through** — fazem normalização real do WS nativo em
`GenericWebSocket` (`send/close/data/remoteAddress/readyState`):

| Adapter | Padrão | Evidência |
|---|---|---|
| **elysia** | wrappa `ServerWebSocket` do Bun (data slot), serve client bundle | `elysia/src/index.ts:166-198` |
| **express** | cria `WebSocketServer` (lib `ws`) + hook em `app.listen()`; `live()` middleware plug-and-play, com um `Router` por `listen()` que responde da posição do `app.use()`; shutdown SIGINT/SIGTERM | `express/src/index.ts:163-193, 328-387` |
| **fastify** | plugin via `fastify-plugin` + `@fastify/websocket`; decora `FastifyInstance.liveServer`; module augmentation | `fastify/src/index.ts:151-180, 317-335` |

### 1.2 Redis — dois adapters — `packages/redis/src`

**`RedisClusterAdapter`** (`IClusterAdapter`) — coordenação de singletons:
- Claim atômico via **`SET NX EX`** (`instanceId:componentId`, TTL 30s) — `:173-185`.
- **Heartbeat** a cada 10s (ou `stateTtl / 3`, se menor) renova via `EXPIRE` a posse e as duas chaves do estado,
  **verifica ownership antes** (split-brain) — `renewSingletonClaims`. Estado que sumiu do Redis, ou cuja gravação
  falhou, é regravado. Sem dono, tudo vence.
- **Devolução** só apaga a própria posse (Lua de uma chave), no `releaseSingleton` e no `shutdown`.
- Crash → claim expira → novo owner recupera state de `singleton-state:{name}`, mesmo com clientes já ligados nele
  (`03` §1.4).
- Action forwarding via `publish()` em canais por-instância; deltas no canal global — `:234-257, 335-338`.

**`RedisRoomAdapter`** (`IRoomPubSubAdapter`) — pub/sub de rooms:
- Pub/sub por sala (`fluxstack:room:ch:{roomId}`); tracking de membership; echo prevention via `instanceId` de origem.
- **Estado salvo** (TTL 24h desde a última mudança): hash `fluxstack:room:fields:{roomId}`, um JSON por campo de primeiro
  nível (`f:<campo>`), sempre inteiro. Ninguém o lê sozinho: quem quer restaurar chama `getPersistedState()` no `onCreate`.
  - O core passa a diferença (`updates`, a mesma de `$state:update`) e, à parte, o que guardar: `RoomStateWrite`
    `{ values, state, life }`. A diferença não basta: é relativa ao `defaultState`, que não estava salvo.
  - Campos diferentes, de servidores diferentes, não se apagam. No mesmo campo vale o último, para o campo inteiro. Com
    `shareRoomState` este hash não é escrito, e `getPersistedState()` lê o da sala compartilhada.
  - `life` muda a cada abertura da sala. A primeira gravação de uma abertura apaga o que havia e salva o estado inteiro,
    a menos que outro servidor no ar também grave nela (`w:<servidor>` no hash). "No ar" é estar inscrito no canal
    `server:<instanceId>`: a inscrição some com a conexão, também num `SIGKILL`. `closeRoom` tira a marca.
  - A chave venceu, foi apagada ou uma gravação falhou: a mudança seguinte salva o estado inteiro. Se outro servidor
    também grava na sala, só a mudança: o que falhou espera o campo mudar de novo.
  - A chave antiga (`state:{roomId}`, até 0.13.0) não é lida: podia estar com partes faltando (#65).
- O core só escuta os canais da presença (`$presence:<sala>`, ver `02` §1.6.2) e, com `relayRoomEvents`, dos eventos
  (`$events:…`, `02` §1.6.3). No canal da sala, eventos, membership e estado são publicados e nenhum servidor os lê.
- **Sala compartilhada** (`shareRoomState`, `02` §1.6.4): hash `fluxstack:room:shared:{class|plain}:{roomId}` e canal
  `ch:$shared:…`. Um script (`SYNC_ROOM_LUA`) faz tudo de um pedido: entra ou começa a sala, acrescenta ao log com o número
  seguinte, conta os lugares, encurta o log e publica. As mudanças são texto: o Lua não as lê (o cjson troca `[]` por `{}`).
  - `writers`: por servidor, `[vivo até, membros, lugares, última mudança]`, na hora do Redis. Repetir um pedido, como o
    ioredis faz ao reconectar, não repete as mudanças.
  - `psnap`/`plog`: o que a sala anterior deixou, para `getPersistedState()` no `onCreate` da nova.
  - `__tests__/integration/room-store-redis.test.ts` compara o script, pedido a pedido, com a versão em memória dos testes.
- `subscribe()`: todos esperam a resposta do Redis; recusada, a próxima chamada tenta de novo.

### 1.3 Vue 3 — `packages/vue/src/index.ts`

`provideLiveConnection` (provider) + `useLiveComponent` (composable reativo).

**O motor é o `LiveComponentHandle`** (`client/src/component.ts`; spec 04 §1.8.4). O composable só cria os `ref`s, copia para
eles o que o handle mostra (`onChange`) e liga o handle ao ciclo de vida do Vue: `start()` no `onMounted`, `destroy()` no
`onUnmounted`. Montagem, retomada, estado, erros, salas e assinatura não têm código no pacote do Vue.

- O estado é um `reactive` só, do começo ao fim: o handle o altera no lugar (`applyDeltaInPlace`), e quem guardou um objeto de
  dentro dele continua vendo as mudanças.

**Re-hidratação (2026-09-26, paridade com o React).** O `useLive` guarda sempre o
`signedState` mais recente — resposta do mount, `STATE_UPDATE.signedState`,
`STATE_REHYDRATED` (versão+1) e a renovação throttled `STATE_SIGNATURE` — e o expõe em
`signedState: Ref<SignedState | null>`. Na reconexão (queda, ou `connectionId` novo sem queda) envia
`COMPONENT_REHYDRATE` com ele e continua do estado atual; `rehydrating: Ref<boolean>` durante o pedido.
- **Recusa** (assinatura inválida/vencida, `__componentName` diferente, erro) → descarta o token (memória +
  localStorage) e cai para o mount normal. `AUTH_DENIED` não descarta: o token vale depois de outro login.
- **Sem resposta a tempo**, ou a conexão caiu no meio do pedido → mantém o token e tenta de novo na conexão nova.
- **`persistState`** (padrão `true`, igual ao React): `false` = nunca re-hidrata e não
  grava nada. Ligado, também persiste em `localStorage` com os helpers do client
  (`persistState`/`getRehydratableState`/`clearPersistedState`, chave
  `fluxstack_component_<persistenceKey>`: componente + hash de sala, usuário e estado
  inicial, ou de `persistKey`; a mesma regra do React) e, na primeira conexão, re-hidrata a
  partir dele (reload) se o token tiver < 1 h e forma válida (`REHYDRATE_MAX_AGE`).
  Sem `localStorage` (SSR/Node) a persistência é no-op silencioso e fica só a memória.
- **SSR**: a conexão abre no `onMounted`, que não roda no servidor. `renderToString` traz o
  estado inicial, sem conexão.
- `onRehydrate?: () => void` chamado após re-hidratação aceita. `unmount()` explícito
  esquece o token em memória (o próximo `mount()` começa do zero); o localStorage segue a
  regra do React (não é apagado no unmount).
- `unmount()` com um mount ou uma re-hidratação em andamento desiste deles: o que o servidor
  ainda criar é desmontado lá, e nenhum erro é avisado. Um `mount()` antes da resposta aproveita
  um mount em andamento, mas não uma re-hidratação: começa do zero quando ela termina. Igual no
  cliente puro e no React; `__tests__/integration/unmount-while-mounting.test.tsx` (#67).
- Ordem no mount: `initialState` é aplicado **antes** de registrar o componente, para
  que mensagens bufferizadas (delta do `onMount`, `STATE_SIGNATURE`) prevaleçam.
- Com `stateSignature.renewAsPatch` no servidor, a renovação é lida por `signatureReader` (spec 03 §1.2.2) e o registro é
  o texto sem compressão, cerca de 4 vezes maior.
- Testes: `vue/src/__tests__/use-live.test.ts` (harness sem DOM: rehydrate com o token
  renovado, recusa → mount, `persistState:false`, troca de `connectionId`, localStorage)
  e `integration-sse.test.ts` (LiveServer real via SSE em memória: 0→5, renovação, queda
  → 5 e próxima action 6; restart do servidor com o mesmo segredo; token adulterado no
  localStorage → mount do zero; reload íntegro → 5).

### 1.4 CLI inspector (NOVO) — `packages/cli/src`

Ferramenta standalone (`bunx @fluxstack/live-cli`) que conecta no WS e **introspecta**
LiveComponents/Rooms ao vivo:
- Comandos interativos: `mount`/`unmount`/`action`, ver state, room `join`/`leave`,
  `auth`, enviar JSON cru — `inspector.ts:1-496`.
- Captura mensagens JSON **e binárias** (decoder msgpack próprio, zero-deps,
  `msgpack.ts:1-132`); output colorido (ANSI) com timestamp/direção/tipo.

### 1.5 Spatial-Room (NOVO) — interest management — `packages/spatial-room/src`

Para jogos com centenas+ de entidades, mitiga o broadcast O(n²):
- **`SpatialGrid`** — grid uniforme 2D/3D cell-based; `setPosition` O(1); maps
  simétricos member↔cell; `queryNearMember` em range de cells; cells esparsas — `SpatialGrid.ts:30-211`.
- **`SpatialLiveRoom`** (subclasse de `LiveRoom`) — `emitNearby(componentId, event, data)`
  só para membros visíveis; `emitAtPosition(pos, ...)` mundo-cêntrico; fallback global — `:83-120`.
- **`ChunkRoom`** — especialização 3D voxel/Minecraft (cellSize=16, helpers chunk↔world) — `ChunkRoom.ts:77-107`.

---

## 2. Pontos de falha (confirmados)

### 🟠 FP-1 — `RedisRoomAdapter.publishStateChange()` não era atômico  ✅ CORRIGIDO (2026-06-10)
Era `GET` → `Object.assign` em memória → `SET`, sem atomicidade: entre GET e SET,
outra instância podia modificar o state e o SET o **sobrescrevia silenciosamente**
(perda de dados cross-instance).
> **Fix aplicado:** GET + shallow-merge + SET agora rodam **atomicamente** num **Lua
> script** (`MERGE_STATE_LUA` via `redis.eval`), server-side, com merge campo-a-campo
> via `cjson` e TTL preservado. Valor existente corrompido → começa do zero (mesmo
> comportamento de antes). `RedisRoomAdapter.ts:MERGE_STATE_LUA/publishStateChange`.
> **Teste:** `redis/src/__tests__/RedisRoomAdapter.test.ts` — 50×2 escritas concorrentes
> de duas instâncias; todos os 100 campos sobrevivem. Sanity TDD: falhava (`undefined`)
> com a versão GET+assign+SET. Requer Redis (Docker :16379).
> **Substituído (#65):** o merge era da diferença, um nível só, e passava por `cjson`: apagava o resto do objeto, trocava
> `[]` por `{}` e arredondava inteiros. Agora cada campo é salvo inteiro, em um hash (§1.2), também num script atômico.

### 🟡 FP-2 — Cluster delta sem versão/dedup  ✅ CORRIGIDO (2026-06-10)
Era: `publishDelta()` sem version → redelivery do pub/sub (reconexão) ou reordenação
reaplicava deltas duplicadas/velhas, sobrescrevendo estado novo.
> **Fix:** `publishDelta` estampa um **`seq` monotônico por componente**; `handleDelta`
> descarta `seq <= último visto` por `(origin, componentId)` (dedup + ordenação).
> Mensagens sem `seq` (publishers antigos) passam (back-compat).
> `RedisClusterAdapter.ts:publishDelta/handleDelta`. **Testes:**
> `RedisClusterAdapter.delta-dedup.test.ts` (6, com stub — sem Docker).

### 🟡 FP-3 — `cli` msgpack sem guarda de profundidade  ✅ CORRIGIDO (2026-06-10)
Era: decoder recursivo sem limite → frame com aninhamento profundo estourava a stack.
> **Fix:** `decodeMsgpack(buf, maxDepth=100)` propaga `depth` por toda a recursão e
> lança `RangeError` ao exceder. `cli/src/msgpack.ts`. **Testes:** `cli/src/__tests__/msgpack.test.ts`
> (6 — incl. 5000 níveis → RangeError). O pacote `cli` entrou no `vitest.workspace.ts`
> (antes não tinha testes).

### ⚪ FP-4 — Vue `useLiveComponent` sem auto-reconnect  ✅ NÃO PROCEDE (rev. 2026-06-10)
> **Verificado:** o Vue **já reconecta automaticamente**. `provideLiveConnection` usa
> `LiveConnection` de `@fluxstack/live-client` (`vue/src/index.ts:29,116`) — a **mesma**
> conexão resiliente do React (auto-reconnect infinito + listeners `online`/
> `visibilitychange` + backoff, `client/connection.ts:117,150-161`). O `reconnect()`
> exposto (`:147`) é só o gatilho manual. A afirmação original estava desatualizada
> (era verdade quando o Vue tinha conexão própria). **Nada a corrigir.**

---

## 3. O que precisa mudar

| Prio | Item | Detalhe |
|---|---|---|
| ✅ | ~~**Atomicidade no `RedisRoomAdapter`**~~ | FP-1 — **CORRIGIDO** via Lua script (hoje `SAVE_FIELDS_LUA`). |
| ✅ | ~~**Build scripts faltando**~~ | **CORRIGIDO (2026-06-10):** adicionados `build:redis`, `build:vue`, `build:spatial` ao `package.json` e incluídos no `bun run build` agregado. |
| 🟠 | **Documentar estes pacotes** | `CLAUDE.md`/`llms.txt` mencionam só core/client/react. Adapters (GenericWebSocket), Redis (atomicidade/heartbeat/failover), Vue, CLI e `spatial-room` precisam de seção própria. |
| ✅ | ~~Versionar/deduplicar cluster deltas~~ | FP-2 — CORRIGIDO (seq monotônico). |
| ✅ | ~~`--max-depth` no msgpack do CLI~~ | FP-3 — CORRIGIDO (maxDepth=100). |
| ✅ | ~~Vue: auto-reconnect com backoff + replay~~ | FP-4 (reconexão já existia) + **re-hidratação com o signedState mais recente implementada (2026-09-26)** — ver §1.3. |

---

## 4. Ideias de melhoria

| Impacto | Ideia |
|---|---|
| 🟠 | **Quadtree/Octree no spatial-room** — grid uniforme não lida bem com hotspots (cidades densas). Árvore adaptativa reduz lookups em áreas vazias. |
| 🟠 | **Lua script atômico no Redis** — `publishStateChange` + update remoto num `EVAL` (resolve FP-1 e corta round-trips). |
| 🟡 | **CLI: modo batch/streaming** (`--output file.jsonl`) + filtro por caminho de delta (`--break-on 'state.player.x'`) + diff before/after (`--show-diff`). |
| 🟡 | **`emitAtDistance()` por distância euclidiana** no spatial (útil p/ fog-of-war). |
| ⚪ | **Métricas Prometheus** (`GET /metrics`) nos adapters: conexões/rooms/componentes/latência P95. |

---

## 5. Arquivos-chave

`{elysia,express,fastify}/src/index.ts` · `redis/src/{RedisClusterAdapter,RedisRoomAdapter,index}.ts` ·
`vue/src/index.ts` · `cli/src/{inspector,msgpack,colors,format,index}.ts` ·
`spatial-room/src/{SpatialLiveRoom,SpatialGrid,ChunkRoom,index}.ts`.
