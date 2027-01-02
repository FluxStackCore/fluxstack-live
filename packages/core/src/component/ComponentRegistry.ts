// @fluxstack/live - Component Registry
//
// Enhanced component registry with lifecycle management, health monitoring,
// state signing, singleton support, and auto-discovery.

import type { AnyLiveComponent, LiveComponentClass, LiveComponentConstructorOptions } from './LiveComponent'
import { clientWritableFields, EMIT_OVERRIDE_KEY, inheritsSetValue, isFieldWrite } from './LiveComponent'
import { STATE_DELTA_HOOK_KEY } from './managers/ComponentMessaging'
import { SignedStateRenewer } from './SignedStateRenewer'
import { internals } from './internals'
import { withReservedId } from './context'
import type { GenericWebSocket, LiveWSData } from '../transport/types'
import { assertJson, queuePreSerialized, sendImmediate, SharedDelta } from '../transport/WsSendBatcher'
import type {
  LiveMessage,
  LiveMessageType,
  BroadcastMessage,
  ComponentDefinition,
  RegistryClientMessage,
} from '../protocol/messages'
import { isRecord } from '../protocol/validation'
import { MAX_MESSAGE_SIZE } from '../protocol/constants'
import { ANONYMOUS_CONTEXT } from '../auth/LiveAuthContext'
import type { LiveAuthManager } from '../auth/LiveAuthManager'
import type { StateSignatureManager, SignedState } from '../security/StateSignature'
import { SIGNED_PATCHES_LIMITS, SignedPatches } from '../security/SignedPatches'
import type { PerformanceMonitor } from '../monitoring/PerformanceMonitor'
import { liveLog, liveWarn, registerComponentLogging, unregisterComponentLogging } from '../debug/LiveLogger'
import type {
  IClusterAdapter,
  ClusterActionRequest,
  ClusterActionResponse,
  ClusterSingletonOwner,
} from '../cluster/types'
import { generateId as defaultGenerateId } from '../utils/generateId'
import type { ActionCaller } from './managers/ActionSecurityManager'
import type { LiveAuthContext } from '../auth/types'
import { AuthenticatedContext } from '../auth/LiveAuthContext'
import { deepAssign } from '../utils/deepDiff'
import { errorMessage, toError } from '../utils/errors'
import { errorCode, isLiveError, LiveError, type AnyLiveErrorCode } from '../protocol/errors'
import { logError, logWarn } from '../debug/log'

export interface ComponentMetadata {
  id: string
  name: string
  version: string
  mountedAt: Date
  lastActivity: number
  state: 'mounting' | 'active' | 'inactive' | 'error' | 'destroying'
  healthStatus: 'healthy' | 'degraded' | 'unhealthy'
  dependencies: string[]
  services: Map<string, unknown>
  metrics: ComponentMetrics
  migrationHistory: StateMigration[]
}

export interface ComponentMetrics {
  renderCount: number
  actionCount: number
  errorCount: number
  averageRenderTime: number
  memoryUsage: number
  lastRenderTime?: number
}

export interface StateMigration {
  fromVersion: string
  toVersion: string
  migratedAt: Date
  success: boolean
  error?: string
}

/**
 * Opções do construtor, sem chaves `undefined`: a assinatura que o dev escreve
 * (`options?: { room?: string }`) vale também com `exactOptionalPropertyTypes`.
 */
function constructorOptions(
  options: { room?: string | undefined; userId?: string | undefined } | undefined,
): LiveComponentConstructorOptions | undefined {
  if (!options) return undefined
  const result: LiveComponentConstructorOptions = {}
  if (options.room !== undefined) result.room = options.room
  if (options.userId !== undefined) result.userId = options.userId
  return result
}

/** Envolve a execução de cada action: medir, registrar erros, criar um contexto. Precisa chamar `run` e devolver o que ele devolve. */
export type WrapAction = (
  /** `action` é `(rejected)` se o navegador pediu um nome fora de `publicActions`, ou gravar um campo fora de `updatableFields`. */
  call: { component: string; action: string },
  run: () => Promise<unknown>,
) => Promise<unknown>

/** Um pedido do navegador que não foi atendido. */
export interface LiveRefusal {
  code: AnyLiveErrorCode
  message: string
  component: string
  /** A action ou o campo; ausente na montagem. */
  name?: string | undefined
}

export interface ComponentRegistryDeps {
  authManager: LiveAuthManager
  stateSignature: StateSignatureManager
  performanceMonitor: PerformanceMonitor
  cluster?: IClusterAdapter | undefined
  generateId?: (() => string) | undefined
  wrapAction?: WrapAction | undefined
  onRefused?: ((refusal: LiveRefusal) => void) | undefined
  /** Maior mensagem que o servidor aceita: a retomada precisa caber nela. */
  maxMessageSize?: number | undefined
}

/** Remote singleton proxy — represents a singleton owned by another server instance. */
interface RemoteSingletonEntry {
  componentName: string
  componentClass: LiveComponentClass
  /** Id que os clientes daqui conhecem. Não muda quando o dono muda. */
  componentId: string
  ownerInstanceId: string
  /** Id da instância no dono atual. */
  ownerComponentId: string
  lastState: Record<string, unknown>
  connections: Map<string, GenericWebSocket>
  uses: Map<string, number>
}

/** Singleton desta instância. */
interface LocalSingletonEntry {
  instance: AnyLiveComponent
  connections: Map<string, GenericWebSocket>
  /** Usos por conexão: a mesma página pode montar o singleton mais de uma vez. */
  uses: Map<string, number>
  /**
   * A última mudança de estado posta nas filas, que recebe as seguintes até alguém a enviar. Fecha (`seal`) antes
   * de outra mensagem e de alguém entrar ou sair: quem entra já a tem no estado inteiro que recebe.
   */
  outgoing?: SharedDelta
}

/** Quanto um mount espera por uma posse que está mudando de mãos, ou pelo primeiro estado do dono. */
const ACQUIRE_TIMEOUT_MS = 5000

/** De quanto em quanto tempo um servidor confere se o dono dos singletons que ele repassa ainda é o mesmo. */
const OWNER_CHECK_MS = 5000

type AcquiredSingleton =
  | { claimed: true; recovered: unknown }
  | { claimed: false; owner: ClusterSingletonOwner; state: Record<string, unknown> }

interface EarlyDelta {
  componentId: string
  instanceId: string
  delta: unknown
}

/** Registra mais um uso da conexão. `true` se é o primeiro. */
function addUse(uses: Map<string, number>, connId: string): boolean {
  const count = uses.get(connId) ?? 0
  uses.set(connId, count + 1)
  return count === 0
}

/** Desfaz um uso (ou todos, na desconexão). `true` se a conexão saiu de vez. */
function dropUse(uses: Map<string, number>, connId: string, all: boolean): boolean {
  const count = uses.get(connId)
  if (count === undefined) return false
  if (!all && count > 1) {
    uses.set(connId, count - 1)
    return false
  }
  return uses.delete(connId)
}

/**
 * Log de erros que antes eram engolidos em silêncio (`catch {}`).
 * Hooks de lifecycle e persistência do cluster não derrubam o fluxo,
 * mas a falha precisa aparecer no log.
 */
function logSwallowed(context: string): (err: unknown) => void {
  return (err: unknown) => {
    const msg = errorMessage(err)
    logError(`[LiveComponents] ${context} failed: ${msg}`)
  }
}

/** Campo limpo com `undefined` some no JSON, e a retomada traria de volta o valor padrão: vai como `null`. */
function withClearedFields(state: object, defaultState: object | undefined): Record<string, unknown> {
  const signed: Record<string, unknown> = { ...state }
  for (const [key, value] of Object.entries(defaultState ?? {})) {
    if (value !== undefined && key in signed && signed[key] === undefined) signed[key] = null
  }
  return signed
}

const MAX_REFUSED_WRITES_LOGGED = 200

/** Sem mudança por esse tempo, o que se guarda para mandar remendos da assinatura é esquecido. */
const PATCH_BASE_IDLE_MS = 60_000

/** A linha a escrever na classe para liberar `field`, com o que a lista já tem. */
function fieldsLine(
  list: 'updatableFields' | 'mountFields',
  current: readonly string[] | '*' | undefined,
  field: string,
) {
  const fields = [...(Array.isArray(current) ? current : []), field].map((name) => `'${name}'`)
  return `static ${list} = [${fields.join(', ')}] as const`
}

export class ComponentRegistry {
  private components = new Map<string, AnyLiveComponent>()
  private definitions = new Map<string, ComponentDefinition<Record<string, unknown>>>()
  private metadata = new Map<string, ComponentMetadata>()
  private rooms = new Map<string, Set<string>>()
  private wsConnections = new Map<string, GenericWebSocket>()
  private autoDiscoveredComponents = new Map<string, LiveComponentClass>()
  private healthCheckInterval?: ReturnType<typeof setInterval>
  private singletons = new Map<string, LocalSingletonEntry>()
  /** As conexões de cada singleton daqui, pelo id dele: consultado a cada envio de uma sala. */
  private readonly connectionsById = new Map<string, LocalSingletonEntry['connections']>()
  private remoteSingletons = new Map<string, RemoteSingletonEntry>()
  /** Com cluster, criar um singleton espera a rede: quem chega no meio aguarda o primeiro. */
  private creatingSingletons = new Map<string, Promise<void>>()
  /** Posse sendo devolvida depois que a última conexão saiu: quem monta espera, senão seria recusado por ela. */
  private releasingSingletons = new Map<string, Promise<void>>()
  /** Deltas que chegam enquanto o estado do dono está sendo lido, e que ele pode não trazer. */
  private earlyDeltas = new Map<string, EarlyDelta[]>()
  private ownerCheckInterval?: ReturnType<typeof setInterval>
  private stopped = false
  private cluster?: IClusterAdapter | undefined
  /** Conexões cuja limpeza já passou: o que fosse criado nelas nunca mais sairia. */
  private closedConnections = new WeakSet<GenericWebSocket>()

  private authManager: LiveAuthManager
  private stateSignature: StateSignatureManager
  private performanceMonitor: PerformanceMonitor
  private _generateId?: (() => string) | undefined
  private wrapAction?: WrapAction | undefined
  private onRefused?: ((refusal: LiveRefusal) => void) | undefined

  /**
   * Renovação throttled do signedState (ver `SignedStateRenewer`). Sem ela a
   * re-hidratação voltava ao snapshot do mount.
   */
  private signatureRenewer: SignedStateRenewer
  /** Por componente: nome usado em `__componentName`, última versão assinada e dono do estado. */
  private signatureMeta = new Map<string, { name: string; version: number; owner: string | undefined }>()
  /** Só com `stateSignature.renewAsPatch`. */
  private signedPatches: SignedPatches | null = null
  /** Por componente, quem respondeu se aceita renovações como remendo. */
  private patchChoices = new Map<string, WeakMap<GenericWebSocket, boolean>>()
  /** Avisos de desenvolvimento já dados (`componente.campo`). */
  private warnedProps = new Set<string>()

  constructor(deps: ComponentRegistryDeps) {
    this.authManager = deps.authManager
    this.stateSignature = deps.stateSignature
    this.performanceMonitor = deps.performanceMonitor
    this.cluster = deps.cluster
    this._generateId = deps.generateId
    this.wrapAction = deps.wrapAction
    this.onRefused = deps.onRefused

    // `renewInterval` pode faltar em mocks de StateSignatureManager -> desligado.
    const renewInterval: unknown = (deps.stateSignature as { renewInterval?: unknown }).renewInterval
    this.signatureRenewer = new SignedStateRenewer({
      intervalMs: typeof renewInterval === 'number' ? renewInterval : 0,
      renew: (componentId) => this.renewSignedState(componentId),
    })

    if (deps.stateSignature.renewsAsPatch) {
      // Metade: a retomada leva também o resto da mensagem, e o texto cresce entre uma renovação e outra.
      const maxTextBytes = Math.min(SIGNED_PATCHES_LIMITS.maxTextBytes, (deps.maxMessageSize ?? MAX_MESSAGE_SIZE) / 2)
      this.signedPatches = new SignedPatches({ ...SIGNED_PATCHES_LIMITS, maxTextBytes })
    }

    this.setupHealthMonitoring()
    this.setupClusterHandlers()
  }

  /** Set up handlers for incoming cluster messages (deltas, forwarded actions). */
  private setupClusterHandlers(): void {
    if (!this.cluster) return

    // Uma aba que só assiste não chama nada: sem isto ela ficaria parada num dono que já não existe.
    this.ownerCheckInterval = setInterval(() => {
      for (const name of this.remoteSingletons.keys()) {
        this.followOwner(name).catch(logSwallowed('cluster.followOwner'))
      }
    }, OWNER_CHECK_MS)

    // Handle incoming state deltas from other instances (for remote singletons)
    this.cluster.onDelta((componentId, componentName, delta, instanceId) => {
      this.earlyDeltas.get(componentName)?.push({ componentId, instanceId, delta })
      const remote = this.remoteSingletons.get(componentName)
      if (!remote) return
      // O dono antigo pode continuar publicando depois de perder a posse, e com o mesmo id: confere os dois.
      if (remote.ownerComponentId !== componentId || remote.ownerInstanceId !== instanceId) {
        this.followOwner(componentName).catch(logSwallowed('cluster.followOwner'))
        return
      }

      // Apply delta to local cache
      this.applyRemoteDelta(remote.componentClass, remote.lastState, delta)

      // Forward STATE_DELTA to all local WebSocket connections interested in this singleton
      const message = JSON.stringify({
        type: 'STATE_DELTA',
        componentId: remote.componentId,
        payload: { delta },
      })
      const dead: string[] = []
      for (const [connId, ws] of remote.connections) {
        if (ws.readyState === 1) {
          try {
            ws.send(message)
          } catch {
            dead.push(connId)
          }
        } else {
          dead.push(connId)
        }
      }
      for (const connId of dead) remote.connections.delete(connId)
    })

    // Handle ownership loss (split-brain detection during heartbeat)
    this.cluster.onOwnershipLost((componentName: string) => {
      const singleton = this.singletons.get(componentName)
      if (!singleton) return

      // Não grava o estado: o que está guardado já é o do novo dono. Os clientes daqui passam a ver o dele.
      const { instance, connections, uses } = singleton
      const lastState = JSON.parse(JSON.stringify(instance.getSerializableState())) as Record<string, unknown>
      for (const ws of connections.values()) ws.data?.components?.delete(instance.id)
      this.cleanupComponent(instance.id)
      this.singletons.delete(componentName)
      this.connectionsById.delete(instance.id)
      // Para os clientes daqui, a mudança pendente já está em `lastState`. No cluster ela não entra mais.
      singleton.outgoing?.seal()
      this.remoteSingletons.set(componentName, {
        componentName,
        componentClass: instance.constructor as LiveComponentClass,
        componentId: instance.id,
        ownerInstanceId: '',
        ownerComponentId: '',
        lastState,
        connections,
        uses,
      })
      this.followOwner(componentName).catch(logSwallowed('cluster.followOwner'))
    })

    // Handle forwarded actions from other instances (we are the singleton owner)
    this.cluster.onActionForward(async (request: ClusterActionRequest): Promise<ClusterActionResponse> => {
      try {
        // Split-brain protection: verify we still own this singleton before executing
        const stillOwner = await this.cluster!.verifySingletonOwnership(request.componentName)
        // Com a posse e sem a instância: ela acabou de sair daqui, ou ainda está sendo criada.
        if (!stillOwner || this.singletons.get(request.componentName)?.instance.id !== request.componentId) {
          return {
            success: false,
            error: 'OWNERSHIP_LOST: this instance no longer owns the singleton',
            code: 'OWNERSHIP_LOST',
            notRun: true,
            requestId: request.requestId,
          }
        }

        if (request.property !== undefined) {
          this.updateProperty(request.componentId, request.property, request.payload)
          return { success: true, requestId: request.requestId }
        }

        // Identidade do usuário que originou a chamada na outra instância.
        // Sem ela, a action seria autorizada como anônima (nunca com o $auth do singleton).
        const callerAuth: LiveAuthContext = request.callerSession
          ? new AuthenticatedContext(request.callerSession)
          : ANONYMOUS_CONTEXT
        const result = await this.executeAction(request.componentId, request.action, request.payload, {
          connectionId: request.callerConnectionId,
          auth: callerAuth,
        })
        return { success: true, result, requestId: request.requestId }
      } catch (error) {
        return {
          success: false,
          error: errorMessage(error),
          code: errorCode(error, 'ACTION_FAILED'),
          requestId: request.requestId,
        }
      }
    })
  }

  private setupHealthMonitoring(): void {
    this.healthCheckInterval = setInterval(() => this.performHealthChecks(), 30000)
  }

  registerComponent<TState extends Record<string, unknown>>(definition: ComponentDefinition<TState>) {
    // O Map guarda definições heterogêneas: o initialState é espalhado junto
    // das props do cliente, então o TState concreto é apagado aqui.
    this.definitions.set(definition.name, definition as unknown as ComponentDefinition<Record<string, unknown>>)
    liveLog('lifecycle', null, `Registered component: ${definition.name}`)
  }

  registerComponentClass(name: string, componentClass: LiveComponentClass) {
    this.assertRulesMatchActions(name, componentClass)
    this.warnAboutMistakes(name, componentClass)
    this.autoDiscoveredComponents.set(name, componentClass)
  }

  /**
   * Componentes com estado e sem `updatableFields` nem `mountFields`: até a 0.12 o navegador
   * gravava qualquer campo deles. Quem atualiza vê a lista inteira ao ligar, e não um campo
   * recusado por vez.
   */
  undeclaredClientWrites(): string[] {
    const classes = new Map<string, LiveComponentClass>(this.autoDiscoveredComponents)
    for (const [name, definition] of this.definitions) classes.set(name, definition.component)
    return [...classes]
      .filter(
        ([, componentClass]) =>
          componentClass.updatableFields === undefined &&
          componentClass.mountFields === undefined &&
          Object.keys(componentClass.defaultState ?? {}).some((field) => !field.startsWith('$')),
      )
      .map(([name]) => name)
  }

  /** O que liga sem erro e só falha quando alguém usa a tela. */
  private warnAboutMistakes(name: string, componentClass: LiveComponentClass): void {
    const methods = componentClass.prototype as unknown as Record<string, unknown>
    const missing = (componentClass.publicActions ?? []).filter((action) => typeof methods[action] !== 'function')
    if (missing.length > 0) {
      logWarn(
        `[live] '${name}': publicActions has ${missing.map((action) => `'${action}'`).join(', ')}, and the class has no such method.`,
      )
    }
    const other = this.autoDiscoveredComponents.get(name)
    if (other && other.name !== componentClass.name) {
      logWarn(
        `[live] '${name}' is the componentName of two classes, ${other.name} and ${componentClass.name}. Only the last one answers.`,
      )
    }
  }

  /** Uma regra com o nome errado não protege nada: melhor não ligar. As herdadas podem sobrar numa subclasse com menos actions. */
  private assertRulesMatchActions(name: string, componentClass: LiveComponentClass): void {
    const actions: readonly string[] = componentClass.publicActions ?? []
    for (const field of ['actionAuth', 'actionSchemas'] as const) {
      const rules = Object.hasOwn(componentClass, field) ? componentClass[field] : undefined
      const unknown = Object.keys(rules ?? {}).find((action) => !actions.includes(action))
      if (unknown === undefined) continue
      throw new Error(
        `LiveComponent '${name}': ${field} has '${unknown}', which is not in publicActions (${actions.join(', ')}). ` +
          'Fix the name or remove the rule.',
      )
    }
  }

  async autoDiscoverComponents(componentsPath: string) {
    try {
      const fs = await import('fs')
      const path = await import('path')
      const { pathToFileURL } = await import('url')

      if (!fs.existsSync(componentsPath)) {
        logWarn(
          `[live] componentsPath does not exist: ${path.resolve(componentsPath)}. No component was loaded from it.`,
        )
        return
      }

      const files = fs.readdirSync(componentsPath)

      for (const file of files) {
        // Os testes podem ficar ao lado dos componentes, e fora do executor deles não carregam.
        if (/\.[jt]s$/.test(file) && !/\.(d|test|spec)\.[jt]s$/.test(file)) {
          try {
            const fullPath = path.resolve(componentsPath, file)
            const module: Record<string, unknown> = await import(pathToFileURL(fullPath).href)

            Object.keys(module).forEach((exportName) => {
              const exportedItem = module[exportName]
              if (this.isLiveComponentClass(exportedItem)) {
                // Prefer static componentName over export name
                const componentName = exportedItem.componentName || exportName.replace(/Component$/, '')
                this.registerComponentClass(componentName, exportedItem)
                liveLog('lifecycle', null, `Auto-discovered component: ${componentName} (from ${file})`)
              }
            })
          } catch (error) {
            logError(`[live] ${file} was not registered: it failed to load.`, error)
          }
        }
      }
    } catch (error) {
      logError('Auto-discovery failed:', error)
    }
  }

  private isLiveComponentClass(cls: unknown): cls is LiveComponentClass {
    if (typeof cls !== 'function' || !cls.prototype) return false
    try {
      // Most reliable: check for static componentName (all LiveComponent subclasses define it)
      if (typeof (cls as { componentName?: unknown }).componentName === 'string') return true

      // Check prototype chain for LiveComponent methods (bundler-safe)
      if (
        cls.prototype &&
        typeof cls.prototype.executeAction === 'function' &&
        typeof cls.prototype.setState === 'function' &&
        typeof cls.prototype.getSerializableState === 'function'
      )
        return true

      // Fallback: walk prototype chain checking class name
      // tsup/esbuild may rename LiveComponent to _LiveComponent in bundles
      let prototype: { constructor: { name: string } } | null = cls.prototype
      while (prototype) {
        const name = prototype.constructor.name
        if (name === 'LiveComponent' || name === '_LiveComponent') return true
        prototype = Object.getPrototypeOf(prototype)
      }
      return false
    } catch {
      return false
    }
  }

  async mountComponent(
    ws: GenericWebSocket,
    componentName: string,
    props: Record<string, unknown> = {},
    options?: {
      room?: string | undefined
      userId?: string | undefined
      version?: string | undefined
      debugLabel?: string | undefined
      /** Estado assinado pelo servidor que semeia um singleton (re-hidratação depois de um restart). */
      singletonSeed?: Record<string, unknown> | undefined
    },
  ): Promise<{ componentId: string; initialState: unknown; signedState: unknown }> {
    const startTime = Date.now()
    let singletonReady = () => {}
    let claimed = false

    try {
      const definition = this.definitions.get(componentName)
      let ComponentClass: LiveComponentClass | null = null
      let initialState: Record<string, unknown> = {}

      if (definition) {
        ComponentClass = definition.component
        initialState = definition.initialState as Record<string, unknown>
      } else {
        ComponentClass = this.autoDiscoveredComponents.get(componentName) ?? null
        if (!ComponentClass) {
          const variations = [
            componentName + 'Component',
            componentName.charAt(0).toUpperCase() + componentName.slice(1) + 'Component',
            componentName.charAt(0).toUpperCase() + componentName.slice(1),
          ]
          for (const variation of variations) {
            ComponentClass = this.autoDiscoveredComponents.get(variation) ?? null
            if (ComponentClass) break
          }
        }
        if (!ComponentClass) throw new LiveError('COMPONENT_NOT_FOUND', `Component '${componentName}' not found`)
        initialState = {}
      }

      // Auth check
      const authContext = ws.data?.authContext || ANONYMOUS_CONTEXT
      const authResult = await this.authManager.authorizeComponent(authContext, ComponentClass.auth)
      this.assertOpen(ws)
      if (!authResult.allowed) throw new LiveError('AUTH_DENIED', `AUTH_DENIED: ${authResult.reason}`)

      // Singleton check
      const isSingleton = ComponentClass.singleton === true
      // Num singleton as props viriam de quem montou primeiro, e o estado é de todos.
      let initial = isSingleton
        ? (options?.singletonSeed ?? {})
        : this.clientInitialState(ComponentClass, componentName, initialState, props)
      let clusterSingletonId: string | null = null
      if (isSingleton) {
        if (this.cluster) {
          await this.followOwner(componentName)
          singletonReady = await this.lockSingleton(componentName)
          this.assertOpen(ws)
        }

        // Check local singleton first
        const existing = this.singletons.get(componentName)
        if (existing) {
          const connId = ws.data?.connectionId || (this._generateId ? this._generateId() : defaultGenerateId())
          existing.outgoing?.seal()
          existing.connections.set(connId, ws)
          const joined = addUse(existing.uses, connId)
          this.ensureWsData(ws, options?.userId)
          ws.data.components.set(existing.instance.id, existing.instance)

          // Pode ser outra tela da mesma conexão: ela diz de novo se entende remendos.
          this.patchChoices.get(existing.instance.id)?.delete(ws)
          const currentState = existing.instance.getSerializableState()
          const signedState = this.signComponentState(existing.instance, componentName, currentState)

          sendImmediate(
            ws,
            JSON.stringify({
              type: 'STATE_UPDATE',
              componentId: existing.instance.id,
              payload: { state: currentState, signedState },
            }),
          )
          internals(existing.instance)._stateManager?.checkSentLists()
          internals(existing.instance)._showRoomsTo?.(ws)

          if (joined) {
            try {
              internals(existing.instance).onClientJoin(connId, existing.connections.size)
            } catch (err) {
              logSwallowed('onClientJoin')(err)
            }
          }

          return { componentId: existing.instance.id, initialState: currentState, signedState }
        }

        // Check remote singleton (already proxied from another instance)
        const existingRemote = this.remoteSingletons.get(componentName)
        if (existingRemote) {
          const connId = ws.data?.connectionId || (this._generateId ? this._generateId() : defaultGenerateId())
          this.ensureWsData(ws, options?.userId)
          existingRemote.connections.set(connId, ws)
          addUse(existingRemote.uses, connId)

          sendImmediate(
            ws,
            JSON.stringify({
              type: 'STATE_UPDATE',
              componentId: existingRemote.componentId,
              payload: { state: existingRemote.lastState },
            }),
          )

          return { componentId: existingRemote.componentId, initialState: existingRemote.lastState, signedState: null }
        }

        // Cluster: try to claim singleton ownership with pre-generated ID (no race window)
        if (this.cluster) {
          clusterSingletonId = this._generateId ? this._generateId() : defaultGenerateId()
          const acquired = await this.acquireSingleton(
            this.cluster,
            componentName,
            ComponentClass,
            clusterSingletonId,
            () => this.assertOpen(ws),
          )
          if (!acquired.claimed) {
            // Another server owns this singleton — create remote proxy
            const { owner, state } = acquired
            const connId = ws.data?.connectionId || (this._generateId ? this._generateId() : defaultGenerateId())
            this.ensureWsData(ws, options?.userId)

            this.remoteSingletons.set(componentName, {
              componentName,
              componentClass: ComponentClass,
              componentId: owner.componentId,
              ownerInstanceId: owner.instanceId,
              ownerComponentId: owner.componentId,
              lastState: state,
              connections: new Map([[connId, ws]]),
              uses: new Map([[connId, 1]]),
            })

            sendImmediate(
              ws,
              JSON.stringify({ type: 'STATE_UPDATE', componentId: owner.componentId, payload: { state } }),
            )

            return { componentId: owner.componentId, initialState: state, signedState: null }
          }
          claimed = true

          // Failover recovery: recovered state from adapter takes priority over client props
          initial = { ...initial, ...this.recoveredState(ComponentClass, acquired.recovered) }
        }
      }

      return await this.createComponent(
        ws,
        componentName,
        ComponentClass,
        { ...initialState, ...initial },
        {
          ...options,
          startTime,
          clusterSingletonId,
          registered: () => {
            // Daqui em diante quem devolve a posse é a saída da última conexão.
            claimed = false
            singletonReady()
          },
        },
      )
    } catch (error) {
      // Acesso negado é fluxo normal de autorização (ex.: página monta componente
      // protegido antes do login): aviso curto, sem stack. O cliente recebe o erro.
      const message = errorMessage(error)
      if (isLiveError(error, 'CONNECTION_LOST')) {
        liveLog('lifecycle', null, `Mount de ${componentName} abandonado: a conexão caiu`)
      } else if (isLiveError(error, 'AUTH_DENIED')) {
        liveWarn('lifecycle', null, `Mount de ${componentName} negado: ${message}`)
      } else if (isLiveError(error)) {
        // Pedido que não pode ser atendido (componente que não existe...): a pilha não diz nada, e qualquer um a pediria.
        logWarn(`Failed to mount component ${componentName}: ${message}`)
      } else {
        logError(`Failed to mount component ${componentName}:`, error)
      }
      throw error
    } finally {
      if (claimed) await this.cluster?.releaseSingleton(componentName).catch(logSwallowed('cluster.release'))
      singletonReady()
    }
  }

  /** Cria a instância e a registra. Com `adopt`, ela assume as conexões de um proxy que ficou sem dono. */
  private async createComponent(
    ws: GenericWebSocket,
    componentName: string,
    ComponentClass: LiveComponentClass,
    state: Record<string, unknown>,
    options: {
      room?: string | undefined
      userId?: string | undefined
      version?: string | undefined
      startTime: number
      clusterSingletonId: string | null
      adopt?: RemoteSingletonEntry
      /** Chamada quando o singleton já pode ser encontrado pelos outros mounts. */
      registered: () => void
    },
  ): Promise<{ componentId: string; initialState: unknown; signedState: unknown }> {
    const { startTime, clusterSingletonId } = options
    const isSingleton = ComponentClass.singleton === true
    const authContext = this.identityOf(ws)
    const create = () => new ComponentClass(state, ws, constructorOptions(options))
    const component = clusterSingletonId ? withReservedId(ComponentClass, clusterSingletonId, create) : create()
    component.setAuthContext(authContext)
    this.trackLists(component, ws, isSingleton ? componentName : null)

    // Só quem tem a mesma forma sem estender `LiveComponent` chega aqui com outro id.
    if (clusterSingletonId && component.id !== clusterSingletonId) {
      internals(component).id = clusterSingletonId
    }

    this.wireBroadcast(component)

    // Metadata
    const metadata = this.startMetrics(component.id, componentName, options.version)

    this.components.set(component.id, component)
    this.wsConnections.set(component.id, ws)

    if (options.room) this.subscribeToRoom(component.id, options.room)

    this.ensureWsData(ws, options.userId)
    ws.data.components.set(component.id, component)

    // Singleton broadcast setup
    if (isSingleton) {
      const connId = ws.data.connectionId || (this._generateId ? this._generateId() : defaultGenerateId())
      const connections = options.adopt?.connections ?? new Map([[connId, ws]])
      const uses = options.adopt?.uses ?? new Map([[connId, 1]])
      this.remoteSingletons.delete(componentName)
      this.singletons.set(componentName, { instance: component, connections, uses })
      this.connectionsById.set(component.id, connections)
      for (const connection of connections.values()) connection.data.components.set(component.id, component)
      options.registered()

      // Cluster: save initial state (claim already established with correct ID)
      if (this.cluster) {
        const singletonState = component.getSerializableState()
        this.cluster.saveState(component.id, componentName, singletonState).catch(logSwallowed('cluster.saveState'))
        this.cluster
          .saveSingletonState(componentName, this.versioned(ComponentClass, singletonState))
          .catch(logSwallowed('cluster.saveSingletonState'))
        if (options.adopt) {
          // Os outros servidores que repassavam o dono antigo mudam já, sem esperar a próxima conferência.
          this.cluster
            .publishDelta(component.id, componentName, singletonState)
            .catch(logSwallowed('cluster.publishDelta'))
        }
      }

      internals(component)[EMIT_OVERRIDE_KEY] = (type: string, payload: unknown, onlyTo?: string) => {
        const message: LiveMessage = {
          // emit() aceita qualquer string (tipos custom); o envelope só descreve os conhecidos.
          type: type as LiveMessageType,
          componentId: component.id,
          payload,
          userId: component.userId,
          room: component.room,
        }
        // Instância que já saiu (um timer dela, por exemplo): falaria por cima da que assumiu.
        const registered = this.singletons.get(componentName)
        const singleton = registered?.instance === component ? registered : undefined

        if (type === 'STATE_DELTA' && onlyTo === undefined && isRecord(payload) && isRecord(payload.delta)) {
          // Agora, e não quando a mensagem sai: é a action que atribuiu o valor que tem de falhar.
          assertJson(payload)
          const { delta } = payload
          if (singleton) this.sendToAll(singleton, componentName, { ...message, payload: { ...payload, delta } })
          return
        }

        const serialized = JSON.stringify(message)
        if (!singleton) return
        singleton.outgoing?.seal()
        for (const [cId, cWs] of singleton.connections) {
          if (onlyTo === undefined || cId === onlyTo) queuePreSerialized(cWs, serialized)
        }
      }

      let count = 0
      for (const id of [...connections.keys()]) {
        try {
          internals(component).onClientJoin(id, ++count)
        } catch (err) {
          logSwallowed('onClientJoin')(err)
        }
      }
    }

    // Metrics & logging
    metadata.state = 'active'
    const renderTime = Date.now() - startTime
    this.recordComponentMetrics(component.id, renderTime)
    registerComponentLogging(component.id, ComponentClass.logging)
    this.performanceMonitor.recordRenderTime(component.id, renderTime)

    // Sign initial state (versão 1) e liga a renovação: deltas posteriores
    // (inclusive os do onMount) geram STATE_SIGNATURE throttled.
    const mountState = component.getSerializableState()
    const signedState = this.signComponentState(component, componentName, mountState, { version: 1 })
    this.installSignatureRenewal(component)

    internals(component).emit('STATE_UPDATE', {
      state: mountState,
      signedState,
    })

    // Lifecycle hooks
    try {
      internals(component).onConnect()
    } catch (err) {
      logSwallowed('onConnect')(err)
    }
    try {
      await internals(component).onMount()
    } catch (err) {
      internals(component).emit('ERROR', {
        action: 'onMount',
        error: `Mount initialization failed: ${errorMessage(err)}`,
      })
    }

    // Re-read state after onMount (hook may have changed it)
    return { componentId: component.id, initialState: component.getSerializableState(), signedState }
  }

  /** Uma mudança do estado de um singleton: junta-se à que ainda não saiu, ou abre outra para todas as conexões. */
  private sendToAll(
    singleton: LocalSingletonEntry,
    componentName: string,
    message: LiveMessage & { payload: { delta: Record<string, unknown> } },
  ): void {
    const { instance } = singleton
    const componentClass = instance.constructor as LiveComponentClass
    // Sem `deepDiff`, os outros servidores trocam o campo inteiro (`applyRemoteDelta`).
    const mergeObjects = !this.cluster || componentClass.$options?.deepDiff !== false
    if (singleton.outgoing?.add(message.payload.delta, mergeObjects)) return
    singleton.outgoing?.seal()

    const outgoing = new SharedDelta(message, (delta) => {
      // Quem perdeu a posse não grava nem publica: o que está guardado já é do novo dono.
      if (!this.cluster || this.singletons.get(componentName) !== singleton) return
      try {
        const state = instance.getSerializableState()
        // Guarda antes de publicar: quem recebe o delta e vai ler o estado já o encontra com a mudança.
        this.cluster.saveState(instance.id, componentName, state).catch(logSwallowed('cluster.saveState'))
        this.cluster
          .saveSingletonState(componentName, this.versioned(componentClass, state))
          .catch(logSwallowed('cluster.saveSingletonState'))
        this.cluster.publishDelta(instance.id, componentName, delta).catch(logSwallowed('cluster.publishDelta'))
      } catch (error) {
        logSwallowed('cluster.publishDelta')(error)
      }
    })
    singleton.outgoing = outgoing
    for (const ws of singleton.connections.values()) queuePreSerialized(ws, outgoing)
    // Conexões já fechadas não esvaziam a fila, e o cluster ficaria sem a mudança.
    queueMicrotask(() => outgoing.seal())
  }

  /** Uma operação de posse por vez, e nunca antes de a anterior ter sido devolvida. Devolve como soltar a trava. */
  private async lockSingleton(name: string): Promise<() => void> {
    while (this.creatingSingletons.has(name)) await this.creatingSingletons.get(name)
    let resolve = () => {}
    const lock = new Promise<void>((done) => {
      resolve = done
    })
    this.creatingSingletons.set(name, lock)
    await this.releasingSingletons.get(name)
    return () => {
      if (this.creatingSingletons.get(name) === lock) this.creatingSingletons.delete(name)
      resolve()
    }
  }

  /**
   * A posse, ou quem a tem com o estado dele. "Recusada e sem dono" e "dono sem estado" são momentos normais
   * entre dois servidores: tenta de novo, e nunca devolve isso a quem chamou, que criaria uma instância sem
   * posse ou mostraria um estado vazio. Só com a trava de `lockSingleton`.
   *
   * @param check Lança quando o resultado não serve mais a ninguém. Roda depois de cada espera.
   */
  private async acquireSingleton(
    cluster: IClusterAdapter,
    name: string,
    componentClass: LiveComponentClass,
    componentId: string,
    check: () => void,
  ): Promise<AcquiredSingleton> {
    const stillWanted = () => {
      if (this.stopped) throw new LiveError('CONNECTION_LOST', 'Server is shutting down')
      check()
    }
    const deadline = Date.now() + ACQUIRE_TIMEOUT_MS
    const early: EarlyDelta[] = []
    this.earlyDeltas.set(name, early)
    try {
      for (let pause = 5; ; pause = Math.min(pause * 2, 250)) {
        const claim = await cluster.claimSingleton(name, componentId)
        if (claim.claimed) {
          try {
            stillWanted()
          } catch (error) {
            await cluster.releaseSingleton(name).catch(logSwallowed('cluster.release'))
            throw error
          }
          return { claimed: true, recovered: claim.recoveredState }
        }
        stillWanted()
        const owner = await cluster.getSingletonOwner(name)
        stillWanted()
        if (owner?.instanceId === cluster.instanceId) {
          // Com a trava e sem instância aqui, é sobra de uma devolução que falhou. Um proxy para si mesmo não responderia.
          await cluster.releaseSingleton(name)
        } else if (owner) {
          const stored = await cluster.loadState(owner.componentId)
          stillWanted()
          if (isRecord(stored?.state)) {
            // Um delta que o estado já tinha não muda o resultado: ele traz valores, e os que faltam vêm em seguida.
            for (const { instanceId, componentId: id, delta } of early) {
              if (instanceId === owner.instanceId && id === owner.componentId) {
                this.applyRemoteDelta(componentClass, stored.state, delta)
              }
            }
            return { claimed: false, owner, state: stored.state }
          }
        }
        if (Date.now() > deadline) {
          const why = owner ? 'its state could not be read from its owner' : 'it could not be claimed'
          throw new LiveError('INTERNAL', `Singleton '${name}' is not available: ${why}`)
        }
        await new Promise((resolve) => setTimeout(resolve, pause))
        stillWanted()
      }
    } finally {
      this.earlyDeltas.delete(name)
    }
  }

  /** O estado guardado para quem assume; o de outra versão da classe não serve, e a instância começa do `defaultState`. */
  private recoveredState(componentClass: LiveComponentClass, saved: unknown): Record<string, unknown> {
    if (!isRecord(saved)) return {}
    const { __stateVersion, ...state } = saved
    return __stateVersion === componentClass.stateVersion ? state : {}
  }

  /**
   * Deixa o proxy de `name` apontando para quem tem a posse agora; se ninguém a tem, este servidor assume. Os
   * clientes ficam com o id que já conhecem. Quem decide é a posse guardada no cluster, nunca uma action que
   * demorou: ela pode ter rodado, e o dono estar vivo.
   */
  private async followOwner(name: string): Promise<void> {
    const cluster = this.cluster
    const remote = this.remoteSingletons.get(name)
    if (!cluster || !remote) return
    if (remote.connections.size === 0) {
      this.remoteSingletons.delete(name)
      return
    }
    const sameOwner = async () => {
      const owner = await cluster.getSingletonOwner(name)
      return owner?.instanceId === remote.ownerInstanceId && owner.componentId === remote.ownerComponentId
    }
    try {
      if (await sameOwner()) return
    } catch (error) {
      // Sem resposta não se sabe se o dono mudou: fica o que há.
      logSwallowed('cluster.getSingletonOwner')(error)
      return
    }

    const unlock = await this.lockSingleton(name)
    const gone = () => this.remoteSingletons.get(name) !== remote || remote.connections.size === 0
    let claimed = false
    try {
      if (gone() || (await sameOwner())) return
      const acquired = await this.acquireSingleton(cluster, name, remote.componentClass, remote.componentId, () => {
        if (gone()) throw new LiveError('CONNECTION_LOST', 'Nobody here uses the singleton anymore')
      })
      if (!acquired.claimed) {
        remote.ownerInstanceId = acquired.owner.instanceId
        remote.ownerComponentId = acquired.owner.componentId
        remote.lastState = acquired.state
        const message = JSON.stringify({
          type: 'STATE_UPDATE',
          componentId: remote.componentId,
          payload: { state: remote.lastState },
        })
        for (const ws of remote.connections.values()) sendImmediate(ws, message)
        return
      }

      claimed = true
      const [ws] = remote.connections.values()
      // Sem nada guardado, a cópia do proxy é o melhor que existe.
      const state = isRecord(acquired.recovered)
        ? this.recoveredState(remote.componentClass, acquired.recovered)
        : remote.lastState
      await this.createComponent(
        ws!,
        name,
        remote.componentClass,
        { ...this.definitions.get(name)?.initialState, ...state },
        {
          userId: this.trustedUserId(ws!),
          startTime: Date.now(),
          clusterSingletonId: remote.componentId,
          adopt: remote,
          registered: () => {
            claimed = false
            unlock()
          },
        },
      )
      liveLog(
        'lifecycle',
        remote.componentId,
        `Singleton ${name}: this server took over from ${remote.ownerInstanceId}`,
      )
    } catch (error) {
      if (!isLiveError(error, 'CONNECTION_LOST')) throw error
    } finally {
      if (claimed) await cluster.releaseSingleton(name).catch(logSwallowed('cluster.release'))
      unlock()
    }
  }

  private applyRemoteDelta(componentClass: LiveComponentClass, state: Record<string, unknown>, delta: unknown): void {
    if (!isRecord(delta)) return
    // O delta de um estado com deepDiff traz só o que mudou dentro de cada campo.
    if (componentClass.$options?.deepDiff === false) Object.assign(state, delta)
    else deepAssign(state, delta)
  }

  /**
   * A última conexão saiu: guarda o estado e só então devolve a posse, mesmo que guardar falhe. Se a posse já
   * passou a outro servidor, o que está guardado é dele, e pode estar sob este mesmo id.
   */
  private async releaseSingleton(
    cluster: IClusterAdapter,
    name: string,
    componentId: string,
    finalState: unknown,
  ): Promise<void> {
    try {
      if (await cluster.verifySingletonOwnership(name)) {
        await cluster.saveSingletonState(name, finalState)
        await cluster.deleteState(componentId)
      }
    } catch (error) {
      logSwallowed('cluster.saveSingletonState')(error)
    }
    try {
      await cluster.releaseSingleton(name)
    } catch (error) {
      logSwallowed('cluster.release')(error)
    }
  }

  async rehydrateComponent(
    componentId: string,
    componentName: string,
    signedState: SignedState,
    ws: GenericWebSocket,
    options?: { room?: string | undefined; userId?: string | undefined },
  ): Promise<{
    success: boolean
    newComponentId?: string
    /** Só em singletons, que não emitem STATE_REHYDRATED. */
    initialState?: unknown
    error?: string
    code?: AnyLiveErrorCode
  }> {
    try {
      const validation = this.stateSignature.validateState(signedState, { skipNonce: true })
      if (!validation.valid)
        return { success: false, error: validation.error || 'Invalid state signature', code: 'INVALID_STATE' }

      const definition = this.definitions.get(componentName)
      let ComponentClass: LiveComponentClass | null = null
      let initialState: Record<string, unknown> = {}

      if (definition) {
        ComponentClass = definition.component
        initialState = definition.initialState as Record<string, unknown>
      } else {
        ComponentClass = this.autoDiscoveredComponents.get(componentName) ?? null
        if (!ComponentClass) {
          const variations = [
            componentName + 'Component',
            componentName.charAt(0).toUpperCase() + componentName.slice(1) + 'Component',
            componentName.charAt(0).toUpperCase() + componentName.slice(1),
          ]
          for (const variation of variations) {
            ComponentClass = this.autoDiscoveredComponents.get(variation) ?? null
            if (ComponentClass) break
          }
        }
        if (!ComponentClass)
          return { success: false, error: `Component '${componentName}' not found`, code: 'COMPONENT_NOT_FOUND' }
      }

      // Auth check
      const authContext = ws.data?.authContext || ANONYMOUS_CONTEXT
      const authResult = await this.authManager.authorizeComponent(authContext, ComponentClass.auth)
      this.assertOpen(ws)
      if (!authResult.allowed)
        return { success: false, error: `AUTH_DENIED: ${authResult.reason}`, code: 'AUTH_DENIED' }
      // O dono do estado, conferido abaixo, é comparado com este usuário. O cliente monta do zero.
      if (this.identityOf(ws) !== authContext)
        return { success: false, error: 'AUTH_DENIED: the user changed meanwhile', code: 'AUTH_DENIED' }

      const clientState = this.stateSignature.extractData(signedState)

      if (!clientState.__componentName || clientState.__componentName !== componentName) {
        return { success: false, error: 'Component class mismatch - state tampering detected', code: 'INVALID_STATE' }
      }

      // O estado fica no navegador: outra pessoa no mesmo computador, ou a mesma
      // depois do logout, não pode retomar o de quem estava logado. Estado feito
      // sem login não tem dono e segue valendo depois dele.
      if (clientState.__owner !== undefined && clientState.__owner !== authContext.session?.id) {
        return { success: false, error: 'State belongs to another user', code: 'INVALID_STATE' }
      }

      // O formato do estado mudou desde a assinatura: retomar faria as actions lerem um campo
      // com o tipo antigo. O cliente monta do zero.
      if (clientState.__stateVersion !== ComponentClass.stateVersion) {
        return { success: false, error: 'State was saved by another version of this component', code: 'INVALID_STATE' }
      }

      const { __componentName, __owner, __stateVersion, ...cleanState } = clientState

      // Singleton: re-hidratar NÃO pode criar uma instância privada — o cliente
      // volta para a instância compartilhada (entra nela se existir; se o server
      // reiniciou e ela não existe, o estado assinado pelo próprio server semeia
      // a nova). O estado atual é enviado pelo mount (STATE_UPDATE).
      if (ComponentClass.singleton === true) {
        const mounted = await this.mountComponent(ws, componentName, {}, { ...options, singletonSeed: cleanState })
        return { success: true, newComponentId: mounted.componentId, initialState: mounted.initialState }
      }

      const finalState = definition ? { ...initialState, ...cleanState } : cleanState
      const component = new ComponentClass(finalState, ws, constructorOptions(options))
      component.setAuthContext(authContext)
      this.trackLists(component, ws, null)
      this.wireBroadcast(component)

      this.startMetrics(component.id, componentName).state = 'active'
      this.components.set(component.id, component)
      this.wsConnections.set(component.id, ws)
      if (options?.room) this.subscribeToRoom(component.id, options.room)
      this.ensureWsData(ws, options?.userId)
      ws.data.components.set(component.id, component)
      registerComponentLogging(component.id, ComponentClass.logging)

      const rehydratedState = component.getSerializableState()
      const newSignedState = this.signComponentState(component, componentName, rehydratedState, {
        version: signedState.version + 1,
      })
      this.installSignatureRenewal(component)

      internals(component).emit('STATE_REHYDRATED', {
        state: rehydratedState,
        signedState: newSignedState,
        oldComponentId: componentId,
        newComponentId: component.id,
      })

      try {
        internals(component).onConnect()
      } catch (err) {
        logSwallowed('onConnect')(err)
      }
      try {
        internals(component).onRehydrate(cleanState)
      } catch (err) {
        logSwallowed('onRehydrate')(err)
      }
      try {
        await internals(component).onMount()
      } catch (err) {
        logSwallowed('onMount')(err)
      }

      return { success: true, newComponentId: component.id }
    } catch (error) {
      return { success: false, error: errorMessage(error), code: errorCode(error, 'INTERNAL') }
    }
  }

  private wireBroadcast(component: AnyLiveComponent): void {
    component.broadcastToRoom = (message) => this.broadcastToRoom(message, component.id)
  }

  /** Chamar depois de cada await que antecede a criação de algo ligado à conexão. */
  private assertOpen(ws: GenericWebSocket): void {
    if (this.closedConnections.has(ws)) throw new LiveError('CONNECTION_LOST', 'Connection closed while mounting')
  }

  private ensureWsData(ws: GenericWebSocket, userId?: string): void {
    if (!ws.data) {
      ;(ws as { data: LiveWSData }).data = {
        connectionId: this._generateId ? this._generateId() : defaultGenerateId(),
        components: new Map(),
        subscriptions: new Set(),
        connectedAt: new Date(),
        userId,
      }
    }
    if (!ws.data.components) ws.data.components = new Map()
  }

  /** Quem está olhando um singleton deste servidor; `undefined` se não é um. */
  singletonConnections(componentId: string): ReadonlyMap<string, GenericWebSocket> | undefined {
    return this.connectionsById.get(componentId)
  }

  private isSingletonComponent(componentId: string): boolean {
    for (const [, s] of this.singletons) if (s.instance.id === componentId) return true
    return false
  }

  /** Singleton que continua vivo, com outras conexões, quando `ws` sair. */
  isSharedBeyond(componentId: string, ws: GenericWebSocket): boolean {
    for (const [, s] of this.singletons) {
      if (s.instance.id !== componentId) continue
      for (const connId of s.connections.keys()) if (connId !== ws.data?.connectionId) return true
    }
    return false
  }

  private removeSingletonConnection(
    componentId: string,
    ws?: GenericWebSocket,
    context: 'unmount' | 'disconnect' = 'unmount',
  ): boolean {
    const connId = ws?.data?.connectionId
    const all = context === 'disconnect'

    // Check local singletons
    for (const [name, singleton] of this.singletons) {
      if (singleton.instance.id !== componentId) continue
      if (connId && dropUse(singleton.uses, connId, all)) {
        singleton.outgoing?.seal()
        singleton.connections.delete(connId)
        ws?.data?.components?.delete(componentId)
        const [other] = singleton.connections.values()
        if (ws && other) singleton.instance._replaceConnection(ws, other)
        try {
          internals(singleton.instance).onClientLeave(connId, singleton.connections.size)
        } catch (err) {
          logSwallowed('onClientLeave')(err)
        }
      }
      if (singleton.connections.size === 0) {
        // Capture final state synchronously BEFORE cleanup destroys the instance
        const finalState = this.versioned(singleton.instance.constructor as LiveComponentClass, {
          ...singleton.instance.getSerializableState(),
        })
        try {
          internals(singleton.instance).onDisconnect()
        } catch (err) {
          logSwallowed('onDisconnect')(err)
        }
        this.cleanupComponent(componentId)
        // O que os hooks de saída mudaram ainda é publicado por esta instância.
        singleton.outgoing?.seal()
        this.singletons.delete(name)
        this.connectionsById.delete(componentId)
        if (this.cluster) {
          const release = this.releaseSingleton(this.cluster, name, componentId, finalState).finally(() => {
            if (this.releasingSingletons.get(name) === release) this.releasingSingletons.delete(name)
          })
          this.releasingSingletons.set(name, release)
        }
      }
      return true
    }

    // Check remote singletons
    for (const [name, remote] of this.remoteSingletons) {
      if (remote.componentId !== componentId) continue
      if (connId && dropUse(remote.uses, connId, all)) remote.connections.delete(connId)
      if (remote.connections.size === 0) {
        this.remoteSingletons.delete(name)
      }
      return true
    }

    return false
  }

  /** Com `ws`, só desmonta o que essa conexão montou; o que não é dela é ignorado em silêncio. */
  unmountComponent(componentId: string, ws?: GenericWebSocket) {
    if (ws && !this.ownsComponent(ws, componentId)) return
    if (this.removeSingletonConnection(componentId, ws)) return

    const component = this.components.get(componentId)
    if (!component) return
    ws?.data?.components?.delete(componentId)

    this.cleanupComponent(componentId)
  }

  /** Find a remote singleton entry by componentId. */
  private findRemoteSingleton(componentId: string): RemoteSingletonEntry | null {
    for (const [, entry] of this.remoteSingletons) {
      if (entry.componentId === componentId) return entry
    }
    return null
  }

  /**
   * Executa uma action. `caller` é a identidade de QUEM chamou: a autorização
   * (`static actionAuth`) é avaliada com ela — não com o `$auth` do componente,
   * que num singleton pertence a quem montou primeiro. Sem `caller` (chamada
   * interna/programática) cai no `$auth` do componente.
   */
  async executeAction(componentId: string, action: string, payload: unknown, caller?: ActionCaller): Promise<unknown> {
    const component = this.components.get(componentId)
    if (!component) throw new LiveError('REHYDRATION_REQUIRED', `COMPONENT_REHYDRATION_REQUIRED:${componentId}`)

    const run = () => this.runAction(component, action, payload, caller)
    if (!this.wrapAction) return await run()
    const { componentName, name } = component.constructor as LiveComponentClass
    const known = this.knownAction(component, action, payload)
    return this.wrapAction({ component: componentName || name, action: known }, run)
  }

  /** O nome vem do navegador: só os que existem chegam às métricas e ao `wrapAction`. */
  private knownAction(component: AnyLiveComponent | undefined, action: string, payload: unknown): string {
    if (!component) return '(rejected)'
    const { publicActions } = component.constructor as LiveComponentClass
    return publicActions?.includes(action) || isFieldWrite(component, action, payload) ? action : '(rejected)'
  }

  private async runAction(
    component: AnyLiveComponent,
    action: string,
    payload: unknown,
    caller: ActionCaller | undefined,
  ): Promise<unknown> {
    const componentClass = component.constructor as LiveComponentClass
    const actionAuth = componentClass.actionAuth?.[action]

    if (actionAuth) {
      const authContext = caller?.auth || component.$auth || ANONYMOUS_CONTEXT
      const componentName = componentClass.componentName || componentClass.name
      const authResult = await this.authManager.authorizeAction(
        authContext,
        componentName,
        action,
        actionAuth,
        undefined,
        payload,
      )
      if (!authResult.allowed) throw new LiveError('AUTH_DENIED', `AUTH_DENIED: ${authResult.reason}`)
    }

    // `setValue` herdado grava estado como PROPERTY_UPDATE: quem libera é a lista de campos, e não `publicActions`.
    if (action === 'setValue' && inheritsSetValue(component)) {
      if (isRecord(payload)) internals(component)._stateManager?.forgetSentList(String(payload.key))
      this.assertClientWritable(componentClass, isRecord(payload) ? String(payload.key) : '')
    }

    return await component.executeAction?.(action, payload, caller)
  }

  /**
   * A conexão `ws` montou (ou entrou no singleton) `componentId`?
   * Actions e PROPERTY_UPDATE só são aceitos de quem é dono do componente —
   * ids vazam (ex.: broadcast de sala carrega o componentId do remetente).
   */
  private ownsComponent(ws: GenericWebSocket, componentId: string): boolean {
    if (ws.data?.components?.has(componentId)) return true
    const connId = ws.data?.connectionId
    if (!connId) return false
    const remote = this.findRemoteSingleton(componentId)
    return !!remote && remote.connections.has(connId)
  }

  private identityOf(ws: GenericWebSocket): LiveAuthContext {
    return ws.data?.authContext || ANONYMOUS_CONTEXT
  }

  /**
   * A conexão fez login, logout ou trocou de usuário. Quem não passa mais em `static auth` é
   * desmontado, e o cliente recebe um ERROR `AUTH_DENIED` com `unmounted: true`; os demais
   * passam a ter a identidade nova em `$auth`. Devolve os ids desmontados.
   */
  async reauthorizeConnection(ws: GenericWebSocket): Promise<string[]> {
    const connId = ws.data?.connectionId
    const ids = [...(ws.data?.components?.keys() ?? [])]
    for (const remote of this.remoteSingletons.values()) {
      if (connId && remote.connections.has(connId)) ids.push(remote.componentId)
    }
    const kept = await Promise.all(ids.map((id) => this.reauthorizeComponent(ws, id)))
    return ids.filter((_, i) => !kept[i])
  }

  /** `false` se o componente foi desmontado. */
  private async reauthorizeComponent(ws: GenericWebSocket, componentId: string): Promise<boolean> {
    const component = this.components.get(componentId)
    const componentClass =
      (component?.constructor as LiveComponentClass | undefined) ??
      this.findRemoteSingleton(componentId)?.componentClass
    const auth = this.identityOf(ws)
    const result = await this.authManager.authorizeComponent(auth, componentClass?.auth)
    // Durante o await o componente pode ter saído, ou a identidade mudado outra vez (e essa
    // mudança reavalia de novo).
    if (!this.ownsComponent(ws, componentId) || this.identityOf(ws) !== auth) return true

    if (!result.allowed) {
      if (!this.removeSingletonConnection(componentId, ws, 'disconnect')) this.unmountComponent(componentId, ws)
      sendImmediate(
        ws,
        JSON.stringify({
          type: 'ERROR',
          componentId,
          error: `AUTH_DENIED: ${result.reason}`,
          code: 'AUTH_DENIED',
          unmounted: true,
        }),
      )
      return false
    }
    // O `$auth` de um singleton é o de quem o criou; cada action recebe o de quem chamou.
    if (component && componentClass?.singleton !== true) {
      component._identityChanged(auth)
    }
    return true
  }

  /** userId confiável: SÓ o que veio da autenticação da conexão (nunca do cliente). */
  private trustedUserId(ws: GenericWebSocket): string | undefined {
    const auth = ws.data?.authContext
    return auth?.authenticated ? auth.session?.id : undefined
  }

  /**
   * Apply a client-driven property update to a mounted component.
   *
   * Security: the property name is attacker-controlled. We MUST restrict
   * which keys the client can write, otherwise a malicious frame like
   *   { type: 'PROPERTY_UPDATE', property: 'session', payload: { value: { roles: ['admin'] } } }
   * would inject arbitrary fields into `this.state`, polluting reads from
   * `this.state.session` in subsequent action handlers (CVE-class issue).
   *
   * Three rules, evaluated in order:
   *   1. Prototype-pollution keys (`__proto__`, `constructor`, `prototype`)
   *      are ALWAYS rejected.
   *   2. `$`-prefixed keys are server-only by convention — the client cannot
   *      write them via PROPERTY_UPDATE. The server can still mutate them
   *      via `this.setState({ $x: ... })` since that bypasses this path.
   *   3. The key must be in `static updatableFields`. Without the list nothing
   *      is writable; `'*'` means every key of `static defaultState`.
   */
  updateProperty(componentId: string, property: string, value: unknown) {
    const component = this.components.get(componentId)
    if (!component) throw new LiveError('COMPONENT_NOT_FOUND', `Component '${componentId}' not found`)
    // Antes de conferir: recusada ou não, o navegador pode já estar mostrando o que escreveu.
    internals(component)._stateManager?.forgetSentList(property)
    this.assertClientWritable(component.constructor as LiveComponentClass, property)
    component.setState?.({ [property]: value })
  }

  /**
   * Das props que o navegador mandou no mount, só o que ele pode definir. Não recusa o
   * mount: os clientes mandam sempre o `defaultState` inteiro.
   */
  private clientInitialState(
    componentClass: LiveComponentClass,
    componentName: string,
    definitionState: Record<string, unknown>,
    props: Record<string, unknown>,
  ): Record<string, unknown> {
    const defaults: Record<string, unknown> = { ...componentClass.defaultState, ...definitionState }
    const allowed = [...(componentClass.mountFields ?? []), ...clientWritableFields(componentClass)]
    const accepted: Record<string, unknown> = {}
    for (const [field, value] of Object.entries(props)) {
      const known = Object.hasOwn(defaults, field) && !field.startsWith('$')
      if (known && allowed.includes(field)) accepted[field] = value
      else this.warnDroppedProp(componentClass, componentName, field, value, defaults, known)
    }
    return accepted
  }

  private warnDroppedProp(
    componentClass: LiveComponentClass,
    componentName: string,
    field: string,
    value: unknown,
    defaults: Record<string, unknown>,
    known: boolean,
  ): void {
    if (process.env.NODE_ENV === 'production') return
    if (known && JSON.stringify(value) === JSON.stringify(defaults[field])) return
    const name = field.slice(0, 100)
    const key = `${componentName}.${name}`
    if (this.warnedProps.has(key) || this.warnedProps.size >= 1000) return
    this.warnedProps.add(key)
    logWarn(
      `[live] Mount of '${componentName}' ignored the initial value of '${name}' sent by the browser. ` +
        (known
          ? `To accept it only on mount, write in the class: ${fieldsLine('mountFields', componentClass.mountFields, name)}. ` +
            `To let the browser write it at any time: ${fieldsLine('updatableFields', componentClass.updatableFields, name)}.`
          : `Only fields of 'static defaultState' (and without the '$' prefix) can be sent.`),
    )
  }

  private assertClientWritable(componentClass: LiveComponentClass, property: string): void {
    // (1) Prototype-pollution defense — always rejected.
    if (property === '__proto__' || property === 'constructor' || property === 'prototype') {
      throw new LiveError('PROPERTY_REJECTED', `PROPERTY_UPDATE rejected: '${property}' is a reserved key`)
    }

    // (2) `$`-prefix convention — server-only fields.
    if (property.startsWith('$')) {
      throw new LiveError(
        'PROPERTY_REJECTED',
        `PROPERTY_UPDATE rejected: '${property}' is server-only ` +
          `($-prefixed fields cannot be written by the client). ` +
          `Use a server action to mutate it.`,
      )
    }

    // (3) Allowlist check.
    if (!clientWritableFields(componentClass).includes(property)) {
      const name = property.slice(0, 100)
      const message =
        `PROPERTY_UPDATE rejected: the browser cannot write '${name}' of ` +
        `'${componentClass.componentName || componentClass.name}'. ` +
        (componentClass.updatableFields === '*'
          ? `'*' covers the fields of 'static defaultState' only.`
          : `To allow it, write in the class: ${fieldsLine('updatableFields', componentClass.updatableFields, name)}. ` +
            `Otherwise change the value in an action.`)
      this.logRefusedWrite(componentClass, property, message)
      throw new LiveError('PROPERTY_REJECTED', message)
    }
  }

  private refusedWrites = new Set<string>()

  /**
   * Em produção ninguém vê a recusa: o campo só volta ao que era na tela. Fica uma linha por componente e campo.
   * O nome vem do navegador, então só entra o que é campo de `defaultState`, e há um teto.
   */
  private logRefusedWrite(componentClass: LiveComponentClass, property: string, message: string): void {
    if (process.env.NODE_ENV !== 'production' || this.refusedWrites.size >= MAX_REFUSED_WRITES_LOGGED) return
    if (!Object.hasOwn(componentClass.defaultState ?? {}, property)) return
    const key = `${componentClass.componentName || componentClass.name}.${property}`
    if (this.refusedWrites.has(key)) return
    this.refusedWrites.add(key)
    logWarn(`[live] Write refused (logged once per field): ${message}`)
  }

  subscribeToRoom(componentId: string, roomId: string) {
    if (!this.rooms.has(roomId)) this.rooms.set(roomId, new Set())
    this.rooms.get(roomId)!.add(componentId)
  }

  unsubscribeFromRoom(componentId: string, roomId: string) {
    const room = this.rooms.get(roomId)
    if (room) {
      room.delete(componentId)
      if (room.size === 0) this.rooms.delete(roomId)
    }
  }

  broadcastToRoom(message: BroadcastMessage, senderComponentId?: string) {
    if (!message.room) return
    const roomComponents = this.rooms.get(message.room)
    if (!roomComponents) return
    const sender = senderComponentId ? this.components.get(senderComponentId) : undefined
    if (sender && !sender._canUseRoom(message.room)) {
      if (process.env.NODE_ENV !== 'production') {
        logWarn(`[LiveRoom] broadcast('${message.type}') to '${message.room}' refused: the sender is not in it`)
      }
      return
    }

    const broadcastMessage: LiveMessage = {
      type: 'BROADCAST',
      componentId: senderComponentId || 'system',
      payload: { type: message.type, data: message.payload },
      room: message.room,
    }

    // Serialize once, send pre-serialized to all connections
    const serialized = JSON.stringify(broadcastMessage)

    // Um quadro por conexão: no navegador ele é entregue a todos os componentes da sala.
    const reached = new Set<GenericWebSocket>()
    for (const componentId of Array.from(roomComponents)) {
      const component = this.components.get(componentId)
      if (component && !component._canUseRoom(message.room)) continue
      if (message.excludeUser && component?.userId === message.excludeUser) continue
      const ws = this.wsConnections.get(componentId)
      if (!ws || reached.has(ws)) continue
      reached.add(ws)
      queuePreSerialized(ws, serialized)
    }
  }

  async handleMessage(
    ws: GenericWebSocket,
    message: RegistryClientMessage,
  ): Promise<{ success: boolean; result?: unknown; error?: string; code?: AnyLiveErrorCode } | null> {
    try {
      switch (message.type) {
        case 'COMPONENT_MOUNT': {
          const identity = this.identityOf(ws)
          const mountResult = await this.mountComponent(ws, message.payload.component, message.payload.props, {
            room: message.payload.room,
            // userId enviado pelo cliente é IGNORADO (impersonação). Só auth do server.
            userId: this.trustedUserId(ws),
            debugLabel: message.payload.debugLabel,
          })
          // Trocou de usuário durante o mount: a reavaliação feita na troca ainda não o via.
          if (this.identityOf(ws) !== identity && !(await this.reauthorizeComponent(ws, mountResult.componentId))) {
            throw new LiveError('AUTH_DENIED', 'AUTH_DENIED: the user changed while mounting')
          }
          return { success: true, result: mountResult }
        }

        case 'COMPONENT_UNMOUNT':
          this.unmountComponent(message.componentId, ws)
          return { success: true }

        case 'COMPONENT_SYNC': {
          const component = this.ownsComponent(ws, message.componentId) && this.components.get(message.componentId)
          if (!component)
            throw new LiveError('REHYDRATION_REQUIRED', `COMPONENT_REHYDRATION_REQUIRED:${message.componentId}`)
          this.sendCurrentState(ws, component)
          return null
        }

        case 'SIGNATURE_PATCHES':
          this.choosePatches(ws, message.componentId, message.payload)
          return null

        case 'CALL_ACTION': {
          // Posse: a mesma resposta de "não existe" para não vazar quais ids existem.
          if (!this.ownsComponent(ws, message.componentId)) {
            throw new LiveError('REHYDRATION_REQUIRED', `COMPONENT_REHYDRATION_REQUIRED:${message.componentId}`)
          }
          const caller: ActionCaller = {
            connectionId: ws.data?.connectionId,
            auth: ws.data?.authContext || ANONYMOUS_CONTEXT,
          }
          // Check if this action targets a remote singleton (owned by another server)
          const { action, payload } = message
          const forwarded =
            this.findRemoteSingleton(message.componentId) &&
            (await this.forwardToOwner(ws, message.componentId, caller, { action, payload }))
          if (forwarded) {
            if (message.expectResponse) return { success: true, result: forwarded.result }
            return null
          }

          this.recordComponentMetrics(message.componentId, undefined, message.action)
          const actionStart = Date.now()
          const component = this.components.get(message.componentId)
          const metric = this.knownAction(component, message.action, message.payload)
          try {
            const actionResult = await this.executeAction(message.componentId, message.action, message.payload, caller)
            this.performanceMonitor.recordActionTime(message.componentId, metric, Date.now() - actionStart)
            if (message.expectResponse) return { success: true, result: actionResult }
            return null
          } catch (error) {
            this.performanceMonitor.recordActionTime(
              message.componentId,
              metric,
              Date.now() - actionStart,
              toError(error),
            )
            throw error
          }
        }

        case 'PROPERTY_UPDATE': {
          if (!this.ownsComponent(ws, message.componentId)) {
            throw new LiveError('REHYDRATION_REQUIRED', `COMPONENT_REHYDRATION_REQUIRED:${message.componentId}`)
          }
          const { property, payload } = message
          const caller = { connectionId: ws.data?.connectionId, auth: this.identityOf(ws) }
          const write = { action: '', property, payload: payload.value }
          const forwarded =
            this.findRemoteSingleton(message.componentId) &&
            (await this.forwardToOwner(ws, message.componentId, caller, write))
          if (!forwarded) {
            this.updateProperty(message.componentId, property, payload.value)
          }
          return { success: true }
        }

        default:
          return { success: false, error: 'Unknown message type', code: 'INVALID_MESSAGE' }
      }
    } catch (error) {
      if (message.componentId) this.recordComponentError(message.componentId, toError(error))
      const fallback = message.type === 'CALL_ACTION' ? 'ACTION_FAILED' : 'INTERNAL'
      const code = errorCode(error, fallback)
      this.onRefused?.({ code, message: errorMessage(error), ...this.askedFor(message) })
      return { success: false, error: errorMessage(error), code }
    }
  }

  /** De que componente, e de que action ou campo, a mensagem fala. */
  private askedFor(message: RegistryClientMessage): Pick<LiveRefusal, 'component' | 'name'> {
    if (message.type === 'COMPONENT_MOUNT') return { component: message.payload.component }
    const componentClass = this.components.get(message.componentId)?.constructor as LiveComponentClass | undefined
    const asked = message.type === 'CALL_ACTION' ? message.action : undefined
    return {
      component: componentClass?.componentName || componentClass?.name || message.componentId,
      name: message.type === 'PROPERTY_UPDATE' ? message.property : asked,
    }
  }

  /**
   * Encaminha ao dono do singleton. `null` quando é aqui que a chamada roda, também porque este servidor
   * acabou de assumir. Confere o dono antes de cada envio; depois dele, só repete o que o dono garante que não
   * rodou: um timeout não diz isso.
   */
  private async forwardToOwner(
    ws: GenericWebSocket,
    componentId: string,
    caller: ActionCaller,
    call: Pick<ClusterActionRequest, 'action' | 'property' | 'payload'>,
  ): Promise<{ result: unknown } | null> {
    const cluster = this.cluster
    const remote = this.findRemoteSingleton(componentId)
    if (!cluster || !remote) return null
    const deadline = Date.now() + ACQUIRE_TIMEOUT_MS
    for (let pause = 5; ; pause = Math.min(pause * 2, 250)) {
      await this.followOwner(remote.componentName)
      if (this.components.has(componentId)) return null
      // Quem só saiu da página pediu antes de sair, e vale. Quem perdeu o acesso enquanto isso, não.
      if (!this.ownsComponent(ws, componentId) && this.identityOf(ws) !== caller.auth) {
        throw new LiveError('REHYDRATION_REQUIRED', `COMPONENT_REHYDRATION_REQUIRED:${componentId}`)
      }

      const response = await cluster.forwardAction({
        ...call,
        sourceInstanceId: cluster.instanceId,
        targetInstanceId: remote.ownerInstanceId,
        componentId: remote.ownerComponentId,
        componentName: remote.componentName,
        requestId: this._generateId ? this._generateId() : defaultGenerateId(),
        callerConnectionId: caller.connectionId,
        callerSession: caller.auth.authenticated ? caller.auth.session : undefined,
      })
      if (response.success) return { result: response.result }
      if (!response.notRun || Date.now() > deadline) {
        throw new LiveError(response.code ?? 'ACTION_FAILED', response.error || 'Remote action failed')
      }
      await new Promise((resolve) => setTimeout(resolve, pause))
    }
  }

  cleanupConnection(ws: GenericWebSocket) {
    this.closedConnections.add(ws)
    if (!ws.data?.components) return

    const componentsToCleanup = Array.from(ws.data.components.keys()) as string[]
    const connId = ws.data.connectionId

    for (const componentId of componentsToCleanup) {
      const component = this.components.get(componentId)
      if (component && !this.isSingletonComponent(componentId)) {
        try {
          internals(component).onDisconnect()
        } catch (err) {
          logSwallowed('onDisconnect')(err)
        }
      }
      if (!this.removeSingletonConnection(componentId, ws, 'disconnect')) {
        this.cleanupComponent(componentId)
      }
    }

    // Also clean up any remote singleton connections for this ws
    if (connId) {
      for (const [name, remote] of this.remoteSingletons) {
        remote.connections.delete(connId)
        if (remote.connections.size === 0) {
          this.remoteSingletons.delete(name)
        }
      }
    }

    ws.data.components.clear()
  }

  /**
   * Re-send the current signed state of every component mounted on this
   * connection. Used to recover a client whose outgoing queue overflowed
   * (backpressure drop) and is therefore missing one or more STATE_DELTAs —
   * a full STATE_UPDATE snapshot brings it back in sync. Best-effort: skips
   * if the socket is gone, never throws.
   */
  resyncConnection(ws: GenericWebSocket): void {
    if (ws?.readyState !== 1 || !ws.data?.components) return

    for (const componentId of Array.from(ws.data.components.keys()) as string[]) {
      const component = this.components.get(componentId)
      if (!component) continue
      try {
        this.sendCurrentState(ws, component)
      } catch {
        /* best-effort recovery — never break the send path */
      }
    }
  }

  /** O estado do singleton como fica guardado no cluster: com a versão, para quem assumir depois. */
  private versioned(componentClass: LiveComponentClass, state: unknown): unknown {
    const { stateVersion } = componentClass
    return stateVersion === undefined || !isRecord(state) ? state : { ...state, __stateVersion: stateVersion }
  }

  /** O estado inteiro, assinado, de um componente para uma conexão (STATE_UPDATE). */
  private sendCurrentState(ws: GenericWebSocket, component: AnyLiveComponent): void {
    const componentName =
      this.signatureMeta.get(component.id)?.name ||
      (component.constructor as LiveComponentClass).componentName ||
      this.metadata.get(component.id)?.name ||
      ''
    const currentState = component.getSerializableState()
    const signedState = this.signComponentState(component, componentName, currentState)

    sendImmediate(
      ws,
      JSON.stringify({
        type: 'STATE_UPDATE',
        componentId: component.id,
        payload: { state: currentState, signedState },
      }),
    )
    internals(component)._stateManager?.checkSentLists()
  }

  /**
   * Listas com `id` vão como operações quando todos os que recebem o componente as entendem.
   * Com cluster, as outras instâncias repassam o delta a clientes que esta não conhece: lista inteira.
   */
  private trackLists(component: AnyLiveComponent, ws: GenericWebSocket, singletonName: string | null): void {
    internals(component)._stateManager?.trackLists(() => {
      if (singletonName === null) return ws.data?.listOps === true
      if (this.cluster) return false
      const singleton = this.singletons.get(singletonName)
      if (!singleton) return false
      for (const connection of singleton.connections.values()) if (connection.data?.listOps !== true) return false
      return true
    })
  }

  // ===== signedState: assinatura + renovação =====

  /**
   * Assina o estado de `component` para o cliente persistir e re-hidratar.
   * Versão: a informada, ou a última assinada + 1 (monotônica por componente).
   * Registra a assinatura no renewer (abre a janela de throttle).
   */
  private signComponentState(
    component: AnyLiveComponent,
    componentName: string,
    state: object,
    opts: { version?: number; backup?: boolean; plain?: boolean } = {},
  ): SignedState {
    // Assinado por outro caminho: o que o cliente guarda deixa de ser a base dos remendos.
    if (!opts.plain) this.signedPatches?.forget(component.id)
    const previous = this.signatureMeta.get(component.id)
    const version = opts.version ?? (previous ? previous.version + 1 : 1)
    // Dono: só quem estava logado pode retomar este estado (ver rehydrateComponent). Fica o
    // primeiro: trocar de usuário não passa ao novo o que o anterior escreveu.
    // Singleton não tem dono: o estado e a assinatura são de todos os conectados.
    const shared = (component.constructor as LiveComponentClass).singleton === true
    const owner = shared ? undefined : (previous?.owner ?? component.$auth?.session?.id)
    const { defaultState } = component.constructor as LiveComponentClass
    const signedState = this.stateSignature.signState(
      component.id,
      {
        ...withClearedFields(state, defaultState),
        __componentName: componentName,
        __owner: owner,
        // `undefined` some no JSON: sem `stateVersion`, o que é assinado não muda.
        __stateVersion: (component.constructor as LiveComponentClass).stateVersion,
      },
      version,
      { compress: !opts.plain, backup: opts.backup ?? true },
    )
    this.signatureMeta.set(component.id, { name: componentName, version, owner })
    this.signatureRenewer.markSigned(component.id)
    return signedState
  }

  /** Liga o gancho pós-delta do componente ao renewer (no-op se a renovação estiver desligada). */
  private installSignatureRenewal(component: AnyLiveComponent): void {
    if (!this.signatureRenewer.enabled) return
    const id = component.id
    internals(component)[STATE_DELTA_HOOK_KEY] = (change) =>
      change === 'rooms' ? this.signatureRenewer.expedite(id) : this.signatureRenewer.notifyDelta(id)
  }

  /**
   * Disparado pelo renewer (fora do caminho do delta): re-assina o estado ATUAL
   * e envia `STATE_SIGNATURE`. Pelo `emit` do componente, então num singleton
   * vai (uma assinatura só) para todas as conexões via EMIT_OVERRIDE.
   * Sem backup: renovações frequentes não devem girar o histórico de backups.
   */
  private renewSignedState(componentId: string): void {
    const component = this.components.get(componentId)
    const meta = this.signatureMeta.get(componentId)
    if (!component || !meta) return
    const state = component.getSerializableState()
    const choices = this.signedPatches ? this.patchChoicesOf(component, meta.name) : []
    if (!this.signedPatches || choices.length === 0 || !choices.every(Boolean)) {
      const signedState = this.signComponentState(component, meta.name, state, { backup: false })
      // Comprimido: grande o bastante para um remendo compensar.
      const offer = signedState.compressed === true && choices.includes(undefined)
      internals(component).emit('STATE_SIGNATURE', offer ? { signedState, patches: true } : { signedState })
      return
    }
    const signed = this.signComponentState(component, meta.name, state, { backup: false, plain: true })
    const shared = (component.constructor as LiveComponentClass).singleton === true
    const ws = this.wsConnections.get(componentId)
    const owner = shared ? component : (ws?.data?.userId ?? ws)
    const renewal = this.signedPatches.renew(componentId, owner, signed, () =>
      this.stateSignature.compressSigned(signed),
    )
    internals(component).emit('STATE_SIGNATURE', renewal)
  }

  /** O que cada conexão que recebe o componente respondeu sobre remendos; `undefined`: ainda nada. */
  private patchChoicesOf(component: AnyLiveComponent, name: string): (boolean | undefined)[] {
    const shared = (component.constructor as LiveComponentClass).singleton === true
    const ws = this.wsConnections.get(component.id)
    const connections = shared ? [...(this.singletons.get(name)?.connections.values() ?? [])] : ws ? [ws] : []
    const choices = this.patchChoices.get(component.id)
    return connections.map((connection) => choices?.get(connection))
  }

  private choosePatches(
    ws: GenericWebSocket,
    componentId: string,
    { accept, resend }: { accept: boolean; resend?: boolean | undefined },
  ): void {
    const component = this.components.get(componentId)
    const meta = this.signatureMeta.get(componentId)
    // Sem erro: a resposta pode cruzar com a saída do componente.
    if (!this.signedPatches || !component || !meta || !this.ownsComponent(ws, componentId)) return
    let choices = this.patchChoices.get(componentId)
    if (!choices) this.patchChoices.set(componentId, (choices = new WeakMap()))
    choices.set(ws, accept)
    if (!resend) return
    // Só para quem pediu: num singleton, os outros recebem a deles na próxima renovação.
    const state = component.getSerializableState()
    const signedState = this.signComponentState(component, meta.name, state, { backup: false })
    sendImmediate(ws, JSON.stringify({ type: 'STATE_SIGNATURE', componentId, payload: { signedState } }))
  }

  /** Quanto se guarda para mandar as renovações como remendo. */
  get signedPatchUsage(): { components: number; bytes: number } {
    return this.signedPatches?.usage ?? { components: 0, bytes: 0 }
  }

  /** Components with a state signature scheduled and not sent yet. */
  get pendingSignatureRenewals(): number {
    return this.signatureRenewer.pendingCount
  }

  private forgetSignedState(componentId: string): void {
    this.signatureRenewer.forget(componentId)
    this.signedPatches?.forget(componentId)
    this.patchChoices.delete(componentId)
    this.signatureMeta.delete(componentId)
    this.stateSignature.clearBackups?.(componentId)
  }

  getStats() {
    return {
      components: this.components.size,
      definitions: this.definitions.size,
      rooms: this.rooms.size,
      connections: this.wsConnections.size,
      singletons: Object.fromEntries(
        Array.from(this.singletons.entries()).map(([name, s]) => [
          name,
          { componentId: s.instance.id, connections: s.connections.size },
        ]),
      ),
      remoteSingletons: Object.fromEntries(
        Array.from(this.remoteSingletons.entries()).map(([name, r]) => [
          name,
          { componentId: r.componentId, ownerInstanceId: r.ownerInstanceId, connections: r.connections.size },
        ]),
      ),
      roomDetails: Object.fromEntries(
        Array.from(this.rooms.entries()).map(([roomId, components]) => [roomId, components.size]),
      ),
    }
  }

  getRegisteredComponentNames(): string[] {
    return [...new Set([...this.definitions.keys(), ...this.autoDiscoveredComponents.keys()])]
  }

  /**
   * Estado atual de um singleton que qualquer visitante pode montar, para quem precisa dele fora
   * de uma conexão (o primeiro HTML de uma página). `null` quando ninguém o tem montado: o
   * singleton é destruído quando a última conexão sai.
   *
   * Recusa componente que não é singleton (o estado é de uma conexão) e componente que pede
   * login (o estado não pode ir para um HTML que é igual para todos). `$private` não entra.
   */
  async publicSingletonState(componentName: string): Promise<Record<string, unknown> | null> {
    const componentClass = (this.definitions.get(componentName)?.component ??
      this.autoDiscoveredComponents.get(componentName)) as LiveComponentClass | undefined
    if (!componentClass) throw new LiveError('COMPONENT_NOT_FOUND', `Component '${componentName}' not found`)
    if (componentClass.singleton !== true) {
      throw new LiveError(
        'INVALID_STATE',
        `${componentName} is not a singleton: its state belongs to one connection and cannot be read outside it`,
      )
    }
    const access = await this.authManager.authorizeComponent(ANONYMOUS_CONTEXT, componentClass.auth)
    if (!access.allowed) {
      throw new LiveError('AUTH_DENIED', `${componentName} requires login: its state cannot be read for every visitor`)
    }
    let state: unknown =
      this.singletons.get(componentName)?.instance.getSerializableState() ??
      this.remoteSingletons.get(componentName)?.lastState
    // Cluster: o singleton pode estar vivo em outra instância sem nenhum cliente nesta.
    if (!state && this.cluster) {
      try {
        const owner = await this.cluster.getSingletonOwner(componentName)
        if (owner) state = (await this.cluster.loadState(owner.componentId))?.state
      } catch (error) {
        // Redis fora do ar não derruba a página: ela sai com o estado padrão.
        logError(`[live] Could not read the state of '${componentName}' from the cluster`, error)
      }
    }
    // Cópia: quem recebe não altera o estado do componente, e só leva o que viraria JSON.
    return isRecord(state) ? (JSON.parse(JSON.stringify(state)) as Record<string, unknown>) : null
  }

  getComponent(componentId: string): AnyLiveComponent | undefined {
    return this.components.get(componentId)
  }

  getRoomComponents(roomId: string): AnyLiveComponent[] {
    const componentIds = this.rooms.get(roomId) || new Set<string>()
    const found: AnyLiveComponent[] = []
    for (const id of componentIds) {
      const component = this.components.get(id)
      if (component) found.push(component)
    }
    return found
  }

  /** Metadados e métricas de um componente que acabou de nascer, montado ou retomado; saem em `cleanupComponent`. */
  private startMetrics(componentId: string, componentName: string, version?: string): ComponentMetadata {
    const metadata = this.createComponentMetadata(componentId, componentName, version)
    this.metadata.set(componentId, metadata)
    this.performanceMonitor.initializeComponent(componentId, componentName)
    return metadata
  }

  private createComponentMetadata(componentId: string, componentName: string, version = '1.0.0'): ComponentMetadata {
    return {
      id: componentId,
      name: componentName,
      version,
      mountedAt: new Date(),
      lastActivity: Date.now(),
      state: 'mounting',
      healthStatus: 'healthy',
      dependencies: [],
      services: new Map(),
      metrics: { renderCount: 0, actionCount: 0, errorCount: 0, averageRenderTime: 0, memoryUsage: 0 },
      migrationHistory: [],
    }
  }

  updateComponentActivity(componentId: string): boolean {
    const metadata = this.metadata.get(componentId)
    if (metadata) {
      metadata.lastActivity = Date.now()
      metadata.state = 'active'
      return true
    }
    return false
  }

  recordComponentMetrics(componentId: string, renderTime?: number, action?: string): void {
    const metadata = this.metadata.get(componentId)
    if (!metadata) return
    if (renderTime) {
      metadata.metrics.renderCount++
      metadata.metrics.averageRenderTime =
        (metadata.metrics.averageRenderTime * (metadata.metrics.renderCount - 1) + renderTime) /
        metadata.metrics.renderCount
      metadata.metrics.lastRenderTime = renderTime
    }
    if (action) metadata.metrics.actionCount++
    this.updateComponentActivity(componentId)
  }

  recordComponentError(componentId: string, _error: Error): void {
    const metadata = this.metadata.get(componentId)
    if (metadata) {
      metadata.metrics.errorCount++
      metadata.healthStatus = metadata.metrics.errorCount > 5 ? 'unhealthy' : 'degraded'
    }
  }

  private performHealthChecks(): void {
    // Metade da validade: numa queda, ainda sobra a outra metade para voltar.
    this.signatureRenewer.renewOlderThan(this.stateSignature.maxStateAge / 2)
    this.signedPatches?.sweep(PATCH_BASE_IDLE_MS)
    for (const [componentId, metadata] of this.metadata) {
      if (!this.components.get(componentId)) continue
      if (metadata.metrics.errorCount > 10) metadata.healthStatus = 'unhealthy'
      else if (Date.now() - metadata.lastActivity > 300000) metadata.healthStatus = 'degraded'
    }
  }

  private cleanupComponent(componentId: string): void {
    const component = this.components.get(componentId)
    if (component)
      try {
        component.destroy?.()
      } catch (err) {
        logSwallowed('destroy')(err)
      }
    // Uma action assíncrona ainda pode mudar o estado depois daqui: não há mais o que assinar.
    if (component) internals(component)[STATE_DELTA_HOOK_KEY] = null
    this.forgetSignedState(componentId)
    this.performanceMonitor.removeComponent(componentId)
    unregisterComponentLogging(componentId)
    this.components.delete(componentId)
    this.metadata.delete(componentId)
    this.wsConnections.delete(componentId)
    for (const [roomId, componentIds] of this.rooms) {
      componentIds.delete(componentId)
      if (componentIds.size === 0) this.rooms.delete(roomId)
    }
  }

  cleanup(): void {
    this.stopped = true
    if (this.healthCheckInterval) clearInterval(this.healthCheckInterval)
    if (this.ownerCheckInterval) clearInterval(this.ownerCheckInterval)
    this.signatureRenewer.stop()
    for (const { outgoing } of this.singletons.values()) outgoing?.seal()
    this.singletons.clear()
    this.remoteSingletons.clear()
    for (const [componentId] of this.components) this.cleanupComponent(componentId)
  }
}
