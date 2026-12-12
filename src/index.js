/**
 * Plugin entry point: mounts the HTTP routes once the profile composes
 * the webServer service, attaches the native Cordis plugin-hook runtime, and
 * provisions the LSP host packages (`dsh-lsp`, `dsh-lsp-stdio`, `dsh-tool-lsp`)
 * when DSH starts and before applying changes that need LSP support.
 */
import { mountRoutes } from './routes.js'
import { startupMarketplaceArtwork } from './catalog-artwork.js'
import { cancelAllOAuthVerifications } from './oauth.js'
import { syncAllInstalledSkillsToDsh, toolCallIconGroups, migrateLegacyHookBridges, readCordisPatch } from './install.js'
import { installProfilePackages, hasHostPackagesInstalled, findDshMainNodeModules, resolveHostPackageRoot, LSP_HOST_PACKAGES } from './host/lsp.js'
import { attachPluginHooksRuntime } from './hooks.js'
import { createSkillsManager } from './skills.js'
import { sweepTrash, resolveOptionalService } from './store.js'
import { restoreUploadedSkills } from './skill-uploads.js'
import { removeDuplicateLocalMarketTabs } from './local.js'
import { createProfileApplicator } from './runtime.js'
import {
  attachAtPluginsAgentHook,
  attachAtPluginsSessionTitleHook,
  atPluginsBootPayload,
  invalidateAtPluginsCache,
} from './at-plugins.js'
import { createRequire } from 'node:module'
import { realpathSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import semver from 'semver'

export const name = 'universal-plugin-hub'

export function apply(ctx) {
  // The running host knows which profile it booted. Guessing from the
  // filesystem writes patches into the wrong profile (e.g. a custom profile
  // name would land in `web`), and the change then never loads.
  // `profileContext` is provided asynchronously, so it must be injected —
  // reading it eagerly here returns undefined on a real host.
  // Everything below that resolves a profile path has to run *after* this, so
  // it lives inside the injection rather than beside it.
  let provisioned = Promise.resolve()
  let provisionQueue = Promise.resolve()
  let liveDshVersion
  let profileHostCtx = null
  const applyProfile = createProfileApplicator(ctx)

  function enqueueProvisioning(provision) {
    const run = provisionQueue.then(provision)
    provisionQueue = run.catch(() => {})
    return run
  }

  function resolveRuntimeDshVersion(hostCtx) {
    const pluginPackages =
      resolveOptionalService(hostCtx, 'pluginPackages') ||
      resolveOptionalService(ctx?.root, 'pluginPackages') ||
      resolveOptionalService(ctx, 'pluginPackages')
    if (pluginPackages && typeof pluginPackages.packageOf === 'function') {
      const anchor = hostCtx?.profileContext?.installAnchor || hostCtx?.profileContext?.patchPath
      const parentURL = anchor ? pathToFileURL(anchor).href : import.meta.url
      for (const pkgName of ['@deepseek-ai/dsh-app-boot', '@deepseek-ai/dsh-session', '@deepseek-ai/dsh']) {
        try {
          const pkg = pluginPackages.packageOf(pkgName, parentURL)
          if (typeof pkg?.version === 'string' && semver.valid(pkg.version.trim())) {
            return pkg.version.trim()
          }
        } catch {}
      }
    }
    ctx.logger?.debug?.('[universal-plugin-hub] unable to resolve live DSH version from pluginPackages; falling back to local install metadata')
    return undefined
  }

  async function ensureHostPackages(packages) {
    const list = Array.from(new Set((packages || []).filter((n) => typeof n === 'string' && n.trim())))
    const dshVersion = liveDshVersion ?? resolveRuntimeDshVersion(profileHostCtx || ctx)
    if (list.length === 0 || hasHostPackagesInstalled(list, undefined, dshVersion)) {
      return { ok: true, installed: [] }
    }
    return enqueueProvisioning(async () => {
      const currentDshVersion = liveDshVersion ?? resolveRuntimeDshVersion(profileHostCtx || ctx)
      const missing = list.filter((name) => !hasHostPackagesInstalled([name], undefined, currentDshVersion))
      if (missing.length === 0) return { ok: true, installed: [] }
      try {
        const res = await installProfilePackages(
          missing,
          currentDshVersion !== undefined ? { dshVersion: currentDshVersion } : undefined,
        )
        if (res && !res.ok) {
          ctx.logger?.warn?.(`[universal-plugin-hub] host package provisioning skipped: ${res.error}`)
        }
        return res
      } catch (err) {
        ctx.logger?.warn?.(`[universal-plugin-hub] host package provisioning skipped: ${err.message}`)
        return { ok: false, error: err.message, installed: [] }
      }
    })
  }

  ctx.inject(['profileContext'], async (hostCtx) => {
    profileHostCtx = hostCtx
    const name = hostCtx.profileContext?.name
    if (typeof name === 'string' && name.trim()) process.env.DSH_PROFILE = name.trim()
    liveDshVersion = resolveRuntimeDshVersion(hostCtx)
    const startupLspIds = readCordisPatch()
      .flatMap(block => Array.isArray(block?.insert) ? block.insert : [])
      .filter(entry => typeof entry?.id === 'string' && entry.disabled !== true && LSP_HOST_PACKAGES.includes(entry.name))
      .map(entry => entry.id)

    // Ensure all installed plugin skills are immediately synced to $DSH_HOME/skills
    try {
      sweepTrash()
      restoreUploadedSkills()

      // Earlier versions created one tab per uploaded marketplace and named it
      // after the local tab, producing two identical tabs. Drop the duplicate.
      const { removed } = removeDuplicateLocalMarketTabs()
      if (removed.length) ctx.logger?.info?.(`[universal-plugin-hub] removed duplicate local tabs: ${removed.join(', ')}`)

      await syncAllInstalledSkillsToDsh()
      invalidateAtPluginsCache()
    } catch (err) {
      ctx.logger?.warn?.(`[universal-plugin-hub] skill sync error: ${err.message}`)
    }

    try {
      const migrated = migrateLegacyHookBridges()
      if (migrated.removed.length > 0 || migrated.synced.length > 0) {
        ctx.logger?.info?.(
          `[universal-plugin-hub] migrated native hooks (removed=${migrated.removed.length}, synced=${migrated.synced.length})`,
        )
      }
      if (migrated.removed.length > 0) {
        applyProfile()
      }
    } catch (err) {
      ctx.logger?.warn?.(`[universal-plugin-hub] hook migration error: ${err.message}`)
    }

    // Host packages disappear when a package manager re-resolves the profile
    // (pnpm moves unrecognized packages to node_modules/.ignored), so repair
    // them on every start instead of trusting a one-time install step.
    // Detached on purpose: Cordis awaits whatever apply returns, and this does
    // network probes and tarball extraction — the hub fiber must not wait on it.
    // Exposed on the callback for tests that need to await it.
    provisioned = enqueueProvisioning(async () => {
      try {
        const runtimeModules = findDshMainNodeModules()
        const startupOptions = liveDshVersion !== undefined ? { runtimeModules, dshVersion: liveDshVersion } : { runtimeModules }
        const res = await installProfilePackages(LSP_HOST_PACKAGES, startupOptions)
        if (!res.ok) {
          ctx.logger?.warn?.(`[universal-plugin-hub] host package provisioning skipped: ${res.error}`)
        } else if (res.installed?.length > 0) {
          ctx.logger?.info?.(`[universal-plugin-hub] provisioned host packages (${res.installed.join(', ')})`)
          if (startupLspIds.length > 0) {
            const root = realpathSync(resolveHostPackageRoot(runtimeModules))
            const updatedManifests = res.installed.map(pkg => join(root, pkg, 'package.json'))
            const reloadLsp = () => { applyProfile(startupLspIds, { updatedManifests }) }
            const appReady = resolveOptionalService(hostCtx, 'appReady') || resolveOptionalService(ctx, 'appReady')
            if (typeof appReady?.onReady === 'function') {
              ctx.effect(() => appReady.onReady(reloadLsp), 'universal-plugin-hub: reload repaired LSP entries')
            } else {
              reloadLsp()
            }
          }
        }
        return res
      } catch (err) {
        ctx.logger?.warn?.(`[universal-plugin-hub] host package provisioning skipped: ${err.message}`)
        return { ok: false, error: err.message, installed: [] }
      }
    })
  })
  // Exposed only so a test can await the detached provisioning.
  apply.provisioned = () => provisioned
  const skills = createSkillsManager()
  ctx.inject(['skills'], (hostCtx) => {
    hostCtx.effect(() => skills.attach(hostCtx.skills, () => {
      hostCtx.emit('plugin-manager/changed')
    }), 'universal-plugin-hub: skills provider')
  })
  ctx.inject(['skills', 'agents'], (hostCtx) => {
    // Borrow DSH's own scope module so its opaque scope identity is shared.
    // A profile that cannot resolve it only loses the *scoped* half of the
    // skill switches; throwing here would take the whole plugin down with it,
    // so degrade to the global provider and say so once.
    let createScope = null
    try {
      const main = findDshMainNodeModules()
      if (!main) throw new Error('无法定位 DSH 原生 node_modules')
      createScope = createRequire(join(main, '.universal-plugin-hub-resolve.cjs'))('@deepseek-ai/dsh-scope').createScope
    } catch (err) {
      ctx.logger?.warn?.(`[universal-plugin-hub] scoped skill switches unavailable: ${err.message}`)
    }
    hostCtx.effect(() => skills.attachAgents(hostCtx, createScope), 'universal-plugin-hub: scoped skill switches')
  })
  ctx.inject(['agents'], (hostCtx) => {
    hostCtx.effect(() => attachAtPluginsAgentHook(hostCtx), 'universal-plugin-hub: @ plugins routing')
    hostCtx.effect(() => attachPluginHooksRuntime(hostCtx), 'universal-plugin-hub: native plugin hooks')
  })
  ctx.inject(['sessions'], (hostCtx) => {
    hostCtx.effect(() => attachAtPluginsSessionTitleHook(hostCtx), 'universal-plugin-hub: @ plugins session title')
  })
  ctx.inject(['webServer'], (hostCtx) => {
    hostCtx.effect(() => {
      const unmount = mountRoutes(hostCtx.webServer, skills, applyProfile, ensureHostPackages, hostCtx)
      const offBoot = hostCtx.on?.('webserver/index-inject', (table) => {
        const catalog = startupMarketplaceArtwork()
        if (catalog) table.push({ kind: 'global', name: '__UPH_CATALOG_ARTWORK__', value: catalog })
        try {
          const value = []
          let bytes = 2
          for (const group of toolCallIconGroups()) {
            const size = Buffer.byteLength(JSON.stringify(group)) + 1
            if (bytes + size > 128 * 1024) continue
            value.push(group)
            bytes += size
            if (value.length === 12) break
          }
          if (value.length) table.push({ kind: 'global', name: '__UPH_TOOL_CALL_ICONS__', value })
        } catch (error) {
          ctx.logger?.warn?.(`[universal-plugin-hub] MCP tool icon boot data unavailable: ${error.message}`)
        }
        try {
          table.push({ kind: 'global', name: '__UPH_AT_PLUGINS__', value: atPluginsBootPayload() })
        } catch (error) {
          ctx.logger?.warn?.(`[universal-plugin-hub] @ plugins boot data unavailable: ${error.message}`)
        }
      })
      return () => { offBoot?.(); unmount(); cancelAllOAuthVerifications() }
    }, 'universal-plugin-hub: http routes')
  })
}
