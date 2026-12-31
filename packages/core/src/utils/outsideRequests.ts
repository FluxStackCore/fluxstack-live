import { AsyncResource } from 'async_hooks'

const startup = new AsyncResource('fluxstack-live')

/**
 * Roda fora do pedido em andamento. Um timer enxerga o `AsyncLocalStorage` de quem o ligou: o que limpa as conexões de
 * todos rodaria os hooks de uma pessoa (`onDisconnect`, `onDestroy`) com o login ou o id do pedido de outra.
 */
export const outsideRequests = <T>(run: () => T): T => startup.runInAsyncScope(run)
