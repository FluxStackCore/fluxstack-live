# 03 — Core: Auth, Segurança, Server, Cluster & Upload

**Pacote:** `packages/core`
**Cobre:** RBAC (`LiveAuthManager`), state signing (`StateSignature`), `LiveServer`, cluster, upload, rate limit.

A maioria das features de segurança está **bem implementada e testada**. As lacunas das
primeiras revisões (seção 2) foram fechadas.

---

## 1. Conhecimento

### 1.1 Modelo de auth — `auth/types.ts`, `LiveAuthManager.ts`, `LiveAuthContext.ts`

Contexto imutável (`AuthenticatedContext`) disponível via `this.$auth`. Autorização
em camadas:

1. `required: boolean`
2. **roles** — matching OR
3. **permissions** — matching AND
4. `authorize(auth, payload?)` custom → `true | false | { allowed, reason? }`.
   `coerceAuthResult()` (`LiveAuthManager.ts:23-34`) estrita o retorno: só `true`
   ou `{allowed:true}` passam.

`$auth.session` é **deep-frozen** (`LiveAuthContext.ts:20-37`): copia e congela
`roles`/`permissions` e `Object.freeze(this)`. Shape da session é **genérico**
(`id` obrigatório; demais campos definidos pelo dev — user/bot/device/service).

Por-componente: `static auth = { required:true, roles:['admin'] }`.
Por-action: `static actionAuth = { delete: { authorize: (auth, p) => auth.session?.id === p.ownerId } }`.

**Troca de usuário** (`AUTH` numa conexão com componentes montados): `ComponentRegistry.reauthorizeConnection`
reavalia `static auth` de cada um. Recusado → desmontado, com `ERROR { code: 'AUTH_DENIED', unmounted: true }`
**antes** do `AUTH_RESPONSE`; aceito → `$auth`/`userId` novos (menos em singleton, onde `$auth` é o de quem o
criou e cada action recebe o de quem chamou). As mensagens seguintes esperam a reavaliação. O dono do estado
assinado (`__owner`) continua sendo o primeiro usuário.

**Login que muda fora da conexão** (sessão encerrada, papel trocado): `liveServer.refreshAuth(where?)` chama o
`refresh(context, usedAt)` opcional do provider que aceitou cada login (`LiveAuthManager.issuers`). Sessão igual =
nada acontece; diferente ou `null` = o mesmo caminho da troca de usuário, com um `AUTH_RESPONSE` sem `requestId`.
Se `refresh` lança, o login fica como está. `usedAt` é a última mensagem que a pessoa causou (action, campo, sala,
upload), para sessões que renovam com o uso. O core não chama sozinho: quem sabe quando conferir é a aplicação.

**Observar as actions:** `LiveServer({ wrapAction: ({ component, action }, run) => run() })` envolve `ComponentRegistry.executeAction`,
incluindo a autorização e as chamadas vindas do cluster. O nome que não está em `publicActions` chega como `(rejected)`: vem do navegador
e, usado como rótulo de métrica, cresceria sem fim. Um campo liberado em `updatableFields` (`$field`, `$set`) chega como `setValue`; um
recusado, como `(rejected)`. O `performanceMonitor` usa os mesmos nomes.

**Log:** no core nada chama `console` direto: passa por `debug/log.ts` (`logInfo`, `logWarn`, `logError`), que escreve cada registro numa
linha, com quebras e controles à mostra (`\n`). Nome de componente, action e sala vêm do navegador, e uma quebra de linha neles forjava
linhas no log. `LiveServer({ logger })` troca o console por outro destino.

**Salas na troca de usuário:** `LiveServer.reauthorizeRooms` repete `authorizeRoom` para as salas que o
navegador pediu (ROOM_JOIN ou `room` do mount) e sai das negadas; o cliente recebe `ROOM_LEFT`. Da
sala do mount o componente volta sozinho (`ROOM_JOINED`) quando entra um usuário que `authorizeRoom` aceita, a menos que
já tivesse saído dela por conta própria; até lá `this.$room` lança `ROOM_DENIED`. As de ROOM_JOIN o navegador pede de novo.
Não são conferidas de novo as salas em que uma action entrou (`this.$room(...).join()`), com ou sem classe: quem
decidiu foi o servidor da aplicação, por uma regra que o framework não conhece. Se ela depende do usuário, use
`static auth` no componente (que o desmonta) ou confira a sessão em `onEvent` e nas actions. Num singleton, a
sala pedida pela conexão que mudou de usuário é deixada para todos.

### 1.2 State signing + nonce híbrido — `security/StateSignature.ts`

- **HMAC-SHA256** assina o state. Compressão (gzip) e cripto (AES-256-GCM, autenticada) **opcionais**.
- **Nonce híbrido**: formato `timestamp:random:HMAC(timestamp:random, secret)`.
  Validável **stateless** (HMAC + TTL, default 5min) **e** stateful (Map `usedNonces`).
- **Eviction high-water mark** (fix #4): quando `usedNonces` passa de **100k**,
  remove 10% mais antigos; antes de descartar, extrai o maior timestamp evicted e
  **avança `evictionHighWaterMark`**; qualquer nonce com `ts <= mark` é rejeitado
  (**fail-closed**). `:75, 150-152, 386-410`.
- Key rotation + state backups suportados.
- **Renovação throttled do signedState** (2026-09-26): depois de deltas, o registry
  re-assina o estado atual no máximo 1× por `stateSignature.renewInterval` (default
  **1000 ms**, `0` desliga) por componente — leading adiado 1 tick + trailing — e
  envia `STATE_SIGNATURE { signedState }`. Ver §1.2.1.

#### 1.2.1 Renovação do signedState — modelo de ameaça

Arquivos: `component/SignedStateRenewer.ts` (throttle), `ComponentRegistry.ts`
(`signComponentState` / `installSignatureRenewal` / `renewSignedState` /
`forgetSignedState`), gancho `STATE_DELTA_HOOK_KEY` chamado pelo
`ComponentStateManager` após cada STATE_DELTA JSON **e** binário.

- **O que o signedState é:** um token *bearer* que prova "o servidor produziu este
  estado para esta classe (`__componentName`) em `timestamp`". HMAC cobre
  `componentId:version:timestamp:data[:nonce]` — adulterar dados, versão, timestamp
  ou ciphertext → `Invalid signature`. Trocar a classe → `Component class mismatch`.
  Nada disso muda com a renovação (testes em
  `__tests__/integration/signed-state-renewal.test.ts`).
- **Dono (`__owner`):** a assinatura inclui o `session.id` de quem estava logado; retomar com
  outra sessão (ou sem login) → `State belongs to another user` e mount do zero. Estado
  feito sem login não tem dono e pode ser retomado depois do login. Singletons não têm dono.
- **Nonce / skipNonce:** o rehydrate valida com `skipNonce: true` (já era assim), então
  o nonce de um token re-assinado não é consumido como anti-replay na re-hidratação;
  cada renovação gera nonce novo, e o `usedNonces`/high-water mark do caminho
  não-rehydrate continua intacto. A renovação não chama `validateState`, então não
  enche o Map de nonces.
- **Replay de estado antigo (rollback):** qualquer token válido (dentro de
  `maxStateAge`, default 30 min) pode ser reapresentado — inclusive um mais antigo
  que o último emitido. **Isso já valia para o token do mount**; a renovação não abre
  um vetor novo: ela só emite tokens de estados que o próprio servidor produziu para
  aquele cliente. Rehydrate de componente **não-singleton cria instância nova** — não
  sobrescreve estado vivo de ninguém. O "pior caso" é o cliente voltar a um estado
  seu anterior, equivalente a um mount com aqueles valores. Por isso: **dado
  autoritativo (saldo, permissões, contadores anti-abuso) não pode viver só em
  `this.state`** (o cliente escreve os campos de `updatableFields` via PROPERTY_UPDATE); use `$private`
  (nunca assinado nem restaurado), banco, ou valide em `onRehydrate`.
- **Por que não há anti-rollback por versão:** rejeitar `version < última emitida`
  quebraria o caso legítimo "a conexão caiu entre o envio da renovação e a
  recepção" (o cliente só tem a anterior → cairia num mount do zero), não sobrevive a
  restart (mapa em memória) e não protege nada que o parágrafo acima já não exija.
- **Singletons:** a re-hidratação entra na instância compartilhada (estado vivo
  vence; o token só semeia se o servidor reiniciou). A renovação vale para eles do
  mesmo jeito — uma assinatura por janela, enviada a todas as conexões pelo
  EMIT_OVERRIDE — para que o token que semeia após restart seja recente. Singletons
  remotos (cluster) não recebem signedState (já era `null` no mount).
- **`maxStateAge` agora conta desde a última renovação**, não desde o mount: um
  componente que muda tem sempre um token fresco. O que está parado é re-assinado a cada metade de
  `maxStateAge` (conferido a cada 30 s), senão a aba aberta perderia o estado na primeira queda; tokens antigos continuam expirando
  pelo próprio `timestamp`.
- **Custo:** 1 HMAC (+ gzip se > 1KB, + AES-GCM se cripto ligada) por janela por
  componente **que mudou**; componente ocioso, um a cada 15 min. Renovações não entram nos
  backups (`backup: false`), e `clearBackups` agora é chamado no cleanup (antes os
  backups vazavam por componente destruído).

#### 1.2.2 Renovação como remendo — `stateSignature.renewAsPatch` (#60)

Desligada por padrão; sem ela nada muda no fio nem no que é guardado. Arquivos: `security/SignedPatches.ts`
(corte, resumos, cota), `ComponentRegistry.renewSignedState` / `choosePatches`, `client/src/signature.ts`.

1. Quem ainda não respondeu recebe a renovação de sempre com `patches: true`, se o estado assinado é grande o bastante
   para ter sido comprimido. O cliente responde `SIGNATURE_PATCHES { accept: true }`. Cliente antigo ignora a oferta;
   servidor antigo nunca a faz, e o cliente novo não manda nada a ele. Num singleton, todos precisam ter aceitado.
2. O servidor assina o JSON sem compressão, corta o texto pelo conteúdo e guarda resumo e fim de cada pedaço. As
   renovações seguem comprimidas até o que os remendos teriam poupado somar o tamanho do texto; então vai uma vez
   `{ signedState, plain: { data, signature } }`, as duas formas do mesmo estado.
3. Daí em diante vai `{ patch: { base, ops, len, timestamp, version, nonce?, signature } }`. O cliente remonta um
   `SignedState` comum com `compressed: false`, que todo servidor com o mesmo segredo já aceitava: queda, reload,
   deploy e troca de servidor não dependem de nada guardado. Uma mudança grande volta à mensagem comprimida.

- **Confiança:** a assinatura é sempre sobre o texto que o servidor montou do estado. Do navegador só se usam dois
  booleanos, e só de quem é dono do componente. `base` é comparada no cliente: assinatura igual é texto igual.
- **Remendo que não encaixa:** nada é guardado; o cliente pede a inteira (`resend`) uma vez, e de novo a cada 5 s se
  ela não vier. Qualquer assinatura por outro caminho (mount, `STATE_UPDATE`, resync) descarta a base no servidor.
- **`localStorage`:** o texto sem compressão só é gravado se a origem inteira ficar abaixo de 1M de caracteres. Se não
  entra, vale o comprimido da mesma mensagem. Se um remendo não pôde ser gravado depois, o cliente pede a inteira e não
  aceita mais remendos nesse componente; até ela chegar (uma ida e volta) o registro é o da renovação anterior.
- **Limites:** texto até 512 KB em JSON e até metade de `maxMessageSize` (a retomada precisa caber); resumos até 128 KB
  por usuário, ou por conexão sem login, ou por singleton; soltos ao desmontar, ao cair e após 60 s sem mudança.
- **Não se aplica** com `encryptionEnabled`: cifrado, o texto muda inteiro a cada vez.

Testes: `__tests__/integration/signature-patches.test.ts` e `signature-screens.test.tsx`.

### 1.3 `LiveServer` — orquestrador — `server/LiveServer.ts`

```ts
const server = new LiveServer({
  transport: new ElysiaTransport(app),
  wsPath: '/api/live/ws',
  componentsPath: './live/',      // auto-discovery (dev) → gera auto-generated-components.ts
  components: liveComponentClasses,// registro estático (prod bundle)
  rooms: [ChatRoom, CounterRoom],  // fora daqui, a classe só vale a partir do primeiro $room(Classe, id)
  cluster: redisClusterAdapter,    // opcional
  roomPubSub: redisPubSubAdapter,  // opcional
  relayRoomEvents: true,           // opcional, com roomPubSub: eventos de sala entre servidores (02 §1.6.3)
  shareRoomState: true,            // opcional, com roomPubSub: estado de sala entre servidores (02 §1.6.4)
  allowedOrigins: [...], debug: true,
})
server.useAuth(myAuthProvider)
await server.start()
```

### 1.4 Cluster — `IClusterAdapter` — `cluster/types.ts:40-70`

Singletons (`static singleton=true`) pertencem a uma instância. Ownership via
`claimSingleton()` **atômico**. Não-owners criam `RemoteSingletonEntry` que forwarda
actions ao owner e relaya deltas de volta. Heartbeat verifica ownership antes de
renovar (proteção split-brain); na perda dispara `onOwnershipLost`. State salvo em
store compartilhado para failover. (Impl. Redis em `05`.)

**Troca de dono** (`followOwner`): o proxy guarda o id que os seus clientes conhecem (`componentId`) e, à parte, o da
instância no dono atual (`ownerComponentId`). Quem decide se o dono mudou é a posse guardada, nunca um timeout. Ela é
conferida antes de encaminhar uma chamada, num mount que encontra o proxy, quando chega um delta de outro dono e a
cada 5 s. Se outro servidor a tem, o proxy passa a apontar para ele; se ninguém tem, este assume, com o id que os
clientes já conhecem e as conexões do proxy. Quem perde a posse faz o caminho inverso: a instância vira proxy.
- Uma chamada já enviada só é repetida se o dono responde `notRun: true` (`ClusterActionResponse`, opcional): recusou
  antes de executar. Sem ele (dono de versão antiga, adaptador que não o repassa) ninguém repete.
- `static auth`: as conexões do proxy já passaram por ela neste servidor, e o login que muda continua reavaliando todas.
  O `$auth` da instância passa a ser o da primeira conexão, como num mount.
- Não atravessam a troca: `$private` e a `room` dada no mount.
- Limite: entre perder a posse e o heartbeat perceber (≤ 10 s, só com o dono parado por mais que `singletonTtl`), as
  actions dos clientes **locais** do dono antigo ainda rodam nele, e o que mudam se perde.

### 1.5 Upload chunked — `upload/FileUploadManager.ts:15-120`

Valida: max size · whitelist de content-type · **magic bytes** (JPEG/PNG/GIF/WebP/
PDF/ZIP/GZIP) · extensões bloqueadas (`.exe .sh .dll .ps1 .vbs .js`) · **dupla
extensão** (`.bat.txt` bloqueado se `.bat` na lista) · **extensão que abre como página** (`.html`, `.svg`,
`.xml`...) só com o tipo dela · **quota por usuário**
(default 500MB/dia). Montagem via hook `assembleFile` ou fs.

- **Quem pode:** `FILE_UPLOAD_START` exige o `componentId` de um componente montado **nesta**
  conexão (logo, já aprovado por `static auth`) cuja classe declare `static upload = true` ou
  `{ maxSize, types }`. Sem componente: `COMPONENT_NOT_FOUND`; sem a declaração: `UPLOAD_DENIED`.
- **Cotas:** logado, por usuário; anônimo, por conexão **e por IP** (`maxBytesPerIp`; IPv6 conta por /64).
  Em andamento: `maxActiveUploads`, `maxActiveUploadsPerClient`, `maxActiveBytes` (`RATE_LIMITED`).
  Quem está há mais de `chunkTimeout` sem receber nada cede a vaga quando um limite é atingido.
- **IP:** `ws.remoteAddress`. Em SSE/HTTP o adapter passa o do socket; atrás de proxy use
  `getRemoteAddress(request, socketAddress)`. No WebSocket ainda não há como ler o header do proxy
  (exceto no Fastify com `trustProxy`).
- **URL:** `${publicPath}/<uuid>.<ext>`; `publicPath` default `/uploads`. Quem serve é a aplicação.

### 1.6 Rate limit — token bucket — `connection/RateLimiter.ts:20-44`

Por conexão: `refillRate` tokens/s, cap. `tryConsume(count)` rejeita inputs
patológicos (NaN/negativo/Infinity). `refill()` faz `Math.max(0, elapsed)` →
relógio andando pra trás não vira DoS.

---

## 2. Pontos de falha (confirmados)

### 🟠 FP-1 — Janela de race na eviction de nonce + clock-skew  ✅ VERIFICADO/ENDURECIDO (2026-06-10)
> **Veredito após leitura:** a "race" **não existe na prática** — `validateState`
> é totalmente **síncrono** (sem `await` entre `usedNonces.has` e `.set`), então em
> Node/Bun single-thread é atômico (não há TOCTOU como havia no crypto-auth).
> Clock-skew futuro **já era tratado** (`validateNonce` rejeita `age < -30s`), e o
> ts embedded é **HMAC-assinado** (cliente não forja). **Endurecimento aplicado:**
> `evictOldNoncesIfNeeded` agora **avança o high-water mark ANTES de deletar** os
> nonces (2 passes) — robusto mesmo se a rotina virar interruptível um dia.
> `StateSignature.ts:evictOldNoncesIfNeeded`. **Testes:**
> `__tests__/security/StateSignature.replay-window.test.ts` (4: replay, clock-skew
> forjado, fail-closed pós-eviction).

O `evictionHighWaterMark` é fail-closed, mas existe **race entre a deleção do nonce
(`:401`) e o avanço do mark (`:407`)**: um atacante com `(SignedState, nonce)`
capturado do lote evicted pode dar replay nessa janela — `validateState()` (`:242`)
passa (nonce já não está no Map) antes do mark subir. Além disso, o mecanismo usa o
**timestamp embutido** (`:396`), não um "first-seen" rastreado pelo server →
vulnerável a **clock-skew**. Com cap 100k e eviction de 10%, o mark sobe em saltos
discretos, deixando janelas potenciais de minutos.
**Evidência:** `StateSignature.ts:386-409, 242, 150-152`.
**Severidade:** 🟠 (explorável, mas exige captura prévia de um SignedState válido).
**Fix:** advancar o mark **antes** de deletar; usar contador monotônico
(`counter:random:mac`) em vez de timestamp; ou rastrear first-seen no server.

### 🟡 FP-2 — `LiveAuthContext` permite provider não-freezado  ✅ CORRIGIDO (2026-06-10)
> **Fix:** `LiveAuthManager` agora **normaliza** todo contexto autenticado via
> `freezeAuthContext()` — se a `session` não estiver frozen (provider retornou
> objeto literal), re-wrappa num `AuthenticatedContext` (que faz deep-freeze).
> `AuthenticatedContext` real passa direto (fast-path). Fecha a escalada de RBAC
> via `$auth.session.roles.push('admin')`. `LiveAuthManager.ts:freezeAuthContext`.
> **Testes:** `__tests__/auth/provider-freeze-normalization.test.ts` (3). Sanity TDD:
> falhava antes (push de role funcionava).

O freeze está correto em `AuthenticatedContext`, mas a interface `LiveAuthProvider`
permite **retornar qualquer objeto** `LiveAuthContext`. Não há validação
`instanceof AuthenticatedContext` em `LiveAuthManager.authenticate()` nem em
`LiveServer.ts:358`. Um provider que devolve objeto literal **sem freeze** reabre o
bug #2 ($auth.session mutável). Todos os exemplos do repo usam corretamente.
**Evidência:** `LiveAuthManager.ts:112,139`, `LiveServer.ts:358`, `LiveAuthContext.ts:27-36`.
**Fix:** normalizar/wrappar o retorno do provider num `AuthenticatedContext` (freeze
forçado) dentro do `authenticate()`.

### ⚪ FP-3 — AES-256-CBC sem autenticação  ✅ CORRIGIDO (2026-06-10)
> **Fix:** a cripto opcional do state migrou de **AES-256-CBC → AES-256-GCM** (AEAD).
> Agora o **auth tag** detecta qualquer tampering do ciphertext no decrypt (CBC era
> malleável/não-autenticado). Wire: `iv:tag:ciphertext` (IV 12B, tag 16B).
> `StateSignature.ts:195-201,279-286`. **Testes:** `StateSignature.encryption.test.ts`
> (+3: formato GCM, tampering de ciphertext e de tag → throw).
A cripto opcional do state usa **CBC**, que não autentica → tampering do ciphertext
não é detectado (o HMAC assina o *plaintext*, mas a combinação não é AEAD).
**Fix:** AES-256-GCM ou `HMAC(ciphertext)`.

---

## 3. O que precisa mudar

| Prio | Item | Detalhe |
|---|---|---|
| ✅ | ~~Fechar a janela de race do nonce~~ | FP-1 — VERIFICADO (sem race; síncrono) + endurecido (mark antes do delete). |
| ✅ | ~~Forçar `AuthenticatedContext` no `authenticate()`~~ | FP-2 — CORRIGIDO via `freezeAuthContext()`. |
| 🟡 | Documentar footgun de referência em `setState` | Nested updates completos; não passar `room.state`/`component.state` por referência — usar spread. |
| 🟡 | Exportar stats do rate limiter | `getStats()` com drops por conexão e global (hoje drops são silenciosos). |
| ⚪ | `try/catch` no `structuredClone` do `deepAssign` | Fallback gracioso para tipos não-serializáveis. `deepDiff.ts:160-166` |

---

## 4. Ideias de melhoria

| Impacto | Ideia |
|---|---|
| 🟠 | **Proxy recursivo de state opt-in** — detectar mutações em qualquer profundidade (resolve FP-1 de `01`). Trade-off: perf; ativar via `$options`. |
| 🟡 | **Versão de protocolo binário** — byte de versão nos frames p/ evoluir formato sem quebrar clients. |
| 🟡 | **Nonce monotônico** (`counter:random:mac`) — simplifica eviction e mata clock-skew. |
| 🟡 | **Detecção de circular no msgpack do core** — já existe no `RoomCodec`; garantir paridade em todos os encoders. |
| ⚪ | **`onEventError(error, eventName)` em `LiveRoom`** — app loga/alerta falhas de broadcast. |

---

## 5. Arquivos-chave

`auth/{LiveAuthContext,LiveAuthManager,types}.ts` · `security/{StateSignature,sanitize}.ts` ·
`server/LiveServer.ts` · `cluster/{index,types}.ts` · `connection/{RateLimiter,WebSocketConnectionManager}.ts` ·
`upload/FileUploadManager.ts` · `monitoring/PerformanceMonitor.ts` · `debug/LiveLogger.ts` · `build/index.ts`.
