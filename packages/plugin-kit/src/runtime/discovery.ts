/**
 * Plugin discovery system.
 *
 * Scans directories for plugins, loads their manifests, resolves their
 * entry points, dynamically imports them, and returns `PluginLoadResult`
 * objects with validation warnings.
 *
 * Three sources are supported:
 *   1. **Built-in**   — plugins shipped inside the host app (e.g.
 *                        `core/plugins/built-in/` in FluxStack)
 *   2. **External**   — plugins in a user-owned `plugins/` directory
 *   3. **npm**        — packages in `node_modules/` whose name starts
 *                        with `fluxstack-plugin-`. Only packages listed in
 *                        `allowedPlugins` are imported.
 */

import type { PluginManifest, PluginLoadResult, PluginDiscoveryOptions } from '../types'
import type { Logger } from '../types/logger'
import type { ErasedPlugin } from './erased-plugin'
import { readdir, readFile } from 'fs/promises'
import { basename, join, resolve } from 'path'
import { existsSync } from 'fs'
import { pathToFileURL } from 'url'
import { npmPackageName } from './npm-package'

// TConfig apagado — ver erased-plugin.ts
type Plugin = ErasedPlugin

export interface PluginDiscoveryConfig {
  logger?: Logger
  baseDir?: string
  builtInDir?: string
  externalDir?: string
  nodeModulesDir?: string
  /**
   * npm packages allowed to be imported (package names). Anything else in
   * `node_modules` is refused without running its code.
   */
  allowedPlugins?: string[] | undefined
  /** Set to false to trust every npm package. Default: true. */
  enforceNpmWhitelist?: boolean | undefined
}

export class PluginDiscovery {
  private logger: Logger | undefined
  private baseDir: string
  private builtInDir: string
  private externalDir: string
  private nodeModulesDir: string
  private allowedPlugins: string[]
  private enforceNpmWhitelist: boolean

  constructor(config: PluginDiscoveryConfig = {}) {
    this.logger = config.logger
    this.baseDir = config.baseDir || process.cwd()
    this.builtInDir = config.builtInDir || join(this.baseDir, 'core/plugins/built-in')
    this.externalDir = config.externalDir || join(this.baseDir, 'plugins')
    this.nodeModulesDir = config.nodeModulesDir || join(this.baseDir, 'node_modules')
    this.allowedPlugins = config.allowedPlugins ?? []
    this.enforceNpmWhitelist = config.enforceNpmWhitelist ?? true
  }

  /**
   * Discover all available plugins across the configured sources.
   *
   * `includeNpm` follows `includeExternal` when omitted.
   */
  async discoverAll(options: PluginDiscoveryOptions = {}): Promise<PluginLoadResult[]> {
    const results: PluginLoadResult[] = []
    const { includeBuiltIn = true, includeExternal = true, includeNpm = includeExternal } = options

    if (includeBuiltIn) {
      const builtInResults = await this.discoverBuiltInPlugins()
      results.push(...builtInResults)
    }

    if (includeExternal) {
      const externalResults = await this.discoverExternalPlugins()
      results.push(...externalResults)
    }

    if (includeNpm) {
      const npmResults = await this.discoverNpmPlugins()
      results.push(...npmResults)
    }

    return results
  }

  async discoverBuiltInPlugins(): Promise<PluginLoadResult[]> {
    if (!existsSync(this.builtInDir)) {
      this.logger?.debug('Built-in plugins directory not found', { dir: this.builtInDir })
      return []
    }

    return this.discoverPluginsInDirectory(this.builtInDir, 'built-in')
  }

  async discoverExternalPlugins(): Promise<PluginLoadResult[]> {
    if (!existsSync(this.externalDir)) {
      this.logger?.debug('External plugins directory not found', { dir: this.externalDir })
      return []
    }

    return this.discoverPluginsInDirectory(this.externalDir, 'external')
  }

  async discoverNpmPlugins(): Promise<PluginLoadResult[]> {
    if (!existsSync(this.nodeModulesDir)) {
      this.logger?.debug('Node modules directory not found', { dir: this.nodeModulesDir })
      return []
    }

    const results: PluginLoadResult[] = []

    try {
      const entries = await readdir(this.nodeModulesDir, { withFileTypes: true })

      for (const entry of entries) {
        if (entry.isDirectory() && entry.name.startsWith('fluxstack-plugin-')) {
          const pluginDir = join(this.nodeModulesDir, entry.name)
          const result = await this.loadPluginFromDirectory(pluginDir, 'npm')
          results.push(result)
        }
      }
    } catch (error) {
      this.logger?.error('Failed to discover npm plugins', { error })
    }

    return results
  }

  /**
   * Load a specific plugin by name, trying all sources.
   */
  async loadPlugin(name: string): Promise<PluginLoadResult> {
    // `..` sairia do diretório de plugins
    if (name.split(/[\\/]/).includes('..')) {
      return { success: false, error: `Invalid plugin name '${name}'` }
    }

    const builtInPath = join(this.builtInDir, name)
    if (existsSync(builtInPath)) {
      return this.loadPluginFromDirectory(builtInPath, 'built-in')
    }

    const externalPath = join(this.externalDir, name)
    if (existsSync(externalPath)) {
      return this.loadPluginFromDirectory(externalPath, 'external')
    }

    const npmPath = join(this.nodeModulesDir, `fluxstack-plugin-${name}`)
    if (existsSync(npmPath)) {
      return this.loadPluginFromDirectory(npmPath, 'npm')
    }

    return {
      success: false,
      error: `Plugin '${name}' not found in any plugin directory`,
    }
  }

  private async discoverPluginsInDirectory(
    directory: string,
    source: 'built-in' | 'external' | 'npm',
  ): Promise<PluginLoadResult[]> {
    const results: PluginLoadResult[] = []

    try {
      const entries = await readdir(directory, { withFileTypes: true })

      for (const entry of entries) {
        if (entry.isDirectory()) {
          const pluginDir = join(directory, entry.name)
          const result = await this.loadPluginFromDirectory(pluginDir, source)
          results.push(result)
        }
      }
    } catch (error) {
      this.logger?.error(`Failed to discover plugins in directory '${directory}'`, { error })
      results.push({
        success: false,
        error: `Failed to scan directory: ${error instanceof Error ? error.message : String(error)}`,
      })
    }

    return results
  }

  private async loadPluginFromDirectory(
    pluginDir: string,
    source: 'built-in' | 'external' | 'npm',
  ): Promise<PluginLoadResult> {
    if (source === 'npm' && this.enforceNpmWhitelist) {
      const packageName = npmPackageName(pluginDir) ?? basename(pluginDir)
      if (!this.allowedPlugins.includes(packageName)) {
        this.logger?.warn(`NPM plugin '${packageName}' blocked: Not in whitelist (allowedPlugins)`)
        return { success: false, error: `Plugin '${packageName}' is not in the allowed plugins whitelist` }
      }
    }

    try {
      const manifest = await this.loadPluginManifest(pluginDir)

      const pluginFile = await this.findPluginFile(pluginDir)
      if (!pluginFile) {
        return {
          success: false,
          error: 'No plugin entry point found (index.ts, index.js, plugin.ts, or plugin.js)',
        }
      }

      const pluginModule = await import(pathToFileURL(resolve(pluginFile)).href)
      const plugin: Plugin = pluginModule.default || pluginModule

      if (!this.isValidPlugin(plugin)) {
        return {
          success: false,
          error: 'Invalid plugin: must export a plugin object with a name property',
        }
      }

      const warnings: string[] = []
      if (manifest) {
        const manifestWarnings = this.validateManifestCompatibility(plugin, manifest)
        warnings.push(...manifestWarnings)
      } else {
        warnings.push('No plugin manifest found')
      }

      this.logger?.debug(`Loaded plugin '${plugin.name}' from ${source}`, {
        plugin: plugin.name,
        version: plugin.version,
        source,
        path: pluginDir,
      })

      return {
        success: true,
        plugin,
        warnings,
      }
    } catch (error) {
      this.logger?.error(`Failed to load plugin from '${pluginDir}'`, { error })
      return {
        success: false,
        error: error instanceof Error ? error.message : String(error),
      }
    }
  }

  private async loadPluginManifest(pluginDir: string): Promise<PluginManifest | undefined> {
    const manifestPath = join(pluginDir, 'plugin.json')

    if (!existsSync(manifestPath)) {
      // Try package.json for npm plugins
      const packagePath = join(pluginDir, 'package.json')
      if (existsSync(packagePath)) {
        try {
          const packageContent = await readFile(packagePath, 'utf-8')
          const packageJson = JSON.parse(packageContent)

          if (packageJson.fluxstack) {
            return {
              name: packageJson.name,
              version: packageJson.version,
              description: packageJson.description || '',
              author: packageJson.author || '',
              license: packageJson.license || '',
              homepage: packageJson.homepage,
              repository: packageJson.repository,
              keywords: packageJson.keywords || [],
              dependencies: packageJson.dependencies || {},
              peerDependencies: packageJson.peerDependencies,
              fluxstack: packageJson.fluxstack,
            }
          }
        } catch (error) {
          this.logger?.warn(`Failed to parse package.json in '${pluginDir}'`, { error })
        }
      }
      return undefined
    }

    try {
      const manifestContent = await readFile(manifestPath, 'utf-8')
      return JSON.parse(manifestContent)
    } catch (error) {
      this.logger?.warn(`Failed to parse plugin manifest in '${pluginDir}'`, { error })
      return undefined
    }
  }

  private async findPluginFile(pluginDir: string): Promise<string | null> {
    const possibleFiles = [
      'index.ts',
      'index.js',
      'plugin.ts',
      'plugin.js',
      'src/index.ts',
      'src/index.js',
      'dist/index.js',
    ]

    for (const file of possibleFiles) {
      const filePath = join(pluginDir, file)
      if (existsSync(filePath)) {
        return filePath
      }
    }

    return null
  }

  private isValidPlugin(plugin: unknown): plugin is Plugin {
    if (!plugin || typeof plugin !== 'object') {
      return false
    }

    const pluginObj = plugin as Record<string, unknown>

    if (typeof pluginObj.name !== 'string' || pluginObj.name.length === 0) {
      return false
    }

    const hookNames = [
      'setup',
      'onConfigLoad',
      'onBeforeServerStart',
      'onServerStart',
      'onAfterServerStart',
      'onBeforeServerStop',
      'onServerStop',
      'onRequest',
      'onResponse',
      'onError',
    ]

    for (const hook of hookNames) {
      if (hook in pluginObj && typeof pluginObj[hook] !== 'function') {
        this.logger?.warn(
          `Plugin "${pluginObj.name}" has invalid hook "${hook}" (expected function, got ${typeof pluginObj[hook]})`,
        )
        return false
      }
    }

    return true
  }

  private validateManifestCompatibility(plugin: Plugin, manifest: PluginManifest): string[] {
    const warnings: string[] = []

    if (plugin.name !== manifest.name) {
      warnings.push(`Plugin name mismatch: plugin exports '${plugin.name}' but manifest declares '${manifest.name}'`)
    }

    if (plugin.version && plugin.version !== manifest.version) {
      warnings.push(
        `Plugin version mismatch: plugin exports '${plugin.version}' but manifest declares '${manifest.version}'`,
      )
    }

    // O bloco `fluxstack` pode faltar num plugin.json escrito à mão; antes isso
    // lançava TypeError (e só era checado quando o plugin tinha `dependencies`,
    // condição sem relação com hooks), derrubando o carregamento do plugin.
    const declaredHooks = manifest.fluxstack?.hooks
    if (Array.isArray(declaredHooks)) {
      const implementedHooks = Object.keys(plugin).filter((key) => key.startsWith('on') || key === 'setup')

      for (const hook of declaredHooks) {
        if (!implementedHooks.includes(hook as string)) {
          warnings.push(`Plugin declares hook '${hook}' in manifest but doesn't implement it`)
        }
      }
    }

    return warnings
  }
}
