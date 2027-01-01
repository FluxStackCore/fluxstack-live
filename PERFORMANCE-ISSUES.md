# FluxStack Live - Performance Bottlenecks

Encontrados durante stress test com 1000 clientes simultâneos.

## Situacao hoje (2027-01-01)

As medidas e o codigo citado em "Problemas identificados" sao da epoca do stress test.

| Problema | Hoje |
|---|---|
| 1. `JSON.stringify()` por cliente no broadcast | Resolvido: serializa uma vez por evento |
| 2. Sem batching | Resolvido dentro de um tick, tambem em singletons (#81). Entre actions separadas, nao |
| 3. Stringify duplicado na validacao do estado da sala | Resolvido |
| 4. Sem backpressure no outgoing | Resolvido: a conexao e encerrada (1008) acima de 16 MB parados |
| 5. O(n^2) com room compartilhada | Design: o numero de envios continua sendo membros x eventos |
| `setState()` com arrays de conteudo igual | Resolvido na maior parte (#82), ver "Otimizacoes pendentes" |

## Benchmark de referencia (dev server, single-thread)

| Clientes | Room    | Connect | Mount      | Actions    | Total  |
|----------|---------|---------|------------|------------|--------|
| 20       | shared  | 14ms    | 8ms        | 10ms (2000 req/s) | ~50ms  |
| 200      | shared  | 308ms   | 491ms (407/s) | 907ms (221 req/s) | 1.8s   |
| 1000     | shared  | 2.6s    | 17.3s (58/s) | 22.7s (44 req/s) | 37s    |

Degradacao: 200 -> 1000 clientes = throughput cai 5x (221 -> 44 req/s)

## Benchmark comparativo: sala compartilhada vs salas isoladas (1000 clientes, 8 workers)

| Metrica         | Sala compartilhada | Salas isoladas | Diferenca |
|-----------------|-------------------|----------------|-----------|
| Mount           | 14.6s (62/s)      | 134ms (7179/s) | **115x mais rapido** |
| Actions         | 16.2s (56/s)      | 140ms (6871/s) | **122x mais rapido** |
| Total           | 30.9s             | 989ms          | **31x mais rapido** |
| Throughput      | 32 clients/s      | 1011 clients/s | **31x** |

**Conclusao:** O broadcast O(n^2) eh o gargalo dominante. Com salas isoladas (sem broadcast), o servidor processa 6871 req/s vs 56 req/s com sala compartilhada.

## Problemas identificados

### 1. JSON.stringify() por cliente no broadcast (CRITICO)

**Arquivo:** `packages/core/src/rooms/LiveRoomManager.ts:219`

```typescript
// broadcastToRoom() - linha 219
for (const [componentId, member] of room.members) {
  member.ws.send(JSON.stringify({
    ...message,
    componentId  // <-- spread + stringify POR CLIENTE
  }))
}
```

Com 1000 clientes na mesma sala, cada action gera 999 chamadas a `JSON.stringify()` com spread de objeto. A unica razao do spread eh adicionar `componentId` ao payload.

**Impacto:** O(n) serializacoes por evento. 1000 actions x 999 stringifies = ~1M serializacoes.

**Singleton ja tem fix:** `ComponentRegistry.ts:256` serializa ONCE e reutiliza o mesmo string para todos os clients. O LiveRoomManager deveria fazer o mesmo.

### 2. Sem batching/throttling de broadcasts (ALTO)

**Arquivos:** `LiveRoomManager.ts`, `ComponentRegistry.ts`

Nao existe nenhum mecanismo de:
- Debounce de state updates (N updates rapidos = N broadcasts)
- Batching de mensagens (agrupar varios eventos num envio so)
- Throttle de broadcast rate (pode floodar clients)

O `ConnectionManager` ate tem `messageQueues` mas nunca sao usadas para batching.

### 3. State validation stringify duplicado (MEDIO)

**Arquivo:** `LiveRoomManager.ts:181`

```typescript
setRoomState(roomId, updates, excludeComponentId) {
  const stateSize = Buffer.byteLength(JSON.stringify(newState), 'utf8')  // stringify #1
  // ... depois chama broadcastToRoom que faz stringify #2 por cliente
}
```

O state eh serializado pra validacao de tamanho, e depois serializado novamente dentro do broadcastToRoom. Poderia reutilizar o resultado.

### 4. Sem backpressure no outgoing (MEDIO)

**Arquivo:** `RateLimiter.ts`

Rate limiting so existe para mensagens INCOMING (client -> server). Nao ha controle de outgoing (server -> client). Um cliente lento nao bloqueia o broadcast (Bun bufferiza), mas pode causar uso excessivo de memoria.

### 5. O(n^2) com room compartilhada (DESIGN)

Com N clientes na mesma sala, cada action causa N-1 broadcasts. Se todos os N clientes enviam actions, o total eh N * (N-1) = O(n^2) mensagens WebSocket. Esse eh o problema fundamental de performance.

**Comparacao necessaria:** Testar com salas isoladas (1 client por sala) para confirmar que o gargalo eh o broadcast e nao overhead geral do servidor.

## Otimizacoes aplicadas

### ✅ 1. Serialize once, send many (APLICADO)

- `LiveRoomManager.broadcastToRoom()` — serializa 1x e usa string-splice para injetar componentId por cliente
- `ComponentRegistry.broadcastToRoom()` — serializa 1x, reutiliza o mesmo string para todos os clients

### ✅ 2. Microtask batching de STATE_DELTA (APLICADO)

- `WsSendBatcher` junta os deltas do mesmo componente e envia 1 STATE_DELTA por microtask
- Evita emissoes duplicadas quando multiplas propriedades sao alteradas no mesmo tick sincrono
- Ex: `this.state.count++; this.state.lastAction = 'x'` agora emite 1 STATE_DELTA com `{count, lastAction}` em vez de 2

- Singletons tambem (#81): 1 mensagem por tick para cada conexao, escrita em JSON uma vez para todas, e no cluster 1 gravacao e 1 publicacao

Uma action que escreve 10 vezes num singleton, servidor Bun e sockets de verdade na mesma maquina:

| Clientes | `ws.send()` | CPU do servidor | Ate todos receberem (mediana) |
|---|---|---|---|
| 100 | 1.001 -> 101 | 2,5 ms -> 0,4 ms | 3,9 ms -> 0,9 ms |
| 1000 | 10.001 -> 1.001 | 29,8 ms -> 3,9 ms | 41,9 ms -> 7,7 ms |

Com uma escrita so o numero de envios e o mesmo, e a CPU sobe de 10 a 15% (a mensagem passa pela fila da conexao).

### ✅ 3. Reutilizar stringify da validacao (APLICADO)

- `LiveRoomManager.setRoomState()` — resultado do `JSON.stringify(newState)` armazenado em variavel para reuso

### ✅ 4. Fire-and-forget actions ($fire) (APLICADO)

- `LiveComponentHandle.fire()` em `packages/client/src/component.ts` — envia CALL_ACTION com `expectResponse: false`, sem criar pendingRequest/Promise/timeout
- `useLiveComponent.$fire()` em `packages/react/src/hooks/useLiveComponent.ts` — expoe fire-and-forget no proxy React
- Server ja suportava: `ComponentRegistry.handleMessage()` retorna `null` quando `!message.expectResponse`, LiveServer nao envia ACTION_RESPONSE
- Uso: `tank.$fire('sendInput', input)` em vez de `tank.sendInput(input)` (que usava `sendMessageAndWait`)

### Resultado pos-otimizacao (1000 clientes, 8 workers, sala compartilhada)

| Metrica | Antes | Depois | Diferenca |
|---------|-------|--------|-----------|
| Mount   | 14.6s (62/s) | 14.2s (67/s) | ~8% melhor |
| Actions | 16.2s (56/s) | 20.3s (47/s) | Dentro do ruido |
| Total   | 30.9s | 33.2s | Sem melhora significativa |

**Conclusao:** As otimizacoes de serializacao reduzem CPU por mensagem, mas o gargalo dominante continua sendo o **volume O(n^2) de mensagens**. Com N=1000, cada action gera ~999 chamadas `ws.send()` via RoomEventBus, totalizando ~1M sends. A serializacao representa <5% do tempo total.

### ✅ 5. Broadcast direto na sala (APLICADO)

- `this.$room(...).emit()` e `.setState()` mandam o evento e a mudanca de estado a cada membro, serializados uma vez, sem passar por um handler por componente
- So cresce com os membros o padrao antigo, em que cada componente ouve o evento e chama `setState()`: N handlers, N diffs e N STATE_DELTA por evento. Quando o dado e da sala, leia o estado da sala no navegador em vez de copia-lo para cada componente

### ✅ 6. Backpressure no outgoing (APLICADO)

- WebSocket (Elysia, Express e Fastify): acima de `MAX_WS_BUFFERED_BYTES` (16 MB) parados para um cliente que nao le, a conexao e encerrada com 1008, e ele volta com o estado inteiro. SSE e HTTP polling encerram do mesmo jeito, com limites proprios

### ✅ 7. Arrays com conteudo igual nao vao de novo (APLICADO, #82)

- `setState({ powerups: [...] })` com o mesmo conteudo nao envia nada, tambem para `[]` e para arrays dentro de objetos. Uma lista com `id` que nao mudou tambem nao gera mais a mensagem vazia (`{"$list":{"len":2}}`)
- A comparacao e com o texto do ultimo envio, e nao com o estado: alterar um item no lugar e atribuir uma copia continua funcionando
- O texto comparado e o mesmo que vai na mensagem. Mediana por `setState` com envio, um cliente:

| Lista no topo do estado | Node, muda 1 item | Node, igual | Bun, muda 1 item | Bun, igual | Bytes quando igual |
|---|---|---|---|---|---|
| 100 numeros | 0,012 -> 0,013 ms | 0,012 -> 0,012 ms | 0,008 -> 0,005 ms | 0,006 -> 0,003 ms | 367 -> 0 |
| 10.000 numeros | 0,27 -> 0,28 ms | 0,24 -> 0,24 ms | 0,35 -> 0,16 ms | 0,34 -> 0,14 ms | 48.965 -> 0 |
| 1.000 objetos sem `id` | 0,41 -> 0,42 ms | 0,42 -> 0,40 ms | 0,46 -> 0,29 ms | 0,46 -> 0,27 ms | 48.858 -> 0 |
| 10.000 objetos sem `id` | 4,8 -> 5,0 ms | 4,8 -> 5,0 ms | 5,1 -> 3,5 ms | 5,1 -> 3,5 ms | 507.858 (acima de 64 KB, vai sempre) |
| 10.000 objetos com `id` | 7,4 -> 7,5 ms | 7,4 -> 7,5 ms | 6,4 -> 6,1 ms | 6,3 -> 6,0 ms | 100 -> 0 |

- Num objeto com um array pequeno dentro, o custo a mais e fixo: ate 3 us por mensagem
- Memoria: o texto de cada array sem `id` ja atribuido depois do mount, ate 64 KB cada. 100 numeros: +0,6 KB por componente; 100 objetos: +4,6 KB

## Otimizacoes pendentes (ordem de impacto)

### 1. Deduplicacao entre actions separadas (ALTO)

Quando 10 actions chegam juntas, cada uma e uma mensagem do navegador e um tick do servidor: cada uma envia a sua mudanca a todos os membros. Juntar as de uma janela curta (16 ms, por exemplo) trocaria latencia por volume, e teria de ser uma opcao.

### 2. Arrays iguais que ainda vao (BAIXO)

- A primeira atribuicao de cada array depois do mount, da retomada ou de alguem entrar num singleton
- Arrays sem `id`, ou dentro de um objeto, com mais de 64 KB em JSON. Uma lista do topo do estado com `id` nos itens nao tem limite
- Arrays dentro de um campo cuja mudanca tem mais de 8 objetos, como um mapa de jogadores com o inventario de cada um
- Num singleton em cluster, o que e publicado aos outros servidores e vai aos clientes deles
- O estado das salas, que compara arrays por referencia
- `STATE_SIGNATURE`: a atribuicao de um array igual ainda agenda a renovacao da assinatura, no maximo uma por `renewInterval` (1 s), com o estado inteiro
