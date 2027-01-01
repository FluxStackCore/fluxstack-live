# 02 — Core: Rooms & Protocolo Binário

**Pacote:** `packages/core`
**Cobre:** `LiveRoom`, `LiveRoomManager`, `RoomCodec`/msgpack, frames binários, `RoomEventBus`, `WsSendBatcher`.

`LiveRoom` é um sistema tipado de salas multiplayer com broadcast de eventos e
estado. Opera em dois modos: **LiveRoom-backed** (hooks tipados de ciclo de vida)
e **untyped legacy**. O protocolo usa **msgpack binário por padrão** (frames
`0x02`/`0x03`) com fallback JSON. `WsSendBatcher` deduplica `STATE_DELTA` por microtask.

---

## 1. Conhecimento

### 1.1 `LiveRoom<TState, TMeta, TEvents>` — `LiveRoom.ts:98-209`

```ts
abstract class LiveRoom<TState, TMeta, TEvents> {
  static roomName: string
  static defaultState; static defaultMeta
  static $options?: { deepDiff, deepDiffDepth, maxMembers, codec }

  state: TState   // público — sincronizado com clients
  meta: TMeta     // PRIVADO — server-only, nunca enviado

  setState(updates)
  emit<K>(event: K, data: TEvents[K])
  emitWithState(event, data, updates)   // emite evento + atualiza state juntos
  get memberCount(): number
}
```

**Registro:** `LiveServer({ rooms })` é o jeito completo. `$room(Classe, id)` com uma classe fora da lista a registra na
hora (`LiveRoomManager.useRoomClass`), avisa no console, fecha as salas comuns que já existiam com ids dela (estado
descartado, `ROOM_LEFT` para quem estava) e recusa `ROOM_JOIN` dali em diante. Antes desse primeiro uso o servidor não
conhece a classe: `nome:id` é uma sala comum. **No cluster**, cada servidor aprende sozinho: um que ainda não usou a
classe deixa entrar numa sala comum que recebe os eventos dos outros. Dois `roomName` iguais em classes diferentes lançam erro;
a mesma classe recarregada é aceita (editada, só fora de produção).

### 1.2 Contextos de lifecycle — `LiveRoom.ts:20-61`

`RoomJoinContext { componentId, session?, userId?, payload?, membership }`:
- **`session`** — sessão de auth completa, **frozen** (genérica: user/bot/device/service).
- **`membership`** — *bag* mutável server-only, **escopada a `(componentId, room)`**.
  Inicialize em `onJoin`; o **mesmo objeto** volta em `onLeave` → permite limpar
  entradas de `state` keyed por id de domínio em disconnect abrupto.
- `RoomLeaveContext` adiciona **`reason: 'leave' | 'disconnect' | 'cleanup'`**.

`ctx.userId` é alias deprecado de `ctx.session?.id`.

### 1.3 Hooks de lifecycle — **todos isolados (try/catch + await)** — `LiveRoomManager.ts`

| Hook | Quando | Notas |
|---|---|---|
| `onCreate()` | 1ª entrada na sala, **ANTES** de `onJoin` | seed de state; isolado `:217-225` |
| `onJoin(ctx)` | cada entrada | retornar `false` rejeita; `ctx.membership` mutável; `:242-256` |
| `onLeave(ctx)` | saída/cleanup | esperado async; isolado `:323-332`, `:413-448` |
| `onEvent(event, data, ctx)` | evento na sala | **observer, não interceptor**; fire-and-forget; isolado `:489-501` |
| `onDestroy()` | último membro sai | retornar `false` **mantém viva** (async respeitado via `await`); `:386-392` |

> **Importante:** a ordem `onCreate` → `onJoin` e o `await`/`try-catch` em todos
> esses hooks foram **correções de abril já aplicadas e testadas**. As notas antigas
> que dizem o contrário estão desatualizadas (ver `99`).

### 1.4 Frames binários — `RoomCodec.ts:6-12, 467-584`

```
0x02 = BINARY_ROOM_EVENT     0x03 = BINARY_ROOM_STATE     0x01 = component STATE_DELTA
```
Formato: `[frameType:u8][compIdLen:u8][compId:utf8][roomIdLen:u8][roomId:utf8][eventLen:u16BE][event:utf8][payload:msgpack]`

`buildRoomFrameTail` serializa `roomId+event+payload` **uma vez**; `prependMemberHeader`
adiciona `frameType+compId` por membro. → broadcast O(n) com O(1) por membro.

**`assertU8Length()` (`:445-452`)** valida `length <= 255` em **todos** os campos com
length u8 — `buildRoomFrame` (`:478`), `buildRoomFrameTail` (`:511`),
`prependMemberHeader` (`:538`). Antes truncava silenciosamente (bug #10). **Corrigido.**

### 1.5 Codec msgpack — `RoomCodec.ts:37-406`

`msgpackCodec` (zero-deps, ~30% menor, 2-3× mais rápido) e `jsonCodec`. Escolha via
`LiveRoomOptions.codec = 'msgpack' | 'json' | RoomCodec`. Suporta null/bool/int/float64/
string/bin/array/map. **Detecta referência circular** (seen Set, throw). `Date`/`Map`/
`Set`/`RegExp`/`BigInt`/`Symbol`/`Function` → **throw `TypeError`** (não degradam mais
em silêncio). Decode valida `offset+need <= buf.length` → **throw em truncamento** (fix #7/#15).

### 1.6 `RoomEventBus` — `RoomEventBus.ts:166-294`

`Map<'roomType:roomId:event', Set<subscription>>`. `on()` retorna unsubscribe.
`emit()` isola cada handler em try/catch e retorna count. `unsubscribeAll(componentId)`
em O(subs da component) via reverse index. `clearRoom()` por prefixo.

### 1.6.1 Mensagens novas na 0.13.0

- `COMPONENT_MOUNT` e `COMPONENT_REHYDRATE` aceitam `payload.listOps: true`: o cliente entende listas
  enviadas como operações (`$list` dentro do `STATE_DELTA`). Servidor antigo ignora.
- `COMPONENT_SYNC { componentId }` (cliente → servidor): pede o estado inteiro de um componente da
  própria conexão. A resposta é um `STATE_UPDATE` assinado, sem `requestId`.
- `SIGNATURE_PATCHES { componentId, payload: { accept, resend? } }` (cliente → servidor): resposta a um
  `STATE_SIGNATURE { signedState, patches: true }`, que só sai com `stateSignature.renewAsPatch`. Sem resposta direta;
  com `resend`, o servidor manda na hora a assinatura inteira só para quem pediu. Spec 03 §1.2.2.

### 1.6.1.1 Escrita do navegador numa sala (#66)

Só em sala sem classe; numa `LiveRoom`, `ROOM_STATE_SET` é recusado com `ROOM_DENIED`.

- O servidor manda a mudança a todos os membros **menos** quem escreveu. Se o `ROOM_STATE_SET` tem `requestId`, quem
  escreveu recebe um `ROOM_STATE` com o mesmo `requestId` e o que mudou de fato (`{}` se nada), no lugar da fila da conexão
  em que a escrita foi atendida: o que chega antes dele é mais velho que a escrita, o que chega depois é mais novo.
  Uma recusa é um `ERROR` com o `requestId`, também por limite de mensagens, tamanho ou profundidade.
- `CONNECTION_ESTABLISHED` traz `confirmsRoomWrites: true`. Sem ele (até a 0.13.0), o cliente envia sem `requestId` e dá a
  escrita por aceita: duas escritas ao mesmo tempo no mesmo campo ainda podem deixar quem escreveu com o valor do outro.
  Cliente antigo não manda `requestId` e não recebe a resposta.
- No cliente (`rooms.ts`), cada sala guarda `base` (o que o servidor tem) e as escritas sem resposta; `state` é `base` com
  elas por cima. A confirmação muda `base`; a recusa só tira a escrita, e o valor volta. `$state:change` diz o que mudou na
  tela. A resposta é tratada dentro do tratamento da mensagem, nunca por uma promessa: ela perderia o lugar entre as outras.
- Cada campo escrito é trocado inteiro: `setState({ cfg: { a: 5 } })` tira as outras chaves de `cfg`, no servidor e na tela.
- Sem resposta em 30 s, a escrita é desfeita com `TIMEOUT`. Numa queda, as escritas sem resposta são esquecidas, e o
  estado que vem ao entrar de novo na sala vale.

### 1.6.2 Presença — `RoomPresence.ts` (0.13.0)

Uma `LiveRoom` com `static presence = true` (ou `{ graceMs }`) guarda quem está nela. Fora de `room.state`: não entra no
limite de tamanho, no Redis nem no que um `onDestroy` salve.

- **Pessoa:** `u:<session.id>` ou, sem login, `a:<visitorId>`. O `visitorId` é sorteado por conexão e vai assinado dentro
  do `resumeToken`; depois de um `CONNECTION_REPLACE` a conexão nova o herda e recebe um token novo (`RESUME_TOKEN`).
  Um F5 não leva o token: é outro visitante, e o antigo some no fim do prazo.
- **Assento:** um por componente. `tabs` conta conexões distintas. Cada assento guarda o que o seu componente escreveu, com
  a hora por campo; vale o mais recente. A aba que fecha leva o que escreveu (um `typing: true` não fica preso).
- **Queda** (`reason: 'disconnect'`): o assento espera `graceMs` (5 s). Se a pessoa volta, o novo toma o lugar, e o que o
  antigo escreveu vale até o primeiro `set()`. `leave()` e unmount saem na hora.
- **Troca de login:** o assento muda de pessoa, sem o que estava escrito, e o navegador recebe outro `ROOM_JOINED`. Depois
  roda `onAuthChange()`. Singleton não conta como pessoa.
- **No fio:** `ROOM_JOINED` traz `$presence` (mapa de pessoas) e `$me` dentro de `state`; as mudanças vão em `ROOM_STATE`
  como `{ $presence: { chave: mudança | null } }`, juntas a cada 50 ms. O cliente os separa do estado.
- **Ordem no cliente:** o `ROOM_JOINED` é JSON e as mudanças são binárias. O que chega antes do `registerComponent` fica
  numa fila só, na ordem do servidor; o hook do React recusa quadros até registrar o componente.
- **Entre servidores** (`roomPubSub`): canal `$presence:<sala>`, que nenhum navegador consegue nomear. Cada servidor fala
  das suas pessoas, em mensagens numeradas; quem perde uma pede tudo de novo. Batimento de 5 s; um servidor mudo por 15 s
  sai com as pessoas dele, e um que desliga avisa.
- **Custo**, 500 pessoas, medido no servidor: entrar custa 26 KB para quem entra e 83 bytes por membro; digitar, 64 bytes
  por membro (31 KB na sala toda); 50 digitando juntos, um quadro de 0,8 KB por membro. Como lista no estado da sala, cada
  uma dessas mudanças mandaria a lista inteira a cada membro: 19 KB em msgpack, 9 MB na sala.

### 1.6.3 Eventos entre servidores — `RoomEventRelay.ts` (#59, primeiro passo)

`relayRoomEvents: true` com `roomPubSub`; desligado por padrão. Um `emit()` chega aos navegadores e aos `.on()` dos membros
nos outros servidores com a opção ligada, uma vez, na ordem de quem emitiu.

- **Canal próprio:** `$events:class:<sala>` ou `$events:plain:<sala>`, só com `publish`/`subscribe` do adapter. O canal da
  sala continua igual; nele, um evento chamado `$state:update` se confunde com uma mudança de estado. Nome iniciado por `$`
  não sai nem é aceito.
- **`class`/`plain`:** um servidor sem a classe registrada abre o mesmo id como sala comum, onde qualquer um entra e emite.
  Elas não se ouvem.
- **`onEvent`** roda só onde o evento foi emitido. Os `.on()` rodam em todos: cada um é de um componente.
- **Entrada:** espera a assinatura, no máximo 2 s. Recusada, é tentada a cada 5 s enquanto a sala está aberta.
- **Não faz:** estado e contagem (§1.6.4); ordem entre servidores; entrega do que foi emitido enquanto o Redis reconecta;
  `emitToRoomMembers` (salas espaciais).

### 1.6.4 Estado entre servidores — `SharedRoom.ts`, `RoomPatch.ts` (#59)

`shareRoomState: true` com `roomPubSub`; desligado por padrão. `state`, `meta`, `memberCount`, `maxMembers`, `$sub:join` e
`$sub:leave` passam a ser da sala, e não do servidor.

- **Sem dono.** O Redis guarda um log numerado por sala. Cada servidor tem `base` (o log aplicado, em ordem) e `head` (`base`
  com as escritas daqui ainda sem número por cima); a aplicação lê uma cópia de `head`. É o modelo das escritas do navegador
  (#66), um nível acima. `setState()` continua síncrono e não há troca de dono quando um servidor cai. A alternativa, um dono
  por sala, tornaria assíncronos os métodos da sala nos outros servidores.
- **O que viaja é a operação**, e não o resultado (`RoomPatch`): gravar, tirar, mesclar objeto, lista por `id` (tirar, mudar
  por campo, inserir no começo, no fim ou depois de um item, ordem) e acrescentar a uma lista sem `id`. Refeita sobre o que
  outro escreveu, mantém os dois. Campo simples e outras mudanças em lista sem `id`: vale o último. Mudança no que já foi
  removido é ignorada.
  - Lista sem `id` que "andou uma casa" só conta como `slice(-n)` se os itens são todos diferentes: em um tabuleiro
    `[null, null, 'X']` a mesma forma é a última casa mudando.
- **Determinismo.** Todos aplicam o mesmo log com o mesmo código; por isso a mudança é normalizada como JSON antes de valer
  aqui. `null` dentro de objeto é remoção, também na primeira gravação.
- **Um pedido por vez** (`syncSharedRoom`), com tudo o que foi escrito até ali. Cada mudança tem um número por servidor: a
  repetida depois de uma resposta perdida é pulada. Acima de 256 na espera, as vizinhas se juntam.
- **Buraco:** mensagem fora da sequência, batimento (um terço de `serverTimeoutMs`) ou volta da conexão pedem o que falta.
  O Redis perdeu a sala (`lost`): o primeiro a notar a recomeça a partir do que tem, e os outros entram nela com as escritas
  que esperavam. O id da sala é feito pelo Redis a cada começo: o mesmo `open` repetido depois de uma perda é outra sala.
- **Entrada em sala com classe:** um pedido antes do `onJoin` traz `meta` e estado, e reserva o lugar de `maxMembers`. Sem
  resposta em 2 s, entra com as regras daqui e fica em `unchecked`: antes de qualquer coisa dos outros aparecer, sai e entra
  de novo, e os eventos do relay esperam por isso.
- **`meta`** é mudado por atribuição: o que mudou é procurado em cada pedido, depois de hooks, de métodos da sala e de
  `$room(...).meta`. O que não é JSON fica no servidor, com aviso.
- **`onCreate`** roda em cada servidor depois de carregar a sala; só o primeiro grava, e os outros o esperam (`ready`). O
  que ele gravou sem o Redis é descartado se a sala já existia. **`onDestroy`**: só o último grava.
- **`serverOnlyState`** pedido em um servidor vale em todos. Escrita de navegador que entra no log depois disso é ignorada
  por todos (`client` na mudança).
- **Nunca para o navegador:** `meta` e as mensagens do log. O canal e a chave têm `class` ou `plain` e não se confundem com
  nomes que um navegador escolhe; join e leave são campos da mudança, e não nomes de evento.
- **Não garante:** soma de dois `n + 1` ao mesmo tempo; item de lista gravado pelo navegador, que manda a lista inteira sem
  ter visto o do outro (como em um servidor só); regra de `onJoin` que lê campo próprio da classe; `onLeave` de quem
  estava em um servidor morto; o que só um servidor tinha quando o Redis perdeu os dados.

### 1.7 `WsSendBatcher` — `WsSendBatcher.ts`

Acumula por-WS em `queueMicrotask`. `flushAll` envia JSON array `[msg1,...]` por WS.
**Dedup de `STATE_DELTA`** (`deduplicateDeltas`, `:285-335`): fast-path se nenhum
componentId repete; slow-path faz merge recursivo (deep-merge plain, last-write-wins).
`sendBinaryImmediate` faz `flushOne` inline **antes** do binary para preservar ordem
(fix #8/#14). Telemetria em `getBatcherStats()`: `droppedBackpressure`, `droppedClosed`,
`droppedSerializationError` + warning one-shot por conexão.
O `STATE_DELTA` de um singleton entra nas filas como um `SharedDelta`, um objeto só para todas as conexões (spec 01 §1.7).

---

## 2. Pontos de falha (confirmados)

### 🟠 FP-1 — Backpressure FIFO-drop causava state drift silencioso  ✅ CORRIGIDO (2026-06-10)
> **Fix completo:** `recordBackpressureDrop` dispara um **resync handler**
> (`setResyncHandler`, exportado do core), e o **`LiveServer` registra um handler
> default** que, ao detectar drop numa conexão, chama `registry.resyncConnection(ws)` —
> reenvia um **`STATE_UPDATE` assinado completo** de cada componente montado naquela ws
> (coalescido por microtask). O cliente que perdeu deltas é recuperado automaticamente.
> O drop deixou de ser silencioso **e** de deixar o cliente permanentemente dessincronizado.
> `WsSendBatcher.ts:setResyncHandler`, `LiveServer.ts` (construtor), `ComponentRegistry.ts:resyncConnection`.
> **Testes:** `WsSendBatcher.test.ts` (3: resync no drop, não-resync sem drop, handler
> que lança não quebra o envio) + `integration/LiveServer.components.test.ts` (snapshot
> reenviado após drop). Sanity TDD: falha sem o handler.

Quando `queue.length >= MAX_QUEUE_SIZE` (1000), faz `queue.shift()` descartando a
mensagem **mais antiga**. Foi **observabilizado** (`recordBackpressureDrop`,
`:92-100`) mas **não resolvido**: o cliente perde delta e fica com estado divergente;
a telemetria só torna visível. **Evidência:** `WsSendBatcher.ts:121-123, 148-150`.
**Fix:** ao dropar, marcar a conexão como *needs full resync* e reenviar snapshot
assinado, em vez de só contar o drop.

### 🟠 FP-2 — Broadcast O(n²) em sala compartilhada
(Mesmo trade-off descrito em `01` FP-2 — o gargalo dominante.) Mitigações reais:
`spatial-room` (filtra por interesse) ou broadcast direto via `RoomEventBus` sem
acionar handler por componente. **Evidência:** `LiveRoomManager.ts:703-744`,
`PERFORMANCE-ISSUES.md:110-128`.

### 🟡 FP-3 — `onEvent` async: rejeição é fire-and-forget
`onEvent` pode ser `async`, mas a rejeição é **logada e não propagada**. Dev pode
esperar que a exceção interrompa o broadcast — não interrompe (e nem deve: é observer).
Falta deixar isso explícito na doc. **Evidência:** `LiveRoom.ts:195-197`.

### 🟡 FP-4 — Memória do broadcast JSON com payload grande × muitos membros
Payload de 100KB × 1000 membros → cada `JSON.stringify` carrega string grande.
**Evidência:** `LiveRoomManager.ts:729`. **Fix:** compressão única + envio por membro,
ou builder streaming acima de um threshold de membros.

---

## 3. O que precisa mudar

| Prio | Item | Detalhe |
|---|---|---|
| ✅ | ~~Resync no backpressure-drop~~ | FP-1 — CORRIGIDO: `setResyncHandler` + `LiveServer` reenvia snapshot (`resyncConnection`). |
| 🟡 | Validar resultado de codec custom | Se um `RoomCodec` custom é passado, validar que `encode()` retorna `Uint8Array`. `RoomCodec.ts:37-189` |
| 🟡 | Versionar frames binários | Prepend de byte de versão → clients antigos detectam incompatibilidade quando o formato mudar (ex.: length u8→u16). Hoje não há versão. |
| ⚪ | Documentar `onEvent` fire-and-forget | FP-3 — deixar claro no JSDoc e no LLMD. |

---

## 4. Ideias de melhoria

| Impacto | Ideia |
|---|---|
| 🟠 | **Dedup de delta por-room** — manter `Map<roomId,{lastDelta,lastState}>` e reusar o último diff quando o mesmo room sofre múltiplos `setState` síncronos antes do flush (hoje cada `setState` re-difa). |
| 🟠 | **Binary codec para state de room** (não só evento) — aplicar `BinaryStateCodec` tipado ao state da sala (`{hp:u8, x:f32}`) → wire ~30% menor + decode mais rápido. |
| 🟡 | **Interest-based broadcast no core** — generalizar `emitToRoomMembers` com subscriptions tipo `interest{predicate(member,event)}`. Protótipo: `spatial-room`. |
| 🟡 | **Pub/sub tipado cross-instance** — se a sala tem `TEvents`, type-check no adapter de cluster e rejeitar eventos desconhecidos. |
| ⚪ | **Cleanup notifications em lote** — `cleanupComponent` chama `onLeave` N vezes e gera N broadcasts; agrupar num `{action:'cleanup', members:[...]}`. |

---

## 5. Arquivos-chave

`rooms/LiveRoom.ts` · `rooms/LiveRoomManager.ts` · `rooms/RoomCodec.ts` ·
`rooms/RoomEventBus.ts` · `rooms/RoomRegistry.ts` · `rooms/RoomStateManager.ts` ·
`protocol/BinaryStateCodec.ts` · `protocol/{binary,constants,messages}.ts` ·
`transport/WsSendBatcher.ts`.
