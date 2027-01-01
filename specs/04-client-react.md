# 04 — Client & React

**Pacotes:** `packages/client` (`@fluxstack/live-client`) + `packages/react` (`@fluxstack/live-react`), ambos 0.14.0.
**Cobre:** `LiveConnection`, reconexão resiliente, `Live.use()`, `Live.Boundary`/`Live.Status`, connection pool, upload adaptativo.

Separação limpa: `client` é transport-agnostic (connection/rooms/codec); `react`
adiciona os bindings (context + Zustand) e helpers de UI.

> **Desmentido importante (docs antigas):** **NÃO existe DOM patching** no client.
> A arquitetura é *state sync* puro: o server manda deltas, o client faz `applyDelta`
> no store Zustand / handle, e React/vanilla re-renderiza. É **inspirado** em
> LiveView, não uma reimplementação de DOM diffing. **Evidência:** todo `client/src`.

---

## 1. Conhecimento

### 1.1 `LiveConnection` — reconexão resiliente — `connection.ts:108-369`

- **Auto-reconnect infinito por padrão** (`maxReconnectAttempts = Infinity`,
  `:117`). Backoff exponencial (min 1s, **max 16s**, com sorteio de 0,5 a 1,5). Listeners de `online` e
  `visibilitychange` resetam `reconnectAttempts=0` e disparam reconexão imediata.
  `disconnect()` manual seta `intentionalClose=true` (bloqueia auto-reconnect).
  `connect()` pedido pelo app recomeça a contagem e substitui a tentativa agendada (também depois
  de esgotar `maxReconnectAttempts`); as tentativas automáticas continuam contando (#68).
- Heartbeat a cada 30s (3 falhas → reconecta).
- Roteamento de **frames binários**: `0x01` state delta, `0x02`/`0x03` room event/state.
- **`$auth` deep-frozen no client** (`deepFreezeSession`, depth ≤ 8) para espelhar o
  server e impedir mutações acidentais. `:19-26, 394-420`.

> ⚠️ **Não passe `maxReconnectAttempts` nos Providers** — o default `Infinity` é
> intencional (apps realtime não devem "morrer" após N falhas). Ver `99` / mudança de contrato abaixo.

### 1.2 Request-response — `connection.ts:471-502`

`sendMessageAndWait(msg, timeout=10s)` gera `requestId`, guarda a promise em
`pendingRequests`, e dá timeout se não houver resposta. Usado em `COMPONENT_MOUNT`,
`CALL_ACTION`, operações de room.

### 1.3 `BinaryStateCodec` (decode client) — `BinaryStateCodec.ts:61-127`

Auto-infere tipos de campo a partir do `initialState` (`number→float64`, `boolean`,
`string`) ou schema explícito. `decodeDelta()` lê bitmask + campos tipados
(`u8/u16/u32/i8/i16/i32/f32/f64/bool/string`). **Deve casar exatamente** com o
encoder do server.

### 1.4 `applyDelta`: uma função só para aplicar mudanças — `client/src/state.ts`

Aplica `STATE_DELTA` (de componente e de sala) com a **mesma semântica do servidor** (`deepAssign`):
`null` no topo é valor; `null` dentro de um objeto remove a chave; `undefined` é ignorado; objeto
simples mescla e todo o resto (lista incluída) substitui; mudança que aponta para si mesma não trava.

- `applyDelta(alvo, mudança)` devolve um estado novo e reaproveita o que não mudou: é o que o
  `LiveComponentHandle`, o `RoomManager` e o hook do React usam.
- `applyDeltaInPlace(alvo, mudança)` altera o próprio objeto: é o que o Vue (estado reativo) e o CLI usam.

Uma lista do topo do estado pode chegar como operações (`{ $list: { del, set, order, len } }`, ver
`01-core-component-state.md` §1.5.1): os itens que não mudaram continuam os mesmos objetos. O terceiro
parâmetro, `onStale`, é chamado quando a operação não encaixa na lista que há aqui; quem aplica deve
então mandar `clientMessages.sync(componentId)`. `$list` como nome de campo do app fica reservado.

Até a 0.12.2 eram cinco cópias (`component.ts`, `rooms.ts`, `useLiveComponent.ts`, `vue/index.ts` e o
`applyStateDelta` do CLI). Um tipo novo de mudança entra aqui, uma vez. Testes em
`client/src/__tests__/state.test.ts`, inclusive 2.000 mudanças aleatórias conferidas contra o servidor.

### 1.5 `Live.use()` (React) — proxy — `useLiveComponent.ts:777-865`

Retorna um Proxy que intercepta acesso:

```tsx
const counter = Live.use(Counter, { initialState, room })
counter.$state.count     // valor atual (ou otimista pendente)
counter.increment()      // action → sendMessageAndWait
counter.$fire('act', p)  // fire-and-forget (sem pendingRequest)
counter.$field('name', { syncOn: 'change', debounce: 500 })
counter.$connected       // WS aberto? (transport)
counter.$ready           // WS aberto + mount server concluído  ← gate de actions
counter.$status          // 'synced'|'mounting'|'connecting'|'reconnecting'|'loading'|'disconnected'|'error'
counter.$auth.session
```

> **`$connected` ≠ pronto.** Faça gate de actions em **`$ready`**: o componente está montado no servidor.
> Chamar action entre WS-aberto e mount-concluído lança erro. `:777-865`.

> **Actions recebem UM único payload (issue #49).** `counter.spawn(a, b)` encaminha só
> `a` — o resto é descartado (vira `undefined` no server). O tipo do cliente
> (`ClientAction`) só aceita um payload, então `counter.spawn(a, b)` não compila. **Use um objeto:** `spawn({ agent, cwd })`, lido como 1º
> parâmetro no server. Em **dev**, chamar com >1 arg posicional emite `console.warn`
> (`useLiveComponent.ts`). **Teste:** `action-positional-args.test.ts`.

### 1.6 `Live.Boundary` / `Live.Status` (NOVOS) — `components/LiveBoundary.tsx`

Helpers de UI: `<Live.Boundary>` com slots loading/error/offline; `<Live.Status>`
pílula de status de conexão. Lógica pura em `resolveBoundarySlot()`. Uso: `packages/react/README.md`.

### 1.7 Connection pool (fix StrictMode) — `connectionPool.ts:28-107`

Pool module-level evita que o ciclo mount→unmount→remount do StrictMode abra **dois
handshakes** WS simultâneos. Key = URL + hash(auth). `acquire()` incrementa refcount;
`release()` agenda o `destroy()` após **grace window (50ms)**; reaquisição dentro da janela
reusa o socket. (Issue #34.)

### 1.8 SSR, hidratação e "ainda não montou"

`Live.use()` renderiza no servidor com `defaultState` + `initialState`: não abre conexão,
não lê `localStorage` e não roda efeito (com ou sem `LiveComponentsProvider`). O primeiro
render do navegador é idêntico; só depois entram a conexão e o estado salvo. O Zustand
entrega o estado inicial como `getServerSnapshot`.

- O HTML pode ir para um cache compartilhado: `defaultState`/`initialState` são **públicos**
  (o `defaultState` já vai no pacote do navegador). Dado protegido se carrega no
  `onMount()` ou numa action, nunca no `defaultState`.
- `defaultState` com `Date.now()`/`Math.random()` dá valor diferente no servidor e no
  navegador; se aparecer na tela, a hidratação acusa diferença.
- `initialState` pode mudar até o componente montar (ex.: valor do navegador que só existe
  após a hidratação, via `useSyncExternalStore`): a tela acompanha, é com ele que o mount
  acontece e é ele que identifica o estado salvo. Depois do mount, mudar a prop não faz nada.

| Antes de montar | Comportamento |
|---|---|
| `$status` / `$connected` / `$ready` / `$componentId` | `'connecting'` / `false` / `false` / `null` |
| `comp.action()`, `$call`, `$callAndWait` | rejeita com `LiveError` `NOT_CONNECTED` ou `NOT_MOUNTED`; nada é enfileirado |
| `$fire` | ignorado |
| `$field`, `$set`, `comp.x = v` | o valor aparece já e é enviado assim que montar |
| `$sync()` | rejeita (`NOT_CONNECTED`/`NOT_MOUNTED`) se houver campo pendente; o valor sai quando montar |

Para habilitar botões use `$ready`. Um erro de action deixa `$status === 'error'`, mas o componente continua
montado e `$ready` continua `true`: dá para tentar de novo.

### 1.8.1 Campos pendentes — `client/src/pendingFields.ts`

Um lugar só guarda o que foi alterado e ainda não foi aceito, e todo envio passa por ele:

- **Antes de uma action** (`comp.x()`, `$call`, `$callAndWait`, `$fire`) sai o que está agendado
  ou esperando. Campo `blur` ainda em edição e campo `manual` não saem.
- **Ao desmontar ou trocar de sala** sai tudo menos o `manual`, e só depois `COMPONENT_UNMOUNT`.
- Cada valor leva a **sala** em que foi digitado e nunca vai para o componente de outra.
- **Aceito** → o campo volta a mostrar o estado (que o servidor pode ter corrigido).
  **Recusado** → idem, com `$error`; `$sync()` rejeita. `$error` some (e `$status` volta a `synced`) quando um envio posterior é
  aceito ou o componente é retomado depois de uma queda.
- **`CONNECTION_LOST`, `NOT_CONNECTED`, `TIMEOUT`, `RATE_LIMITED`** → o valor continua na tela e sai ao remontar ou
  antes da próxima action. `RATE_LIMITED` também tenta sozinho em 1, 2, 4, 8 e 16 s. Vale a **última escrita**: substitui o que outra pessoa gravou no intervalo.
- A ordem é a de chegada das mensagens; um `setValue` assíncrono no servidor não segura a action seguinte.

**Limite:** ao fechar o último Provider, a conexão dura mais 50 ms. Em SSE/HTTP, que mandam um POST
por vez, numa rede lenta só o primeiro de vários campos pendentes é garantido.

### 1.8.2 Montagem: prazo e credenciais

- Montar e retomar esperam `MOUNT_TIMEOUT_MS` (10 s, com o `onMount()` do servidor) em React, Vue e
  vanilla. Resposta que chega depois → `COMPONENT_UNMOUNT`. Retomada que não responde a tempo guarda
  o estado assinado e tenta de novo na próxima conexão, em vez de montar do zero.
- `auth` aceita objeto ou função (`LiveAuthSource`); a função é chamada a cada conexão. No React a prop
  é acompanhada pelo conteúdo (função = sempre a mesma origem); no Vue, por `ref`/`computed`.

### 1.10 Testes: `@fluxstack/live-client/testing` (0.13.0) — `client/src/testing/index.ts`

Um `LiveServer` de verdade em memória, com clientes de verdade ligados a ele: login, `publicActions`,
schemas, salas e estado assinado são conferidos como em produção. Sem navegador e sem porta; roda no
Vitest e no `bun test`.

```ts
import { testLive } from '@fluxstack/live-client/testing'

const live = await testLive({ components: [LivePoll], rooms: [] }) // aceita as opções do LiveServer
const ana = await live.connect({ user: { id: 'ana', roles: ['admin'] } })
const poll = await ana.mount(LivePoll)

await poll.call('voteCoffee')
expect(poll.state.coffee).toBe(1)                   // o estado já chegou quando `call` resolve
await expect(poll.call('reset')).rejects.toThrow()  // fora de publicActions

const bob = await (await live.connect()).mount(LivePoll)   // segundo cliente, anônimo
await bob.waitFor((s) => s.coffee === 1)                   // mudança feita por outro cliente
await ana.drop()                                           // queda; resolve quando os componentes voltam
await live.close()
```

| Onde | O que há |
| --- | --- |
| `live` | `server` (o `LiveServer`), `connect({ user, auth, connection })`, `transport` (para `<LiveComponentsProvider transport>` ou `new LiveConnection`), `drop()` (derruba todas), `settle()`, `close()` |
| cliente | `mount(Classe ou nome, { initialState, room })`, `drop()`, `goOffline()` / `goOnline()`, `login(user?)`, `connection`, `close()` |
| componente | `state`, `call()`, `set(campo, valor)`, `onStateChange()`, `waitFor()`, `events` (eventos de sala recebidos), `room(id)`, `error`, `handle`, `unmount()` |

- `connect({ user })` registra um provider de teste e entra com ele. Para o seu provider:
  `live.server.useAuth(...)` e `connect({ auth: { token } })`.
- O estado que um componente retoma depois da queda é o último **assinado**, e a assinatura é
  renovada com atraso (1 s em produção, 5 ms aqui). Antes de `drop()`, `await live.settle()`.
- Num singleton, `this.$auth` é de quem montou primeiro: para conferir quem chamou a action, use um
  componente comum.
- Fica no pacote do cliente, e não em `@fluxstack/live/testing`, porque o cliente já depende do
  core; o contrário criaria um ciclo entre os pacotes.

Junto vieram `LiveComponentHandle.onMount(cb)` (chamado a cada montagem e retomada, com o id novo) e
`RoomManager({ onEvent })` (vê todo evento que chega ao componente).

### 1.8.3 Atualização otimista: receita, sem API (0.13.0)

O `useOptimistic` do React já funciona sobre `Live.use`; o rollback e a ordem ficam com o React.

```tsx
const poll = Live.use(LivePoll)
const [coffee, show] = useOptimistic(poll.$state.coffee, (_: number, next: number) => next)

<button onClick={() => startTransition(async () => {
  show(poll.$state.coffee + 1)
  await poll.voteCoffee().catch(() => {})
})}>Coffee: {coffee}</button>
```

Na tela, com action lenta: aceita `0, 1`; recusada `0, 1, 0`; outra pessoa soma 10 no meio
`0, 1, 11`. O palpite diz o valor a mostrar; um palpite que soma (`n => n + 1`) mostra um valor a mais
(`0, 1, 2, 1`), porque a mudança de estado chega um instante antes da resposta da action.

Regra: **a action muda o estado antes de devolver.** Se ela só grava no banco e o estado é
atualizado depois, a tela volta ao valor antigo no meio. Em Vue: um `ref` local com o palpite, limpo
no `finally` da chamada. O guia completo e o teste que mantém a receita ficam no app FluxStack
(`LLMD/resources/live-components.md`, `tests/unit/app/live-optimistic.test.ts`).

### 1.8.4 O motor de um componente na tela — `client/src/component.ts`

`LiveComponentHandle` monta, retoma, aplica o estado, guarda a assinatura e decide quando pedir de novo. O cliente puro o usa
direto; o pacote Vue passa um quarto argumento, `LiveBinding`, e desenha a partir dele. O hook do React ainda tem o seu
próprio código (FluxStackCore/FluxStack#153).

Uma correção de corrida no handle vale para o cliente puro e para o Vue. O que muda com um `LiveBinding`:

| | Cliente puro | Com `LiveBinding` |
|---|---|---|
| Começa a seguir a conexão | no construtor | em `start()` (no servidor, nunca) |
| `mount()` sem conexão, ou recusado | rejeita | não rejeita: a falha fica em `error`, e a próxima conexão monta |
| Recusado, sem queda | pede de novo a cada novidade da conexão | só se foi `AUTH_DENIED` e a conta, os papéis ou as permissões mudaram |
| Estado assinado | na memória | na memória e em `saved` (`savedState()`: localStorage, um registro por sala); `saved: null` nunca retoma |
| Depois de `unmount()` | `signedState` fica à mostra, sem uso | `null` |
| Falha de `call()` por queda ou demora | só rejeita | também em `error` |
| Mudança de estado | objeto novo | no lugar, se veio `state`; senão, objeto novo |

- **`setRoom(sala)`** troca de sala em qualquer momento: montado, montando, voltando de uma queda ou sem conexão. O
  componente da sala antiga sai (o que o servidor ainda responder sobre ela é desfeito), a tela volta ao estado inicial, e o
  estado assinado de uma sala nunca é enviado para outra. Com `saved`, a sala nova parte do registro dela.
- **`fields`** (com `LiveBinding.fields`) são os campos pendentes de §1.8.1 ligados ao componente: saem antes de uma action, ao
  montar e antes de o componente sair; são esquecidos quando o usuário perde o acesso.
- Testes dos dois: `client/src/__tests__/component.change-room.test.ts`. Por enquanto, nem o React nem o Vue os usam: estão
  aqui para o hook do React passar a usar o handle.

`__tests__/integration/screen-races.test.tsx` e `unmount-while-mounting.test.tsx` passam os mesmos casos de corrida pelo
cliente puro, pelo Vue e pelo React.

### 1.9 Upload adaptativo — `upload.ts:36-123`

`AdaptiveChunkSizer` mede latência por chunk (janela de 3), ajusta tamanho ±1.5×
mirando 200ms (min 16KB, max 1MB).

---

## 2. Pontos de falha (confirmados)

### 🟠 FP-1 — `maxReconnectAttempts = Infinity` (mudança de contrato)  ✅ DOCUMENTADO (2026-06-10)
> Documentado no `CLAUDE.md` raiz (seção Pacotes) e nesta spec. Comportamento intencional.
O default mudou de **5 → Infinity** (`connection.ts:117`). Apps que dependiam de
"desistir após 5 tentativas" mudam de comportamento sem aviso. É **intencional e
desejável** para realtime, mas **não está documentado** no CLAUDE.md/llms.txt.
**Fix:** documentar (novo default, como voltar ao antigo com `maxReconnectAttempts: 5`,
e o racional). Ver memória `project-live-reconnect`.

### 🟡 FP-2 — `LiveComponentHandle` (vanilla) ≠ `useLiveComponent` (React)
Interfaces **diferentes**: o handle vanilla expõe métodos explícitos (`mount()`,
`call()`, `fire()`, getter `state`); o React expõe um **Proxy** mágico. Docs antigas
sugerem que são a mesma coisa. **Fix:** documentar a diferença.

### ⚪ FP-3 — Decoder msgpack do client: underrun + sem depth guard  ✅ CORRIGIDO (2026-06-10)
> **Fix:** o decoder ganhou **depth guard** (`_MSGPACK_MAX_DEPTH=100`, throw `RangeError`
> em aninhamento patológico) e `handleBinaryFrame` agora **envolve o decode em
> try/catch** — frame corrompido/profundo é **dropado graciosamente** com `console.warn`
> (não quebra a UI). `client/src/rooms.ts`. **Teste:** `rooms.binary.test.ts` (frame de
> 5000 níveis → não lança, warn chamado). Postura "fail-loud em dev, gracioso em prod".
> _(underrun ainda retorna null silencioso em leitura parcial — baixo impacto; o depth
> guard + try/catch cobrem o caso de crash.)_

### ⚪ FP-3b (orig) — Decoder msgpack do client devolvia `null` em underrun
`rooms.ts _decodeAt()` retorna `null` silenciosamente quando `offset >= buf.length`
→ frame malformado indistinguível de `null` legítimo. (O **core** já corrige isso
com throw; o client ainda não.) **Fix:** throw/warn.

### ⚪ FP-4 — Sem bounds-check de `componentId` no encode do client
`handleBinaryMessage` (`connection.ts:~539`) não valida `idLen <= 255` antes de
decodificar (o server já valida no encode). Defesa em profundidade ausente.

---

## 3. O que precisa mudar

| Prio | Item |
|---|---|
| 🟠 | Documentar `maxReconnectAttempts=Infinity` (FP-1) em CLAUDE.md/llms.txt + como opt-out. |
| 🟡 | Documentar diferença handle-vanilla vs proxy-React (FP-2). |
| 🟡 | Esclarecer semântica de `null` em `setState` no client (depth-dependente) com exemplo. |
| ⚪ | Throw/warn no underrun do decoder (FP-3); deep-freeze recursivo dentro de arrays. |

---

## 4. Ideias de melhoria

| Impacto | Ideia |
|---|---|
| 🟠 | **Replay de pending requests pós-reconexão** — em vez de rejeitar na queda, enfileirar e reenviar após reconectar (requer idempotency key no server). |
| 🟠 | **Offline-first local sync** — fila de mudanças em localStorage/IndexedDB; replay no reconnect (par com a ideia de `01`). |
| 🟡 | **Cancelamento de request (AbortController)** — `request.abort()` para actions longas + metadados expostos aos hooks. |
| 🟡 | **Integração com React Suspense** — `useComponentSuspense()` que dá throw na promise durante loading. |
| ⚪ | **Métricas de frame** — telemetria por tipo/tamanho/latência (ajuda a flagrar O(n²) do server). |

---

## 5. Arquivos-chave

**client:** `connection.ts` · `component.ts` · `rooms.ts` · `BinaryStateCodec.ts` ·
`upload.ts` · `persistence.ts` · `state-validator.ts`.
**react:** `LiveComponentsProvider.tsx` · `connectionPool.ts` · `components/Live.tsx` ·
`components/LiveBoundary.tsx` · `hooks/useLiveComponent.ts` · `hooks/readiness.ts` ·
`hooks/use{Chunked,LiveChunked}Upload.ts`.
