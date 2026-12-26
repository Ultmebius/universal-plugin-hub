/**
 * Install / uninstall / toggle / update lifecycle for plugins.
 *
 * Coordinates registration and metadata. Projection, filesystem replacement,
 * transaction lanes and host configuration each have a single owner.
 */
import { existsSync, mkdirSync, rmSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { createHash } from 'node:crypto'
import { installedDir, pluginDataDir, compiledHooksPath, marketRoot, readState, writeState, slugify, sourceCacheDir, isSameOrInsidePath } from './store.js'
import { ensureSourceCloned, materializePlugin, pullSource, sourceRepositoryDir, normalizeRemotePluginSource, remoteCheckoutDir, pluginPath } from './market.js'
import { normalizeVersion, describePlugin, readPluginManifest, readPluginShortDescription, formatDisplayName, invalidateParserCaches, invalidateMarketplaceCache, readMarketplace, resolvePluginCommand, compileResolvedHooks } from './parser.js'
import { marketplaceComponentOverrides } from './ecosystems/plugin.js'
import { SKILL_VARIANT, marketplaceEntryTitle, usesCodexManifest } from './parser.js'
import { cleanupLegacyPresets } from './agents-map.js'
import { buildPluginIcons } from './icons.js'
import { invalidateHooksCache } from './hooks.js'
import { cordisPatchPath, LSP_HOST_PACKAGES, semverGt } from './host/lsp.js'
import { loadCordisPatch, readCordisPatch, writeCordisPatch, withCordisPatchBatch } from './host/patch.js'
import { resolveCommandPath } from './host/command.js'
import {
  canRegisterAnyLsp, registerLspDefinitions, getPluginLspServers, registerLspServer,
  unregisterPluginLsp, registerPluginLsp, isLspActive, getLspServerId,
} from './host/lsp-registration.js'
import { syncPluginSkillsToDsh, removePluginSkillsFromDsh, updateSkillOwners, withSkillMirrorLock } from './host/skill-mirror.js'
import { projectedSkillNames, projectPluginSkills, repairLegacySkillFolders } from './install/skill-projection.js'
import { removeManagedDirAsync, replaceManagedDirAsync, stagePluginUpdate, stageOrphanedMirrors, withFileRollback } from './install/files.js'
import { isUploadedSkillTarget } from './skill-uploads.js'
import {
  withSourceLock, withPluginLock, withPluginMutation, isPluginLocked, bumpPluginEpoch, currentPluginEpoch,
} from './install/transaction.js'

import { getPluginConnectors, getConnectorId, usesScopedConnectorIds } from './mcp/definitions.js'
import { unregisterConnector } from './mcp/connectors.js'
import { cancelActivePluginProbes, abortPluginConnectorProbes } from './mcp/transport.js'
import { readMcpToolsState, MCP_TOOLS_STATE_PATH } from './mcp/tools-state.js'
import { warmInstalledConnectorTools } from './mcp/discovery.js'
import {
  clearPluginToolCache, invalidateInstalledTools, legacyConnectorDefaults, stopPluginVerifications, unregisterPluginConnectors,
  clearOwnedTools, restorePluginConnectors, installedConnectorDetails,
} from './mcp/plugin.js'

// Preserve existing public installer exports: each binding shares its module's state.
export { readCordisPatch, writeCordisPatch, resolveCommandPath, getLspServerId, getPluginLspServers,
  registerLspServer, unregisterPluginLsp, registerPluginLsp, isLspActive, syncPluginSkillsToDsh,
  removePluginSkillsFromDsh, removeManagedDirAsync, replaceManagedDirAsync, withPluginLock, withSourceLock }
export { isScanDirRegistered, syncAllInstalledSkillsToDsh } from './host/skill-mirror.js'

// Keep existing installer imports working while consumers migrate to the host adapter.
export {
  cordisPatchPath, resolveActiveProfileName, findDshMainNodeModules, findDshVersion, resolveHostPackageRoot,
  evaluateHostPackageCompatibility, hasHostPackagesInstalled, selectMatchingVersion, matchingPublishedVersion,
  installProfilePackages, LSP_CORE_ID, LSP_TOOL_ID, LSP_HOST_PACKAGES,
} from './host/lsp.js'
export {
  getConnectorId, getConnectorEntry, connectorRequiresAuth, isConnectorAuthenticated, oauthConnectorStatus,
  isConnectorActive, getPluginConnectors, substitutePluginRoot, registerConnector, userMcpConfig,
} from './mcp/definitions.js'
export {
  unregisterConnector, removeUserMcp, renameUserMcp, toggleConnector, verifyConnectorAuth,
  probeConnectorAuth, probeUserMcpUpdate, enableConnector, saveConnectorAuth,
} from './mcp/connectors.js'
export { queryStdioToolsList, cancelActivePluginProbes } from './mcp/transport.js'
export { readMcpToolsState, writeMcpToolsState, getDisabledTools, setToolDisabled } from './mcp/tools-state.js'
export { fetchConnectorTools } from './mcp/discovery.js'

/** Legacy external Claude Code hook bridge package name (used only to migrate old cordis.patch.yml entries). */
const LEGACY_HOOK_BRIDGE_PKG = '@deepseek-ai/dsh-hooks-claude-code'

/** Legacy patch id of a plugin's external hooks bridge entry. */
export function getHookBridgeId(pluginName) {
  return `hooks-${slugify(pluginName)}`
}

function hasLegacyHookBridgeEntry(pluginName) {
  const hookId = getHookBridgeId(pluginName)
  for (const block of readCordisPatch()) {
    if (!block || !Array.isArray(block.insert)) continue
    for (const entry of block.insert) {
      if (entry?.id === hookId && entry?.name === LEGACY_HOOK_BRIDGE_PKG) return true
    }
  }
  return false
}

function removeLegacyHookEntryFromPatch(pluginName) {
  const id = getHookBridgeId(pluginName)
  const patch = readCordisPatch()
  let changed = false
  for (const item of patch) {
    if (item && Array.isArray(item.insert)) {
      const before = item.insert.length
      item.insert = item.insert.filter((entry) => entry && !(entry.id === id && (!entry.name || entry.name === LEGACY_HOOK_BRIDGE_PKG)))
      if (item.insert.length !== before) changed = true
    }
  }
  const cleaned = patch.filter((item) => !item || !Array.isArray(item.insert) || item.insert.length > 0)
  if (changed) {
    writeCordisPatch(cleaned)
  }
}

/** Host packages referenced by a plugin's active patch entries (LSP only; hooks run natively). */
export function requiredHostPackagesForPlugin(pluginName) {
  const slug = slugify(pluginName)
  const lspPrefix = `lsp-${slug}-`
  let needsLsp = false
  for (const block of readCordisPatch()) {
    if (!block || !Array.isArray(block.insert)) continue
    for (const entry of block.insert) {
      if (!entry || typeof entry.id !== 'string') continue
      if (entry.id.startsWith(lspPrefix)) needsLsp = true
    }
  }
  return needsLsp ? [...LSP_HOST_PACKAGES] : []
}

/** Synchronously compile a plugin's hooks for the native hook runtime and clean any legacy bridge entry. */
function registerPluginHooksSync(pluginName, manifest) {
  const target = installedDir(pluginName)
  const dataDir = pluginDataDir(pluginName)
  const compiled = compileResolvedHooks(target, manifest, dataDir)
  // A version that dropped its hooks must also lose the previous compiled config,
  // otherwise the old hooks keep firing after reinstall.
  if (!compiled) {
    unregisterPluginHooks(pluginName)
    return { ok: true, registered: [] }
  }

  const outPath = compiledHooksPath(pluginName)
  mkdirSync(dirname(outPath), { recursive: true })
  mkdirSync(dataDir, { recursive: true })
  writeFileSync(outPath, JSON.stringify(compiled, null, 2), 'utf8')

  if (hasLegacyHookBridgeEntry(pluginName)) {
    removeLegacyHookEntryFromPatch(pluginName)
  }
  invalidateHooksCache()
  return { ok: true, registered: [outPath] }
}

/**
 * Compile an installed plugin's Claude/Codex hooks for the hub's native Cordis hook
 * runtime (`src/hooks.js`) and remove any legacy external bridge entry.
 */
export async function registerPluginHooks(pluginName) {
  return registerPluginHooksSync(pluginName)
}

/** Remove a plugin's compiled hooks config and any legacy bridge entry from cordis.patch.yml. */
export function unregisterPluginHooks(pluginName) {
  if (hasLegacyHookBridgeEntry(pluginName)) {
    removeLegacyHookEntryFromPatch(pluginName)
  }
  try {
    rmSync(compiledHooksPath(pluginName), { force: true })
  } catch {}
  invalidateHooksCache()
  return { ok: true }
}

/**
 * One-time migration on startup: remove hub-managed `@deepseek-ai/dsh-hooks-claude-code`
 * entries from `cordis.patch.yml` (preserving user-authored entries) and refresh
 * compiled hook configs for enabled plugins so native metadata is complete.
 */
export function migrateLegacyHookBridges() {
  const state = readState()
  const plugins = Array.isArray(state?.plugins) ? state.plugins : []
  const installedHookIds = new Set(plugins.filter((p) => p?.name).map((p) => getHookBridgeId(p.name)))
  const compiledRoot = join(marketRoot(), 'compiled-hooks')
  const removed = []

  const patchFile = cordisPatchPath()
  if (existsSync(patchFile)) {
    try {
      const patch = loadCordisPatch(patchFile)
      const pendingRemoved = []
      for (const block of patch) {
        if (!block || !Array.isArray(block.insert)) continue
        block.insert = block.insert.filter((entry) => {
          if (!entry || typeof entry.id !== 'string') return true
          const isManagedId = entry.id.startsWith('hooks-')
          const isLegacyBridgePkg = entry.name === LEGACY_HOOK_BRIDGE_PKG
          const cfgPath = entry.config?.configPath
          const pointsToHubCompiled = typeof cfgPath === 'string' && isSameOrInsidePath(cfgPath, compiledRoot)
          if (isManagedId && isLegacyBridgePkg && (pointsToHubCompiled || (!cfgPath && installedHookIds.has(entry.id)))) {
            pendingRemoved.push(entry.id)
            return false
          }
          return true
        })
      }
      if (pendingRemoved.length > 0) {
        const cleaned = patch.filter((item) => !item || !Array.isArray(item.insert) || item.insert.length > 0)
        writeCordisPatch(cleaned)
        removed.push(...pendingRemoved)
      }
    } catch {}
  }

  const synced = []
  for (const rec of plugins) {
    if (!rec?.name || rec.name === 'user-mcp' || rec.enabled === false) continue
    try {
      const target = installedDir(rec.name)
      if (!existsSync(target)) continue
      const dataDir = pluginDataDir(rec.name)
      const compiled = compileResolvedHooks(target, readPluginManifest(target), dataDir)
      if (!compiled) continue
      const outPath = compiledHooksPath(rec.name)
      const serialized = JSON.stringify(compiled, null, 2)
      let prev = null
      try {
        if (existsSync(outPath)) prev = readFileSync(outPath, 'utf8')
      } catch {}
      if (prev !== serialized) {
        mkdirSync(dirname(outPath), { recursive: true })
        mkdirSync(dataDir, { recursive: true })
        writeFileSync(outPath, serialized, 'utf8')
        synced.push(rec.name)
      }
    } catch {}
  }

  invalidateHooksCache()
  return { removed, synced }
}

/**
 * LSP servers this process has already auto-activated via `installedDetails`.
 * Once a server is auto-registered, we never auto-register it again, even if
 * it later disappears from the patch — the user manually removing the entry
 * (e.g. to disable the LSP without uninstalling the plugin) must be honored.
 */
const autoActivatedLspServers = new Set()

/**
 * Install a plugin from the marketplace into the installed tree.
 * Returns a result summary for the UI.
 */
export function installPlugin(options) {
  return withPluginMutation(options.pluginName, 'install', cancelActivePluginProbes,
    () => installMarketplacePluginUnlocked(options))
}

async function installMarketplacePluginUnlocked(options) {
  return withSourceLock(options.sourceId, () => installMarketplacePluginFromSourceLocked(options))
}

/** Return true when installing/updating this plugin may mutate cordis.patch.yml. */
function installMayWriteCordisPatch(pluginName, dir, row, previous, prevConnectors, initialEnabled) {
  const dataDir = pluginDataDir(pluginName)
  const incoming = describePlugin(dir, { pluginName, rowFallback: row, dataDir })
  const incomingNames = new Set(incoming.ownership.connectors)
  if (incoming.connectors.warning) throw new Error(incoming.connectors.warning)
  if (prevConnectors.some((name) => !incomingNames.has(name))) return true
  if (hasLegacyHookBridgeEntry(pluginName)) return true

  if (previous) {
    if (previous.lspServers.length > 0) return true
    if (!initialEnabled && prevConnectors.length > 0) return true
  }
  if (!initialEnabled) return false

  return canRegisterAnyLsp(dir, dataDir, incoming.lspServers)
}

/** Best-effort cleanup of files and registrations written during a failed fresh install. */
async function rollbackFreshInstall(pluginName, target) {
  try { unregisterPluginHooks(pluginName) } catch {}
  try { unregisterPluginLsp(pluginName) } catch {}
  const rolledBackConnectors = existsSync(target) ? getPluginConnectors(target) : []
  for (const c of rolledBackConnectors) {
    try { unregisterConnector(pluginName, c.name) } catch {}
  }
  await removePluginSkillsFromDsh(pluginName, { allowQuarantine: true, preserveOtherEnabled: true }).catch(() => {})
  try { rmSync(compiledHooksPath(pluginName), { force: true }) } catch {}
  await removeManagedDirAsync(target, { allowTrash: true }).catch(() => {})
}

async function installMarketplacePluginFromSourceLocked({ sourceId, pluginName, refresh = false, sourcePulled = false, initialEnabled = true }) {
  const state = readState()
  const source = state.sources.find((s) => s.id === sourceId)
  if (!source) throw new Error(`unknown source: ${sourceId}`)
  const installed = state.plugins.find(plugin => plugin.name === pluginName)
  if (installed && installed.sourceId !== sourceId) {
    const owner = state.sources.find(item => item.id === installed.sourceId)
    throw new Error(`插件 ${pluginName} 已从 ${owner?.name || installed.sourceId} 安装，请在管理页操作`)
  }

  // Check ownership before a pull as well as on a fresh install. Local imports
  // and unpacked catalogs without Git metadata remain usable offline.
  const cache = sourceCacheDir(sourceId)
  if (/^https?:\/\//i.test(source.url) && (!existsSync(cache) || existsSync(join(cache, '.git')))) {
    await ensureSourceCloned(sourceId, source.url, { onCloned() { sourcePulled = true } })
  }
  if (refresh && !sourcePulled && existsSync(join(cache, '.git'))) {
    await pullSource(sourceId)
    sourcePulled = true
  }
  // Read the new catalog after the checkout changes, even inside its normal TTL.
  if (refresh || sourcePulled) invalidateMarketplaceCache(sourceId)
  if (refresh && installed) clearPluginToolCache(pluginName)
  const row = await findMarketRow(sourceId, pluginName)
  if (!row) throw new Error(`plugin not found in marketplace: ${pluginName}`)

  let effectiveRefresh = refresh
  let allowStaleFallback = false
  if (!effectiveRefresh && row.source && typeof row.source === 'object' && row.version) {
    const normalizedSource = normalizeRemotePluginSource(row.source)
    if (
      normalizedSource &&
      ['url', 'git-subdir', 'github'].includes(normalizedSource.source) &&
      typeof normalizedSource.url === 'string' &&
      /^https?:\/\//.test(normalizedSource.url) &&
      !normalizedSource.sha &&
      !sourceRepositoryDir(sourceCacheDir(sourceId), normalizedSource)
    ) {
      const checkout = remoteCheckoutDir(normalizedSource.url, normalizedSource.ref)
      if (existsSync(join(checkout, '.git'))) {
        try {
          const cachedPluginDir = normalizedSource.path ? pluginPath(checkout, normalizedSource.path) : checkout
          const cachedVersion = normalizeVersion(readPluginManifest(cachedPluginDir, false)?.version)
          const rowVersion = normalizeVersion(row.version)
          if (rowVersion && cachedVersion && semverGt(rowVersion, cachedVersion)) {
            effectiveRefresh = true
            allowStaleFallback = true
          }
        } catch {}
      }
    }
  }

  return materializePlugin(sourceId, pluginName, row.source, {
    refresh: effectiveRefresh,
    sourcePulled,
    allowStaleFallback,
    consume: dir => {
      // The initial catalog may predate a remote clone, update or sparse
      // checkout. Resolve the actual siblings while the checkout is locked.
      if (typeof row.source === 'object') {
        invalidateMarketplaceCache(sourceId)
        const [current] = readMarketplace(sourceId, new Set([pluginName]))
        if (!current) throw new Error('插件条目已变更，请刷新市场后重试。')
        return installFromCheckout({ sourceId, pluginName, row: current, dir, installed, initialEnabled })
      }
      return installFromCheckout({ sourceId, pluginName, row, dir, installed, initialEnabled })
    },
  })
}

function installFromCheckout(options) {
  const projected = projectedSkillNames(options.dir, options.pluginName, options.row)
  return withSkillMirrorLock(options.pluginName, () => installFromCheckoutLocked(options), options.dir, projected)
}

async function installFromCheckoutLocked({ sourceId, pluginName, row, dir, installed, initialEnabled }) {
  const target = installedDir(pluginName)
  if (row[SKILL_VARIANT]?.paths?.length === 0) {
    throw new Error('此市场条目声明的技能路径均无效，已停止安装。')
  }

  // Reinstalling must not inherit the previous copy's registrations: skills it
  // no longer ships and MCP servers it dropped would otherwise stay visible.
  await abortPluginConnectorProbes(pluginName)
  const previous = existsSync(target) ? describePlugin(target, { sourceId, pluginName, readConnectors: getPluginConnectors }) : null
  const prevConnectors = previous?.ownership.connectors || []
  const oldDefaults = installed && previous ? legacyConnectorDefaults(pluginName, previous.connectors) : undefined
  const mayWritePatch = installMayWriteCordisPatch(pluginName, dir, row, previous, prevConnectors, initialEnabled)
  if (mayWritePatch) loadCordisPatch(cordisPatchPath())

  const update = installed && previous ? await stagePluginUpdate(dir, target) : null
  const recovery = installed && !previous ? stageOrphanedMirrors(marketRoot()) : null
  // Keep the same shared skills active through both publication and rollback.
  const preferred = new Set()
  let published = false
  try {
    if (previous) {
      await removePluginSkillsFromDsh(pluginName, { allowQuarantine: true, preserveOtherEnabled: true, deferCleanup: true, preferred })
    }
    if (update) await update.publish()
    else await replaceManagedDirAsync(dir, target, undefined, false, { deferCleanup: true, inPlaceFallback: true, excludeNames: new Set(['.git']) })
    published = true
    const result = await materializeAndRegisterPlugin({ sourceId, pluginName, row, target, installed, prevConnectors, oldDefaults, initialEnabled, mayWritePatch, preferred, recovery })
    update?.discard()
    recovery?.discard()
    return result
  } catch (error) {
    if (update) {
      if (published) await removePluginSkillsFromDsh(pluginName, { deferCleanup: true }).catch(() => {})
      await update.restore()
      invalidateParserCaches()
      if (installed.enabled !== false) await syncPluginSkillsToDsh(pluginName, undefined, { repairOnly: true, preferred })
      if (!published && ((error.syscall === 'rename' && error.dest === target) ||
          (error.syscall === 'lstat' && error.path === target)) &&
          ['EPERM', 'EACCES', 'EBUSY', 'ENOTEMPTY'].includes(error.code)) {
        throw new Error(`无法替换插件目录（${error.code}），已恢复旧版。请关闭可能占用该目录的程序后重试。`, { cause: error })
      }
    } else if (recovery) {
      await recovery.restore(isUploadedSkillTarget)
      await removeManagedDirAsync(target, { deferCleanup: true })
      invalidateParserCaches()
    } else await rollbackFreshInstall(pluginName, target)
    throw error
  }
}

async function materializeAndRegisterPlugin({ sourceId, pluginName, row, target, installed, prevConnectors, oldDefaults, initialEnabled, mayWritePatch, preferred, recovery }) {
  // Persist marketplace-declared components into the installed copy's manifest
  // when `strict: false` or when absent on disk, preserving any existing
  // `.codex-plugin/plugin.json` / root `plugin.json` metadata.
  const existingDiskManifest = readPluginManifest(target)
  const keysToPersist = marketplaceComponentOverrides(existingDiskManifest, row)
  const variant = row[SKILL_VARIANT]
  if (keysToPersist.length > 0 || variant) {
    const manifestDir = join(target, usesCodexManifest(target) ? '.codex-plugin' : '.claude-plugin')
    mkdirSync(manifestDir, { recursive: true })
    const manifestPath = join(manifestDir, 'plugin.json')
    let installedManifest = existingDiskManifest && typeof existingDiskManifest === 'object' ? { ...existingDiskManifest } : {}
    // Don't serialize merged metadata into the native manifest. Doing so
    // promotes a Codex fallback into an explicit Claude declaration.
    if (existsSync(manifestPath)) installedManifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
    if (!installedManifest.name) installedManifest.name = row.name
    if (!installedManifest.version && row.version) installedManifest.version = row.version
    if (!installedManifest.description && row.description) installedManifest.description = row.description
    if (row.strict !== undefined) installedManifest.strict = row.strict
    for (const k of keysToPersist) installedManifest[k] = row[k]
    if (variant) {
      installedManifest.name = pluginName
      installedManifest.displayName = row.displayName
      installedManifest.description = row.description
      if (variant.paths) installedManifest.skills = variant.paths
    }
    writeFileSync(manifestPath, JSON.stringify(installedManifest, null, 2), 'utf8')
  }

  // Commands and other declared components can be read now. Defer the skills
  // projection until generated mirrors and delegates have been written.
  const plugin = describePlugin(target, {
    readConnectors: getPluginConnectors,
    sourceId, pluginName, source: row.source, dataDir: pluginDataDir(pluginName),
    manifest: keysToPersist.length || variant ? readPluginManifest(target) : existingDiskManifest,
  })
  const { skillsDir, agents, validAgents, subagentsHub, convertErrors } =
    await projectPluginSkills(plugin, target, pluginName, row.displayName, variant?.paths)

  // Clean any legacy preset directories left by prior versions
  cleanupLegacyPresets(pluginName)

  const { skills, prompts, connectors, hooks } = plugin

  // Sync skills and subagent delegates to DSH native skills directory when enabled.
  const owners = new Map()
  if (initialEnabled && existsSync(skillsDir)) {
    await syncPluginSkillsToDsh(pluginName, undefined, { preferred, owners, recovery })
  }

  const lspServers = plugin.lspServers
  const lspErrors = []
  const register = () => {
    for (const name of prevConnectors) {
      if (!connectors.some((c) => c.name === name)) unregisterConnector(pluginName, name)
    }
    unregisterPluginLsp(pluginName)
    if (initialEnabled) {
      // Auto-register LSP servers declared by the plugin. The host packages
      // (dsh-lsp / dsh-lsp-stdio / dsh-tool-lsp) were pre-provisioned by the
      // hub's `apply()` at DSH startup — this step is a single, race-free
      // patch write. `lspErrors` still surface other failures (the user-installed
      // language server binary not on PATH, missing extensionToLanguage, etc.).
      // Drop the previous version's server entries; the loop re-adds the ones this
      // version still declares, so removed servers stop loading.
      for (const r of registerLspDefinitions(pluginName, lspServers)) {
        if (!r.ok && r.error) lspErrors.push(r.error)
      }

      // Register the plugin's Claude/Codex hooks into DSH via the hooks bridge.
      // The bridge package was pre-provisioned by the hub's `apply()`; this is a
      // single patch write.
      registerPluginHooksSync(pluginName, plugin.manifest)
    } else {
      for (const c of connectors) {
        unregisterConnector(pluginName, c.name, { keepDefinition: true })
      }
      unregisterPluginHooks(pluginName)
    }
  }

  const record = {
    id: plugin.ownership.id,
    sourceId,
    name: pluginName,
    displayName: row.displayName || pluginName,
    ...(variant ? { skillVariant: true, scopedSkills: Boolean(variant.paths) } : {}),
    description: row.description || '',
    author: row.author ?? null,
    enabled: initialEnabled,
    firstInstalledAt: installed?.firstInstalledAt ?? installed?.installedAt ?? Date.now(),
    installedAt: Date.now(),
    skillCount: skills.length,
    agentCount: agents.length,
    promptCount: prompts.length,
    connectorCount: connectors.length,
    ...(usesScopedConnectorIds(pluginName) ? { mcpScopedIds: true } : {}),
    hookCount: hooks.length,
    lspServerCount: lspServers.length,
    version: plugin.version ?? row.version ?? null,
  }
  // Take the snapshot only after all awaits. Registration and state publication
  // run synchronously, so an unrelated plugin's changes cannot interleave here.
  const files = [compiledHooksPath(pluginName)]
  if (mayWritePatch || (installed && connectors.length)) files.push(cordisPatchPath())
  if (prevConnectors.length || connectors.length) files.push(MCP_TOOLS_STATE_PATH())
  withFileRollback(installed ? files : [], () => {
    withCordisPatchBatch(() => {
      if (installed) invalidateInstalledTools(pluginName, connectors, oldDefaults)
      register()
    })
    const latest = readState()
    latest.plugins = [...latest.plugins.filter((p) => p.name !== pluginName), record]
    updateSkillOwners(latest, pluginName, owners)
    writeState(latest)
  })
  invalidateParserCaches()

  if (initialEnabled) {
    warmInstalledConnectorTools(pluginName, connectors, record)
  }

  return {
    ok: true,
    plugin: record,
    skills: skills.map((s) => s.command),
    subagents: validAgents,
    converted: validAgents,
    subagentsHub,
    connectors: plugin.ownership.connectors,
    lspServers: plugin.ownership.lspServers,
    lspErrors: lspErrors.length > 0 ? lspErrors : undefined,
    convertErrors,
    droppedFields: [],
    restartRequired: false,
  }
}

/** Uninstall: remove copy, unregister scan dir, clean legacy presets and connectors. */
export async function uninstallPlugin(pluginName) {
  bumpPluginEpoch(pluginName)
  cancelActivePluginProbes(pluginName)
  return withPluginLock(pluginName, () => withSkillMirrorLock(pluginName, () => uninstallPluginUnlocked(pluginName)))
}

async function uninstallPluginUnlocked(pluginName) {
  const sharedNamespace = pluginName === 'user-mcp'
  let stopping = stopPluginVerifications(pluginName)
  while (stopping) {
    await stopping
    stopping = stopPluginVerifications(pluginName)
  }
  await abortPluginConnectorProbes(pluginName)
  const target = installedDir(pluginName)
  await removePluginSkillsFromDsh(pluginName, { allowQuarantine: true, preserveOtherEnabled: true })
  const priorToolsState = readMcpToolsState()
  const plugin = existsSync(target) ? describePlugin(target, { pluginName, readConnectors: getPluginConnectors }) : null
  const ownedNames = unregisterPluginConnectors(pluginName, plugin, priorToolsState)
  unregisterPluginLsp(pluginName)
  unregisterPluginHooks(pluginName)
  await abortPluginConnectorProbes(pluginName)
  await removeManagedDirAsync(target, { allowTrash: false })
  if (!sharedNamespace) await removeManagedDirAsync(pluginDataDir(pluginName), { allowTrash: false })

  // Clean any legacy preset directories left by prior versions
  cleanupLegacyPresets(pluginName)

  clearOwnedTools(pluginName, ownedNames)

  // Re-read state after awaits so concurrent mutations to other plugins are preserved.
  const latestState = readState()
  latestState.plugins = latestState.plugins.filter((p) => p.name !== pluginName)
  updateSkillOwners(latestState, pluginName)
  writeState(latestState)
  invalidateParserCaches()
  return { ok: true }
}

/** Toggle a plugin's skills scanning and connectors on/off. */
export async function togglePlugin(pluginName, enabled, options = {}) {
  const epoch = bumpPluginEpoch(pluginName)
  cancelActivePluginProbes(pluginName)
  return withPluginLock(pluginName, () => withSkillMirrorLock(pluginName, () => togglePluginUnlocked(pluginName, enabled, epoch, options)))
}

async function togglePluginUnlocked(pluginName, enabled, epoch, options = {}) {
  const state = readState()
  const rec = state.plugins.find((p) => p.name === pluginName)
  if (!rec) throw new Error(`plugin not installed: ${pluginName}`)
  const target = installedDir(pluginName)
  const skillsDir = join(target, 'skills')
  const pluginConnectors = getPluginConnectors(target)
  const lspErrors = []
  const sameInstall = (item) => item.name === pluginName && item.sourceId === rec.sourceId && item.installedAt === rec.installedAt
  const stillCurrent = () => currentPluginEpoch(pluginName) === epoch
  const owners = new Map()
  const rollbackEnable = async () => {
    try { unregisterPluginHooks(pluginName) } catch {}
    try { unregisterPluginLsp(pluginName) } catch {}
    await removePluginSkillsFromDsh(pluginName, { allowQuarantine: true, preserveOtherEnabled: true }).catch(() => {})
  }

  if (enabled) {
    try {
      if (existsSync(skillsDir)) {
        await syncPluginSkillsToDsh(pluginName, () => stillCurrent() && readState().plugins.some(sameInstall), { owners })
      }
      if (!stillCurrent()) {
        if (rec.enabled === false) await rollbackEnable()
        return { ok: false, error: '插件状态已变更，请刷新后重试' }
      }
      withCordisPatchBatch(() => {
        for (const r of registerPluginLsp(pluginName)) {
          if (!r.ok && r.error) lspErrors.push(r.error)
        }
        registerPluginHooksSync(pluginName)
      })
    } catch (err) {
      if (rec.enabled === false) await rollbackEnable()
      throw err
    }
  } else {
    cancelActivePluginProbes(pluginName)
    const preferred = new Set()
    try {
      await removePluginSkillsFromDsh(pluginName, { allowQuarantine: true, preserveOtherEnabled: true, preferred })
      withCordisPatchBatch(() => {
        for (const c of pluginConnectors) {
          unregisterConnector(pluginName, c.name, { keepDefinition: true })
        }
        unregisterPluginLsp(pluginName)
        unregisterPluginHooks(pluginName)
      })
    } catch (err) {
      if (rec.enabled !== false && existsSync(skillsDir)) {
        await syncPluginSkillsToDsh(
          pluginName,
          () => stillCurrent() && readState().plugins.some(item => sameInstall(item) && item.enabled !== false),
          { repairOnly: true, preferred },
        ).catch(() => {})
      }
      throw err
    }
  }
  const latest = readState()
  if (!latest.plugins.some(sameInstall)) return { ok: false, error: '插件已变更，请刷新后重试' }
  if (enabled && !stillCurrent()) {
    if (rec.enabled === false) await rollbackEnable()
    return { ok: false, error: '插件状态已变更，请刷新后重试' }
  }
  updateSkillOwners(latest, pluginName, owners)
  writeState({ ...latest, plugins: latest.plugins.map(item => sameInstall(item) ? { ...item, enabled } : item) })
  let pendingConnectorNames = []
  if (enabled && pluginConnectors.length > 0) {
    const canEnable = () => stillCurrent() && readState().plugins.some(item => sameInstall(item) && item.enabled !== false)
    if (canEnable()) pendingConnectorNames = restorePluginConnectors(pluginName, pluginConnectors, canEnable, options)
  }
  return {
    ok: true,
    enabled,
    lspErrors: lspErrors.length > 0 ? lspErrors : undefined,
    ...(pendingConnectorNames.length > 0 ? { pendingConnectors: pendingConnectorNames } : {}),
  }
}

/**
 * Update: pull the source (for local sources) or re-clone the remote, then
 * reinstall the plugin copy and re-run conversions.
 */
export async function updatePlugin(pluginName) {
  return withPluginMutation(pluginName, 'update', cancelActivePluginProbes, async () => {
    const initialRec = readState().plugins.find((p) => p.name === pluginName)
    if (!initialRec) throw new Error(`plugin not installed: ${pluginName}`)
    return withSourceLock(initialRec.sourceId, async () => {
      const state = readState()
      const rec = state.plugins.find((p) => p.name === pluginName)
      if (!rec) throw new Error(`plugin not installed: ${pluginName}`)
      if (rec.sourceId === 'local' && !readMarketplace('local').some(row => row.name === pluginName)) {
        throw new Error('本地插件的原始来源不可用，请重新导入后再更新')
      }
      // Freshly materialized install (re-copies, re-registers, re-converts).
      return installMarketplacePluginFromSourceLocked({
        sourceId: rec.sourceId,
        pluginName,
        refresh: true,
        initialEnabled: rec.enabled !== false,
      })
    })
  })
}

/**
 * Re-materialize already-installed plugins belonging to `sourceId` whose names
 * appear in `pluginNames`, clearing cached metadata/tools while preserving any
 * prior disabled (`enabled === false`) state. Plugins from other sources stay
 * untouched so local overwrites never hijack foreign installs.
 */
export async function refreshInstalledPluginsFromSource(sourceId, pluginNames) {
  const names = new Set(Array.from(pluginNames || []).map((n) => String(n || '').toLowerCase()).filter(Boolean))
  if (!names.size) return []
  const targets = readState().plugins.filter(
    (rec) => rec && rec.sourceId === sourceId && names.has(String(rec.name || '').toLowerCase()),
  )
  const refreshed = []
  for (const rec of targets) {
    bumpPluginEpoch(rec.name)
    cancelActivePluginProbes(rec.name)
    await withPluginLock(rec.name, async () => {
      const current = readState().plugins.find((p) => p && p.name === rec.name && p.sourceId === sourceId)
      if (!current) return
      invalidateParserCaches()
      await installMarketplacePluginUnlocked({
        sourceId,
        pluginName: current.name,
        refresh: true,
        initialEnabled: current.enabled !== false,
      })
      refreshed.push(current.name)
    })
  }
  return refreshed
}

/** Find one marketplace row by name. */
export async function findMarketRow(sourceId, pluginName) {
  const { readMarketplace } = await import('./parser.js')
  const rows = readMarketplace(sourceId)
  return rows.find((r) => r.name === pluginName) ?? null
}

/**
 * The source's live marketplace row, read synchronously. Used as the last
 * fallback for installed records written before the reader merged each
 * plugin's own manifest, and as the identity source (`homepage`, `source`,
 * `icons`) the browse grid and connector rows render from. Null when absent.
 */
function findMarketRowSync(sourceId, pluginName) {
  try {
    return readMarketplace(sourceId).find((r) => r.name === pluginName) ?? null
  } catch {
    return null
  }
}

export function installedPluginIconIdentity(rec, target, manifest, marketRow) {
  const author = typeof manifest?.author === 'string' ? manifest.author : manifest?.author?.name
  const declared = buildPluginIcons(manifest, { sourceId: rec.sourceId, name: rec.name, dir: target, source: marketRow?.source })
  return {
    name: rec.name,
    // Older installs of shared entries cached a title derived from the alias.
    displayName: marketplaceEntryTitle(marketRow) || rec.displayName,
    sourceId: rec.sourceId,
    author: rec.author || author || marketRow?.author || rec.author,
    homepage: rec.homepage || marketRow?.homepage,
    source: rec.source || marketRow?.source,
    icons: declared.light.length || declared.dark.length ? declared : (marketRow?.icons || declared),
  }
}

/** Match the DSH MCP client's public name, including lossy or long raw names. */
function mcpPublicToolName(server, rawName) {
  const name = `mcp__${server}__${rawName}`
  const normalized = name.replace(/[^A-Za-z0-9_-]/g, '_')
  if (name === normalized && name.length <= 64) return name
  const hash = createHash('sha256').update(`${server}\0${rawName}`).digest('hex').slice(0, 12)
  return `${normalized.slice(0, 51)}_${hash}`
}

/** Public branding only. Connector configuration and tool arguments stay out of this response. */
export function toolCallIconGroups() {
  const registrations = readCordisPatch().flatMap(block => block?.insert || [])
    .filter(entry => entry?.name === '@deepseek-ai/dsh-mcp-client' && typeof entry.config?.serverName === 'string' && /^[A-Za-z0-9_-]{1,32}$/.test(entry.config.serverName))
  const byId = new Map(registrations.map(entry => [entry.id, entry]))
  const byServer = new Map()
  for (const entry of registrations) {
    const server = entry.config.serverName
    byServer.set(server, byServer.has(server) ? null : entry.id)
  }
  if (!byServer.size) return []
  const toolsState = readMcpToolsState()
  const owners = new Set()
  for (const [key, state] of Object.entries(toolsState)) {
    if (!state?.cachedTools?.length) continue
    const separator = key.lastIndexOf('::')
    if (separator < 0) continue
    const owner = key.slice(0, separator)
    const server = key.slice(separator + 2)
    if (byServer.get(server) === getConnectorId(owner, server, byId)) owners.add(owner)
  }
  const installed = readState().plugins.filter(rec =>
    rec.enabled !== false && rec.name !== 'user-mcp' && owners.has(rec.name))
  const namesBySource = new Map()
  for (const rec of installed) {
    if (!namesBySource.has(rec.sourceId)) namesBySource.set(rec.sourceId, new Set())
    namesBySource.get(rec.sourceId).add(rec.name)
  }
  const rowsBySource = new Map()
  const claimedTools = new Map()
  const groups = []
  for (const rec of installed) {
    const target = installedDir(rec.name)
    if (!existsSync(target)) continue
    const manifest = readPluginManifest(target)
    const tools = new Map()
    for (const { name } of getPluginConnectors(target, manifest)) {
      if (byServer.get(name) !== getConnectorId(rec.name, name, byId)) continue
      for (const tool of toolsState[`${rec.name}::${name}`]?.cachedTools || []) {
        if (typeof tool?.name !== 'string' || !tool.name) continue
        const publicName = mcpPublicToolName(name, tool.name)
        // Double underscores can also occur inside a DSH server name.
        if (hasOverlappingToolPrefix(publicName, name, byServer)) continue
        tools.set(publicName, tool.name)
      }
    }
    if (!tools.size) continue
    if (!rowsBySource.has(rec.sourceId)) {
      const rows = new Map()
      // Keep the first matching descriptor, as the full lookup does.
      try {
        for (const row of readMarketplace(rec.sourceId, namesBySource.get(rec.sourceId))) {
          if (!rows.has(row.name)) rows.set(row.name, row)
        }
      } catch {}
      rowsBySource.set(rec.sourceId, rows)
    }
    for (const name of tools.keys()) claimedTools.set(name, (claimedTools.get(name) || 0) + 1)
    const identity = installedPluginIconIdentity(rec, target, manifest, rowsBySource.get(rec.sourceId).get(rec.name))
    groups.push({
      plugin: { ...identity, displayName: identity.displayName || rec.name },
      tools: Array.from(tools, ([name, rawName]) => ({ name, rawName })),
    })
  }
  return groups.map(group => ({ ...group, tools: group.tools.filter(tool => claimedTools.get(tool.name) === 1) }))
    .filter(group => group.tools.length)
}

function hasOverlappingToolPrefix(publicName, name, servers) {
  for (let end = publicName.indexOf('__', 5); end !== -1; end = publicName.indexOf('__', end + 1)) {
    const server = publicName.slice(5, end)
    if (server !== name && servers.has(server)) return true
  }
  return false
}

function buildInstalledPluginDetail(rec, shared = {}) {
  const getPatchEntries = () => {
    if (!shared.patchEntries) {
      const entries = new Map()
      for (const block of readCordisPatch()) {
        if (!Array.isArray(block?.insert)) continue
        for (const entry of block.insert) {
          if (entry && !entries.has(entry.id)) entries.set(entry.id, entry)
        }
      }
      shared.patchEntries = entries
    }
    return shared.patchEntries
  }
  const getToolsState = () => (shared.toolsState ??= readMcpToolsState())
  const resolveCmdCached = (cmd, cwd) => {
    if (!shared.commandCache) return resolveCommandPath(cmd, process.env, { cwd })
    const cacheKey = `${cmd}\0${cwd || ''}`
    if (!shared.commandCache.has(cacheKey)) {
      shared.commandCache.set(cacheKey, resolveCommandPath(cmd, process.env, { cwd }))
    }
    return shared.commandCache.get(cacheKey)
  }

  const target = installedDir(rec.name)
  const installed = existsSync(target)
  if (installed && !rec.scopedSkills && !isPluginLocked(rec.name)) repairLegacySkillFolders(target)
  const plugin = installed ? describePlugin(target, { pluginName: rec.name, sourceId: rec.sourceId, readConnectors: getPluginConnectors }) : null
  const targetManifest = plugin?.manifest ?? null
  const connectors = installed ? installedConnectorDetails(rec, target, plugin.connectors, getPatchEntries, getToolsState) : []
  let lspServers = plugin?.lspServers || []
  const lspDataDir = pluginDataDir(rec.name)
  // Auto-activate only while plugin is enabled; disabled plugins must stay unregistered.
  if (rec.enabled !== false && lspServers.length > 0) {
    const patchEntries = getPatchEntries()
    const autoRegistered = lspServers.filter((s) => {
      if (patchEntries.has(getLspServerId(rec.name, s.name))) return false
      if (autoActivatedLspServers.has(`${rec.name}::${s.name}`)) return false
      const resolvedLspCmd = s.command ? resolvePluginCommand(s.command, target, lspDataDir) : null
      return !!resolvedLspCmd
        && resolveCmdCached(resolvedLspCmd, target)
        && Object.keys(s.extensionToLanguage || {}).length > 0
    })
    if (autoRegistered.length > 0) {
      try {
        const activated = withCordisPatchBatch(() => autoRegistered
          .filter(s => registerLspServer(rec.name, s.name, s).ok))
        for (const s of activated) autoActivatedLspServers.add(`${rec.name}::${s.name}`)
        shared.patchEntries = null
      } catch {
        // Detail and /state remain readable, and the next read can retry.
      }
    }
  }
  const currentPatchEntries = lspServers.length > 0 ? getPatchEntries() : null
  lspServers = lspServers.map((s) => {
    const active = Boolean(currentPatchEntries?.has(getLspServerId(rec.name, s.name)))
    const resolvedLspCmd = s.command ? resolvePluginCommand(s.command, target, lspDataDir) : null
    const missingCommand = !active && !!resolvedLspCmd && !resolveCmdCached(resolvedLspCmd, target)
    return { ...s, active, missingCommand }
  })
  // Author: the state record is written at install time, so installs made
  // before the marketplace reader learned to merge a plugin's own manifest
  // carry `author: null` forever. Fall back to the installed copy's manifest,
  // then to the live marketplace row, so those records self-heal on read.
  const marketRow = findMarketRowSync(rec.sourceId, rec.name)
  // The browse list and the connector rows render the same plugin through the
  // same icon component, so they must be handed the same identity fields the
  // detail page merges in. Without these a plugin whose manifest declares no
  // icon falls back to "author name as a GitHub handle" and shows a stranger's
  // avatar while its own page shows the real logo.
  const identity = installedPluginIconIdentity(rec, installed ? target : undefined, targetManifest, marketRow)
  const connectorWarning = installed && (plugin.connectors.warning || plugin.connectors.notice)
  const detail = installed ? {
    icons: identity.icons,
    ...(connectorWarning ? { connectorWarning } : {}),
    skills: plugin.skills,
    agents: plugin.agents,
    prompts: plugin.prompts,
    connectors,
    hooks: plugin.hooks,
    lspServers,
    version: targetManifest?.version ?? rec.version ?? null,
  } : { skills: [], agents: [], prompts: [], connectors: [], hooks: [], lspServers: [], version: rec.version ?? null }
  const shortDescription = (marketRow?.skillVariant && marketRow.shortDescription) || (!rec.skillVariant && rec.shortDescription) || (installed ? readPluginShortDescription(target) : '') || marketRow?.shortDescription || ''
  return {
    ...rec,
    ...detail,
    displayName: identity.displayName || targetManifest?.displayName || marketRow?.displayName || formatDisplayName(rec.name),
    description: rec.description || targetManifest?.description || marketRow?.description || '',
    ...(shortDescription || rec.skillVariant ? { shortDescription } : {}),
    author: identity.author,
    // Identity fields the icon chain reads. The detail page already merges
    // these from the marketplace row before rendering, which is why the same
    // plugin showed one icon inline and another on its own page.
    homepage: identity.homepage,
    source: identity.source,
    skillCount: detail.skills.length,
    agentCount: detail.agents.length,
    promptCount: detail.prompts.length,
    connectorCount: connectors.length,
    hookCount: detail.hooks.length,
    lspServerCount: lspServers.length,
    dir: target,
  }
}

/** Re-exported for routes: get single installed plugin with details. */
export function installedPluginDetail(pluginName) {
  const rec = readState().plugins.find((p) => p.name === pluginName)
  if (!rec) return null
  return buildInstalledPluginDetail(rec, { commandCache: new Map() })
}

/** Re-exported for routes: list installed plugins with details. */
export function installedDetails() {
  const state = readState()
  const shared = { commandCache: new Map() }
  return state.plugins.map((rec) => buildInstalledPluginDetail(rec, shared))
}
