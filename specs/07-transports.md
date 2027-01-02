# 07 — Transportes (WebSocket, SSE, HTTP, custom)

**Desde:** 0.11.0 (2026-09-26)
**Arquivos:** `packages/core/src/transport/{types,sse,node-bridge}.ts`,
`packages/client/src/transports.ts`, `packages/client/src/connection.ts`,
adapters `elysia`, `express`, `fastify`.

## Ideia

O core não sabe o que é um WebSocket. Ele conversa com um `GenericWebSocket`
(`send`, `close`, `data`, `readyState`). Qualquer meio físico que consiga
entregar frames nos dois sentidos vira um transporte. Auth, rate limit, posse
de componente, salas, uploads e cluster valem igual para todos.

```
                    ┌──────────── LiveServer (core) ────────────┐
 WebSocket ─ adapter ─► GenericWebSocket ─┐                      │
                                          ├─► handleMessage ...  │
 SSE+POST ── SseConnectionHub ─► GenericWebSocket (virtual) ─┘   │
                    └────────────────────────────────────────────┘
```

No cliente é o mesmo desenho ao contrário: o `LiveConnection` fala com um
`ClientTransport`. Reconexão com backoff, heartbeat, request/response,
roteamento por componente e auth ficam no `LiveConnection`.

## Modos

| Modo | Servidor→cliente | Cliente→servidor | Quando usar |
|---|---|---|---|
| `websocket` | frame WS | frame WS | latência mínima: jogos, cursor ao vivo, muitas actions/s |
| `sse` | `text/event-stream` (GET) | POST, com os frames que esperavam juntos | a maioria dos apps; passa em proxies, CDNs, HTTP/2. Em HTTP/1.1 o navegador abre só 6 conexões por site, e cada aba usa uma: desde a 0.13.0 só 4 abas ficam com o stream e as outras usam WebSocket (ver "Muitas abas em HTTP/1.1") |
| `http` | long-poll (GET que o servidor segura) | POST, com os frames que esperavam juntos | último recurso: redes que bloqueiam WS **e** bufferizam stream, serverless |
| lista, ex. `['sse', 'http']` | começa no 1º; após 2 falhas **sem nunca abrir**, desce para o próximo | | padrão do app FluxStack |
| `auto` | = `['websocket', 'sse', 'http']` | | apps públicos |
| fábrica custom | o que você implementar | | testes, WebTransport, etc. |

O padrão do `LiveConnection` puro continua `websocket`. O **app FluxStack** usa
`['sse', 'http']` por padrão (`VITE_LIVE_TRANSPORT=sse`); `websocket` vira
`['websocket', 'sse', 'http']`.

**Por que WebSocket é mais rápido:** no SSE o servidor empurra em stream contínuo,
mas cada action do cliente é um POST. No HTTP puro, além disso, cada entrega do
servidor fecha um poll e o cliente abre outro. Mesma semântica, latência crescente.

A mesma ideia de "descer até passar" é a do Socket.IO/Engine.IO, que faz o
caminho inverso: começa em long-polling e tenta subir para WebSocket.

## Servidor

```ts
const live = new LiveServer({
  transport: new ElysiaTransport(app),
  sse: true,                      // ou { path, heartbeatMs, maxBufferedBytes, maxMessageSize }
  http: true,                     // ou { path, pollTimeoutMs, sessionTimeoutMs, maxBufferedBytes, maxMessageSize }
})
```

Rotas registradas (padrão):

| Método | Caminho | Função |
|---|---|---|
| GET | `/api/live/sse` | abre o stream |
| POST | `/api/live/sse/send` | envia 1 frame (JSON `application/json` ou binário `application/octet-stream`) |
| GET | `/api/live/http` | abre sessão HTTP → `{ token }` |
| GET | `/api/live/http/poll` | long-poll → `{ frames: [{t}|{b}], closed? }` (espera até `pollTimeoutMs`, padrão 25s) |
| POST | `/api/live/http/send` | envia 1 frame (igual ao SSE) |
| POST | `/api/live/http/close` | cliente encerra a sessão (abortar o poll não chega ao servidor) |

**HTTP long-polling:** um poll por vez por sessão (o novo substitui o anterior);
frames acumulam numa fila com teto de bytes (acima → fecha com 1008); sessão sem
poll nem envio por `sessionTimeoutMs` (padrão 45s) é encerrada. Hub em
`core/transport/http-polling.ts`; base comum com o SSE em `core/transport/http-common.ts`.

Requisito do adapter: implementar `LiveTransport.registerRawRoutes(routes)`, que
recebe rotas `Request → Response` (Fetch API).

- **Elysia:** nativo. POST usa `parse: 'none'` para o corpo chegar cru.
- **Express:** via `handleNodeWithFetch` (`core/transport/node-bridge.ts`),
  que converte `IncomingMessage` → `Request` e faz streaming do `Response`.
- **Fastify:** `nodeToFetchRequest` da mesma ponte, num escopo encapsulado com parser que não consome o
  corpo. Quem responde é `reply.send()`, então valem os headers dos hooks (CORS, cookies), também os de
  `onSend`; os do transporte (`Content-Type`, `Cache-Control`, `X-Accel-Buffering`) ganham deles.
  **Fechamento:** o `onClose` do Fastify só roda depois que o servidor HTTP fechou, e ele espera os
  streams. Por isso `fastifyLive()`/`live` chamam `liveServer.closeHttpSessions()` num `preClose`
  (`event: close` 1001; quem reconecta recebe 503) e deixam o `shutdown()` no `onClose`. Montado à mão,
  registre os dois. O adapter fecha as conexões dessas rotas ao fim da resposta e corta em 2 s o cliente
  que parou de ler.
- **Outros (Hono, Deno, Workers):** `liveServer.sseHub.routes()` devolve os handlers
  Fetch; monte-os no roteador.

### Protocolo do stream

```
event: session   data: {"token":"<64 hex>"}      ← sempre o primeiro
event: message   data: <frame JSON>              ← mesmo JSON do WebSocket
event: binary    data: <frame binário em base64> ← deltas binários, salas msgpack
event: close     data: {"code":1000,"reason":"..."}
: ping                                           ← heartbeat (comentário)
```

Frames enviados durante o `onOpen` (ex.: `CONNECTION_ESTABLISHED`) ficam
pendentes até o evento `session`, então o cliente nunca recebe mensagem antes
de ter o token.

### Segurança

- O **token de sessão** (32 bytes aleatórios) autentica cada POST pelo header
  `X-Live-Session`. Ele só existe no corpo do stream; outra origem não consegue lê-lo.
- POST com `Origin` diferente do stream → **403**. Token desconhecido → **404**
  (o cliente fecha e reconecta).
- `allowedOrigins` do `LiveServer` vale no GET: origem rejeitada → **403** sem stream,
  e o cliente trata como 4003 (não reconecta). Servidor em `maxConnections` → **503**, e ele tenta de novo.
- Corpo acima de `maxMessageSize` → **413** (checa `Content-Length` e o tamanho real).
- **Backpressure:** o stream usa `ByteLengthQueuingStrategy(maxBufferedBytes)`.
  Cliente que não consome passa do limite → conexão fechada com 1008; ele
  reconecta e re-hidrata.
  No Node isso depende de respeitar `res.write() === false` (esperar o `drain`): no Express a ponte
  faz isso; no Fastify, o `pipe` com que ele envia o stream.
- O corpo do POST é lido sob demanda e com teto: nada é lido antes de validar sessão
  e origem, e um corpo chunked sem `Content-Length` recebe 413 assim que estoura.
- Todo o resto (auth via mensagem `AUTH`, rate limit por conexão, posse de
  componente) é o pipeline normal do `LiveServer`.

## Cliente

```ts
new LiveConnection({ url: 'wss://app/api/live/ws', transport: 'sse' })
// React
<LiveComponentsProvider transport="auto">
// Vue
provideLiveConnection({ transport: 'sse' })
```

- `sseUrl` / `httpUrl` são derivadas de `url` (`ws(s)://h/api/live/ws` → `http(s)://h/api/live/sse` e
  `.../api/live/http`) ou passadas explicitamente.
- O SSE tem `openTimeoutMs` (padrão 10s): proxy que bufferiza o stream "abre" sem
  entregar o evento `session`; isso conta como falha e a cadeia desce para HTTP.
- O `SseClientTransport` usa `fetch` com stream (não `EventSource`): controla a
  reconexão, lê o status HTTP e roda em Bun/Node.
- POSTs saem **em ordem**, um por vez (fila interna). O servidor responde 204 ao **aceitar** a mensagem; a
  ordem de execução é dele (`server/MessageLanes.ts`, ligado por `GenericWebSocket.ordered`):
  - uma fila por componente (actions, campos, salas, desmonte): uma por vez, na ordem de chegada;
  - mount e re-hidratação não esperam nada; cada upload tem a sua fila;
  - `AUTH` e `CONNECTION_REPLACE` esperam o que veio antes (até 2 s) e seguram o que vem depois. O que ainda
    estiver na fila quando o usuário muda é recusado com `AUTH_DENIED`, nunca roda como o novo;
  - o desmonte espera as actions já pedidas (até 30 s);
  - teto de 100 mensagens paradas por componente, 1000 e 16 MB por conexão: acima, `ERROR RATE_LIMITED`;
  - a queda da conexão descarta o que esperava.
  No WebSocket actions `async` do mesmo componente rodam juntas. Só têm ordem as mensagens de um componente para uma
  mesma sala, o que chega durante um `CONNECTION_REPLACE` e os logins: vale o último pedido, mesmo que termine antes.
- **POST que falha:** rede, 401/404/408/410 e 5xx fecham o transporte (1006): os pedidos em voo rejeitam com
  `CONNECTION_LOST` e a reconexão retoma. Outros 4xx são definitivos e rejeitam só o pedido que o POST levava
  (`onSendFailed`, opcional em transportes custom): 429 → `RATE_LIMITED`, 413 e demais → `INVALID_MESSAGE`.
- **Espera entre tentativas:** 1 s, 2 s, 4 s… até 16 s, vezes um sorteio de 0,5 a 1,5. Volta ao início quando o servidor
  responde (PONG ou resposta de um pedido) ou após um intervalo de heartbeat aberta; abrir não basta, senão envios
  que sempre falham causariam um laço.
- `LiveConnectionState.transport` e o `transport` do contexto React mostram o modo ativo.

### Transporte custom

```ts
const transport: ClientTransportFactory = (endpoints) => ({
  kind: 'meu',
  isOpen: false, isConnecting: false,
  open(handlers) { /* chame handlers.onOpen / onMessage / onClose / onError */ },
  send(data) { /* string = JSON, ArrayBuffer = binário */ },
  close() { /* dispare onClose uma vez */ },
})
new LiveConnection({ transport })
```

## Testes

- `__tests__/integration/sse-transport.test.ts` — LiveServer real ⇄ LiveConnection
  real por um `fetch` em memória: mount, action, delta, 404, 403, shutdown, parser.
- `packages/elysia/src/__tests__/ElysiaSse.bun.test.ts` e `ElysiaHttp.bun.test.ts` —
  Elysia em porta real, texto multi-linha/unicode, desconexão, token forjado. `bun test`.
- `__tests__/integration/http-transport.test.ts` — HTTP long-polling em memória, poll
  vazio, expiração de sessão, `/close`, e as cadeias `auto` e `['sse','http']` com
  WebSocket e SSE bloqueados.
- `__tests__/integration/transport-resilience.test.ts` — binário chega como ArrayBuffer
  idêntico, `openTimeoutMs` + queda para HTTP, reconexão após restart do servidor (SSE e
  HTTP), cliente SSE + cliente HTTP no mesmo servidor (singleton e LiveRoom).
- `packages/core/src/__tests__/transport/http-transport-edges.test.ts` — 413, 403 por
  origem, backpressure 1008, poll substituído, heartbeat, frames binários (hubs direto).
- `packages/core/src/__tests__/transport/node-bridge.test.ts` — ponte Node ⇄ Fetch.
- `packages/{express,fastify}/src/__tests__/*SseHttp.test.ts` — porta real + `fetch`
  global: ciclo completo SSE/HTTP, `express.json()` antes das rotas, POST binário cru,
  413, token forjado, desconexão, backpressure com cliente TCP que para de ler.

## Muitas abas em HTTP/1.1 (0.13.0)

Em HTTP/1.1 o navegador abre no máximo 6 conexões por site, somando todas as abas, e cada aba em SSE
ou long-polling prende uma: com 6 abas abertas a 7ª nunca carregava. WebSocket não entra nessa conta.

O `LiveConnection` resolve sozinho. Antes de abrir SSE ou long-polling, a menos que a página tenha
vindo por HTTP/2 ou 3, a aba tenta pegar uma de 4 vagas pela Web Locks API
(`fluxstack-live-stream-1..4`, `ifAvailable`). O protocolo vem de
`performance.getEntriesByType('navigation')[0].nextHopProtocol`; página servida do cache do navegador
(304, botão voltar) não o informa, e aí vale o de um arquivo do mesmo endereço que veio da rede. Sem
saber, conta como HTTP/1.1: errar para esse lado só troca SSE por WebSocket numa aba. O navegador solta a vaga quando a
aba fecha; as abas não conversam entre si.

- Com vaga: nada muda. A queda da conexão não solta a vaga; `disconnect()` e `destroy()` soltam.
- Sem vaga: a aba começa pelo WebSocket e, se ele não abrir (proxy que não repassa o upgrade), desce
  para a lista configurada depois de 2 tentativas, como antes. Fica no WebSocket até ser recarregada.
- Não se aplica em HTTP/2 ou 3, com `transport: 'websocket'`, com fábrica própria de transporte,
  quando o servidor Live está em outro endereço, e onde não há Web Locks (site em `http://` que não é
  `localhost`): nesses casos o comportamento é o de antes.
- Para desligar: `http1TabLimit: false` no `LiveConnection`, no `<LiveComponentsProvider>` ou no
  `provideLiveConnection`.

Em produção o caminho continua sendo **HTTP/2 no proxy**: aí não há limite de 6 e todas as abas ficam
em SSE. Testes: `client/src/__tests__/connection.http1-tab-limit.test.ts` e, no app, o e2e de 8 abas em
`tests/e2e/transport/sse.spec.ts`.

## Limitações conhecidas

- Cada frame cliente→servidor é um POST: latência de envio maior que WS.
  O fluxo servidor→cliente (a maior parte do tráfego) é contínuo.
- Frames binários vão em base64 no stream (+33% de tamanho).
- Em cluster, a conexão SSE é fixa numa instância (como WS): o balanceador
  precisa de sticky session **ou** de rotear o POST pelo token. O hub não
  compartilha sessões entre instâncias.

## Conexão que cai sem avisar (0.11)

- `CONNECTION_ESTABLISHED` traz `resumeToken`, um segredo da conexão. Ao voltar de uma queda, a primeira mensagem do cliente é
  `{ type: 'CONNECTION_REPLACE', token }`: o servidor encerra a conexão antiga (código 4000) e ela sai das salas na hora.
- `CONNECTION_ESTABLISHED` também traz `confirmsRoomWrites: true`: o servidor responde a cada escrita numa sala (ver `02` §1.6.1.1).
- `PING` traz `every` (intervalo em ms). Sem nenhuma mensagem por 4 intervalos, no mínimo 2 minutos, o servidor encerra a conexão.
  Cliente que não manda `every` (0.10) não é cobrado.
- No cliente, um WebSocket preso em "fechando" é trocado no batimento seguinte.
