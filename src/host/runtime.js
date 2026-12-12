import { createRequire } from 'node:module'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import semver from 'semver'
import { findDshMainNodeModules } from './lsp.js'
import { resolveHostService, resolveOptionalService } from './services.js'

// Scope objects are opaque; constructing one with a second copy of the
// package would leave agent-scoped switches disconnected from the host.
export function loadHostScope() {
  const main = findDshMainNodeModules()
  if (!main) throw new Error('无法定位 DSH 原生 node_modules')
  return createRequire(join(main, '.universal-plugin-hub-resolve.cjs'))('@deepseek-ai/dsh-scope').createScope
}

export function resolveRuntimeDshVersion(ctx, hostCtx, fallbackURL) {
  const pluginPackages =
    resolveOptionalService(hostCtx, 'pluginPackages') ||
    resolveHostService(ctx, 'pluginPackages')
  if (pluginPackages && typeof pluginPackages.packageOf === 'function') {
    const profile = resolveOptionalService(hostCtx, 'profileContext')
      ?? (hostCtx && Object.getOwnPropertyDescriptor(hostCtx, 'profileContext')?.value)
    const anchor = profile?.installAnchor || profile?.patchPath
    const parentURL = anchor ? pathToFileURL(anchor).href : fallbackURL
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
