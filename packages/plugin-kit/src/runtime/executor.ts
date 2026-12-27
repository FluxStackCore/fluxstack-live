/**
 * Plugin executor.
 *
 * Builds execution plans for a hook across a set of plugins, handling
 * priority ordering, dependency-driven topological sort, circular
 * dependency detection, and parallel grouping.
 */

import type {
  PluginHook,
  PluginHookResult,
  PluginPriority,
  HookExecutionOptions,
} from '../types'
import type { Logger } from '../types/logger'
import type { ErasedPlugin } from './erased-plugin'
import { PluginError } from './errors'

export interface PluginExecutionPlan {
  hook: PluginHook
  plugins: PluginExecutionStep[]
  parallel: boolean
  totalPlugins: number
}

export interface PluginExecutionStep {
  plugin: Plugin
  priority: number
  dependencies: string[]
  dependents: string[]
  canExecuteInParallel: boolean
}

// TConfig apagado — ver erased-plugin.ts
type Plugin = ErasedPlugin

export class PluginExecutor {
  private logger: Logger

  constructor(logger: Logger) {
    this.logger = logger
  }

  /**
   * Create an execution plan for a hook.
   */
  createExecutionPlan(
    plugins: Plugin[],
    hook: PluginHook,
    options: HookExecutionOptions = {},
  ): PluginExecutionPlan {
    const { parallel = false } = options

    const applicablePlugins = plugins.filter(plugin => {
      const hookFunction = (plugin as Record<string, unknown>)[hook]
      return hookFunction && typeof hookFunction === 'function'
    })

    const steps = applicablePlugins.map(plugin => this.createExecutionStep(plugin, plugins))

    const sortedSteps = this.sortExecutionSteps(steps, hook)

    return {
      hook,
      plugins: sortedSteps,
      parallel,
      totalPlugins: applicablePlugins.length,
    }
  }

  /**
   * Execute plugins according to a plan.
   */
  async executePlan(
    plan: PluginExecutionPlan,
    context: unknown,
    executor: (plugin: Plugin, hook: PluginHook, context: unknown) => Promise<PluginHookResult>,
  ): Promise<PluginHookResult[]> {
    const results: PluginHookResult[] = []

    this.logger.debug(`Executing plan for hook '${plan.hook}'`, {
      hook: plan.hook,
      totalPlugins: plan.totalPlugins,
      parallel: plan.parallel,
    })

    if (plan.parallel) {
      const groups = this.createParallelGroups(plan.plugins)

      for (const group of groups) {
        const groupPromises = group.map(step => executor(step.plugin, plan.hook, context))

        const groupResults = await Promise.allSettled(groupPromises)

        for (const [i, step] of group.entries()) {
          const result = groupResults[i]
          if (!result) continue
          if (result.status === 'fulfilled') {
            results.push(result.value)
          } else {
            results.push({
              success: false,
              error: result.reason,
              duration: 0,
              plugin: step.plugin.name,
              hook: plan.hook,
            })
          }
        }
      }
    } else {
      // Execute sequentially
      for (const step of plan.plugins) {
        const result = await executor(step.plugin, plan.hook, context)
        results.push(result)
      }
    }

    return results
  }

  /**
   * Validate an execution plan (circular deps, missing deps).
   */
  validateExecutionPlan(plan: PluginExecutionPlan): { valid: boolean; errors: string[] } {
    const errors: string[] = []

    const visited = new Set<string>()
    const visiting = new Set<string>()

    const checkCircular = (step: PluginExecutionStep) => {
      if (visiting.has(step.plugin.name)) {
        errors.push(`Circular dependency detected involving plugin '${step.plugin.name}'`)
        return
      }

      if (visited.has(step.plugin.name)) {
        return
      }

      visiting.add(step.plugin.name)

      for (const depName of step.dependencies) {
        const depStep = plan.plugins.find(s => s.plugin.name === depName)
        if (depStep) {
          checkCircular(depStep)
        }
      }

      visiting.delete(step.plugin.name)
      visited.add(step.plugin.name)
    }

    for (const step of plan.plugins) {
      checkCircular(step)
    }

    for (const step of plan.plugins) {
      for (const depName of step.dependencies) {
        const depExists = plan.plugins.some(s => s.plugin.name === depName)
        if (!depExists) {
          errors.push(
            `Plugin '${step.plugin.name}' depends on '${depName}' which is not available`,
          )
        }
      }
    }

    return {
      valid: errors.length === 0,
      errors,
    }
  }

  private createExecutionStep(plugin: Plugin, allPlugins: Plugin[]): PluginExecutionStep {
    const priority = this.normalizePriority(plugin.priority)
    const dependencies = plugin.dependencies || []

    const dependents = allPlugins
      .filter(p => p.dependencies?.includes(plugin.name))
      .map(p => p.name)

    const canExecuteInParallel = dependencies.length === 0

    return {
      plugin,
      priority,
      dependencies,
      dependents,
      canExecuteInParallel,
    }
  }

  private sortExecutionSteps(
    steps: PluginExecutionStep[],
    hook: PluginHook,
  ): PluginExecutionStep[] {
    // Topological sort with priority consideration
    const sorted: PluginExecutionStep[] = []
    const visited = new Set<string>()
    const visiting = new Set<string>()

    const visit = (step: PluginExecutionStep) => {
      if (visiting.has(step.plugin.name)) {
        throw new PluginError(
          `Circular dependency detected involving plugin '${step.plugin.name}' for hook '${hook}'`,
          'CIRCULAR_DEPENDENCY',
          400,
        )
      }

      if (visited.has(step.plugin.name)) {
        return
      }

      visiting.add(step.plugin.name)

      for (const depName of step.dependencies) {
        const depStep = steps.find(s => s.plugin.name === depName)
        if (depStep) {
          visit(depStep)
        }
      }

      visiting.delete(step.plugin.name)
      visited.add(step.plugin.name)
      sorted.push(step)
    }

    const prioritySorted = [...steps].sort((a, b) => b.priority - a.priority)

    for (const step of prioritySorted) {
      visit(step)
    }

    return sorted
  }

  private createParallelGroups(steps: PluginExecutionStep[]): PluginExecutionStep[][] {
    const groups: PluginExecutionStep[][] = []
    const processed = new Set<string>()

    // Dependências fora do plano (plugin sem este hook / não registrado) não
    // bloqueiam — mesma regra do sortExecutionSteps.
    const inPlan = new Set(steps.map(s => s.plugin.name))

    while (processed.size < steps.length) {
      const currentGroup: PluginExecutionStep[] = []

      for (const step of steps) {
        if (processed.has(step.plugin.name)) {
          continue
        }

        // Só conta o que terminou em rodadas ANTERIORES: marcar `processed`
        // dentro da mesma rodada punha o dependente no mesmo grupo paralelo
        // das suas dependências (rodavam ao mesmo tempo).
        const canExecute = step.dependencies.every(dep => !inPlan.has(dep) || processed.has(dep))

        if (canExecute) {
          currentGroup.push(step)
        }
      }

      for (const step of currentGroup) {
        processed.add(step.plugin.name)
      }

      if (currentGroup.length === 0) {
        // Shouldn't happen if dependencies are valid
        const remaining = steps.filter(s => !processed.has(s.plugin.name))
        throw new PluginError(
          `Unable to resolve dependencies for plugins: ${remaining.map(s => s.plugin.name).join(', ')}`,
          'DEPENDENCY_RESOLUTION_ERROR',
          400,
        )
      }

      currentGroup.sort((a, b) => b.priority - a.priority)
      groups.push(currentGroup)
    }

    return groups
  }

  private normalizePriority(priority?: number | PluginPriority): number {
    if (typeof priority === 'number') {
      return priority
    }

    switch (priority) {
      case 'highest':
        return 1000
      case 'high':
        return 750
      case 'normal':
        return 500
      case 'low':
        return 250
      case 'lowest':
        return 0
      default:
        return 500 // default to normal
    }
  }
}

/**
 * Plugin execution statistics.
 */
export interface PluginExecutionStats {
  totalPlugins: number
  successfulPlugins: number
  failedPlugins: number
  totalDuration: number
  averageDuration: number
  slowestPlugin: { name: string; duration: number } | null
  fastestPlugin: { name: string; duration: number } | null
}

/**
 * Calculate execution statistics from a set of hook results.
 */
export function calculateExecutionStats(results: PluginHookResult[]): PluginExecutionStats {
  const totalPlugins = results.length
  const successfulPlugins = results.filter(r => r.success).length
  const failedPlugins = totalPlugins - successfulPlugins
  const totalDuration = results.reduce((sum, r) => sum + r.duration, 0)
  const averageDuration = totalPlugins > 0 ? totalDuration / totalPlugins : 0

  let slowestPlugin: { name: string; duration: number } | null = null
  let fastestPlugin: { name: string; duration: number } | null = null

  for (const result of results) {
    if (!slowestPlugin || result.duration > slowestPlugin.duration) {
      slowestPlugin = { name: result.plugin, duration: result.duration }
    }

    if (!fastestPlugin || result.duration < fastestPlugin.duration) {
      fastestPlugin = { name: result.plugin, duration: result.duration }
    }
  }

  return {
    totalPlugins,
    successfulPlugins,
    failedPlugins,
    totalDuration,
    averageDuration,
    slowestPlugin,
    fastestPlugin,
  }
}
