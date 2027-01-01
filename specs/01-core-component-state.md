# 01 — Core: LiveComponent & State Management

**Pacote:** `packages/core` (`@fluxstack/live` 0.14.0)
**Cobre:** `LiveComponent`, state proxy/diff, `ComponentRegistry`, managers, `deepDiff`, `generateId`.

O coração do framework. `LiveComponent` é uma classe base abstrata que delega para
managers focados (composição, não herança gorda):

- `ComponentStateManager` — state reativo, proxy, deep diff, envio binário
- `ComponentMessaging` — `emit()` / `broadcast()` via `WsSendBatcher`
- `ActionSecurityManager` — validação de action, rate limit, Zod, `onAction`
- `ComponentRoomProxy` — `$room` / `$rooms`, eventos de sala

`LiveComponent.ts` ≈ 411 linhas; `ComponentRegistry.ts` ≈ 951 linhas.

---

## 1. Conhecimento

### 1.1 Anatomia da classe (`LiveComponent.ts`)

```ts
abstract class LiveComponent<TState, TPrivate> {
  // Estáticos (configuram o componente)
  static componentName: string
  static defaultState: any
  static publicActions?: readonly string[]        // allowlist de actions chamáveis
  static auth?: LiveComponentAuth                  // ver spec 03
  static actionAuth?: LiveActionAuthMap            // auth por action
  static actionSchemas?: Record<string, ZodLike>   // valida payload (safeParse)
  static actionRateLimit?: { maxCalls, windowMs, perAction? }
  static updatableFields?: readonly string[] | '*' // o que o cliente grava (mount, PROPERTY_UPDATE, setValue); sem a lista, nada; '*' = todo o defaultState. Basta ela: o `setValue` herdado não precisa estar em publicActions
  static mountFields?: readonly string[]           // o que ele define só no mount, além de updatableFields
  static upload?: boolean | { maxSize?, types? }   // sem isto, uploads são recusados (ver 03 §1.5)
  static singleton?: boolean                       // 1 instância p/ todos
  static logging?: boolean | LogCategory[]         // silencioso por padrão
  static persistent?: Record<string, any>          // sobrevive HMR reload
  static $options?: ComponentOptions               // deepDiff/roomDeepDiff/depth/serverOnly

  // Três níveis de estado
  state: TState        // proxy reativo — client LÊ e ESCREVE (via actions)
  $private: TPrivate   // server-only — client NUNCA vê
  $auth: LiveAuthContext // setado pelo framework, frozen, read-only (ver 03)

  // Mutação
  setState(updates | (s) => updates)
}
```

> **Diferença vs docs antigas:** `static logging`, `static persistent` (sobrevive
> HMR) e `$options.deepDiffDepth`/`serverOnlyRoomState` **não estão** em
> `fluxstack-live-packages.md`. **Evidência:** `LiveComponent.ts:43-113`.

### 1.2 `$options` (ComponentOptions) — `LiveComponent.ts:29-41`

| Opção | Default | Efeito |
|---|---|---|
| `deepDiff` | `true` | diff campo-a-campo de objetos planos em `setState()` |
| `roomDeepDiff` | `true` | idem para room state |
| `deepDiffDepth` | `3` | profundidade máx. da recursão do diff |
| `serverOnlyRoomState` | `false` | rejeita `ROOM_STATE_SET` vindo do client |
| `recursiveProxy` | `false` | sincroniza também mutações aninhadas (`this.state.a.b = 1`, ou `this.a.b = 1`) |

> **Mount e queda:** o mount espera `authorize`, `authorizeRoom` e o cluster. `cleanupConnection` marca a
> conexão como encerrada, e `assertOpen()` depois de cada um desses awaits abandona o mount (ou a
> re-hidratação) com `CONNECTION_LOST`. Await novo antes de criar o componente precisa da mesma conferência.

### 1.3 Lifecycle hooks (todos `protected`, no-op por padrão) — `LiveComponent.ts:287-295`

`onConnect()` · `onMount(): void|Promise` · `onDisconnect()` · `onDestroy()` ·
`onStateChange(changes)` · `onRoomJoin(roomId)` · `onRoomLeave(roomId)` ·
`onRehydrate(prev)` · `onAction(action, payload): void|false|Promise<void|false>`
(retornar `false` cancela a action).

`onAuthChange()` roda quando o login da conexão muda e o componente continua permitido, já com o `$auth` novo.

`onRoomJoin`/`onRoomLeave` rodam uma vez por entrada e por saída (`$room().join()`, ROOM_JOIN do navegador,
`room` do mount). O da sala do mount roda depois que `onMount()` começou. Na queda: `onDisconnect()` →
`onRoomLeave()` de cada sala → `onDestroy()`; no unmount, igual sem o `onDisconnect()`.

### 1.4 State proxy — `ComponentStateManager.ts:58-80, 214-239`

Proxy **shallow** sobre `_state`. Atribuir uma propriedade (`this.state.x = y`,
ou direto `this.x = y` via `applyDirectAccessors`) emite `STATE_DELTA`.
**Mutações aninhadas NÃO emitem** (`this.state.nested.x = y` muta mas não sincroniza)
— ver ponto de falha FP-1.

`setState()` acumula deltas e emite **1 `STATE_DELTA` por microtask** (batching).
Ex.: `this.state.count++; this.state.lastAction = 'x'` → um único delta.

### 1.5 `deepDiff` — semântica de `null`/`undefined` — `deepDiff.ts:36-92, 123-174`

A peça mais sutil do sistema, e **já corrigida** (era o bug #7/#8 de abril):

| Caso | Top-level (depth 0) | Nested (depth > 0) |
|---|---|---|
| `null` | **valor real** → `{key: null}` | **sentinela de deleção** → `delete key` |
| `undefined` | **skip** (JSON o removeria) | **skip** |
| arrays/objetos não-plain | compara por **referência** (`===`) | idem |

Um array novo com o mesmo conteúdo entra no delta, mas sai da mensagem se o navegador já o tem (§1.5.1).

`deepAssign` aplica a inversa.

Atribuir pelo proxy é diferente: `this.state.x = undefined` limpa o campo e envia `{x: null}`; numa chave de
um objeto atribuído, `undefined` vale como remoção.

**Posse (0.12.0):** tudo que entra no estado (proxy, `setState`, `defaultState`, estado de sala) passa por
`toOwned()`, que copia objetos planos e arrays e reaproveita do valor atual o que não mudou. Funções,
instâncias de classe, `Date` e `Map` seguem por referência. A cópia lembra de onde veio (`isSameValue`):
atribuir de novo a mesma referência só emite delta se o conteúdo mudou.
Guarda contra referência circular via `seen` Set.

> **Footgun documentado:** updates nested têm de ser **objetos completos**. Passar
> parcial faz os campos ausentes virarem removals. Use spread `{...value}`.

**`sendBinaryDelta`:** o encoder recebe cada campo alterado inteiro, sem `null`. Se um objeto perdeu chaves
(em qualquer nível), um `STATE_DELTA` em JSON só com as remoções (`computeRemovals`) vai logo antes do quadro
binário: o navegador faz merge do que o decoder devolve, e elas sobreviveriam.

### 1.5.1 Listas com `id` viajam como operações (0.13.0) — `utils/listSync.ts`

Sem API nova: o dev continua escrevendo `this.state.messages = [...]`. Uma lista **do topo do estado**
cujos itens são objetos com `id` único (texto ou número finito) vai para o navegador como

```jsonc
{ "messages": { "$list": { "del": [3], "set": [{ "id": 1001, ... }], "order": [...], "len": 1000 } } }
```

`del`: ids que saíram. `set`: itens novos (vão para o fim) e alterados (ficam onde estavam). `order`:
a ordem final dos ids, só quando ela não é "os que ficaram e, depois, os novos". `len`: tamanho final,
que o navegador confere. Com 1.000 mensagens de chat: acrescentar uma custa 207 bytes (eram 93.958),
editar 155, remover 113, inverter a lista 4.009.

**A comparação é com o que foi enviado por último, não com os objetos do estado.** Para cada lista o
servidor guarda `id -> item serializado` do último envio (`SentLists`). Por isso continua funcionando o
que funcionava na 0.12.2 mesmo contrariando o "reatribua, não altere no lugar":

```ts
this.state.items[3].done = true
this.state.items = [...this.state.items]   // também com push() e com reverse()/sort() antes de reatribuir
```

A conta é feita dentro do `JSON.stringify` da mensagem (`ListDelta.toJSON`), no instante do envio: o
que fica guardado é exatamente o que saiu, e várias trocas da mesma lista no mesmo instante, que o
`WsSendBatcher` junta, viram uma operação só, a partir da última.

**Quando a lista vai inteira, como antes:** item sem `id`, `id` repetido, `NaN`/`Infinity`, item que
não é objeto simples; lista vazia antes ou depois; mais da metade mudou; a primeira troca de cada
lista depois do mount ou da retomada (ainda não há o que comparar); listas dentro de objetos; estado de
sala; singleton em cluster; e sempre que algum cliente ligado ao componente não disse que entende
operações.

**Quem entende:** o cliente manda `listOps: true` no `COMPONENT_MOUNT` e no `COMPONENT_REHYDRATE`
(`LiveComponentHandle`, React, Vue e o CLI mandam). Vale para a conexão. Cliente antigo não manda e
recebe listas inteiras; num singleton, basta um cliente assim ligado para todos receberem a lista
inteira, e as operações voltam quando ele sai. Servidor antigo ignora o campo.

**A base e o que a zera.** O que está guardado de uma lista só vale enquanto o navegador tem
exatamente aquilo. Tudo o que muda o campo no navegador por outro caminho, ou impede a entrega do que
foi serializado, esquece a base (`SentLists.forget`), e a troca seguinte vai inteira:

- o campo deixou de ser lista (`null` de "carregando", um objeto de erro) e voltou a ser;
- a lista foi enviada inteira porque algum cliente ligado não entende operações (cliente antigo que
  entra e sai de um singleton);
- o navegador gravou o campo (`PROPERTY_UPDATE`, `setValue`), aceito ou recusado;
- um delta binário mexeu nele;
- a mensagem não saiu: não virou JSON (BigInt, referência circular) ou o envio falhou;
- o componente emitiu estado por conta própria (`this.emit('STATE_DELTA' | 'STATE_UPDATE', ...)`), o
  que inclui o estado da montagem;
- o estado inteiro foi reenviado a alguém (entrada num singleton, fila que transbordou,
  `COMPONENT_SYNC`) quando a lista do estado já não era a enviada: havia alteração no lugar ainda não
  reatribuída.

Cada esquecimento abre uma época nova para aquela lista. Uma troca criada antes, e ainda na fila de
envio, vai inteira e não vira base: é o caso da troca em JSON seguida de um delta binário no mesmo
instante.

**Um array que o navegador já tem não vai de novo** (#82), e uma mensagem em que não sobra nada não sai. Uma lista com
`id` sem operação nenhuma já se sabe igual. Dos outros arrays (sem `id`, ou dentro de um objeto) fica o texto JSON do
último envio, por lugar no estado (`SentLists.write`), e a comparação é de textos: o que vai no lugar é esse mesmo texto,
então um array que muda custa o que custava. `Date`, `Map` e instâncias contam pelo que viram em JSON, que é o que o
navegador recebe. Tudo o que zera a base zera também os textos, e um estado inteiro enviado a alguém zera todos.
Ainda vai, mesmo igual:
- a primeira atribuição de cada array depois do mount, da retomada ou de alguém entrar num singleton (não se guarda o
  que foi no estado inteiro: uma lista que nunca muda continua sem custo);
- um array de mais de 64 KB em JSON, sem `id` ou dentro de um objeto: a cópia é por componente;
- arrays dentro de um campo cuja mudança tem mais de 8 objetos (um mapa de jogadores): conferir custaria o dobro do envio;
- num singleton em cluster, o que é publicado aos outros servidores e vai aos clientes deles. Eles podem ter lido o
  estado com um item alterado no lugar, que as telas daqui não têm;
- o estado das salas, e o `STATE_SIGNATURE`.

**Se o navegador sair do passo** (operação que não encaixa: `len` diferente, `order` com id
desconhecido, campo que lá é `null` ou um objeto), ele mantém o campo como estava e manda
`COMPONENT_SYNC`; o servidor responde com um `STATE_UPDATE` do estado inteiro. Uma rajada de operações
que não encaixam gera um pedido só (`stateSync`, no cliente), refeito a cada 5 s até a resposta vir.

**Custo:** um `JSON.stringify` por item a cada troca da lista, e a cópia serializada de cada lista
que já foi trocada ao menos uma vez (memória da ordem do tamanho da lista, por componente). Um array sem `id`
guarda o seu texto, de no máximo 64 KB. Lista que nunca muda depois do mount não paga nada.

**Fica de fora:** `STATE_SIGNATURE` (o estado assinado inteiro, renovado no máximo uma vez por
`renewInterval`) passa a ser a maior mensagem de um componente com lista grande. Ver
`stateSignature.renewAsPatch` na spec 03 §1.2.2.

Testes: `__tests__/integration/list-ops*.test.ts`: memória, 25.000 rodadas ao acaso na função, os três
transportes em porta de rede, React e Vue, as regressões da revisão (`list-ops-base`) e um teste ao
acaso de ponta a ponta (`list-ops-fuzz`), que exige telas iguais ao servidor sem nenhum pedido de
estado inteiro. Os arrays que não vão de novo: `__tests__/integration/unchanged-arrays.test.ts`.

### 1.5.2 `static stateVersion` (0.13.0)

```ts
export class Cart extends LiveComponent<typeof Cart.defaultState> {
  static componentName = 'Cart'
  static stateVersion = 2 // aumente quando um campo mudar de tipo ou de sentido
  static updatableFields = [] as const
  static defaultState = { items: [] as string[] }
}
```

O estado assinado leva `__stateVersion` ao lado de `__componentName` e `__owner`
(`signComponentState`). Em `rehydrateComponent`, versão diferente da classe responde `INVALID_STATE`,
e os clientes (handle, React, Vue) montam do zero com o `defaultState`. Vale também para o estado que
o hook do React guarda no `localStorage` por até uma hora: sem a versão, **recarregar a página não
resolve**, porque a página nova retoma o mesmo estado. No cluster, o estado de singleton guardado para
quem assumir depois (`saveSingletonState`) leva a versão, e outra versão começa do `defaultState`.

- O estado que a dona publica para as outras instâncias repassarem aos clientes delas (`saveState`)
  não leva versão: ele não semeia componente nenhum, só é mostrado. Instâncias de versões diferentes
  no ar ao mesmo tempo (deploy gradual) mostram o estado da dona até ela sair.
- Sem `stateVersion` dos dois lados, nada muda. Declarar pela primeira vez descarta, uma vez, os
  estados abertos.
- Acrescentar um campo com valor padrão não precisa de versão nova.
- Não há `migrateState`: estado que precisa sobreviver a uma mudança de forma mora no banco.
- Testes: `__tests__/integration/state-version.test.ts`, `cluster-sync.test.ts` e, no app,
  `tests/unit/app/live-state-version.test.ts` (página recarregada).

### 1.6 `ComponentRegistry.mountComponent()` — `ComponentRegistry.ts:238-462`

Fluxo: (1) lookup da classe → (2) auth check → (3) singleton local/remote/cluster →
(4) cria instância → (5) metadata+logging → (6) emite `STATE_UPDATE` com `signedState`
(versão 1) e liga a renovação → (7) `onConnect()` + `await onMount()` → (8) retorna
`componentId` + `initialState`.

**Renovação do signedState (2026-09-26):** todo STATE_DELTA (JSON ou
`sendBinaryDelta`) chama o gancho `STATE_DELTA_HOOK_KEY`, que avisa o
`SignedStateRenewer`. Ele re-assina o estado **atual** no máximo 1× por
`stateSignature.renewInterval` (default 1000 ms; `0` desliga) — leading adiado 1 tick
(pega o lote síncrono da action) + trailing (estado final da rajada) — e o registry
emite `STATE_SIGNATURE { signedState }` (versão monotônica por componente). O
client/react guarda sempre a mais recente e a usa no rehydrate, que então retoma do
estado atual e não do snapshot do mount. Mount, rehydrate (`version+1`), resync e
entrada em singleton também abrem a janela. Modelo de ameaça: spec 03 §1.2.1.
No cluster: pré-gera o ID e chama `acquireSingleton`, que devolve a posse (com o estado recuperado) **ou** o dono com o
estado dele, e nada além disso: "recusada e sem dono" e "dono sem estado" são momentos normais entre servidores, e ele
tenta de novo por até 5 s antes de o mount falhar. Uma operação de posse por vez (`lockSingleton`), que também espera a
devolução em curso neste servidor. Deltas que chegam enquanto o estado é lido são aplicados sobre ele.
A instância já nasce com o ID da posse (`withReservedId`, lido em `generateId()`): salas em que o construtor ou um campo
da classe entra são registradas com o ID que o navegador conhece.

### 1.7 Singletons — `EMIT_OVERRIDE_KEY` — `ComponentRegistry.ts:400-425`

Singletons têm uma função `[EMIT_OVERRIDE_KEY]` que substitui o `emit` padrão: a mensagem vai para **todas** as
conexões locais (`singleton.connections` Map). Permite que todos os clients de um singleton vejam updates sem precisar
de room.

**Numa sala, o singleton é um membro só.** `memberCount`, `maxMembers` e a presença contam um, com quantas pessoas ele
tiver. O que a sala entrega vai a todas as conexões dele (`LiveRoomManager.deliver`, com `connectionsOf`), e quem chega
recebe um `ROOM_JOINED` de cada sala em que ele já está. Um `ROOM_EMIT` ou `ROOM_STATE_SET` do navegador chega às outras
telas do mesmo singleton, menos à que mandou. Em cluster, só os clientes do servidor dono: os dos outros servidores
recebem o estado do singleton, e não as salas dele.

**As mudanças do mesmo tick saem juntas**, como num componente comum. O `STATE_DELTA` é um `SharedDelta`
(`WsSendBatcher.ts`): o mesmo objeto entra na fila de cada conexão, recebe as mudanças seguintes e vira JSON uma vez, para
todas, quando a primeira o envia. Vale o valor do fim do tick, e não o do instante da atribuição.
- A mensagem fecha (`seal`) antes de qualquer outra do singleton (`ERROR`, `STATE_SIGNATURE`, um `emit` próprio) e antes
  de uma conexão entrar ou sair. Quem entra já a tem no estado inteiro, e as operações de lista são as mesmas para todos.
- Com cluster, fechar faz um `saveState`, um `saveSingletonState` e um `publishDelta`, nesta ordem. Uma microtask própria a
  fecha mesmo sem conexão aberta. Quem perdeu a posse com uma mudança pendente não a grava nem publica: os clientes
  daqui passam ao estado do novo dono.
- Com cluster e `deepDiff: false`, duas trocas do mesmo objeto são duas mensagens: os outros servidores trocam o campo
  inteiro, e juntá-las traria de volta chaves removidas.
- Um valor que não vira JSON (BigInt, referência circular) é procurado na atribuição (`assertJson`), e a action falha.

### 1.7.1 `registry.publicSingletonState(nome)` (0.13.0)

O estado atual de um singleton, lido fora de uma conexão: é o que o `liveState()` do app FluxStack
usa para o primeiro HTML de uma página. Devolve uma cópia (o que viraria JSON; `$private` não entra)
ou `null` quando ninguém o tem montado: o singleton é destruído quando a última conexão sai. Lança
para componente que não é singleton (`INVALID_STATE`) e para o que um visitante anônimo não pode
montar (`AUTH_DENIED`). No cluster, numa instância que não é a dona, devolve o último estado recebido
ou, se ela não tem nenhum cliente desse singleton, o que a dona guardou (`loadState`).

### 1.8 `ActionSecurityManager.validateAndExecute()` — `ActionSecurityManager.ts:39-144`

Sequência: (1) `BLOCKED_ACTIONS` → (2) bloqueia prefixos `_`/`#` → (3) `publicActions`
allowlist → (4) método existe? → (5) guarda prototype-pollution → (6) rate limit →
(7) Zod `safeParse` → (8) `await onAction` (pode retornar `false`) → (9) `await method.call()`.
Erros emitem mensagem `ERROR`.

### 1.9 `generateId` — `generateId.ts`

8 chars, alfabeto de 64, ~48 bits de entropia, crypto-random, ~5× mais rápido que
`randomUUID`. (Decisão registrada em `.ai-notes/decisions/2026-04-14`.)

---

## 2. Pontos de falha (confirmados no código atual)

### 🟡 FP-1 — State proxy shallow: mutação aninhada não emite delta
`this.state.nested.x = y` altera o estado interno mas **não** dispara `STATE_DELTA`
→ divergência silenciosa client/server.
**Evidência:** `ComponentStateManager.ts:58-80`.
**Status:** ✅ **RESOLVIDO (opt-in, 2026-06-10).** Agora há `static $options = { recursiveProxy: true }`
que torna o state proxy **recursivo** — `this.state.nested.x = y` é detectado e emite delta
(via snapshot+diff sob a chave raiz), **preservando identidade referencial** (`state.x === state.x`).
Default permanece **shallow** (zero overhead). `ComponentStateManager.ts:wrapChild`. **Testes:**
`__tests__/component/ComponentStateManager.recursive-proxy.test.ts` (8).
> **Nota (2026-06-10):** já existe warn em dev para o caso de **referência
> compartilhada** em `setState` (`ComponentStateManager.ts:93-110`). O warn para
> **mutação nested direta** (`this.state.x.y = z`) foi tentado via tripwire proxy no
> `get`, mas **revertido**: envolver objetos no `get` quebra a identidade referencial
> (`state.x === state.x`) e o short-circuit de same-reference do diff. A única
> correção limpa é **(A) proxy recursivo opt-in via `$options`** — não-cirúrgica,
> fica como melhoria. Por ora, a orientação é: **sempre use `setState()`/spread** para
> nested.

### 🟠 FP-2 — Broadcast O(n²) em sala compartilhada (design)
N clientes na mesma sala → cada action gera N-1 broadcasts; todos enviando = N·(N-1).
Benchmark: 1000 clientes em sala compartilhada = **30.9s** vs salas isoladas = **989ms (31×)**.
A otimização "serialize once" foi aplicada (`ComponentRegistry.ts:748-755`,
`LiveRoomManager.ts:703-744`) e corta CPU/mensagem (~8%), mas o **volume** O(n²)
persiste. **Não é bug — é trade-off documentado.** Mitigação real: `spatial-room`
(interest management) ou repensar o RoomEventBus para broadcast direto (ver `02`).
**Evidência:** `PERFORMANCE-ISSUES.md:18-24,110-116`.

### ⚪ FP-3 — `undefined` em `setState` é no-op silencioso
`setState({x: undefined})` é ignorado (não vaza para o wire — bom), mas **não há
erro defensivo**. O dev que quis limpar um campo com `undefined` não recebe aviso;
deveria usar `null`. **Evidência:** `deepDiff.ts:55-57, 143-146`.
**Status:** comportamento intencional e documentado em comentário; falta apenas a
validação opcional que lançaria erro claro.

> Bugs #6 (`setState({x:null})` deletava key), #9/#10 (componentId > 255 bytes
> truncava) e #16 (replay nonce) que apareciam nas notas antigas **JÁ FORAM
> CORRIGIDOS** — ver `99-status-bugs-historicos.md`.

---

## 3. O que precisa mudar

| Prio | Item | Detalhe |
|---|---|---|
| 🟠 | Timeout global em hooks async | `onMount/onCreate/onJoin/onDestroy/onLeave` não têm `Promise.race` com timeout. Default 30s, rejeita limpo. |
| 🟡 | Per-field compare mode | Arrays recriados com conteúdo idêntico geram delta inútil (caso de jogos 10Hz). Oferecer `setStateDelta()` explícito ou compare shallow opt-in. `PERFORMANCE-ISSUES.md` issue #3 |
| ⚪ | Deep-freeze de session custom | Freeze de `$auth.session` é shallow; campos nested custom podem ser mutados. Documentar "use primitivos" ou `deepFreeze()`. |

---

## 4. Ideias de melhoria

| Impacto | Ideia |
|---|---|
| 🟠 | **Offline-first / optimistic local patches** — client faz `setState()` local quando desconectado; ao reconectar, merge com server via patch protocol (requer deepDiff client-side, que já existe). |
| 🟠 | **Interest-based subscriptions** — `emitToRoomMembers` já é a base; suportar interest groups (só players próximos recebem). Convergir com `spatial-room`. |
| 🟡 | **Batch action execution** — client envia `[ [action,payload], ... ]` num `CALL_BATCH`; server executa em sequência e emite 1 `STATE_DELTA` final. Reduz round-trips. |
| 🟡 | **State versioning / migrations** — `ComponentRegistry` já rastreia `migrationHistory`; expor hook `onMigrate(from, to)` para transformar state entre versões. |
| 🟡 | **Middleware composável p/ `onAction`** — decorators `@timed`/`@logged`/`@audit` antes/depois da execução. |
| ⚪ | **Distributed tracing** — trace ID no callstack da action, correlacionado com emissões de `STATE_DELTA` e broadcasts. |

---

## 5. Arquivos-chave

| Arquivo | Papel |
|---|---|
| `component/LiveComponent.ts` | Classe base + estáticos + lifecycle |
| `component/ComponentRegistry.ts` | mount/unmount, singletons, cluster, rehydrate |
| `component/managers/ComponentStateManager.ts` | proxy, deep diff, `sendBinaryDelta` |
| `component/managers/ActionSecurityManager.ts` | validação + rate limit + Zod + `onAction` |
| `component/managers/ComponentMessaging.ts` | `emit`/`broadcast` + singleton override |
| `component/managers/ComponentRoomProxy.ts` | `$room`/`$rooms`, eventos de sala |
| `utils/deepDiff.ts` | `computeDeepDiff` + `deepAssign` |
| `utils/generateId.ts` | gerador de IDs otimizado |
