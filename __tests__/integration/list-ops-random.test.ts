// #50: 5.000 rodadas de trocas ao acaso numa lista. Depois de cada envio, todo navegador ligado
// tem de estar igual ao servidor, inclusive quando a action altera itens no lugar, quando um
// segundo navegador entra no meio e quando vários envios do mesmo instante viram um só.
import { expect, it } from 'vitest'
import { SentLists } from '../../packages/core/src/utils/listSync'
import { applyDelta } from '../../packages/client/src/state'

interface Item {
  id: number | string
  text: string
  n: number
}
type State = { items: Item[] }

function rng(seed: number) {
  let s = seed
  return () => {
    s = (s * 1664525 + 1013904223) % 4294967296
    return s / 4294967296
  }
}

it.each([1, 2, 3, 4, 5])('trocas ao acaso, semente %i', (seed) => {
  const rand = rng(seed)
  const pick = (n: number) => Math.floor(rand() * n)
  let nextId = 0
  const item = (): Item => ({ id: rand() < 0.2 ? `s${nextId++}` : nextId++, text: `t${pick(1000)}`, n: pick(5) })

  const server: State = { items: Array.from({ length: 5 + pick(20) }, item) }
  const sent = new SentLists(() => true)
  const wire = () => JSON.parse(JSON.stringify(server)) as State
  /** Navegadores ligados: cada um com o que recebeu. */
  const browsers: State[] = [wire()]
  let stale = 0
  let whole = 0
  let ops = 0

  /** O estado inteiro vai para um navegador (entrada, ou pedido dele). */
  const sendWhole = (index: number | null) => {
    if (index === null) browsers.push(wire())
    else browsers[index] = wire()
    sent.check(server as unknown as Record<string, unknown>)
  }
  /** Uma ou mais reatribuições no mesmo instante: só a última é serializada. */
  const emit = (times: number) => {
    let delta: unknown
    for (let i = 0; i < times; i++) {
      if (i > 0) mutateInPlace()
      server.items = [...server.items]
      delta = { items: sent.wrap('items', server.items) }
    }
    const text = JSON.stringify(delta)
    if (text.includes('$list')) ops++
    else whole++
    browsers.forEach((browser, index) => {
      let asked = false
      browsers[index] = applyDelta(browser, JSON.parse(text), () => {
        asked = true
      })
      if (asked) {
        stale++
        sendWhole(index)
      }
    })
  }
  function mutateInPlace() {
    const list = server.items
    const at = pick(Math.max(1, list.length))
    switch (pick(8)) {
      case 0:
        list.push(item())
        break
      case 1:
        if (list.length > 1) list.splice(at, 1)
        break
      case 2:
        if (list[at]) list[at].text = `t${pick(1000)}`
        break
      case 3:
        // Volta um valor antigo: o caso em que comparar com o objeto vivo se engana.
        if (list[at]) list[at].n = pick(2)
        break
      case 4:
        list.reverse()
        break
      case 5:
        list.splice(at, 0, item())
        break
      case 6:
        if (list.length > 2) list.push(...list.splice(0, 1))
        break
      default:
        if (list[at]) list[at] = { ...list[at], n: pick(5) }
    }
  }

  for (let round = 0; round < 5000; round++) {
    const changes = pick(4)
    for (let i = 0; i < changes; i++) mutateInPlace()
    const dice = rand()
    if (dice < 0.05) {
      // Alguém entra, ou pede o estado, com alterações ainda não enviadas.
      sendWhole(browsers.length < 3 ? null : pick(browsers.length))
      continue
    }
    if (dice < 0.08) {
      // Outro caminho mexeu na lista do navegador (escrita dele, delta binário).
      sent.forget('items')
    }
    if (dice > 0.97) server.items = Array.from({ length: pick(30) }, item)
    emit(1 + (rand() < 0.2 ? pick(3) : 0))
    for (const browser of browsers) expect(browser).toEqual(wire())
  }
  // O teste só vale se exercitou os dois caminhos, e nenhum navegador precisou pedir socorro.
  expect(ops).toBeGreaterThan(1000)
  expect(whole).toBeGreaterThan(100)
  expect(stale).toBe(0)
})
