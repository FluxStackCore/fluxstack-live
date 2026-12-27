/**
 * Plugin manager.
 *
 * Orchestrates the full plugin lifecycle: discovery, registration,
 * context setup, hook dispatch, metrics, and shutdown.
 *
 * The manager is generic over `TConfig` — the host app's config shape.
 * Plugins registered via this manager receive a `PluginContext<TConfig>`
 * with the concrete config instance.
 *
 * Key dependencies injected via the constructor:
 * - `logger`       — structural Logger interface
 * - `config`       — the host app's full config (passed through to plugin contexts)
 * - `settings`     — the plugin-related slice of config (enabled/disabled/etc.)
 * - `clientHooks`  — implementation of `PluginClientHooksAPI` (the registry
 *                     lives in the host app because it knows how to serve JS
 *                     to the browser; the manager just holds the reference)
 * - `app`          — optional host-app handle (e.g. Elysia app instance)
 */

import type {
  PluginHook,
  PluginHookResult,
  PluginMetrics,
  PluginExecutionContext,
  HookExecutionOptions,
  RequestContext,
  ResponseContext,
  ErrorContext,
  BuildContext,
  PluginContext,
  PluginClientHooksAPI,
} from '../types'
import type { Logger } from '../types/logger'
import type { ErasedPlugin } from './erased-plugin'
import { PluginRegistry, type PluginRegistrySettings } from './registry'
import { createPluginUtils } from './utils'
import { PluginError } from './errors'
import { EventEmitter } from 'events'

// O manager é genérico em TConfig (PluginManager<TConfig>) e repassa a config
// do host para PluginContext<TConfig>, mas o alias interno de Plugin é apagado
// para aceitar Plugin<HostConfig> em registerPlugin() — ver erased-plugin.ts
type Plugin = ErasedPlugin

/**
 * Helper: safely parse `request.url` which might be relative or absolute.
 */
function parseRequestURL(request: Request): URL {
  try {
    return new URL(request.url)
  } catch {
    const host = request.headers.get('host') || 'localhost'
    const protocol = request.headers.get('x-forwarded-proto') || 'http'
    return new URL(request.url, `${protocol}://${host}`)
  }
}

export interface PluginManagerConfig<TConfig = unknown> {
  /** The host app's full config — passed through to every plugin context */
  config: TConfig
  /** Plugin-related settings slice (enabled/disabled/discovery/whitelist) */
  settings: PluginRegistrySettings
  /** Structural Logger */
  logger: Logger
  /** Client-side hook registry (implementation lives in the host app) */
  clientHooks: PluginClientHooksAPI
  /** Optional host-app handle, typically the web framework instance */
  app?: unknown
}

export class PluginManager<TConfig = unknown> extends EventEmitter {
  private registry: PluginRegistry
  private config: TConfig
  private settings: PluginRegistrySettings
  private logger: Logger
  private clientHooks: PluginClientHooksAPI
  private app?: unknown
  private metrics: Map<string, PluginMetrics> = new Map()
  private contexts: Map<string, PluginContext<TConfig>> = new Map()
  private initialized = false
  private initializing: Promise<void> | undefined
  /** Plugins cujo setup falhou ou foi pulado por causa de uma dependência */
  private failedSetups: Set<string> = new Set()

  constructor(options: PluginManagerConfig<TConfig>) {
    super()
    this.config = options.config
    this.settings = options.settings
    this.logger = options.logger
    this.clientHooks = options.clientHooks
    this.app = options.app

    this.registry = new PluginRegistry({
      logger: this.logger,
      settings: this.settings,
    })
  }

  /**
   * Initialize the plugin manager.
   *
   * Sets up plugin contexts and runs the `setup` hook for every plugin
   * that is already in the registry. **Does not touch the filesystem.**
   *
   * Since 0.4.0: filesystem discovery has been removed from this
   * method. Host apps must register plugins explicitly via `.use()`
   * (in FluxStack, that means `framework.use(plugin)` or calling
   * `pluginManager.registerPlugin(plugin)` before `initialize()`).
   *
   * Rationale: auto-discovery via `readdir(node_modules)` / `readdir(plugins)`
   * silently broke in production bundles where those directories don't
   * exist, and prevented bundlers from statically including plugin code.
   * Static registration makes dev and prod behave identically and lets
   * the bundler tree-shake correctly.
   *
   * Concurrent calls share the same run. A plugin whose dependency failed its
   * `setup` is not set up either (`DEPENDENCY_SETUP_FAILED`).
   */
  async initialize(): Promise<void> {
    if (this.initialized) {
      return
    }

    this.initializing ??= this.runInitialize().finally(() => {
      this.initializing = undefined
    })
    return this.initializing
  }

  private async runInitialize(): Promise<void> {
    this.logger.debug('Initializing plugin manager')

    try {
      this.logger.debug('Setting up plugin contexts...')
      this.setupPluginContexts()
      this.logger.debug('Plugin contexts setup completed')

      this.logger.debug('Executing setup hooks...')
      await this.executeHook('setup')
      this.logger.debug('Setup hooks execution completed')

      this.initialized = true
      const stats = this.registry.getStats()
      this.logger.debug('Plugin manager initialized successfully', {
        totalPlugins: stats.totalPlugins,
        enabledPlugins: stats.enabledPlugins,
        loadOrder: stats.loadOrder,
      })
    } catch (error) {
      this.logger.error('Failed to initialize plugin manager', {
        error:
          error instanceof Error
            ? {
                message: error.message,
                stack: error.stack,
                name: error.name,
              }
            : error,
      })
      throw error
    }
  }

  /**
   * Shutdown the plugin manager.
   */
  async shutdown(): Promise<void> {
    if (!this.initialized) {
      return
    }

    this.logger.info('Shutting down plugin manager')

    try {
      await this.executeHook('onServerStop')
      this.initialized = false
      this.logger.info('Plugin manager shut down successfully')
    } catch (error) {
      this.logger.error('Error during plugin manager shutdown', { error })
    }
  }

  getRegistry(): PluginRegistry {
    return this.registry
  }

  async registerPlugin(plugin: Plugin): Promise<void> {
    await this.registry.register(plugin)
    this.setupPluginContext(plugin)

    if (this.initialized && this.isEnabled(plugin)) {
      await this.runSetup(plugin)
    }
  }

  async unregisterPlugin(name: string): Promise<void> {
    // Aguarda o registry: antes a Promise ficava solta — erro (plugin inexistente
    // ou com dependentes) virava unhandled rejection e o contexto/métricas eram
    // apagados mesmo com o plugin ainda registrado.
    await this.registry.unregister(name)
    this.contexts.delete(name)
    this.metrics.delete(name)
    this.failedSetups.delete(name)
  }

  /**
   * Run a plugin's `setup`, unless a plugin it depends on failed its own.
   */
  private async runSetup(
    plugin: Plugin,
    context?: unknown,
    options: { timeout?: number; retries?: number } = {},
  ): Promise<PluginHookResult> {
    const failedDependency = plugin.dependencies?.find((name) => this.failedSetups.has(name))
    if (failedDependency === undefined || !plugin.setup) {
      const result = await this.executePluginHook(plugin, 'setup', context, options)
      if (result.success && failedDependency === undefined) {
        this.failedSetups.delete(plugin.name)
      } else {
        this.failedSetups.add(plugin.name)
      }
      return result
    }

    this.failedSetups.add(plugin.name)
    const error = new PluginError(
      `Plugin '${plugin.name}' setup skipped: dependency '${failedDependency}' failed to set up`,
      'DEPENDENCY_SETUP_FAILED',
      500,
    )
    this.logger.error(error.message, { plugin: plugin.name, dependency: failedDependency })
    this.updatePluginMetrics(plugin.name, 'setup', 0, false)
    this.emit('plugin:error', { plugin: plugin.name, hook: 'setup', error })
    return { success: false, error, duration: 0, plugin: plugin.name, hook: 'setup' }
  }

  /**
   * Execute a hook on all enabled plugins, in load order. The stop hooks run
   * in reverse, so a plugin stops before the ones it depends on.
   */
  async executeHook(
    hook: PluginHook,
    context?: unknown,
    options: HookExecutionOptions = {},
  ): Promise<PluginHookResult[]> {
    const { timeout = 30000, parallel = false, stopOnError = false, retries = 0 } = options

    const results: PluginHookResult[] = []
    const loadOrder = this.registry.getLoadOrder()
    if (hook === 'onBeforeServerStop' || hook === 'onServerStop') loadOrder.reverse()
    const enabledPlugins = this.getEnabledPlugins()
    const enabledSet = new Set(enabledPlugins.map((p) => p.name))

    this.logger.debug(`Executing hook '${hook}' on ${enabledPlugins.length} plugins`, {
      hook,
      plugins: enabledPlugins.map((p) => p.name),
      parallel,
      timeout,
    })

    const executePlugin = async (plugin: Plugin): Promise<PluginHookResult> => {
      if (!enabledSet.has(plugin.name)) {
        return {
          success: true,
          duration: 0,
          plugin: plugin.name,
          hook,
        }
      }

      if (hook === 'setup') {
        return this.runSetup(plugin, context, { timeout, retries })
      }

      return this.executePluginHook(plugin, hook, context, { timeout, retries })
    }

    try {
      if (parallel) {
        const promises = loadOrder
          .map((name) => this.registry.get(name))
          .filter(Boolean)
          .map((plugin) => executePlugin(plugin!))

        const settled = await Promise.allSettled(promises)

        for (const result of settled) {
          if (result.status === 'fulfilled') {
            results.push(result.value)
          } else {
            results.push({
              success: false,
              error: result.reason,
              duration: 0,
              plugin: 'unknown',
              hook,
            })
          }
        }
      } else {
        for (const pluginName of loadOrder) {
          const plugin = this.registry.get(pluginName)
          if (!plugin) continue

          const result = await executePlugin(plugin)
          results.push(result)

          if (!result.success && stopOnError) {
            this.logger.error(`Hook execution stopped due to error in plugin '${plugin.name}'`, {
              hook,
              plugin: plugin.name,
              error: result.error,
            })
            break
          }
        }
      }

      this.emit('hook:after', { hook, results, context })

      return results
    } catch (error) {
      this.logger.error(`Hook '${hook}' execution failed`, { error })
      this.emit('hook:error', { hook, error, context })
      throw error
    }
  }

  /**
   * Execute a specific hook on a specific plugin, with timeout + retry.
   */
  async executePluginHook(
    plugin: Plugin,
    hook: PluginHook,
    context?: unknown,
    options: { timeout?: number; retries?: number } = {},
  ): Promise<PluginHookResult> {
    const { timeout = 30000, retries = 0 } = options
    const startTime = Date.now()

    const hookFunction = (plugin as Record<string, unknown>)[hook]
    if (!hookFunction || typeof hookFunction !== 'function') {
      return {
        success: true,
        duration: 0,
        plugin: plugin.name,
        hook,
      }
    }

    this.emit('hook:before', { plugin: plugin.name, hook, context })

    let attempt = 0
    let lastError: Error | undefined

    while (attempt <= retries) {
      try {
        const pluginContext = this.getPluginContext(plugin.name)
        const executionContext: PluginExecutionContext<TConfig> = {
          plugin,
          hook,
          startTime: Date.now(),
          timeout,
          retries,
        }

        let timeoutId: ReturnType<typeof setTimeout> | undefined
        const timeoutPromise = new Promise<never>((_, reject) => {
          timeoutId = setTimeout(() => {
            reject(
              new PluginError(
                `Plugin '${plugin.name}' hook '${hook}' timed out after ${timeout}ms`,
                'PLUGIN_TIMEOUT',
                408,
              ),
            )
          }, timeout)
        })

        // O hook roda dentro do try: se lançar de forma síncrona, o timer também
        // é cancelado (antes ficava armado e rejeitava sem ninguém ouvindo).
        try {
          let hookPromise: Promise<unknown>

          switch (hook) {
            case 'setup':
            case 'onServerStart':
            case 'onServerStop':
              hookPromise = Promise.resolve((hookFunction as Function)(pluginContext))
              break
            case 'onRequest':
            case 'onResponse':
            case 'onError':
            case 'onBuild':
            case 'onBuildComplete':
              hookPromise = Promise.resolve((hookFunction as Function)(context))
              break
            default:
              hookPromise = Promise.resolve((hookFunction as Function)(context || pluginContext))
          }

          await Promise.race([hookPromise, timeoutPromise])
        } finally {
          clearTimeout(timeoutId)
        }

        const duration = Date.now() - startTime

        this.updatePluginMetrics(plugin.name, hook, duration, true)

        this.logger.debug(`Plugin '${plugin.name}' hook '${hook}' completed successfully`, {
          plugin: plugin.name,
          hook,
          duration,
          attempt: attempt + 1,
        })

        return {
          success: true,
          duration,
          plugin: plugin.name,
          hook,
          context: executionContext,
        }
      } catch (error) {
        lastError = error instanceof Error ? error : new Error(String(error))
        attempt++

        this.logger.warn(`Plugin '${plugin.name}' hook '${hook}' failed (attempt ${attempt}/${retries + 1})`, {
          plugin: plugin.name,
          hook,
          error: lastError.message,
          attempt,
        })

        if (attempt <= retries) {
          // Exponential backoff
          await new Promise((resolve) => setTimeout(resolve, Math.pow(2, attempt - 1) * 1000))
        }
      }
    }

    const duration = Date.now() - startTime

    this.updatePluginMetrics(plugin.name, hook, duration, false)

    this.emit('plugin:error', { plugin: plugin.name, hook, error: lastError })

    // Build result without undefined `error` key to respect
    // exactOptionalPropertyTypes: true on PluginHookResult.error
    return {
      success: false,
      ...(lastError ? { error: lastError } : {}),
      duration,
      plugin: plugin.name,
      hook,
    }
  }

  getPluginMetrics(pluginName?: string): PluginMetrics | Map<string, PluginMetrics> {
    if (pluginName) {
      return (
        this.metrics.get(pluginName) || {
          loadTime: 0,
          setupTime: 0,
          hookExecutions: new Map(),
          errors: 0,
          warnings: 0,
        }
      )
    }
    return this.metrics
  }

  private isEnabled(plugin: Plugin): boolean {
    const enabledNames = this.settings.enabled ?? []
    const disabledNames = this.settings.disabled ?? []

    if (disabledNames.includes(plugin.name)) return false
    return enabledNames.length === 0 || enabledNames.includes(plugin.name)
  }

  private getEnabledPlugins(): Plugin[] {
    return this.registry.getAll().filter((plugin) => this.isEnabled(plugin))
  }

  private setupPluginContexts(): void {
    const plugins = this.registry.getAll()

    for (const plugin of plugins) {
      this.setupPluginContext(plugin)
    }
  }

  private setupPluginContext(plugin: Plugin): void {
    const context: PluginContext<TConfig> = {
      config: this.config,
      logger: this.logger.child ? this.logger.child({ plugin: plugin.name }) : this.logger,
      app: this.app,
      utils: createPluginUtils(this.logger),
      registry: this.registry,
      clientHooks: this.clientHooks,
    }

    this.contexts.set(plugin.name, context)

    this.metrics.set(plugin.name, {
      loadTime: 0,
      setupTime: 0,
      hookExecutions: new Map(),
      errors: 0,
      warnings: 0,
    })
  }

  private getPluginContext(pluginName: string): PluginContext<TConfig> {
    const context = this.contexts.get(pluginName)
    if (!context) {
      throw new PluginError(`Plugin context not found for '${pluginName}'`, 'PLUGIN_CONTEXT_NOT_FOUND', 500)
    }
    return context
  }

  private updatePluginMetrics(pluginName: string, hook: PluginHook, duration: number, success: boolean): void {
    const metrics = this.metrics.get(pluginName)
    if (!metrics) return

    const currentCount = metrics.hookExecutions.get(hook) || 0
    metrics.hookExecutions.set(hook, currentCount + 1)

    if (success) {
      if (hook === 'setup') {
        metrics.setupTime = duration
      }
    } else {
      metrics.errors++
    }

    metrics.lastExecution = new Date()
  }
}

// ─── Context factory helpers ────────────────────────────────

/**
 * Create a RequestContext from an HTTP Request.
 */
export function createRequestContext(request: Request, additionalData: Record<string, unknown> = {}): RequestContext {
  const url = parseRequestURL(request)

  return {
    request,
    path: url.pathname,
    method: request.method,
    headers: (() => {
      const headers: Record<string, string> = {}
      request.headers.forEach((value, key) => {
        headers[key] = value
      })
      return headers
    })(),
    query: Object.fromEntries(url.searchParams.entries()),
    params: {},
    startTime: Date.now(),
    ...additionalData,
  }
}

/**
 * Create a ResponseContext from a RequestContext + Response.
 */
export function createResponseContext(
  requestContext: RequestContext,
  response: Response,
  additionalData: Record<string, unknown> = {},
): ResponseContext {
  return {
    ...requestContext,
    response,
    statusCode: response.status,
    duration: Date.now() - requestContext.startTime,
    size: parseInt(response.headers.get('content-length') || '0', 10),
    ...additionalData,
  }
}

/**
 * Create an ErrorContext from a RequestContext + Error.
 */
export function createErrorContext(
  requestContext: RequestContext,
  error: Error,
  additionalData: Record<string, unknown> = {},
): ErrorContext {
  return {
    ...requestContext,
    error,
    duration: Date.now() - requestContext.startTime,
    handled: false,
    ...additionalData,
  }
}

/**
 * Create a BuildContext. Generic over `TConfig` so the host app's
 * concrete config flows through to build hooks.
 */
export function createBuildContext<TConfig = unknown>(
  target: string,
  outDir: string,
  mode: 'development' | 'production',
  config: TConfig,
): BuildContext<TConfig> {
  return {
    target,
    outDir,
    mode,
    config,
  }
}
