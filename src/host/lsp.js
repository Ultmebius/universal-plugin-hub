/**
 * DSH runtime discovery and host-package provisioning. Keep this adapter
 * independent of plugin parsing, registration, and MCP state. All paths are
 * resolved at call time, after DSH has injected the active profile.
 */
import { accessSync, constants as fsConstants, cpSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, delimiter, join } from 'node:path'
import { execFile, execFileSync } from 'node:child_process'
import { gunzipSync } from 'node:zlib'
import { homedir } from 'node:os'
import semver from 'semver'
import { dshHome, isSameOrInsidePath, safeRmDir } from '../store.js'

/** Active profile name: env DSH_PROFILE -> desktop (if present) -> web. */
export function resolveActiveProfileName() {
  if (process.env.DSH_PROFILE) return process.env.DSH_PROFILE
  const desktopDir = join(dshHome(), 'profiles', 'desktop')
  if (existsSync(desktopDir)) return 'desktop'
  return 'web'
}

/** cordis.patch.yml path (auto-detects desktop or web profile). */
export function cordisPatchPath() {
  const profileName = resolveActiveProfileName()
  const profilePatch = join(dshHome(), 'profiles', profileName, 'cordis.patch.yml')
  if (existsSync(profilePatch)) return profilePatch
  const homePatch = join(dshHome(), 'cordis.patch.yml')
  if (existsSync(homePatch)) return homePatch
  return profilePatch
}

export const LSP_CORE_ID = 'lsp-core'
export const LSP_TOOL_ID = 'lsp-tool'
export const LSP_DEF_PKG = '@deepseek-ai/dsh-lsp'
export const LSP_STDIO_PKG = '@deepseek-ai/dsh-lsp-stdio'
export const LSP_TOOL_PKG = '@deepseek-ai/dsh-tool-lsp'

/** Host-side packages that LSP registration depends on (installed into the DSH installation). */
export const LSP_HOST_PACKAGES = [LSP_DEF_PKG, LSP_STDIO_PKG, LSP_TOOL_PKG]

const NPM_BIN = process.platform === 'win32' ? 'npm.cmd' : 'npm'

function runningDesktopResources() {
  if (!process.versions.electron) return null
  return process.resourcesPath || join(dirname(process.execPath), 'resources')
}

/** Installed copies are only hints. A portable preview may run alongside stable. */
function* desktopResourceDirs({ includeRunning = true } = {}) {
  const running = runningDesktopResources()
  if (includeRunning && running) yield running
  if (process.platform === 'win32') {
    try {
      const regOut = String(execFileSync('reg', ['query', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall', '/s', '/f', 'DeepSeek Harness'], { encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] }))
      const match = regOut.match(/InstallLocation\s+REG_SZ\s+(.+)/i)
      if (match && match[1]) yield join(match[1].trim(), 'resources')
    } catch {}
  }
  if (process.env.LOCALAPPDATA) yield join(process.env.LOCALAPPDATA, 'Programs', 'DeepSeek Harness', 'resources')
  yield join(homedir(), 'AppData', 'Local', 'Programs', 'DeepSeek Harness', 'resources')
  yield '/Applications/DeepSeek Harness.app/Contents/Resources'
  yield '/opt/DeepSeek Harness/resources'
}

/**
 * Locate the `node_modules` root containing `@deepseek-ai/dsh-app-boot`.
 *
 * Scans in priority order:
 *   0) The running Electron application's own DSH loader
 *   1) $DSH_HOME/profiles/node_modules (shared runtime directory)
 *   2) $DSH_HOME/profiles/<profile>/node_modules (per-profile directory)
 *   3) NODE_PATH (set by npx exec)
 *   3.5) Other installed Desktop application resources
 *   4) npm npx cache (_npx/<hash>/node_modules)
 *   5) Global npm install (`npm root -g`)
 */
export function findDshMainNodeModules() {
  const hasLoader = (nm) => existsSync(join(nm, '@deepseek-ai', 'dsh-app-boot'))
  const desktopModules = (resources) => {
    for (const archive of ['app.asar', 'app.asar.unpacked']) {
      const nm = join(resources, archive, 'dsh', 'node_modules')
      if (hasLoader(nm)) return nm
    }
    return null
  }

  // Shared profile packages and the registered Desktop can both belong to a
  // different release. Use the live loader to preserve Cordis scope identity.
  const resources = runningDesktopResources()
  const live = resources && desktopModules(resources)
  if (live) return live

  // 1) $DSH_HOME/profiles/node_modules — the DSH runtime tree the loader
  //    resolves from when running a profile (e.g. `dsh web`). Survives
  //    `npx` cache wipes; the npx cache is transient and must not be the
  //    primary target for host packages we want to persist across starts.
  const profilesShared = join(dshHome(), 'profiles', 'node_modules')
  if (hasLoader(profilesShared)) return profilesShared

  // 2) Per-profile node_modules ($DSH_HOME/profiles/<profile>/node_modules)
  const profilesRoot = join(dshHome(), 'profiles')
  try {
    if (existsSync(profilesRoot)) {
      for (const entry of readdirSync(profilesRoot)) {
        const nm = join(profilesRoot, entry, 'node_modules')
        if (hasLoader(nm)) return nm
      }
    }
  } catch {}

  // 3) npx Web resolves from its own loader, not a co-installed Desktop.
  const np = process.env.NODE_PATH
  if (np) {
    for (const p of np.split(delimiter).filter(Boolean)) {
      if (hasLoader(p)) return p
    }
  }
  for (const dir of desktopResourceDirs({ includeRunning: false })) {
    const nm = desktopModules(dir)
    if (nm) return nm
  }
  // 4) npm npx cache scan (Windows then POSIX) — transient, last resort.
  const cacheRoots = []
  if (process.platform === 'win32') {
    cacheRoots.push(join(homedir(), 'AppData', 'Local', 'npm-cache', '_npx'))
  } else {
    cacheRoots.push(join(homedir(), '.npm', '_npx'))
  }
  for (const cacheRoot of cacheRoots) {
    try {
      if (!existsSync(cacheRoot)) continue
      for (const hash of readdirSync(cacheRoot)) {
        const nm = join(cacheRoot, hash, 'node_modules')
        if (hasLoader(nm)) return nm
      }
    } catch {
      // keep scanning
    }
  }
  // 5) Global npm install (`npm i -g @deepseek-ai/dsh`)
  try {
    const g = globalNpmRoot()
    if (g && hasLoader(g)) return g
  } catch {}
  return null
}

/** `npm root -g` (sync; used by the install-tree discovery fallback). */
function globalNpmRoot() {
  const args = ['root', '-g']
  if (process.platform === 'win32') {
    return String(execFileSync('cmd', ['/c', NPM_BIN, ...args], { encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] })).trim()
  }
  return String(execFileSync(NPM_BIN, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })).trim()
}

function execFileP(bin, args, cwd) {
  // Windows: npm ships as a .cmd shim, which execFile cannot spawn directly
  // (EINVAL) — route through `cmd /c`. POSIX spawns the binary as-is.
  const useCmd = process.platform === 'win32'
  const realBin = useCmd ? 'cmd' : bin
  const realArgs = useCmd ? ['/c', bin, ...args] : args
  return new Promise((resolve, reject) => {
    execFile(realBin, realArgs, { cwd, windowsHide: true, maxBuffer: 64 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) {
        const tail = String(stderr || err.message || '').trim().split('\n').filter(Boolean).slice(-3).join(' | ')
        reject(Object.assign(new Error(tail || `${bin} ${args[0]} 失败 (${err.message})`), { code: err.code }))
        return
      }
      resolve(String(stdout))
    })
  })
}

function runNpm(args, cwd) {
  // npm may exist as `npm.cmd` (native Windows install) or as a bare script
  // (nvm / managed shims); probe the candidates when the first is missing.
  const bins = [NPM_BIN, ...(NPM_BIN === 'npm' ? [] : ['npm'])]
  const attempt = (i) => {
    if (i >= bins.length) return Promise.reject(new Error(`npm 命令不可用（尝试了 ${bins.join(', ')}）`))
    return execFileP(bins[i], args, cwd).catch((e) => {
      if (e.code === 'ENOENT') return attempt(i + 1)
      throw e
    })
  }
  return attempt(0)
}

/** Major.minor line of a semver string (e.g. "1.2.3-rc.1" -> "1.2"). */
function versionLine(v) {
  return String(v).split('-')[0].split('.').slice(0, 2).join('.')
}

/** Major.minor.patch line of a semver string (e.g. "1.2.3-rc.1" -> "1.2.3"). */
function patchLine(v) {
  return String(v).split('-')[0].split('.').slice(0, 3).join('.')
}

function isAsarPath(targetPath) {
  // Unpacked files can be writable even when they belong to an unregistered
  // portable app. Neither part of an Electron installation is a package store.
  return /(?:^|[\\/])[^\\/]+\.asar(?:\.unpacked)?(?:[\\/]|$)/i.test(String(targetPath || ''))
}

function isInsideDesktopBundle(targetPath) {
  if (!targetPath) return false
  for (const resourcesDir of desktopResourceDirs()) {
    if (isSameOrInsidePath(targetPath, resourcesDir)) return true
  }
  return false
}

function isWritableDir(dir) {
  try {
    accessSync(dir, fsConstants.W_OK)
    return true
  } catch {
    return false
  }
}

/**
 * Writable `node_modules` root where provisioned host packages should be extracted.
 * Desktop Electron builds locate `app.asar/dsh/node_modules` as a read-only virtual
 * directory; DSH's runtime interception layer resolves profile fallback packages from
 * `$DSH_HOME/profiles/node_modules` above `profiles/<name>/node_modules`, keeping them
 * isolated from pnpm pruning.
 */
export function resolveHostPackageRoot(runtimeModules = findDshMainNodeModules()) {
  if (
    runtimeModules &&
    !isAsarPath(runtimeModules) &&
    !isInsideDesktopBundle(runtimeModules) &&
    isWritableDir(runtimeModules)
  ) {
    return runtimeModules
  }
  return join(dshHome(), 'profiles', 'node_modules')
}

function readInstalledManifest(rootDir, packageName = '.') {
  if (!rootDir || !packageName) return null
  const manifestPath = join(rootDir, packageName, 'package.json')
  if (!existsSync(manifestPath)) return null
  try {
    const parsed = JSON.parse(readFileSync(manifestPath, 'utf8'))
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null
  } catch {
    return null
  }
}

/**
 * Evaluate whether a host package manifest is compatible with the running DSH version,
 * mirroring `@deepseek-ai/dsh-app-boot`'s preflight gate (`engines.dsh`, else
 * `@deepseek-ai/dsh*` peerDependencies, else exact version fallback).
 */
export function evaluateHostPackageCompatibility(manifest, dshVersion) {
  const target = typeof dshVersion === 'string' ? dshVersion.trim() : ''
  if (!target) return { compatible: true, explicit: false }
  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) {
    return { compatible: false, explicit: false }
  }
  const validDsh = semver.valid(target) || semver.coerce(target)?.version || ''
  const satisfiesDsh = (range) =>
    typeof range === 'string' &&
    range.trim() !== '' &&
    Boolean(validDsh) &&
    semver.satisfies(validDsh, range, { includePrerelease: true })

  const engines = manifest.engines && typeof manifest.engines === 'object' && !Array.isArray(manifest.engines)
    ? manifest.engines
    : null
  if (engines && Object.hasOwn(engines, 'dsh')) {
    return { compatible: satisfiesDsh(engines.dsh), explicit: true }
  }

  const peers = manifest.peerDependencies && typeof manifest.peerDependencies === 'object' && !Array.isArray(manifest.peerDependencies)
    ? manifest.peerDependencies
    : null
  if (peers) {
    const dshPeers = Object.entries(peers).filter(([dep]) => dep === '@deepseek-ai/dsh' || dep.startsWith('@deepseek-ai/dsh-'))
    if (dshPeers.length > 0) {
      for (const [, range] of dshPeers) {
        if (typeof range !== 'string' || !range.trim()) return { compatible: false, explicit: true }
        const req = ['workspace:^', 'workspace:~', 'workspace:*'].includes(range) ? validDsh : range
        if (!satisfiesDsh(req)) return { compatible: false, explicit: true }
      }
      return { compatible: true, explicit: true }
    }
  }

  const present = typeof manifest.version === 'string' ? manifest.version.trim() : ''
  return { compatible: present === target, explicit: false }
}

/**
 * True when every listed host package is installed and compatible with the running DSH release
 * in the writable host root (or native runtime when not shadowed by an incompatible copy).
 */
export function hasHostPackagesInstalled(packageNames, runtimeModules = findDshMainNodeModules(), dshVersion = undefined) {
  const names = Array.from(new Set((packageNames || []).filter((n) => typeof n === 'string' && n.trim())))
  if (names.length === 0) return true
  const main = resolveHostPackageRoot(runtimeModules)
  const sharedNm = join(dshHome(), 'profiles', 'node_modules')
  const targetVersion = dshVersion !== undefined ? dshVersion : findDshVersion(runtimeModules)
  return names.every((name) => {
    if (sharedNm !== main && existsSync(join(sharedNm, name))) {
      const sharedManifest = readInstalledManifest(sharedNm, name)
      if (!sharedManifest || !evaluateHostPackageCompatibility(sharedManifest, targetVersion).compatible) {
        return false
      }
    }
    const localManifest = readInstalledManifest(main, name)
    if (localManifest) {
      return evaluateHostPackageCompatibility(localManifest, targetVersion).compatible
    }
    if (existsSync(join(main, name))) return false
    if (runtimeModules && runtimeModules !== main) {
      const nativeManifest = readInstalledManifest(runtimeModules, name)
      return Boolean(nativeManifest && evaluateHostPackageCompatibility(nativeManifest, targetVersion).compatible)
    }
    return false
  })
}

/**
 * Pick the published package version most compatible with the running DSH release:
 * exact compatible release -> highest contract-compatible version -> same patch/minor/latest fallback.
 */
export function selectMatchingVersion(versionsOrMap, dshVersion) {
  const manifests = versionsOrMap && !Array.isArray(versionsOrMap) && typeof versionsOrMap === 'object'
    ? versionsOrMap
    : null
  const rawList = manifests ? Object.keys(manifests) : (Array.isArray(versionsOrMap) ? versionsOrMap : [])
  const list = rawList.filter((v) => typeof v === 'string' && v.trim()).map((v) => v.trim())
  if (list.length === 0) return ''

  const target = String(dshVersion || '').trim()
  if (target && list.includes(target)) {
    const meta = manifests?.[target]
    const ok = !manifests || (meta && typeof meta === 'object' && evaluateHostPackageCompatibility({ ...meta, version: meta.version || target }, target).compatible)
    if (ok) return target
  }

  if (manifests && target) {
    const compatiblePool = list.filter((v) => {
      const meta = manifests[v]
      if (!meta || typeof meta !== 'object') return false
      const res = evaluateHostPackageCompatibility({ ...meta, version: meta.version || v }, target)
      return res.explicit && res.compatible
    })
    if (compatiblePool.length > 0) {
      let best = ''
      for (const v of compatiblePool) {
        if (semverGt(v, best)) best = v
      }
      return best
    }
  }

  const pLine = target ? patchLine(target) : ''
  const patchPool = pLine ? list.filter((v) => patchLine(v) === pLine) : []
  const mLine = target ? versionLine(target) : ''
  const minorPool = mLine ? list.filter((v) => versionLine(v) === mLine) : []
  const candidates = patchPool.length > 0 ? patchPool : (minorPool.length > 0 ? minorPool : list)

  let best = ''
  for (const v of candidates) {
    if (semverGt(v, best)) best = v
  }
  return best
}

/** Read the running DSH release version from its installation, or '' when unknown. */
export function findDshVersion(main = findDshMainNodeModules()) {
  if (main) {
    for (const anchor of ['dsh-app-boot', 'dsh-session', 'dsh']) {
      try {
        const pkg = JSON.parse(readFileSync(join(main, '@deepseek-ai', anchor, 'package.json'), 'utf8'))
        if (typeof pkg.version === 'string' && pkg.version.trim()) return pkg.version.trim()
      } catch {}
    }
  }
  // Desktop runtime metadata fallback (reads Electron runtime manifest)
  for (const resources of desktopResourceDirs()) {
    try {
      const runtimeJsonPath = join(resources, 'runtime', 'primary-runtime', 'runtime.json')
      if (existsSync(runtimeJsonPath)) {
        const meta = JSON.parse(readFileSync(runtimeJsonPath, 'utf8'))
        if (typeof meta.desktopVersion === 'string' && meta.desktopVersion.trim()) return meta.desktopVersion.trim()
      }
    } catch {}
  }
  return ''
}

async function fetchPackageRegistryMeta(packageName) {
  try {
    const res = await fetch(`https://registry.npmjs.org/${encodeURIComponent(packageName)}`, { headers: { accept: 'application/json' } })
    if (res.ok) {
      const data = await res.json()
      const versionsMap = data?.versions && typeof data.versions === 'object' && !Array.isArray(data.versions) ? data.versions : {}
      return { versionsMap, versions: Object.keys(versionsMap) }
    }
  } catch {}
  try {
    const out = await runNpm(['view', packageName, 'versions', '--json'], dirname(cordisPatchPath()))
    const parsed = JSON.parse(out)
    const versions = Array.isArray(parsed) ? parsed.filter((v) => typeof v === 'string') : []
    return { versionsMap: null, versions }
  } catch {
    return { versionsMap: null, versions: [] }
  }
}

/**
 * Highest published version of a package compatible with the running DSH release
 * according to its declared `engines.dsh` / `@deepseek-ai/dsh*` peerDependencies
 * contract, falling back to patch/minor release-line matching when no compatible
 * build is published yet.
 */
export async function matchingPublishedVersion(packageName, dshVersion) {
  const meta = await fetchPackageRegistryMeta(packageName)
  if (meta.versions.length === 0) return ''
  return selectMatchingVersion(meta.versionsMap || meta.versions, dshVersion ?? findDshVersion())
}

/** Compare two version strings using SemVer 2.0 (with loose coercion fallback for marketplace metadata). */
export function semverGt(a, b) {
  if (!b) return Boolean(a)
  if (!a) return false
  const va = semver.valid(a) || semver.coerce(a)
  const vb = semver.valid(b) || semver.coerce(b)
  if (va && vb) return semver.gt(va, vb)
  return String(a) > String(b)
}

/**
 * Provision host-side packages into the writable DSH host root, validating
 * installed packages against the running DSH compatibility contract so rc/stable
 * upgrades automatically repair stale host bridges without affecting unrelated
 * runtime packages.
 */
export async function installProfilePackages(packageNames, options = {}) {
  const names = Array.from(new Set((packageNames || []).filter((n) => typeof n === 'string' && n.trim())))
  if (names.length === 0) return { ok: true, installed: [] }

  const runtimeModules = options.runtimeModules !== undefined ? options.runtimeModules : findDshMainNodeModules()
  const main = resolveHostPackageRoot(runtimeModules)
  try { mkdirSync(main, { recursive: true }) } catch {}

  const dshVersion = options.dshVersion !== undefined ? options.dshVersion : findDshVersion(runtimeModules)
  // The selector is also used as a best-effort version hint for legacy
  // installations. On the 0.2.2+ loader, a nearby version isn't sufficient:
  // the same preflight contract as an already installed package must pass.
  const enforceContract = semver.valid(dshVersion) && semver.gte(dshVersion, '0.2.2-0')
  const dshLine = versionLine(dshVersion)
  const dshPatchLine = patchLine(dshVersion)
  const sharedNm = join(dshHome(), 'profiles', 'node_modules')
  const removeIncompatibleShadow = (rootDir, pkgName) => {
    if (!rootDir || !existsSync(join(rootDir, pkgName))) return
    const manifest = readInstalledManifest(rootDir, pkgName)
    if (!manifest || !evaluateHostPackageCompatibility(manifest, dshVersion).compatible) {
      safeRmDir(join(rootDir, pkgName))
    }
  }
  const need = new Map()
  for (const name of names) {
    if (runtimeModules) {
      const nativeManifest = readInstalledManifest(runtimeModules, name)
      if (nativeManifest && evaluateHostPackageCompatibility(nativeManifest, dshVersion).compatible) {
        if (main !== runtimeModules) removeIncompatibleShadow(main, name)
        if (sharedNm !== runtimeModules && sharedNm !== main) removeIncompatibleShadow(sharedNm, name)
        continue
      }
    }
    const localManifest = readInstalledManifest(main, name)
    if (!localManifest) {
      need.set(name, null)
      continue
    }
    if (!dshVersion) continue
    if (evaluateHostPackageCompatibility(localManifest, dshVersion).compatible) continue

    // Re-provision only when a compatible or running-line build exists;
    // otherwise an unpublished canary/local DSH would reinstall on every start.
    const present = typeof localManifest.version === 'string' ? localManifest.version.trim() : ''
    const meta = await fetchPackageRegistryMeta(name)
    const version = selectMatchingVersion(meta.versionsMap || meta.versions, dshVersion)
    const candidateManifest = version && meta.versionsMap?.[version]
      ? { ...meta.versionsMap[version], version: meta.versionsMap[version].version || version }
      : null
    const candidateCompatible = candidateManifest
      ? evaluateHostPackageCompatibility(candidateManifest, dshVersion).compatible
      : false
    if (
      version &&
      version !== present &&
      (
        version === dshVersion ||
        candidateCompatible ||
        (dshPatchLine && patchLine(version) === dshPatchLine) ||
        (dshLine && versionLine(version) === dshLine)
      )
    ) {
      need.set(name, { version, meta })
    }
  }
  if (need.size === 0) return { ok: true, installed: [] }

  // Install each package by downloading its tarball and extracting it into the
  // writable host node_modules root. Do NOT run `npm install` against the DSH
  // installation root: npm's reify re-resolves the whole tree and prunes
  // packages that are not in the manifest, which has deleted DSH runtime
  // packages in the wild. A raw tarball extract has zero side effects.
  const installed = []
  for (const [name, planned] of need) {
    try {
      const meta = planned?.meta || await fetchPackageRegistryMeta(name)
      const ver = planned?.version || selectMatchingVersion(meta.versionsMap || meta.versions, dshVersion)
      if (!ver) return { ok: false, error: `无法确定 ${name} 的匹配版本`, installed }
      const published = meta.versionsMap?.[ver]
      if (enforceContract && published && !evaluateHostPackageCompatibility({ ...published, version: published.version || ver }, dshVersion).compatible) {
        return { ok: false, error: `${name}@${ver} 与 DSH ${dshVersion} 不兼容`, installed }
      }
      let url = published?.dist?.tarball || null
      if (!url) {
        try {
          const tarballOut = await runNpm(['view', `${name}@${ver}`, 'dist.tarball'], dirname(main))
          url = tarballOut.trim().split('\n').pop()?.trim()
        } catch {}
      }
      if (!url) return { ok: false, error: `无法获取 ${name} 的 tarball 地址`, installed }
      const res = await fetch(url)
      if (!res.ok) throw new Error(`tarball 下载失败 (HTTP ${res.status})`)
      const buffer = Buffer.from(await res.arrayBuffer())
      const dest = join(main, name)
      mkdirSync(dirname(dest), { recursive: true })
      // Extract beside the target and swap only once the tarball is verified:
      // replacing a stale version must not destroy the working one on failure.
      const staging = `${dest}.staging-${process.pid}-${Date.now()}`
      safeRmDir(staging)
      untarStripFirst(buffer, staging)
      // Verify the tarball actually unpacked a usable package — `untarStripFirst`
      // walks the UStar header stream and silently exits on any malformed input
      // (e.g. a 404 HTML page mistakenly returned as a gzipped stream), which
      // would leave the package directory empty and downstream gates blind.
      const staged = readInstalledManifest(staging)
      if (!staged) {
        safeRmDir(staging)
        return { ok: false, error: `${name} 解包后缺少有效的 package.json（tarball 可能不完整）`, installed }
      }
      // npm view may supply only version numbers. Verify the actual archive
      // before replacing anything, even when registry metadata was present.
      if (enforceContract && !evaluateHostPackageCompatibility(staged, dshVersion).compatible) {
        safeRmDir(staging)
        return { ok: false, error: `${name}@${ver} 安装包与 DSH ${dshVersion} 不兼容`, installed }
      }
      safeRmDir(dest)
      try {
        renameSync(staging, dest)
      } catch {
        cpSync(staging, dest, { recursive: true })
        safeRmDir(staging)
      }
      installed.push(name)
    } catch (error) {
      return { ok: false, error: `${name} 安装失败: ${error.message}`, installed }
    }
  }
  return { ok: true, installed }
}

/** Minimal UStar tar extractor that strips the leading `package/` component. */
function untarStripFirst(tgz, dest) {
  const data = gunzipSync(tgz)
  let offset = 0
  while (offset + 512 <= data.length) {
    const header = data.subarray(offset, offset + 512)
    if (header.every((b) => b === 0)) break
    const name = header.subarray(0, 100).toString('utf8').replace(/\0.*$/, '')
    const size = parseInt(header.subarray(124, 136).toString('utf8').replace(/\0.*$/, '').trim(), 8) || 0
    const type = header[156] || 0x30
    const body = data.subarray(offset + 512, offset + 512 + size)
    if ((type === 0x30 || type === 0) && name) { // regular file
      const rel = name.split('/').slice(1).join('/')
      if (rel) {
        const file = join(dest, rel)
        mkdirSync(dirname(file), { recursive: true })
        writeFileSync(file, body)
      }
    }
    offset += 512 + Math.ceil(size / 512) * 512
  }
}
