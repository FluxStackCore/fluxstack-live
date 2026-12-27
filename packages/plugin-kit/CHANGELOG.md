# Changelog

## 0.5.0 — 2026-12-27

### Security

- **Command injection in dependency install.** Names and versions from a plugin's manifest were
  joined into a shell command, so `"lib": "1.0.0 & evil"` ran `evil`. Both are now checked against
  an allow-list (`INVALID_DEPENDENCY`) and passed as separate arguments. Ranges such as `>=4 <5`,
  which the shell used to break, now install.
- **`PluginDiscovery` no longer imports npm packages that are not whitelisted.** `discoverAll`
  ignored `includeNpm: false`, and there was no whitelist at all. New options `allowedPlugins` and
  `enforceNpmWhitelist` (default `true`); a package outside the list is refused before its code runs.
- `PluginRegistry.loadPlugin()` checks the whitelist before importing a path inside `node_modules`.
- `PluginDiscovery.loadPlugin()` refuses names containing `..`.
- The npm whitelist is enforced when a plugin is registered, including `.use()`
  (`enforceNpmWhitelist: false` opts out).

### Changed

- **`PluginDiscovery` loads no npm plugin until you pass `allowedPlugins`** (see above).
- `^1.0.0` no longer accepts 2.0.0. `~`, `>=4 <5`, `1.x`, `a - b` and `||` are understood too, both
  for installed packages and for conflicts between plugins.
- A plugin whose dependency failed `setup` is not set up; it reports `DEPENDENCY_SETUP_FAILED`.
- `onBeforeServerStop` and `onServerStop` run in reverse load order.

### Fixed

- A hook that throws synchronously left its 30 s timeout armed, which later rejected with nobody
  listening (Node ends the process on that).
- A plugin refused for closing a dependency cycle stayed registered and made every later
  registration fail.
- Concurrent `initialize()` calls ran every `setup` twice.
- A disabled plugin registered after `initialize()` still ran its `setup`.
- Loading a plugin from disk failed on Node for Windows (`C:\...` is not a valid import URL).
- `unregisterPlugin()` waits for the registry and reports its errors.

### Added

- `requestBody` on `Plugin` and `readBody()` on `RequestContext`: the request body is read on demand.
