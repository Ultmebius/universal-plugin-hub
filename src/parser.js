/**
 * Universal Agent Plugin Marketplace Parser.
 *
 * Supports multiple AI Agent ecosystem plugin & marketplace specifications:
 * 1. Claude Code Marketplace (.claude-plugin/marketplace.json, marketplace.json, claude-plugins.json)
 * 2. MCP Server Registries & Catalogs (mcp-servers.json, servers.json, server.json, mcp.json)
 * 3. Agent Skills / Agent Card Specifications (.well-known/agent-card.json, registry.json, catalog.json, plugins.json)
 * 4. Multi-plugin Monorepos (plugins/*, skills/*, packages/*, tools/*, extensions/*)
 * 5. Single-plugin Standalone Repositories (root SKILL.md, plugin.json, skills/, commands/, agents/, .cursorrules)
 */
import { existsSync, readFileSync, readdirSync, statSync, realpathSync, mkdirSync, copyFileSync } from 'node:fs'
import { readdir, mkdir, copyFile, stat, realpath } from 'node:fs/promises'
import { join, basename, dirname, isAbsolute, relative, resolve } from 'node:path'
import { load as parseYaml } from 'js-yaml'
import { sourceCacheDir, installedDir, pluginDataDir, isSameOrInsidePath } from './store.js'
import { safeSegment, pluginPath, sourceRepositoryDir, snapshotSourceRepository, normalizeRemotePluginSource, remoteCheckoutDir, matchesRemoteCheckout } from './market.js'
import { parseAgentDefinition } from './agents-map.js'
import { buildPluginIcons, supportsRemoteIconManifest, touchLru, setLru } from './icons.js'

import {
  adaptManifest, connectorAuthentication, createPluginDescriptor, formatDisplayName,
  GENERATED_DISPLAY_NAME, MARKETPLACE_COMPONENT_KEYS, mergeManifestWithRow, normalizeVersion, resolveMarketplacePluginSource,
} from './ecosystems/plugin.js'

export { formatDisplayName, MARKETPLACE_COMPONENT_KEYS, mergeManifestWithRow, normalizeVersion }

const DIR_PARSER_CACHE = new Map()
const DIR_PARSER_CACHE_TTL = 20000 // 20s TTL for file scanning
let PARSER_CACHE_REVISION = 0

export function parserCacheRevision() {
  return PARSER_CACHE_REVISION
}
const VALID_PLUGIN_NAME = /^[a-z0-9][a-z0-9._-]*$/i
const MANIFEST_CANDIDATE_PARTS = [
  ['.claude-plugin', 'marketplace.json'],
  ['.agents', 'plugins', 'marketplace.json'],
  ['marketplace.json'],
  ['claude-plugins.json'],
  ['registry.json'],
  ['plugins.json'],
  ['catalog.json'],
  ['market.json'],
  ['mcp-servers.json'],
  ['servers.json'],
  ['index.json'],
  ['.well-known', 'agent-card.json'],
]
const MONO_DIRS = ['plugins', 'skills', 'packages', 'tools', 'extensions']
const ROOT_PLUGIN_MARKER_PARTS = [
  ['SKILL.md'],
  ['skills'],
  ['commands'],
  ['agents'],
  ['hooks'],
  ['mcp.json'],
  ['.mcp.json'],
  ['server.json'],
  ['.lsp.json'],
  ['lsp.json'],
  ['.claude-plugin', 'plugin.json'],
  ['.codex-plugin', 'plugin.json'],
  ['plugin.json'],
  ['.cursor', 'rules'],
  ['.cursorrules'],
  ['package.json'],
]

export const PLUGIN_RUNTIME_ENV_KEYS = ['PLUGIN_ROOT', 'PLUGIN_DATA', 'CLAUDE_PLUGIN_ROOT', 'CLAUDE_PLUGIN_DATA']
const BUILTIN_PLUGIN_ROOT_RE = /\$\{(?:CLAUDE_PLUGIN_ROOT|PLUGIN_ROOT)\}|\$(?:CLAUDE_PLUGIN_ROOT|PLUGIN_ROOT)\b/g
const BUILTIN_PLUGIN_DATA_RE = /\$\{(?:CLAUDE_PLUGIN_DATA|PLUGIN_DATA)\}|\$(?:CLAUDE_PLUGIN_DATA|PLUGIN_DATA)\b/g

export function hasUnresolvedVarPlaceholder(value) {
  if (typeof value !== 'string') return false
  const stripped = value.replace(BUILTIN_PLUGIN_ROOT_RE, '').replace(BUILTIN_PLUGIN_DATA_RE, '')
  return /\$\{[^}]+\}/.test(stripped)
}

export function isDotRelativePath(value) {
  return typeof value === 'string' && /^\.\.?(?:[\\/]|$)/.test(value.trim())
}

export function pluginDataDirForRoot(pluginRoot, explicitDataDir) {
  if (typeof explicitDataDir === 'string' && explicitDataDir) return explicitDataDir
  if (typeof pluginRoot === 'string' && pluginRoot) {
    if (basename(dirname(pluginRoot)) === 'installed') return pluginDataDir(basename(pluginRoot))
    return join(pluginRoot, '.plugin-data')
  }
  return ''
}

export function expandPluginVars(val, pluginRoot, explicitDataDir) {
  if (typeof val === 'string') {
    const normalizedRoot = String(pluginRoot || '').replace(/\\/g, '/')
    const resolvedData = pluginDataDirForRoot(pluginRoot, explicitDataDir)
    const normalizedData = String(resolvedData || '').replace(/\\/g, '/')
    let out = val.replace(BUILTIN_PLUGIN_ROOT_RE, () => normalizedRoot)
    if (normalizedData) out = out.replace(BUILTIN_PLUGIN_DATA_RE, () => normalizedData)
    return out
  }
  if (Array.isArray(val)) return val.map((item) => expandPluginVars(item, pluginRoot, explicitDataDir))
  if (val && typeof val === 'object') {
    const res = {}
    for (const [k, v] of Object.entries(val)) res[k] = expandPluginVars(v, pluginRoot, explicitDataDir)
    return res
  }
  return val
}

function resolvePluginScopedPath(rawVal, pluginRoot, explicitDataDir) {
  const rawTrimmed = String(rawVal).trim()
  const expanded = expandPluginVars(rawVal, pluginRoot, explicitDataDir).trim()
  if (!expanded) return null
  if (pluginRoot && isDotRelativePath(expanded)) {
    try { return pluginPath(pluginRoot, expanded).replace(/\\/g, '/') } catch { return null }
  }
  if (pluginRoot && /^\$(?:\{(?:CLAUDE_)?PLUGIN_ROOT\}|(?:CLAUDE_)?PLUGIN_ROOT\b)/.test(rawTrimmed)) {
    const rel = relative(resolve(pluginRoot), resolve(expanded))
    if (rel === '..' || rel.startsWith('..') || isAbsolute(rel)) return null
    try { return pluginPath(pluginRoot, rel || '.').replace(/\\/g, '/') } catch { return null }
  }
  return expanded
}

export function resolvePluginCommand(command, pluginRoot, explicitDataDir) {
  if (typeof command !== 'string') return command ?? null
  return resolvePluginScopedPath(command, pluginRoot, explicitDataDir)
}

export function resolvePluginCwd(rawCwd, pluginRoot, explicitDataDir, { command, args } = {}) {
  if (rawCwd === '') return ''
  if (typeof rawCwd === 'string' && rawCwd.trim()) {
    const scoped = resolvePluginScopedPath(rawCwd, pluginRoot, explicitDataDir)
    return scoped ? scoped.replace(/\\/g, '/') : null
  }
  if (pluginRoot && (isDotRelativePath(command) || (Array.isArray(args) && args.some(isDotRelativePath)))) {
    return pluginRoot.replace(/\\/g, '/')
  }
  return ''
}

export function resolveConnectorDisplay(cfg, pluginRoot, explicitDataDir) {
  if (!cfg || typeof cfg !== 'object') {
    return { displayUrl: null, displayCommand: null, displayArgs: [], displayCwd: null }
  }
  const expanded = expandPluginVars({
    url: cfg.url || null,
    args: Array.isArray(cfg.args) ? cfg.args : [],
  }, pluginRoot, explicitDataDir)
  const displayCommand = cfg.command ? resolvePluginCommand(cfg.command, pluginRoot, explicitDataDir) : null
  const cwdVal = resolvePluginCwd(cfg.cwd ?? null, pluginRoot, explicitDataDir, {
    command: cfg.command,
    args: Array.isArray(cfg.args) ? cfg.args : [],
  })
  return {
    displayUrl: expanded.url,
    displayCommand,
    displayArgs: expanded.args,
    displayCwd: cwdVal || null,
  }
}

export function resolvePluginSpecPath(dir, specPath) {
  if (typeof specPath !== 'string') return null
  const trimmed = specPath.trim()
  if (!trimmed) return null
  try {
    return pluginPath(dir, trimmed)
  } catch {
    return null
  }
}

export function invalidateParserCaches() {
  DIR_PARSER_CACHE.clear()
  PARSER_CACHE_REVISION += 1
}

function extractMdDescription(text) {
  if (!text) return ''
  const fmMatch = text.match(/^---\r?\n([\s\S]*?)\r?\n---/)
  if (fmMatch) {
    try {
      const parsed = parseYaml(fmMatch[1])
      if (parsed && typeof parsed === 'object') {
        const desc = parsed.description || parsed.desc || parsed.summary || parsed.about
        if (typeof desc === 'string' && desc.trim()) {
          return desc.trim().replace(/\r?\n+/g, ' ').slice(0, 300)
        }
      }
    } catch {}
    const descMatch = fmMatch[1].match(/^description:\s*(.+)$/m)
    if (descMatch) {
      const val = descMatch[1].trim().replace(/^["']|["']$/g, '')
      if (val && val !== '>' && val !== '|' && val !== '>-' && val !== '|-') {
        return val.slice(0, 300)
      }
    }
  }
  const lines = text.split(/\r?\n/)
  for (const line of lines) {
    const trimmed = line.trim()
    if (
      trimmed &&
      !trimmed.startsWith('#') &&
      !trimmed.startsWith('---') &&
      !trimmed.startsWith('![') &&
      !trimmed.startsWith('>') &&
      !trimmed.startsWith('```')
    ) {
      return trimmed.slice(0, 300)
    }
  }
  return ''
}

// Presentation only: read Codex's card copy without changing which manifest
// owns the plugin's description, components, or installation behavior.
export function readPluginShortDescription(dir) {
  if (!dir) return ''
  const text = value => typeof value === 'string' ? value.trim() : ''
  try {
    const root = JSON.parse(readFileSync(join(dir, 'plugin.json'), 'utf8'))
    const openai = root?.extensions?.['com.openai']
    // An inline OpenAI extension replaces the compatibility overlay entirely.
    if (openai && typeof openai === 'object' && !Array.isArray(openai)) return text(openai.interface?.shortDescription)
  } catch {}
  try {
    const codex = JSON.parse(readFileSync(join(dir, '.codex-plugin', 'plugin.json'), 'utf8'))
    return text(codex?.interface?.shortDescription)
  } catch { return '' }
}

function manifestRootDir(manifestPath) {
  const parent = dirname(manifestPath)
  const folder = basename(parent)
  if (folder === '.claude-plugin' || folder === '.codex-plugin' || folder === '.well-known') return dirname(parent)
  if (folder === 'plugins' && basename(dirname(parent)) === '.agents') return dirname(dirname(parent))
  return parent
}

function readPackageVersion(dir) {
  if (!dir) return undefined
  try {
    const pkg = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'))
    return normalizeVersion(pkg?.['claude-plugin']?.version) || normalizeVersion(pkg?.version)
  } catch {
    return undefined
  }
}

const CATALOG_ICON_INPUT = Symbol('catalog icon input')

function exactArtworkDirectory(dir, source) {
  if (!dir || !source?.sha || !supportsRemoteIconManifest(source)) return dir
  const checkout = remoteCheckoutDir(source.url, source.ref)
  const subpath = relative(checkout, dir)
  if (isAbsolute(subpath) || subpath === '..' || subpath.startsWith('../') || subpath.startsWith('..\\')) return dir
  return sourceRepositoryDir(checkout, { ...source, ref: undefined }) ? dir : null
}

function normalizeRow(row, sourceId, dir, { skipIcons = false, compactCatalog = false, pluginRootMeta = undefined } = {}) {
  if (!row) return null
  const name = typeof row.name === 'string' ? row.name : (typeof row.identifier === 'string' ? row.identifier : '')
  if (!name || !VALID_PLUGIN_NAME.test(name)) return null
  const cleanName = name.toLowerCase()

  const author = row.author && typeof row.author === 'object'
    ? row.author.name
    : (typeof row.author === 'string' ? row.author : undefined)

  const meta = row.meta || {}
  const displayName = row.displayName || row.interface?.displayName || meta.title || formatDisplayName(name)
  const description = typeof row.description === 'string'
    ? row.description
    : (row.interface?.shortDescription || meta.description || '')
  const shortDescription = readPluginShortDescription(dir)
    || (typeof row.interface?.shortDescription === 'string' ? row.interface.shortDescription.trim() : '')

  const source = resolveMarketplacePluginSource(row.source, pluginRootMeta, normalizeRemotePluginSource)
  if (source === null) return null
  const artworkDir = skipIcons ? null : exactArtworkDirectory(dir, source)
  const staleCheckout = compactCatalog && !artworkDir && (
    !!dir || Boolean(source?.sha && source.url && existsSync(remoteCheckoutDir(source.url, source.ref)))
  )

  return {
    id: `${sourceId}/${cleanName}`,
    sourceId,
    name: cleanName,
    displayName,
    description,
    ...(shortDescription ? { shortDescription } : {}),
    author: typeof author === 'string' ? author : (meta.author || undefined),
    version: normalizeVersion(row.version)
      || normalizeVersion(row.interface?.version)
      || normalizeVersion(row.extensions?.['com.openai']?.version)
      || normalizeVersion(meta.version),
    category: typeof row.category === 'string' ? row.category : (meta.category || undefined),
    homepage: typeof row.homepage === 'string' ? row.homepage : (meta.homepage || undefined),
    source,
    local: typeof source === 'string' && (source === './' || source.startsWith('./')),
    ...(row.strict !== undefined ? { strict: row.strict } : {}),
    ...Object.fromEntries(MARKETPLACE_COMPONENT_KEYS.filter((k) => row[k] !== undefined).map((k) => [k, row[k]])),
    // Keep the inputs to the on-demand lookup on the row without sending them in JSON.
    ...(compactCatalog ? { iconsDeferred: true, [CATALOG_ICON_INPUT]: { metadata: row, dir: artworkDir, staleCheckout } }
      : skipIcons ? {} : { icons: buildPluginIcons(row, { sourceId, name: cleanName, dir: artworkDir, source, marketplace: true }) }),
  }
}

const MARKETPLACE_CACHE = new Map()
const BROWSE_CATALOG_CACHE = new Map()
const MARKETPLACE_SELECTION_CACHE = new Map()
const PLUGIN_DIR_INDEX_CACHE = new Map()
const PLUGIN_DIR_INDEX_LIMIT = 64
const MARKETPLACE_CACHE_TTL = 30000 // 30 seconds
const marketplaceArtworkRevisions = new Map()
let marketplaceArtworkEpoch = 0

export function marketplaceArtworkRevision(sourceId) {
  return `${marketplaceArtworkEpoch}.${marketplaceArtworkRevisions.get(sourceId) || 0}`
}

export function invalidateMarketplaceCache(sourceId) {
  if (sourceId) {
    marketplaceArtworkRevisions.set(sourceId, (marketplaceArtworkRevisions.get(sourceId) || 0) + 1)
    MARKETPLACE_CACHE.delete(sourceId)
    BROWSE_CATALOG_CACHE.delete(sourceId)
    MARKETPLACE_SELECTION_CACHE.delete(sourceId)
    PLUGIN_DIR_INDEX_CACHE.delete(sourceId)
  } else {
    marketplaceArtworkEpoch++
    marketplaceArtworkRevisions.clear()
    MARKETPLACE_CACHE.clear()
    BROWSE_CATALOG_CACHE.clear()
    MARKETPLACE_SELECTION_CACHE.clear()
    PLUGIN_DIR_INDEX_CACHE.clear()
  }
  PARSER_CACHE_REVISION += 1
}

/**
 * Universal Marketplace Reader.
 * Inspects a source repository cache and extracts all discoverable plugins.
 */
export function readMarketplace(sourceId, names, { compactCatalog = false } = {}) {
  safeSegment(sourceId, 'source id')
  const cache = sourceCacheDir(sourceId)
  if (!existsSync(cache)) return []

  const now = Date.now()
  const catalogs = compactCatalog ? BROWSE_CATALOG_CACHE : MARKETPLACE_CACHE
  const cached = catalogs.get(sourceId)
  if (cached && (now - cached.time < MARKETPLACE_CACHE_TTL)) {
    return names ? cached.data.filter(row => names.has(row.name)) : cached.data
  }

  if (names && !compactCatalog) {
    const key = JSON.stringify([...names].sort())
    const selection = MARKETPLACE_SELECTION_CACHE.get(sourceId)
    if (selection?.key === key && now - selection.time < MARKETPLACE_CACHE_TTL) return selection.data
    const data = parseMarketplaceFromDisk(sourceId, cache, names).filter(row => names.has(row.name))
    MARKETPLACE_SELECTION_CACHE.set(sourceId, { key, time: now, data })
    return data
  }
  const rows = parseMarketplaceFromDisk(sourceId, cache, undefined, { compactCatalog })
  catalogs.set(sourceId, { time: now, data: rows })
  return names ? rows.filter(row => names.has(row.name)) : rows
}

function resolveMcpDict(content) {
  if (!content || typeof content !== 'object') return null
  if (content.mcpServers && typeof content.mcpServers === 'object') return content.mcpServers
  if (content.servers && typeof content.servers === 'object') return content.servers
  return null
}

export function readMarketplaceIconRows(sourceId, names) {
  const rows = readMarketplace(sourceId, names, { compactCatalog: true })
  return rows.map((row) => {
    const { metadata, dir, staleCheckout } = row[CATALOG_ICON_INPUT]
    const { name, source } = row
    return {
      name,
      source,
      metadata,
      icons: buildPluginIcons(metadata, { sourceId, name, dir, source, marketplace: true, catalogArtwork: true }),
      ...(!dir && supportsRemoteIconManifest(source) ? { iconManifestRemote: true } : {}),
      ...(staleCheckout ? { staleCheckout } : {}),
    }
  })
}

function resolveCaseAEntryDir(sourceId, cache, r, pluginRootMeta, resolveOwnCheckout) {
  if (!r || typeof r !== 'object' || Array.isArray(r)) return { source: null, dir: null }
  if (typeof r.name === 'string' && !VALID_PLUGIN_NAME.test(r.name)) return { source: null, dir: null }
  const source = resolveMarketplacePluginSource(r.source, pluginRootMeta, normalizeRemotePluginSource)
  let dir = null
  if (typeof source === 'string' && source.startsWith('./')) {
    try { dir = pluginPath(cache, source) } catch { return { source: null, dir: null } }
  }
  if (source && typeof source === 'object' && r.name) {
    if (typeof r.name !== 'string') return { source: null, dir: null }
    try {
      const own = resolveOwnCheckout ? resolveOwnCheckout(source) : sourceRepositoryDir(cache, source)
      dir = own || pluginContentDir(sourceId, r.name, source, false, { skipOwnCheckout: cache === sourceCacheDir(sourceId) })
    } catch { return { source: null, dir: null } }
  }
  return { source, dir }
}

function isPortableManifest(raw) {
  return /^https:\/\/agent-plugins\.org\//.test(raw?.$schema || '') || Boolean(raw?.extensions?.['com.openai'])
}

function isPortableRootManifest(dir) {
  const rootPath = join(dir, 'plugin.json')
  if (!existsSync(rootPath)) return false
  try {
    const raw = JSON.parse(readFileSync(rootPath, 'utf8'))
    return isPortableManifest(raw)
  } catch { return false }
}

function hasExplicitRootPlugin(cache) {
  return existsSync(join(cache, '.codex-plugin', 'plugin.json'))
    || existsSync(join(cache, '.claude-plugin', 'plugin.json'))
    || isPortableRootManifest(cache)
    || existsSync(join(cache, 'SKILL.md'))
    || existsSync(join(cache, 'skill.md'))
}

function resolveDirPluginInfo(entryDir, fallbackName, { includeMetadata = true } = {}) {
  const rootSkill = existsSync(join(entryDir, 'SKILL.md')) || existsSync(join(entryDir, 'skill.md'))
  const hasSkill = rootSkill || existsSync(join(entryDir, 'skills')) || existsSync(join(entryDir, 'commands'))
  const hasManifest = existsSync(join(entryDir, '.codex-plugin', 'plugin.json')) || existsSync(join(entryDir, '.claude-plugin', 'plugin.json')) || existsSync(join(entryDir, 'plugin.json')) || existsSync(join(entryDir, 'package.json'))
  const hasMcp = existsSync(join(entryDir, 'mcp.json')) || existsSync(join(entryDir, '.mcp.json')) || existsSync(join(entryDir, 'server.json'))
  const hasLsp = existsSync(join(entryDir, '.lsp.json')) || existsSync(join(entryDir, 'lsp.json'))
  const hasAgents = existsSync(join(entryDir, 'agents'))
  if (!hasSkill && !hasManifest && !hasMcp && !hasLsp && !hasAgents) return null

  let displayName = includeMetadata ? formatDisplayName(fallbackName) : ''
  let description = ''
  let version = '1.0.0'
  let author = undefined
  let name = fallbackName

  const manifest = readPluginManifest(entryDir, false)
  if (manifest) {
    if (manifest.name) name = manifest.name
    if (includeMetadata) {
      displayName = manifest.displayName || formatDisplayName(name)
      if (manifest.description) description = manifest.description
      if (manifest.version) version = manifest.version
      if (manifest.author) author = typeof manifest.author === 'string' ? manifest.author : manifest.author?.name
    }
  } else if (rootSkill) {
    try {
      const raw = readFileSync(join(entryDir, existsSync(join(entryDir, 'SKILL.md')) ? 'SKILL.md' : 'skill.md'), 'utf8')
      const match = raw.match(/^---\r?\n([\s\S]*?)\r?\n---/)
      const meta = match ? parseYaml(match[1]) : null
      if (typeof meta?.name === 'string') name = meta.name
      if (includeMetadata) {
        displayName = formatDisplayName(name)
        description = extractMdDescription(raw)
      }
    } catch {}
  } else if (includeMetadata && existsSync(join(entryDir, 'README.md'))) {
    try { description = extractMdDescription(readFileSync(join(entryDir, 'README.md'), 'utf8')) } catch {}
  }

  return { name, displayName, description, version, author, manifest }
}

function resolveStandaloneRootInfo(cache, sourceId, { includeMetadata = true } = {}) {
  if (!ROOT_PLUGIN_MARKER_PARTS.some((parts) => existsSync(join(cache, ...parts)))) return null
  let name = sourceId
  let displayName = includeMetadata ? formatDisplayName(sourceId) : ''
  let description = ''
  let version = '1.0.0'
  let author = undefined

  const manifest = readPluginManifest(cache)
  if (manifest) {
    if (manifest.name) name = manifest.name
    if (includeMetadata) {
      if (manifest.displayName) displayName = manifest.displayName
      if (manifest.description) description = manifest.description
      if (manifest.version) version = manifest.version
      if (manifest.author) author = typeof manifest.author === 'string' ? manifest.author : manifest.author.name
    }
  } else if (includeMetadata && existsSync(join(cache, 'SKILL.md'))) {
    try {
      description = extractMdDescription(readFileSync(join(cache, 'SKILL.md'), 'utf8'))
    } catch {}
  } else if (includeMetadata && existsSync(join(cache, 'README.md'))) {
    try {
      description = extractMdDescription(readFileSync(join(cache, 'README.md'), 'utf8'))
    } catch {}
  }
  return { name, displayName, description, version, author, manifest }
}

export function parsePluginRowFromDir(entryDir, fallbackName, sourceId, options = {}) {
  const info = resolveDirPluginInfo(entryDir, fallbackName, { includeMetadata: true })
  if (!info) return null

  return normalizeRow({
    ...info.manifest,
    name: info.name,
    displayName: info.displayName,
    description: info.description,
    version: info.version,
    author: info.author,
    source: `./${fallbackName}`,
  }, sourceId, entryDir, options)
}

function indexManifestPluginDirs(sourceId, cache, content) {
  if (!content || typeof content !== 'object') return null
  if (Array.isArray(content.plugins)) {
    const entries = new Map()
    const pluginRootMeta = content.metadata?.pluginRoot
    for (const r of content.plugins) {
      if (!r || typeof r !== 'object') continue
      const { source, dir } = resolveCaseAEntryDir(sourceId, cache, r, pluginRootMeta)
      if (source === null) continue
      let rawName = ''
      if (typeof r.name === 'string') {
        rawName = r.name
      } else {
        const manifest = r.name === undefined && dir ? readPluginManifest(dir, false) : null
        if (r.name === undefined && typeof manifest?.name === 'string') rawName = manifest.name
        else rawName = typeof r.identifier === 'string' ? r.identifier : ''
      }
      if (!rawName || !VALID_PLUGIN_NAME.test(rawName)) continue
      const cleanName = rawName.toLowerCase()
      if (!entries.has(cleanName)) entries.set(cleanName, dir)
    }
    if (entries.size > 0) return entries
  }
  if (Array.isArray(content)) {
    const entries = new Map()
    for (const r of content) {
      if (!r || typeof r !== 'object') continue
      const rawName = typeof r.name === 'string' ? r.name : (typeof r.identifier === 'string' ? r.identifier : '')
      if (!rawName || !VALID_PLUGIN_NAME.test(rawName)) continue
      const source = r.source?.source === 'local' ? r.source.path : (r.source || './')
      if (r.source?.source === 'local' && (typeof source !== 'string' || !source.startsWith('./'))) continue
      const cleanName = rawName.toLowerCase()
      if (!entries.has(cleanName)) entries.set(cleanName, pluginContentDir(sourceId, cleanName, source, false))
    }
    if (entries.size > 0) return entries
  }
  const mcpDict = resolveMcpDict(content)
  if (mcpDict) {
    const entries = new Map()
    for (const srvName of Object.keys(mcpDict)) {
      if (!VALID_PLUGIN_NAME.test(srvName)) continue
      const cleanName = srvName.toLowerCase()
      if (!entries.has(cleanName)) entries.set(cleanName, cache)
    }
    if (entries.size > 0) return entries
  }
  return null
}

function monoSubRootStamp(cache) {
  return MONO_DIRS.map((sub) => {
    try {
      const info = statSync(join(cache, sub))
      return info.isDirectory() ? String(info.mtimeMs) : ''
    } catch { return '' }
  }).join('|')
}

function indexMonoPluginDirs(cache) {
  const entries = new Map()
  for (const sub of MONO_DIRS) {
    const subRoot = join(cache, sub)
    if (!existsSync(subRoot)) continue
    try {
      for (const entry of readdirSync(subRoot, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue
        const dir = join(subRoot, entry.name)
        const info = resolveDirPluginInfo(dir, entry.name, { includeMetadata: false })
        if (info && typeof info.name === 'string' && VALID_PLUGIN_NAME.test(info.name)) {
          const cleanName = info.name.toLowerCase()
          if (!entries.has(cleanName)) entries.set(cleanName, dir)
        }
      }
    } catch {}
  }
  return entries
}

/**
 * Resolve one plugin's directory in O(1) sharing the exact manifest/directory
 * discovery precedence of `parseMarketplaceFromDisk` without scanning sibling
 * artwork (`buildPluginIcons`) or unrelated plugins.
 */
export function resolveMarketplacePluginDir(sourceId, pluginName) {
  safeSegment(sourceId, 'source id')
  const targetName = safeSegment(pluginName, 'plugin name').toLowerCase()
  const cache = sourceCacheDir(sourceId)
  if (!existsSync(cache)) {
    PLUGIN_DIR_INDEX_CACHE.delete(sourceId)
    return null
  }

  const cached = PLUGIN_DIR_INDEX_CACHE.get(sourceId)
  if (cached) {
    if (cached.manifestPath) {
      try {
        const info = statSync(cached.manifestPath)
        if (info.isFile() && info.mtimeMs === cached.mtimeMs && info.size === cached.size) {
          touchLru(PLUGIN_DIR_INDEX_CACHE, sourceId, cached)
          return cached.entries.get(targetName) || null
        }
      } catch {}
      PLUGIN_DIR_INDEX_CACHE.delete(sourceId)
    } else if (cached.monoStamp !== undefined) {
      if (monoSubRootStamp(cache) === cached.monoStamp) {
        touchLru(PLUGIN_DIR_INDEX_CACHE, sourceId, cached)
        return cached.entries.get(targetName) || null
      }
      PLUGIN_DIR_INDEX_CACHE.delete(sourceId)
    }
  }

  // 1. Check Multi-Plugin Manifest Candidates
  for (const parts of MANIFEST_CANDIDATE_PARTS) {
    const manifestPath = join(cache, ...parts)
    let info
    try { info = statSync(manifestPath) } catch { continue }
    if (!info.isFile()) continue
    try {
      const content = JSON.parse(readFileSync(manifestPath, 'utf8'))
      const entries = indexManifestPluginDirs(sourceId, cache, content)
      if (entries) {
        setLru(PLUGIN_DIR_INDEX_CACHE, PLUGIN_DIR_INDEX_LIMIT, sourceId, {
          manifestPath, mtimeMs: info.mtimeMs, size: info.size, entries,
        })
        return entries.get(targetName) || null
      }
    } catch {}
  }

  // 2. Local source direct subdirectories discovery
  if (sourceId === 'local') {
    const direct = join(cache, targetName)
    if (existsSync(direct)) {
      const info = resolveDirPluginInfo(direct, targetName, { includeMetadata: false })
      if (info && typeof info.name === 'string' && VALID_PLUGIN_NAME.test(info.name) && info.name.toLowerCase() === targetName) return direct
    }
    try {
      for (const entry of readdirSync(cache, { withFileTypes: true })) {
        if (entry.isDirectory() && !entry.name.startsWith('.')) {
          const dir = join(cache, entry.name)
          const info = resolveDirPluginInfo(dir, entry.name, { includeMetadata: false })
          if (info && typeof info.name === 'string' && VALID_PLUGIN_NAME.test(info.name) && info.name.toLowerCase() === targetName) return dir
        }
      }
    } catch {}
    return null
  }

  // 3. Explicit root plugin manifests / SKILL.md
  if (hasExplicitRootPlugin(cache)) {
    const info = resolveDirPluginInfo(cache, sourceId, { includeMetadata: false })
    if (info && typeof info.name === 'string' && VALID_PLUGIN_NAME.test(info.name)) {
      return info.name.toLowerCase() === targetName ? cache : null
    }
  }

  // 4. Monorepo subdirectories (direct path check first, then indexed scan)
  for (const sub of MONO_DIRS) {
    const direct = join(cache, sub, targetName)
    if (existsSync(direct)) {
      const info = resolveDirPluginInfo(direct, targetName, { includeMetadata: false })
      if (info && typeof info.name === 'string' && VALID_PLUGIN_NAME.test(info.name) && info.name.toLowerCase() === targetName) return direct
    }
  }
  const monoEntries = indexMonoPluginDirs(cache)
  if (monoEntries.size > 0) {
    setLru(PLUGIN_DIR_INDEX_CACHE, PLUGIN_DIR_INDEX_LIMIT, sourceId, {
      monoStamp: monoSubRootStamp(cache), entries: monoEntries,
    })
    return monoEntries.get(targetName) || null
  }

  // 5. Single Standalone Root Plugin Repository
  const rootInfo = resolveStandaloneRootInfo(cache, sourceId, { includeMetadata: false })
  if (rootInfo && typeof rootInfo.name === 'string' && VALID_PLUGIN_NAME.test(rootInfo.name)) {
    return rootInfo.name.toLowerCase() === targetName ? cache : null
  }
  return null
}

// Keep the selection on the resolved row, never on the shared root manifest.
// This also prevents a manifest from supplying the hub's internal scope.
export const SKILL_VARIANT = Symbol('marketplace skill variant')
const ENCLOSING_TITLE = Symbol('enclosing plugin title')

export function marketplaceEntryTitle(row) {
  return row?.[SKILL_VARIANT]?.displayName || row?.[ENCLOSING_TITLE]
}

function declaredPaths(row) {
  const paths = Array.isArray(row.skills) ? row.skills : isDotRelativePath(row.skills) ? [row.skills] : null
  if (!paths || paths.some(p => typeof p === 'string' && /^(?:\.|\.\/skills|skills)\/?$/.test(p.trim().replaceAll('\\','/')))) return null
  return paths
}

function validSkillPaths(dir, paths) {
  const valid = new Set()
  let root
  try { root = realpathSync.native(dir) }
  catch { return { paths: [], missing: paths.length } }
  const add = file => {
    if (!file || !statSync(file).isFile()) return false
    const real = realpathSync.native(file)
    if (!isSameOrInsidePath(real, root)) return false
    valid.add('./' + relative(root, real).replaceAll('\\', '/'))
    return true
  }
  const skillFile = folder => ['SKILL.md', 'skill.md'].map(name => join(folder, name)).find(existsSync)
  let missing = 0
  for (const spec of paths) {
    missing++
    const path = resolvePluginSpecPath(dir, spec)
    if (!path || path === resolve(dir)) continue
    try {
      if (!isSameOrInsidePath(realpathSync.native(path), root)) continue
      if (!statSync(path).isDirectory()) {
        if (/\.md$/i.test(path) && add(path)) missing--
      } else if (add(skillFile(path))) {
        missing--
      } else {
        // A declared collection owns its children, never their siblings in skills/.
        let found = false
        for (const child of readdirSync(path, {withFileTypes:true})) {
          if (!child.isDirectory() || child.name.startsWith('.') || child.name === 'node_modules') continue
          if (add(skillFile(join(path,child.name)))) found = true
        }
        if (found) missing--
      }
    } catch { /* an unavailable entry must not broaden the selection */ }
  }
  return {paths:[...valid], missing}
}

function resolveSkillVariant(row, siblings, dir) {
  if (!dir || !siblings || siblings.length < 2 || !existsSync(dir) ||
      !siblings.some(other => other.name !== row.name)) return null
  const declared = declaredPaths(row)
  return declared ? validSkillPaths(dir, declared) : {paths:null, missing:0}
}

// The general manifest reader can combine different files or fall back to a
// marketplace entry. Check ownership before taking a title from any of them.
function readTitleOwner(dir) {
  try {
    const manifests = ['.claude-plugin/plugin.json', '.codex-plugin/plugin.json', 'plugin.json'].map(file => {
      const path = join(dir, file)
      return existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : undefined
    })
    const [claude, codex, root] = manifests
    const primary = claude ?? (isPortableManifest(root) ? root : codex ?? root)
    if (manifests.every(raw => raw === undefined)) return null
    const name = typeof primary?.name === 'string' && primary.name.toLowerCase()
    // An ambiguous owner stops the search, unlike an empty directory.
    if (!name || manifests.some(raw => raw !== undefined && (
      typeof raw?.name !== 'string' || raw.name.toLowerCase() !== name || Array.isArray(raw.plugins)
    ))) return {}
    const { displayName } = adaptManifest(primary, {
      readCodexOverlay: () => codex,
      readPackageVersion: () => undefined,
    })
    return { name, displayName: typeof displayName === 'string' ? displayName.trim() : undefined }
  } catch { return {} }
}

// A marketplace may point several entries at a plugin's content subdirectory.
// Only borrow an authored title from the same plugin inside this checkout.
// Parent skills, connectors, versions and descriptions stay out of the row.
function enclosingPluginTitle(cache, dir, id, owners) {
  const root = resolve(cache)
  let current = resolve(dir)
  if (current === root || !isSameOrInsidePath(current, root)) return
  const ownerOf = path => {
    if (!owners.has(path)) owners.set(path, readTitleOwner(path))
    return owners.get(path)
  }
  while (current !== root) {
    const parent = dirname(current)
    if (parent === current || !isSameOrInsidePath(parent, root)) return
    current = parent
    const owner = ownerOf(parent)
    if (!owner) continue
    if (owner.name !== id) return
    if (owner.displayName) return ownerOf(resolve(dir))?.name === id ? owner.displayName : undefined
  }
}

export function parseMarketplaceFromDisk(sourceId, cache, names, options = {}) {
  // 1. Check Multi-Plugin Manifest Candidates
  for (const parts of MANIFEST_CANDIDATE_PARTS) {
    const manifestPath = join(cache, ...parts)
    if (existsSync(manifestPath)) {
      try {
        const content = JSON.parse(readFileSync(manifestPath, 'utf8'))
        const resolveOwnCheckout = snapshotSourceRepository(cache)
        // Claude / standard manifest, or a direct array of plugin descriptors.
        const plugins = Array.isArray(content) ? content : content.plugins
        if (Array.isArray(plugins)) {
          let skipped = false
          const pluginRootMeta = content.metadata?.pluginRoot
          const marketVersion = normalizeVersion(content.metadata?.version) || normalizeVersion(content.version)
          // Group before filtering names, including cold single-entry detail reads.
          const groups = new Map()
          const titleOwners = new Map()
          const entries = plugins.map(r => {
            const entry = resolveCaseAEntryDir(sourceId, cache, r, pluginRootMeta, resolveOwnCheckout)
            if (entry.dir) {
              if (!groups.has(entry.dir)) groups.set(entry.dir, [])
              groups.get(entry.dir).push(r)
            }
            return entry
          })
          const rows = plugins.map((r, index) => {
            const { source, dir } = entries[index]
            if (source === null) return null
            if (names && typeof r.name === 'string' && !names.has(r.name.toLowerCase())) {
              skipped = true
              return null
            }
            const manifest = dir ? readPluginManifest(dir, false) : null
            const resolvedVersion =
              normalizeVersion(r.version)
              || normalizeVersion(r.interface?.version)
              || normalizeVersion(r.extensions?.['com.openai']?.version)
              || normalizeVersion(manifest?.version)
              || marketVersion
            // The entry's meta object can carry only a description. Keep the child's title in that case.
            const metaTitle = r.meta?.title || manifest?.meta?.title
            const row = normalizeRow({ ...manifest, ...r,
              version: resolvedVersion,
              displayName: r.displayName || r.interface?.displayName || manifest?.displayName || metaTitle,
              description: r.description || r.interface?.shortDescription || manifest?.description,
            }, sourceId, dir, { ...options, pluginRootMeta })
            const variant = row && resolveSkillVariant(r, groups.get(dir), dir)
            const brand = manifest?.[GENERATED_DISPLAY_NAME] ? undefined : manifest?.displayName
            const title = [r.displayName, r.interface?.displayName, r.meta?.title, brand, manifest?.meta?.title]
              .find(value => typeof value === 'string' && value.trim())
            const pluginId = typeof manifest?.name === 'string' && manifest.name.toLowerCase()
            if (row && !title && dir && pluginId && (variant || row.name === pluginId)
              && !manifest[GENERATED_DISPLAY_NAME] && !manifest[INVALID_PLUGIN_MANIFEST]) {
              const inherited = enclosingPluginTitle(cache, dir, pluginId, titleOwners)
              if (inherited) {
                row[ENCLOSING_TITLE] = inherited
                row.displayName = inherited
              }
            }
            if (variant) {
              row[SKILL_VARIANT] = variant
              row.skillVariant = true
              // An alias identifies the entry. Only an explicit title overrides the shared brand.
              if (title || row[ENCLOSING_TITLE]) {
                // The ID-based fallback in normalizeRow must not replace an installed title.
                variant.displayName = title?.trim() || row[ENCLOSING_TITLE]
                row.displayName = variant.displayName
              }
              if (!r.description && !r.interface?.shortDescription && typeof r.meta?.description === 'string') {
                row.description = r.meta.description
              }
              const summary = r.shortDescription || r.interface?.shortDescription || r.meta?.description
              if (typeof summary === 'string' && summary.trim()) row.shortDescription = summary.trim()
              if (variant.missing) row.description += '\n\n' + variant.missing + ' 个技能路径无效，已忽略。'
            }
            return row
          }).filter(Boolean)
          if (rows.length > 0) return rows
          // Preserve manifest precedence and discovery fallbacks on a miss.
          if (skipped) return parseMarketplaceFromDisk(sourceId, cache, undefined, options)
        }
        // Case C: MCP Servers dictionary (mcpServers or servers object)
        const mcpDict = resolveMcpDict(content)
        if (mcpDict) {
          const rows = []
          for (const [srvName, srvCfg] of Object.entries(mcpDict)) {
            rows.push(normalizeRow({
              name: srvName,
              displayName: srvCfg.title || formatDisplayName(srvName),
              description: srvCfg.description || `MCP Server: ${srvName}`,
              author: srvCfg.author || content.author || 'MCP',
              category: 'mcp',
              source: './',
            }, sourceId, undefined, options))
          }
          if (rows.filter(Boolean).length > 0) return rows.filter(Boolean)
        }
      } catch {
        // Continue fallback search on malformed JSON
      }
    }
  }

  // 2. Local source direct subdirectories discovery
  if (sourceId === 'local') {
    const localRows = []
    if (existsSync(cache)) {
      try {
        for (const entry of readdirSync(cache, { withFileTypes: true })) {
          if (entry.isDirectory() && !entry.name.startsWith('.')) {
            const row = parsePluginRowFromDir(join(cache, entry.name), entry.name, 'local', options)
            if (row) localRows.push(row)
          }
        }
      } catch {}
    }
    return localRows
  }

  // Explicit plugin manifests describe the whole package, including its skills.
  if (hasExplicitRootPlugin(cache)) {
    const row = parsePluginRowFromDir(cache, sourceId, sourceId, options)
    if (row) return [{ ...row, source: './' }]
  }

  // 3. Monorepo subdirectories auto-discovery (plugins/*, skills/*, packages/*, tools/*, extensions/*)
  const monoRows = []
  for (const sub of MONO_DIRS) {
    const subRoot = join(cache, sub)
    if (existsSync(subRoot)) {
      try {
        for (const entry of readdirSync(subRoot, { withFileTypes: true })) {
          if (entry.isDirectory()) {
            const row = parsePluginRowFromDir(join(subRoot, entry.name), entry.name, sourceId, options)
            if (row) {
              row.source = `./${sub}/${entry.name}`
              monoRows.push(row)
            }
          }
        }
      } catch {}
    }
  }
  if (monoRows.filter(Boolean).length > 0) return monoRows.filter(Boolean)

  // 3. Single Standalone Root Plugin Repository
  const rootInfo = resolveStandaloneRootInfo(cache, sourceId, { includeMetadata: true })
  if (rootInfo) {
    return [normalizeRow({
      ...rootInfo.manifest,
      name: rootInfo.name,
      displayName: rootInfo.displayName,
      description: rootInfo.description,
      version: rootInfo.version,
      author: rootInfo.author,
      source: './',
    }, sourceId, cache, options)].filter(Boolean)
  }

  return []
}

// Browsing tolerates broken siblings. An update check may only interpret an
// absent installed name as removal when parsing did not lose catalog rows.
export function completeMarketplaceListing(sourceId, rows) {
  const cache = sourceCacheDir(sourceId)
  for (const parts of MANIFEST_CANDIDATE_PARTS) {
    const file = join(cache, ...parts)
    if (!existsSync(file)) continue
    try {
      const raw = JSON.parse(readFileSync(file, 'utf8'))
      const declared = Array.isArray(raw) ? raw : raw?.plugins
      if (!Array.isArray(declared)) {
        if (raw && Object.hasOwn(raw, 'plugins')) return false
        continue
      }
      const names = new Set(rows.map(row => row.name))
      return declared.length === rows.length && declared.every(entry =>
        entry && (entry.name === undefined || (typeof entry.name === 'string' && names.has(entry.name.toLowerCase()))))
    } catch { return false }
  }
  return true
}

/** Display metadata from the same marketplace formats used for listing. */
export function readMarketplaceName(cache) {
  for (const parts of MANIFEST_CANDIDATE_PARTS) {
    try {
      const market = JSON.parse(readFileSync(join(cache, ...parts), 'utf8'))
      if (!Array.isArray(market?.plugins) || !market.plugins.length) continue
      return [market.displayName, market.title, market.name]
        .find((value) => typeof value === 'string' && value.trim())?.trim()
    } catch {}
  }
}

/** Resolve the directory that holds a plugin's content (cache or remote checkout). */
export function pluginContentDir(sourceId, pluginName, source, preferInstalled = true, { skipOwnCheckout = false } = {}) {
  safeSegment(sourceId, 'source id')
  safeSegment(pluginName, 'plugin name')

  // Check if already installed (installed/ tree, not the market/ cache)
  const installed = installedDir(pluginName)
  if (preferInstalled && existsSync(installed)) return installed

  // Check if in local source cache (root or subdir)
  if (typeof source === 'string' && (source === './' || source === '.' || source === '')) {
    const dir = sourceCacheDir(sourceId)
    return existsSync(dir) ? dir : null
  }
  if (typeof source === 'string' && source.startsWith('./')) {
    const rel = source.replace(/^\.\//, '')
    const dir = pluginPath(sourceCacheDir(sourceId), `./${rel}`)
    return existsSync(dir) ? dir : null
  }

  // Check if in remote git cache
  const remoteSrc = normalizeRemotePluginSource(source)
  if (remoteSrc && typeof remoteSrc === 'object' && (remoteSrc.source === 'url' || remoteSrc.source === 'git-subdir' || remoteSrc.source === 'github')) {
    if (typeof remoteSrc.url === 'string' && remoteSrc.url) {
      const ownDir = !skipOwnCheckout && sourceRepositoryDir(sourceCacheDir(sourceId), remoteSrc)
      if (ownDir) return ownDir
      const checkout = remoteCheckoutDir(remoteSrc.url, remoteSrc.ref, remoteSrc.sha)
      if (remoteSrc.sha) {
        // Older Hub versions stored pins in the unpinned cache. Reuse only
        // an exact match, never the metadata of a different revision.
        const pinned = { ...remoteSrc, ref: undefined }
        return sourceRepositoryDir(checkout, pinned)
          || sourceRepositoryDir(remoteCheckoutDir(remoteSrc.url, remoteSrc.ref), pinned)
      }
      const dir = remoteSrc.path ? pluginPath(checkout, remoteSrc.path) : checkout
      return existsSync(dir) && matchesRemoteCheckout(checkout, remoteSrc.url, remoteSrc.ref) ? dir : null
    }
  }

  // Fallback check in source root
  const fallback = sourceCacheDir(sourceId)
  return existsSync(fallback) ? fallback : null
}

// Keep MCP provenance through shallow marketplace merges, outside JSON.
const INVALID_PLUGIN_MANIFEST = Symbol('invalid plugin manifest')
const CODEX_MCP_OVERLAY = Symbol('Codex MCP overlay')
const INVALID_CODEX_OVERLAY = Symbol('invalid Codex overlay')

export function usesCodexManifest(dir) {
  return existsSync(join(dir, '.codex-plugin', 'plugin.json')) &&
    !existsSync(join(dir, '.claude-plugin', 'plugin.json')) && !isPortableRootManifest(dir)
}

/** Read plugin metadata with Claude/portable precedence and Codex overlay merge. */
export function readPluginManifest(dir, includeParent = true) {
  const rootManifest = join(dir, 'plugin.json')
  const portable = isPortableRootManifest(dir)
  const candidates = [
    join(dir, '.claude-plugin', 'plugin.json'),
    ...(portable ? [rootManifest] : []),
    join(dir, '.codex-plugin', 'plugin.json'),
    join(dir, '.claude-plugin', 'marketplace.json'),
    join(dir, '.agents', 'plugins', 'marketplace.json'),
    rootManifest,
    join(dir, 'manifest.json'),
    join(dir, 'server.json'),
    join(dir, 'package.json'),
    ...(includeParent ? [join(dir, '..', '.claude-plugin', 'plugin.json'),
    join(dir, '..', '.claude-plugin', 'marketplace.json'),
    join(dir, '..', '.agents', 'plugins', 'marketplace.json'),
    join(dir, '..', 'plugin.json'),
    join(dir, '..', 'manifest.json')] : []),
  ]

  let brokenManifest = false
  for (const p of candidates) {
    if (existsSync(p)) {
      try {
        const raw = JSON.parse(readFileSync(p, 'utf8'))
        let overlayServers
        let brokenOverlay = false
        const manifest = adaptManifest(raw, {
          isPackage: p.endsWith('package.json'),
          matches: (name) => name === basename(dir) || name === basename(join(dir, '..')),
          readPackageVersion: () => readPackageVersion(manifestRootDir(p)),
          readCodexOverlay: () => {
            if (p !== join(dir, '.claude-plugin', 'plugin.json') && p !== rootManifest) return
            const codexPath = join(manifestRootDir(p), '.codex-plugin', 'plugin.json')
            if (!existsSync(codexPath)) return
            try {
              const overlay = JSON.parse(readFileSync(codexPath, 'utf8'))
              if (overlay && typeof overlay === 'object' && !Array.isArray(overlay)) {
                if (raw.mcpServers === undefined) overlayServers = overlay.mcpServers
                return overlay
              }
            } catch {}
            brokenOverlay = true
          },
        })
        if (brokenManifest) manifest[INVALID_PLUGIN_MANIFEST] = true
        if (brokenOverlay) manifest[INVALID_CODEX_OVERLAY] = true
        if (overlayServers !== undefined) manifest[CODEX_MCP_OVERLAY] = overlayServers
        return manifest
      } catch {
        if (p === candidates[0] || p === join(dir, '.codex-plugin', 'plugin.json')) brokenManifest = true
      }
    }
  }
  return brokenManifest ? { [INVALID_PLUGIN_MANIFEST]: true } : null
}

function scanCommandDirectory(cmdRoot, seenFiles, addCommandEntry, prefix = '') {
  if (!cmdRoot || !existsSync(cmdRoot)) return
  try {
    const st = statSync(cmdRoot)
    if (st.isFile()) {
      if (/\.(md)$/i.test(cmdRoot)) {
        const key = resolve(cmdRoot)
        if (!seenFiles.has(key)) {
          seenFiles.add(key)
          const stem = basename(cmdRoot).replace(/\.md$/i, '')
          const name = prefix || stem
          addCommandEntry({ name, filePath: cmdRoot, content: null, description: '' })
        }
      }
      return
    }
    for (const entry of readdirSync(cmdRoot, { withFileTypes: true })) {
      const fullPath = join(cmdRoot, entry.name)
      if (entry.isFile() && entry.name.endsWith('.md') && !/^readme\.md$/i.test(entry.name)) {
        const key = resolve(fullPath)
        if (seenFiles.has(key)) continue
        seenFiles.add(key)
        const stem = entry.name.replace(/\.md$/i, '')
        const name = prefix ? `${prefix}-${stem}` : stem
        addCommandEntry({ name, filePath: fullPath, content: null, description: '' })
      } else if (entry.isDirectory()) {
        const nextPrefix = prefix ? `${prefix}-${entry.name}` : entry.name
        const skillMd = join(fullPath, 'SKILL.md')
        const altMd = join(fullPath, 'skill.md')
        const directMd = existsSync(skillMd) ? skillMd : (existsSync(altMd) ? altMd : null)
        if (directMd) {
          const key = resolve(directMd)
          if (!seenFiles.has(key)) {
            seenFiles.add(key)
            addCommandEntry({ name: nextPrefix, filePath: directMd, content: null, description: '' })
          }
        }
        scanCommandDirectory(fullPath, seenFiles, addCommandEntry, nextPrefix)
      }
    }
  } catch {}
}

/** Resolve disk/inline slash command entries from commands/ dirs and manifest.commands. */
export function resolvePluginCommandEntries(dir, manifest = readPluginManifest(dir)) {
  const entries = []
  const seenNames = new Set()
  const seenFiles = new Set()
  const pushEntry = (item) => {
    if (!item?.name || seenNames.has(item.name)) return
    seenNames.add(item.name)
    entries.push(item)
  }

  const candidateCmdRoots = [
    join(dir, 'commands'),
    join(dir, '.claude', 'commands'),
  ]
  // A Claude plugin manifest owns a package root. Siblings are often
  // implementations for other hosts, not capabilities of this plugin.
  if (!existsSync(join(dir, '.claude-plugin', 'plugin.json'))) {
    candidateCmdRoots.splice(1, 0, join(dir, '..', 'commands'))
    candidateCmdRoots.push(join(dir, '..', '.claude', 'commands'))
  }
  const inlineFallbacks = []
  const declared = manifest?.commands
  if (typeof declared === 'string') {
    const resolved = resolvePluginSpecPath(dir, declared)
    if (resolved) candidateCmdRoots.push(resolved)
  } else if (Array.isArray(declared)) {
    for (const item of declared) {
      if (typeof item === 'string') {
        const resolved = resolvePluginSpecPath(dir, item)
        if (resolved && existsSync(resolved)) {
          candidateCmdRoots.push(resolved)
        } else {
          inlineFallbacks.push(item)
        }
      } else if (item && typeof item === 'object') {
        const rel = item.source || item.path || item.file
        const resolved = typeof rel === 'string' ? resolvePluginSpecPath(dir, rel) : null
        if (resolved && existsSync(resolved)) {
          if (statSync(resolved).isFile()) {
            const name = item.name || basename(resolved).replace(/\.md$/i, '')
            seenFiles.add(resolve(resolved))
            pushEntry({ name, filePath: resolved, content: null, description: item.description || '' })
          } else {
            candidateCmdRoots.push(resolved)
          }
        } else if (item.name) {
          if (typeof item.content === 'string') {
            pushEntry({
              name: item.name,
              filePath: null,
              content: item.content,
              description: item.description || '',
            })
          } else {
            inlineFallbacks.push({ name: item.name, description: item.description || '' })
          }
        }
      }
    }
  } else if (declared && typeof declared === 'object') {
    for (const [cmdName, cfg] of Object.entries(declared)) {
      if (typeof cfg === 'string') {
        const resolved = resolvePluginSpecPath(dir, cfg)
        if (resolved && existsSync(resolved)) {
          if (statSync(resolved).isFile()) {
            seenFiles.add(resolve(resolved))
            pushEntry({ name: cmdName, filePath: resolved, content: null, description: '' })
          } else {
            scanCommandDirectory(resolved, seenFiles, pushEntry, cmdName)
          }
        } else {
          inlineFallbacks.push({ name: cmdName, description: cfg })
        }
      } else if (cfg && typeof cfg === 'object') {
        const rel = cfg.source || cfg.path || cfg.file
        const resolved = typeof rel === 'string' ? resolvePluginSpecPath(dir, rel) : null
        if (resolved && existsSync(resolved) && statSync(resolved).isFile()) {
          seenFiles.add(resolve(resolved))
          pushEntry({ name: cmdName, filePath: resolved, content: null, description: cfg.description || '' })
        } else if (typeof cfg.content === 'string') {
          pushEntry({
            name: cmdName,
            filePath: null,
            content: cfg.content,
            description: cfg.description || '',
          })
        } else {
          inlineFallbacks.push({ name: cmdName, description: cfg.description || '' })
        }
      }
    }
  }

  for (const cRoot of candidateCmdRoots) {
    scanCommandDirectory(cRoot, seenFiles, pushEntry)
  }

  return { entries, inlineFallbacks }
}

/** List skill & command directories/files (skills/*, commands/*, root SKILL.md, manifest declarations). */
export function listSkills(dir, manifest = readPluginManifest(dir), resolvedCommands, selectedPaths = null) {
  const out = []
  const seen = new Set()

  const addSkill = (name, skillMdPath, inlineContent = null, fallbackDesc = '') => {
    if (!name || seen.has(name)) return
    let description = ''
    if (skillMdPath) {
      try {
        description = extractMdDescription(readFileSync(skillMdPath, 'utf8'))
      } catch {}
    } else if (typeof inlineContent === 'string') {
      description = extractMdDescription(inlineContent)
    }
    out.push({ name, command: `/${name}`, description: description || fallbackDesc || '' })
    seen.add(name)
  }

  const NON_SKILL_DIRS = new Set([
    'node_modules', '.git', '.agents', '.claude-plugin', '.codex-plugin', '.well-known',
    'agents', 'commands', 'prompts', 'hooks', '.cursor', 'docs', 'assets', 'eval',
    'staging', 'walkthroughs', 'mcp', 'lsp', 'scripts', 'server', 'dist', 'build', '__pycache__',
  ])

  // 1. Check skills/ and manifest.skills paths (including '.' and './...')
  const rawSkills = selectedPaths ?? (typeof manifest?.skills === 'string' ? [manifest.skills] : (Array.isArray(manifest?.skills) ? manifest.skills : []))
  const declaredSkillPaths = rawSkills
    .filter((s) => typeof s === 'string' && isDotRelativePath(s))
    .map((p) => resolvePluginSpecPath(dir, p))
    .filter(Boolean)
  const candidateSkillRoots = []
  const seenSkillRoots = new Set()
  const skillRoots = [...declaredSkillPaths]
  if (!selectedPaths) {
    skillRoots.push(join(dir, 'skills'))
    if (!existsSync(join(dir, '.claude-plugin', 'plugin.json'))) skillRoots.push(join(dir, '..', 'skills'))
  }
  for (const rootCandidate of skillRoots) {
    const resolvedRoot = resolve(rootCandidate)
    if (seenSkillRoots.has(resolvedRoot)) continue
    seenSkillRoots.add(resolvedRoot)
    candidateSkillRoots.push(rootCandidate)
  }

  for (const sRoot of candidateSkillRoots) {
    if (!existsSync(sRoot)) continue
    try {
      if (statSync(sRoot).isFile()) {
        if (/^skill\.md$/i.test(basename(sRoot))) {
          const rootName = dirname(sRoot) === resolve(dir) && manifest?.name
          addSkill(rootName || basename(dirname(sRoot)), sRoot)
        }
        else if (/\.md$/i.test(sRoot)) addSkill(basename(sRoot).replace(/\.md$/i, ''), sRoot)
        continue
      }
      const rootMd = ['SKILL.md', 'skill.md'].map((f) => join(sRoot, f)).find(existsSync)
      if (rootMd && resolve(sRoot) !== resolve(dir)) {
        addSkill(basename(sRoot), rootMd)
      }
      for (const entry of readdirSync(sRoot, { withFileTypes: true })) {
        if (entry.isDirectory()) {
          if (NON_SKILL_DIRS.has(entry.name) || entry.name.startsWith('.')) continue
          const skillMd = join(sRoot, entry.name, 'SKILL.md')
          const altMd = join(sRoot, entry.name, 'skill.md')
          if (existsSync(skillMd)) {
            addSkill(entry.name, skillMd)
          } else if (existsSync(altMd)) {
            addSkill(entry.name, altMd)
          }
        } else if (entry.isFile() && entry.name.endsWith('.md') && !['README.md', 'CONTRIBUTING.md', 'LICENSE.md', 'CHANGELOG.md', 'SKILL.md', 'skill.md'].includes(entry.name)) {
          const name = entry.name.replace(/\.md$/, '')
          addSkill(name, join(sRoot, entry.name))
        }
      }
    } catch {}
  }

  // 2. Check commands/ and .claude/commands/ and manifest.commands
  const { entries: cmdEntries, inlineFallbacks: cmdFallbacks } = resolvedCommands ?? resolvePluginCommandEntries(dir, manifest)
  for (const cmd of cmdEntries) {
    addSkill(cmd.name, cmd.filePath, cmd.content, cmd.description)
  }

  // 4. Single-skill repository fallback: if no skills/ or commands/ exist, check root SKILL.md
  if (!selectedPaths && out.length === 0) {
    const rootSkillMd = ['SKILL.md', 'skill.md'].map((f) => join(dir, f)).find(existsSync)
    if (rootSkillMd) {
      let skillName = basename(dir)
      try {
        const raw = readFileSync(rootSkillMd, 'utf8')
        const nameMatch = raw.match(/^name:\s*(.+)$/m)
        if (nameMatch) skillName = nameMatch[1].trim().replace(/^["']|["']$/g, '')
      } catch {}
      addSkill(skillName, rootSkillMd)
    }
  }

  // 5. Fallback for non-path entries declared in manifest.skills / manifest.commands
  if (manifest && out.length === 0) {
    if (!selectedPaths && Array.isArray(manifest.skills)) {
      for (const item of manifest.skills) {
        const rawName = typeof item === 'string' ? item : item?.name
        if (rawName) {
          const name = basename(rawName).replace(/\.(md|mdc)$/i, '')
          if (name && !['.', 'skills', 'commands'].includes(name.toLowerCase()) && !seen.has(name)) {
            seen.add(name)
            out.push({
              name,
              command: `/${name}`,
              description: typeof item === 'object' ? item.description || '' : '',
            })
          }
        }
      }
    }
    for (const item of cmdFallbacks) {
      const rawName = typeof item === 'string' ? item : item?.name
      const name = rawName ? basename(rawName).replace(/\.md$/i, '') : ''
      if (name && !['.', 'skills', 'commands'].includes(name.toLowerCase()) && !seen.has(name)) {
        seen.add(name)
        out.push({ name, command: `/${name}`, description: typeof item === 'object' ? (item.description || '') : '' })
      }
    }
  }

  return out
}

/** List agent definition files (agents/<subpath>/*.yaml|yml|md|json, .well-known/agent-card.json, agent.json, manifest.agents). */
export function listAgents(dir, manifest = readPluginManifest(dir)) {
  const out = []
  const seenFiles = new Set()
  const seenNames = new Set()
  const pluginName = basename(dir)

  const addAgentFile = (filePath, labelName) => {
    const absPath = resolve(filePath)
    if (seenFiles.has(absPath)) return
    seenFiles.add(absPath)
    const fileLabel = labelName.replace(/\\/g, '/')
    try {
      const raw = readFileSync(filePath, 'utf8')
      if (raw) {
        const parsed = parseAgentDefinition(pluginName, fileLabel, raw)
        if (parsed && !parsed.error) {
          const dedupeKey = parsed.name || fileLabel
          if (seenNames.has(dedupeKey)) return
          seenNames.add(dedupeKey)
          out.push({
            file: fileLabel,
            name: parsed.name,
            displayName: parsed.displayName || parsed.name,
            description: parsed.description,
            tools: parsed.tools,
            model: parsed.model,
            instructions: parsed.instructions,
            raw,
          })
          return
        }
      }
    } catch { /* skip */ }

    const fallbackName = basename(fileLabel).replace(/\.[^.]+$/, '')
    if (seenNames.has(fallbackName)) return
    seenNames.add(fallbackName)
    out.push({
      file: fileLabel,
      name: fallbackName,
      displayName: formatDisplayName(fallbackName),
      description: 'Autonomous sub-agent workflow',
      tools: null,
      model: null,
      instructions: '',
      raw: null,
    })
  }

  const walkAgentDir = (rootDir, prefix = '', allowRecurse = true) => {
    if (!existsSync(rootDir)) return
    try {
      const st = statSync(rootDir)
      if (st.isFile()) {
        if (/\.(ya?ml|md|json)$/i.test(rootDir)) {
          addAgentFile(rootDir, (relative(dir, rootDir) || basename(rootDir)).replace(/\\/g, '/'))
        }
        return
      }
      for (const entry of readdirSync(rootDir, { withFileTypes: true })) {
        if (entry.name === 'node_modules' || entry.name === '.git') continue
        const full = join(rootDir, entry.name)
        const relLabel = prefix ? `${prefix}/${entry.name}` : entry.name
        if (entry.isFile() && /\.(ya?ml|md|json)$/i.test(entry.name)) {
          addAgentFile(full, relLabel)
        } else if (entry.isDirectory() && allowRecurse && entry.name !== 'plugins' && entry.name !== 'skills') {
          walkAgentDir(full, relLabel, true)
        }
      }
    } catch {}
  }

  const declaredAgents = typeof manifest?.agents === 'string'
    ? [manifest.agents]
    : (Array.isArray(manifest?.agents) ? manifest.agents : [])
  const fallbackAgentItems = []

  // Explicit manifest paths resolved first (supports nested files and custom subdirs like './custom-agents')
  for (const item of declaredAgents) {
    const spec = typeof item === 'string' ? item : (item?.source || item?.path || item?.file)
    if (typeof spec === 'string') {
      const resolved = resolvePluginSpecPath(dir, spec)
      if (resolved && existsSync(resolved)) {
        const relPrefix = relative(dir, resolved).replace(/\\/g, '/')
        const initPrefix = (!relPrefix || relPrefix === '.' || relPrefix === 'agents' || relPrefix === '.agents' || relPrefix === '.claude-plugin/agents')
          ? ''
          : relPrefix
        walkAgentDir(resolved, initPrefix, true)
        continue
      }
    }
    fallbackAgentItems.push(item)
  }

  walkAgentDir(join(dir, 'agents'), '', true)
  walkAgentDir(join(dir, '.agents'), '', false)
  walkAgentDir(join(dir, '..', 'agents'), '', true)
  walkAgentDir(join(dir, '..', '.agents'), '', false)
  walkAgentDir(join(dir, '.claude-plugin', 'agents'), '', true)
  walkAgentDir(join(dir, '..', '.claude-plugin', 'agents'), '', true)

  // Check Agent Card format (.well-known/agent-card.json or agent.json)
  for (const agentCardPath of [join(dir, '.well-known', 'agent-card.json'), join(dir, 'agent.json')]) {
    if (existsSync(agentCardPath) && !seenFiles.has(resolve(agentCardPath))) {
      seenFiles.add(resolve(agentCardPath))
      try {
        const raw = readFileSync(agentCardPath, 'utf8')
        const parsed = parseAgentDefinition(pluginName, basename(agentCardPath), raw)
        if (parsed && !parsed.error) {
          if (!seenNames.has(parsed.name)) {
            seenNames.add(parsed.name)
            out.push({
              file: basename(agentCardPath),
              name: parsed.name,
              displayName: parsed.displayName || parsed.name,
              description: parsed.description,
              tools: parsed.tools,
              model: parsed.model,
              instructions: parsed.instructions,
              raw,
            })
          }
        } else {
          const jsonDoc = JSON.parse(raw)
          const agentName = jsonDoc.name || basename(dir)
          if (!seenNames.has(agentName)) {
            seenNames.add(agentName)
            out.push({
              file: basename(agentCardPath),
              name: agentName,
              displayName: jsonDoc.displayName || formatDisplayName(agentName),
              description: jsonDoc.description || '',
              tools: jsonDoc.tools || null,
              model: jsonDoc.model || null,
              instructions: jsonDoc.instructions || '',
              raw,
            })
          }
        }
      } catch {}
    }
  }

  // Fallback for non-path items declared in manifest.agents
  for (const item of fallbackAgentItems) {
    const rawName = typeof item === 'string' ? item : item?.name
    if (rawName && !seenNames.has(rawName)) {
      seenNames.add(rawName)
      const name = typeof item === 'string' ? item : (item.name || rawName)
      const displayName = typeof item === 'object' && item.displayName ? item.displayName : (typeof item === 'object' && item.name ? item.name : formatDisplayName(name))
      out.push({
        file: typeof item === 'object' && item.file ? item.file : `${name}.md`,
        name,
        displayName,
        description: typeof item === 'object' ? item.description || '' : '',
        tools: typeof item === 'object' ? item.tools || null : null,
        model: typeof item === 'object' ? item.model || null : null,
        instructions: '',
        raw: null,
      })
    }
  }

  return out
}

/** Prompt-ish entries: prompts/*.md|txt|yaml or plugin.json "prompts". */
export function listPrompts(dir, manifest = readPluginManifest(dir)) {
  const prompts = []
  const pRoots = [join(dir, 'prompts'), join(dir, '..', 'prompts')]
  for (const pRoot of pRoots) {
    if (existsSync(pRoot)) {
      try {
        for (const entry of readdirSync(pRoot, { withFileTypes: true })) {
          if (entry.isFile() && /\.(md|txt|ya?ml|json)$/i.test(entry.name) && !['README.md', 'CONTRIBUTING.md', 'LICENSE.md'].includes(entry.name)) {
            prompts.push(entry.name.replace(/\.[^.]+$/, ''))
          }
        }
      } catch {}
    }
  }
  if (manifest && Array.isArray(manifest.prompts)) {
    prompts.push(...manifest.prompts.map((p) => (typeof p === 'string' ? p : p.name)).filter(Boolean))
  }
  return [...new Set(prompts)]
}

const CANONICAL_HOOK_EVENTS = {
  sessionstart: 'SessionStart',
  sessionend: 'SessionEnd',
  userpromptsubmit: 'UserPromptSubmit',
  pretooluse: 'PreToolUse',
  posttooluse: 'PostToolUse',
  posttoolusefailure: 'PostToolUseFailure',
  permissionrequest: 'PermissionRequest',
  stop: 'Stop',
  stopfailure: 'StopFailure',
  subagentstart: 'SubagentStart',
  subagentstop: 'SubagentStop',
  precompact: 'PreCompact',
  postcompact: 'PostCompact',
  cwdchanged: 'CwdChanged',
  notification: 'Notification',
}

export function canonicalizeHookEventName(evt) {
  if (typeof evt !== 'string') return ''
  const trimmed = evt.trim()
  if (!trimmed) return ''
  const key = trimmed.replace(/[\s_-]+/g, '').toLowerCase()
  return CANONICAL_HOOK_EVENTS[key] || trimmed
}

function isExistingFile(filePath) {
  try {
    return statSync(filePath).isFile()
  } catch {
    return false
  }
}

function formatHookEventName(evt) {
  const canonical = canonicalizeHookEventName(evt)
  const map = {
    'PreToolUse': 'Pre-tool use',
    'PostToolUse': 'Post-tool use',
    'PostToolUseFailure': 'Post-tool use failure',
    'PermissionRequest': 'Permission request',
    'UserPromptSubmit': 'User prompt submit',
    'PreCompact': 'Pre-compact',
    'PostCompact': 'Post-compact',
    'SessionEnd': 'Session end',
    'StopFailure': 'Stop failure',
    'SubagentStart': 'Subagent start',
    'SubagentStop': 'Subagent stop',
    'CwdChanged': 'Cwd changed',
  }
  return map[canonical] || canonical
}

function extractHookEventMap(raw, isJson) {
  let parsed
  try {
    parsed = isJson ? JSON.parse(raw) : parseYaml(raw)
  } catch {
    return null
  }
  return unwrapHookObject(parsed)
}

function unwrapHookObject(parsed) {
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null
  let hookObj = (parsed.hooks && typeof parsed.hooks === 'object' && !Array.isArray(parsed.hooks)) ? parsed.hooks : parsed
  if (hookObj && typeof hookObj === 'object' && !Array.isArray(hookObj) && typeof hookObj.hooks === 'object' && !Array.isArray(hookObj.hooks)) {
    hookObj = hookObj.hooks
  }
  return hookObj
}

/**
 * Parse hook event names from a Claude/Codex hook config file's content.
 * Accepts `{ hooks: {...} }`, a doubly-nested `{ hooks: { hooks: {...} } }`,
 * or a bare event map. Never treats implementation scripts as hooks.
 */
export function parseHookConfig(raw, isJson) {
  const out = []
  const hookObj = extractHookEventMap(raw, isJson)
  if (!hookObj) return out
  for (const [eventName, val] of Object.entries(hookObj)) {
    const formattedEvent = formatHookEventName(eventName)
    if (Array.isArray(val)) {
      for (const item of val) {
        const matcher = item && typeof item === 'object' && item.matcher ? `: ${item.matcher}` : ''
        out.push(`${formattedEvent}${matcher}`)
      }
    } else if (val && typeof val === 'object') {
      const matcher = val.matcher ? `: ${val.matcher}` : ''
      out.push(`${formattedEvent}${matcher}`)
    } else {
      out.push(formattedEvent)
    }
  }
  return out
}

function collectHookSources(dir, manifest = readPluginManifest(dir)) {
  const sources = []
  const seenFiles = new Set()

  const addFile = (filePath) => {
    if (!filePath || !existsSync(filePath)) return false
    try {
      if (!statSync(filePath).isFile()) return false
      const key = resolve(filePath)
      if (seenFiles.has(key)) return true
      seenFiles.add(key)
      sources.push({ type: 'file', path: filePath, isJson: /\.json$/i.test(filePath) })
      return true
    } catch {
      return false
    }
  }

  const addInlineItem = (item) => {
    if (typeof item === 'string') {
      const resolved = resolvePluginSpecPath(dir, item)
      if (resolved && addFile(resolved)) return
      if (!/\.(json|ya?ml)$/i.test(item) && !isDotRelativePath(item)) {
        sources.push({ type: 'label', label: item })
      }
      return
    }
    if (item && typeof item === 'object' && !Array.isArray(item)) {
      if (typeof item.name === 'string' && !item.hooks && Object.keys(item).length <= 2) {
        sources.push({ type: 'label', label: item.name })
        return
      }
      const eventMap = unwrapHookObject(item)
      if (eventMap && Object.keys(eventMap).length > 0) {
        sources.push({ type: 'inline', eventMap })
      }
    }
  }

  if (manifest?.hooks !== undefined) {
    if (Array.isArray(manifest.hooks)) {
      for (const item of manifest.hooks) addInlineItem(item)
    } else {
      addInlineItem(manifest.hooks)
    }
  }

  const hooksRoot = join(dir, 'hooks')
  if (existsSync(hooksRoot)) {
    for (const fixedName of ['hooks.json', 'hooks.yaml', 'hooks.yml']) {
      if (addFile(join(hooksRoot, fixedName))) break
    }
    if (seenFiles.size === 0) {
      try {
        const dialect = readdirSync(hooksRoot)
          .filter((n) => /-hooks\.(json|ya?ml)$/i.test(n) && statSync(join(hooksRoot, n)).isFile())
          .sort((a, b) => {
            const score = (n) => (/claude/i.test(n) ? 0 : (/codex/i.test(n) ? 1 : 2))
            return score(a) - score(b)
          })
        if (dialect.length > 0) addFile(join(hooksRoot, dialect[0]))
      } catch {}
    }
  }

  return sources
}

/**
 * Resolve the plugin's Claude/Codex hook config file path: the manifest `hooks`
 * path first, then `hooks/hooks.json|yaml|yml`, then `*-hooks.{json,yaml}` files.
 * Returns null when the plugin declares no hook config (e.g. only scripts).
 */
export function resolveHookConfigPath(dir, manifest = readPluginManifest(dir)) {
  const firstFile = collectHookSources(dir, manifest).find((s) => s.type === 'file')
  return firstFile ? firstFile.path : null
}

/** Hook entries: follow the plugin manifest's `hooks` config, then hooks/ config files. */
export function listHooks(dir, manifest = readPluginManifest(dir)) {
  const hooks = []
  const seen = new Set()
  const add = (h) => { if (h && !seen.has(h)) { seen.add(h); hooks.push(h) } }

  for (const src of collectHookSources(dir, manifest)) {
    if (src.type === 'file') {
      try {
        const raw = readFileSync(src.path, 'utf8')
        for (const h of parseHookConfig(raw, src.isJson)) add(h)
      } catch {}
    } else if (src.type === 'inline') {
      for (const h of parseHookConfig(JSON.stringify({ hooks: src.eventMap }), true)) add(h)
    } else if (src.type === 'label') {
      add(src.label)
    }
  }

  return hooks
}

function formatHookCmdArg(arg) {
  return /[\s"'\\$`]/.test(arg) ? JSON.stringify(arg) : arg
}

const CODEX_ENV_VAR_RE = /(?<![A-Z0-9_])(?:PLUGIN_ROOT|PLUGIN_DATA)\b/

function valueReferencesCodexEnvVars(val) {
  if (typeof val === 'string') return CODEX_ENV_VAR_RE.test(val)
  if (Array.isArray(val)) return val.some(valueReferencesCodexEnvVars)
  if (val && typeof val === 'object') return Object.values(val).some(valueReferencesCodexEnvVars)
  return false
}

/**
 * Compile all Claude/Codex hook sources (JSON, YAML, inline objects, mixed arrays,
 * `args` arrays, and builtin variables) into a single normalized JSON structure
 * consumed by the native Cordis hook runtime (`src/hooks.js`).
 * Returns null if no hook rules exist.
 */
export function compileResolvedHooks(pluginRoot, manifest = readPluginManifest(pluginRoot), explicitDataDir) {
  const compiled = {}
  const eventMaps = []
  const sources = collectHookSources(pluginRoot, manifest)
  let rawUsesCodexVars = false

  for (const src of sources) {
    if (src.type === 'file') {
      try {
        const rawText = readFileSync(src.path, 'utf8')
        const map = extractHookEventMap(rawText, src.isJson)
        if (map) {
          eventMaps.push(map)
          // Inspect raw hook definition before expandPluginVars removes variable tokens.
          if (CODEX_ENV_VAR_RE.test(rawText)) rawUsesCodexVars = true
        }
      } catch {}
    } else if (src.type === 'inline') {
      eventMaps.push(src.eventMap)
      // Inspect raw inline definition before expandPluginVars removes variable tokens.
      if (valueReferencesCodexEnvVars(src.eventMap)) rawUsesCodexVars = true
    }
  }

  for (const eventMap of eventMaps) {
    for (const [rawEventName, val] of Object.entries(eventMap)) {
      const eventName = canonicalizeHookEventName(rawEventName)
      if (!eventName) continue
      const rules = Array.isArray(val) ? val : (val && typeof val === 'object' ? [val] : [])
      for (const rule of rules) {
        if (!rule || typeof rule !== 'object') continue
        const rawInner = Array.isArray(rule.hooks) ? rule.hooks : (rule.command || rule.type ? [rule] : [])
        const compiledInner = []
        for (const h of rawInner) {
          if (!h || typeof h !== 'object') continue
          if (h.type === undefined || h.type === 'command') {
            const hasArgs = Array.isArray(h.args) && h.args.length > 0
            let cmd = typeof h.command === 'string' ? expandPluginVars(h.command, pluginRoot, explicitDataDir).trim() : ''
            if (pluginRoot && /^\.\.?[\\/]/.test(cmd)) {
              if (hasArgs && !h.shell && isExistingFile(resolve(pluginRoot, cmd))) {
                cmd = resolvePluginCommand(cmd, pluginRoot, explicitDataDir) || ''
              } else {
                const m = cmd.match(/^(\S+)([\s\S]*)$/)
                if (m) {
                  const resolvedBin = resolvePluginCommand(m[1], pluginRoot, explicitDataDir)
                  cmd = resolvedBin ? `${resolvedBin}${m[2]}` : ''
                }
              }
            }
            if (!cmd) continue
            let preservedArgs
            if (hasArgs) {
              const expandedArgs = h.args.map((a) => expandPluginVars(String(a), pluginRoot, explicitDataDir))
              const relInPlugin = Boolean(pluginRoot && !isAbsolute(cmd) && /[\\/]/.test(cmd) && isExistingFile(resolve(pluginRoot, cmd)))
              const isExecForm = !h.shell && (!/\s/.test(cmd) || (isAbsolute(cmd) && isExistingFile(cmd)) || relInPlugin)
              if (isExecForm) {
                if (relInPlugin) {
                  cmd = resolvePluginCommand(/^\.\.?[\\/]/.test(cmd) ? cmd : `./${cmd}`, pluginRoot, explicitDataDir) || ''
                  if (!cmd) continue
                }
                preservedArgs = expandedArgs
              } else {
                cmd = [cmd, ...expandedArgs.map(formatHookCmdArg)].filter(Boolean).join(' ')
              }
            }
            const { args: _droppedArgs, ...rest } = h
            const normalizedEntry = {
              ...expandPluginVars(rest, pluginRoot, explicitDataDir),
              type: 'command',
              command: cmd,
              ...(preservedArgs !== undefined ? { args: preservedArgs } : {}),
            }
            compiledInner.push(normalizedEntry)
          } else {
            compiledInner.push(expandPluginVars(h, pluginRoot, explicitDataDir))
          }
        }
        if (compiledInner.length > 0) {
          if (!compiled[eventName]) compiled[eventName] = []
          compiled[eventName].push({
            ...(rule.matcher !== undefined ? { matcher: rule.matcher } : {}),
            ...(rule.if !== undefined ? { if: rule.if } : {}),
            hooks: compiledInner,
          })
        }
      }
    }
  }

  if (Object.keys(compiled).length === 0) return null

  const hasClaudeManifest = Boolean(pluginRoot && existsSync(join(pluginRoot, '.claude-plugin', 'plugin.json')))
  const hasCodexManifest = Boolean(pluginRoot && existsSync(join(pluginRoot, '.codex-plugin', 'plugin.json')))
  const hasCodexHookFile = sources.some((src) => src.type === 'file' && /codex/i.test(basename(src.path)))
  const dialect = (!hasClaudeManifest && (hasCodexManifest || hasCodexHookFile)) ? 'codex' : 'claude-code'
  const usesCodexEnvVars = dialect === 'codex' || rawUsesCodexVars
  const resolvedDataDir = pluginDataDirForRoot(pluginRoot, explicitDataDir)

  return {
    hooks: compiled,
    pluginRoot: pluginRoot ? resolve(pluginRoot) : '',
    pluginData: resolvedDataDir ? resolve(resolvedDataDir) : '',
    dialect,
    usesCodexEnvVars,
  }
}

/**
 * Collapse every remote transport spelling a manifest may use into the two
 * values the editor and the host understand. Marketplaces write
 * `streamable-http`, `.mcp.json` files write `http`, some older servers write
 * `sse`; a `type` the editor does not recognise would fall back to stdio and
 * show an empty local-command form for a remote URL.
 *
 * This is the single source of truth for that mapping — the host's connector
 * checks and the browser editor call it instead of keeping their own copy of
 * the whitelist, so a new spelling only has to be taught once.
 */
export function connectorTransport(type, url, command) {
  if (type === 'stdio') return 'stdio'
  if (type === 'http' || type === 'sse' || type === 'streamable-http' || type === 'streamableHttp') return 'http'
  return command && !url ? 'stdio' : 'http'
}

/** True when a transport name is one of the remote spellings. */
export function isRemoteTransportName(type) {
  return type === 'http' || type === 'sse' || type === 'streamable-http' || type === 'streamableHttp'
}

function extractConnectorDict(mcp) {
  if (!mcp || typeof mcp !== 'object' || Array.isArray(mcp)) return null
  if (mcp.mcpServers && typeof mcp.mcpServers === 'object') return mcp.mcpServers
  if (mcp.servers && typeof mcp.servers === 'object') return mcp.servers
  if (mcp.name && (mcp.url || mcp.command || mcp.type)) return { [mcp.name]: mcp }
  // Validate every entry, including malformed overrides of earlier names.
  return Object.fromEntries(Object.entries(mcp).filter(([name]) => name !== '$schema'))
}

function loadMcpEntry(entry, dir, add, files, registry, invalid) {
  if (entry === undefined) return
  if (typeof entry === 'string') {
    const resolved = resolvePluginSpecPath(dir, entry)
    if (!resolved) return invalid()
    const key = resolve(resolved)
    try {
      // A later reference to the same file still participates in precedence.
      if (!files.has(key)) files.set(key, JSON.parse(readFileSync(resolved, 'utf8')))
      entry = files.get(key)
    } catch { return invalid() }
    // An MCP Registry document describes one server. repository.url is
    // project metadata, not a dictionary entry named "repository".
    if (basename(resolved).toLowerCase() === 'server.json' && entry &&
        typeof entry.name === 'string' && (Array.isArray(entry.remotes) ||
          Array.isArray(entry.packages) || /\/server\.schema\.json$/i.test(entry.$schema || ''))) {
      if (Array.isArray(entry.remotes)) {
        for (const remote of entry.remotes) {
          if (!isRemoteTransportName(remote?.type) || typeof remote.url !== 'string') continue
          let url
          try { url = new URL(remote.url) } catch { continue }
          if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) continue
          const name = entry.name.split('/').pop().replace(/[^A-Za-z0-9_.-]+/g, '-')
          if (!name || name === '.' || name === '..') continue
          registry.push({name, type:remote.type, url:url.href})
        }
      }
      if (!registry.length) {
        registry.notice = entry.packages?.length
          ? '此 MCP 服务只提供安装包，Hub 无法直接连接。'
          : '未找到可用的 MCP 远程地址，请检查 server.json。'
      }
      entry = resolveMcpDict(entry)
      if (!entry) return
    }
  } else if (Array.isArray(entry)) {
    for (const item of entry) loadMcpEntry(item, dir, add, files, registry, invalid)
    return
  }
  const dict = extractConnectorDict(entry)
  if (!dict || Array.isArray(dict)) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry) || Object.keys(entry).some(k => k !== '$schema')) invalid()
    return
  }
  for (const [name, cfg] of Object.entries(dict)) {
    if (!name.trim() || !cfg || typeof cfg !== 'object' || Array.isArray(cfg) ||
        ![cfg.url, cfg.command].some(v => typeof v === 'string' && v.trim())) {
      invalid(name)
      continue
    }
    add(name, cfg)
  }
}

/** Connector-ish entries: .mcp.json, mcp.json, server.json, or plugin.json "mcpServers" / "connectors". */
export function listConnectors(dir, manifest = readPluginManifest(dir), authentication, keepConfigured, savedRegistry) {
  const connectors = []
  const files = new Map()
  const registry = []
  const selected = new Map()
  const legacy = new Map()
  const invalid = () => { connectors.warning = 'MCP 配置无效或文件缺失，请检查插件的连接器声明。' }
  if (manifest?.[INVALID_PLUGIN_MANIFEST]) {
    invalid()
    return connectors
  }
  function read(entry, target, onError = invalid) {
    loadMcpEntry(entry, dir, (name, cfg) => target.set(name, cfg), files, registry, name => {
      if (name) target.delete(name)
      onError()
    })
  }
  function file(path, target, onError) {
    if (existsSync(join(dir, path))) read('./' + path, target, onError)
  }

  // Claude loads the root file first. A Codex manifest with an explicit
  // server map or path replaces its default file instead.
  const codexOnly = usesCodexManifest(dir)
  const root = new Map()
  if (!codexOnly || manifest?.mcpServers === undefined) {
    file('.mcp.json', root)
    for (const [name, cfg] of root) selected.set(name, cfg)
  } else if (keepConfigured) file('.mcp.json', root, () => {})

  if (manifest) {
    if (root.size && manifest[CODEX_MCP_OVERLAY] !== undefined && manifest[CODEX_MCP_OVERLAY] === manifest.mcpServers) {
      if (keepConfigured) read(manifest.mcpServers, legacy, () => {})
    } else {
      read(manifest.mcpServers, selected)
    }
    read(manifest.servers, selected)
    if (manifest.mcp && typeof manifest.mcp === 'object') read(manifest.mcp, selected)
    if (Array.isArray(manifest.connectors)) {
      for (const c of manifest.connectors) {
        const name = typeof c === 'string' ? c : c?.name
        if (!name) continue
        // A name alone lists a connector without redefining its transport.
        const placeholder = typeof c === 'string' || Object.keys(c).length === 1
        if (!placeholder || !selected.has(name)) selected.set(name, placeholder ? {} : c)
      }
    }
  }
  const portable = new Map()
  if (!selected.size && manifest?.[INVALID_CODEX_OVERLAY]) invalid()
  const usePortable = !selected.size && !connectors.warning
  if (usePortable || keepConfigured) file('mcp.json', portable, usePortable ? invalid : () => {})
  if (usePortable) for (const [name, cfg] of portable) selected.set(name, cfg)

  // Ordinary server dictionaries are explicit definitions. Registry remotes
  // are only discovery metadata and never supplement an explicit configuration.
  const other = new Map()
  file('server.json', other)
  file('mcp-servers.json', other)
  for (const [name, cfg] of other) if (!selected.has(name)) selected.set(name, cfg)
  const useRegistry = !selected.size && !connectors.warning
  // Reconstruct pre-upgrade names before filtering (including numbered
  // remotes). Never let an unused earlier candidate renumber a saved one.
  for (const source of [root, portable, other, selected]) {
    for (const [name, cfg] of source) if (!legacy.has(name)) legacy.set(name, cfg)
  }
  const add = (name, cfg, registryOnly = false) => {
    authentication?.set(name, connectorAuthentication(cfg))
    connectors.push({
      name,
      ...(registryOnly ? {registryOnly: true} : {}),
      type: connectorTransport(cfg.type, cfg.url, cfg.command),
      ...(cfg.type === 'sse' || cfg.transport === 'sse' ? { declaredTransport: 'sse' } : {}),
      ...(['none', 'custom', 'auto_register'].includes(cfg.oauth) ? { oauth: cfg.oauth } : {}),
      url: cfg.url || null,
      command: cfg.command || null,
      args: Array.isArray(cfg.args) ? cfg.args : [],
      ...(cfg.cwd !== undefined ? { cwd: cfg.cwd } : {}),
      env: cfg.env || {},
      headers: cfg.headers || {},
    })
  }

  for (const [name, cfg] of selected) add(name, cfg)
  if (keepConfigured) {
    for (const [name, cfg] of legacy) {
      if (!selected.has(name) && keepConfigured(name)) add(name, cfg, true)
    }
  }
  if (registry.length && (useRegistry || keepConfigured)) {
    const seen = new Set(legacy.keys())
    // A later manifest may now use the same URL as a previously independent
    // numbered registration. Its identity and authorization are still distinct.
    const retained = new Set()
    if (savedRegistry) {
      for (const base of new Set(registry.map(remote => remote.name))) {
        for (const cfg of savedRegistry(base)) {
          if (seen.has(cfg.name) || retained.has(cfg.name)) continue
          add(cfg.name, cfg, true)
          retained.add(cfg.name)
        }
      }
    }
    const urls = new Set([...legacy.values()].flatMap(c => {
      try { return c.url ? [new URL(c.url).href] : [] } catch { return [] }
    }))
    for (const remote of registry.sort((a,b) => a.url.localeCompare(b.url))) {
      if (urls.has(remote.url)) continue
      urls.add(remote.url)
      let name = remote.name
      for (let n = 2; seen.has(name); n++) name = remote.name + '-' + n
      seen.add(name)
      if (!retained.has(name) && (useRegistry || keepConfigured(name))) add(name, remote, true)
    }
  }
  if (!connectors.length && !connectors.warning && registry.notice) connectors.notice = registry.notice
  return connectors
}

function collectLspDicts(spec, dir, seenFiles, outDicts) {
  if (!spec) return
  if (typeof spec === 'string') {
    if (!dir) return
    const resolved = resolvePluginSpecPath(dir, spec)
    if (!resolved || !existsSync(resolved)) return
    const key = resolve(resolved)
    if (seenFiles.has(key)) return
    seenFiles.add(key)
    try {
      const parsed = JSON.parse(readFileSync(resolved, 'utf8'))
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        outDicts.push(parsed.lspServers && typeof parsed.lspServers === 'object' ? parsed.lspServers : parsed)
      }
    } catch {}
    return
  }
  if (Array.isArray(spec)) {
    for (const item of spec) collectLspDicts(item, dir, seenFiles, outDicts)
    return
  }
  if (typeof spec === 'object') {
    outDicts.push(spec.lspServers && typeof spec.lspServers === 'object' ? spec.lspServers : spec)
  }
}

/**
 * List LSP server definitions from `.lsp.json` / `lsp.json` and manifest
 * `lspServers` (object, file path, or array of paths/objects). Maps Claude's
 * `settings` field to `configuration` for DSH compatibility.
 */
export function listLspServers(input, manifestOverride) {
  const dicts = []
  const seenFiles = new Set()

  if (typeof input === 'string') {
    for (const fname of ['.lsp.json', 'lsp.json']) {
      const p = join(input, fname)
      if (existsSync(p)) collectLspDicts(`./${fname}`, input, seenFiles, dicts)
    }
    const manifest = manifestOverride ?? readPluginManifest(input)
    collectLspDicts(manifest?.lspServers, input, seenFiles, dicts)
  } else if (input && typeof input === 'object' && !Array.isArray(input)) {
    collectLspDicts(input.lspServers, null, seenFiles, dicts)
  }

  const out = []
  const seen = new Set()
  for (const raw of dicts) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue
    for (const [name, cfg] of Object.entries(raw)) {
      if (!cfg || typeof cfg !== 'object' || Array.isArray(cfg)) continue
      if (seen.has(name)) continue
      seen.add(name)
      out.push({
        name,
        command: cfg.command || null,
        args: Array.isArray(cfg.args) ? cfg.args : [],
        env: (cfg.env && typeof cfg.env === 'object') ? cfg.env : {},
        extensionToLanguage: (cfg.extensionToLanguage && typeof cfg.extensionToLanguage === 'object') ? cfg.extensionToLanguage : {},
        initializationOptions: cfg.initializationOptions ?? null,
        configuration: cfg.configuration ?? cfg.settings ?? null,
        startupTimeout: cfg.startupTimeout ?? null,
      })
    }
  }
  return out
}

/**
 * Build one operation-scoped descriptor from a checkout or an installed copy.
 * Never persist or send the descriptor itself: its loaders retain raw definitions.
 */
export function describePlugin(dir, {
  rowFallback,
  sourceId = rowFallback?.sourceId || '',
  pluginName = rowFallback?.name,
  source = rowFallback?.source ?? './',
  dataDir,
  manifest = readPluginManifest(dir),
  readConnectors = listConnectors,
} = {}) {
  const variant = rowFallback?.[SKILL_VARIANT]
  const effective = mergeManifestWithRow(manifest, rowFallback) || (manifest?.[INVALID_PLUGIN_MANIFEST] ? manifest : variant ? {} : null)
  if (variant) {
    effective.name = pluginName
    effective.description = rowFallback.description
    effective.displayName = rowFallback.displayName
    if (variant.paths) effective.skills = variant.paths
  }
  const name = pluginName || effective?.name || basename(dir)
  return createPluginDescriptor({
    name, sourceId, source, installDir: dir, dataDir: pluginDataDirForRoot(dir, dataDir),
    manifest: effective, rowFallback,
  }, {
    icons: () => buildPluginIcons(effective, { sourceId, name, dir: exactArtworkDirectory(dir, source), source }),
    commands: () => resolvePluginCommandEntries(dir, effective),
    skills: (commands) => listSkills(dir, effective, commands, variant?.paths),
    agents: () => listAgents(dir, effective),
    prompts: () => listPrompts(dir, effective),
    connectors: (auth) => readConnectors(dir, effective, auth),
    hooks: () => listHooks(dir, effective),
    lspServers: () => listLspServers(dir, effective ?? {}),
  })
}

/** Full detail view for one plugin (installed copy or cache). */
export function pluginDetail(sourceId, pluginName, source, rowFallback, { preferInstalled = true } = {}) {
  const dir = pluginContentDir(sourceId, pluginName, source, preferInstalled)
  if (!dir) return null
  // Installed variants carry their own manifest and projection. A catalog
  // refresh alone must not change what an already installed copy advertises.
  const variant = rowFallback?.[SKILL_VARIANT]
  const entryTitle = marketplaceEntryTitle(rowFallback)
  const catalogIcons = rowFallback?.icons
  if (variant && dir === installedDir(pluginName)) rowFallback = undefined
  const plugin = describePlugin(dir, { sourceId, pluginName, source, rowFallback })
  const { name, displayName, description, author, version, icons, skills, prompts, hooks, lspServers } = plugin
  return {
    name, displayName: entryTitle || displayName, description, author, version,
    icons: icons.light.length || icons.dark.length ? icons : catalogIcons || icons, skills,
    agents: plugin.agents.map((a) => ({
      file: a.file,
      name: a.name,
      displayName: a.displayName || a.name,
      description: a.description,
      tools: a.tools || null,
      model: a.model || null,
    })),
    prompts,
    connectors: plugin.connectors.map((c) => ({
      ...c,
      ...resolveConnectorDisplay(c, dir, plugin.dataDir),
    })),
    ...(plugin.connectors.warning ? { connectorWarning: plugin.connectors.warning } : {}),
    hooks,
    lspServers: !lspServers.length && rowFallback ? listLspServers(rowFallback) : lspServers,
  }
}

/** Recursively copy a directory (plain JS; avoids shell dependency). */
export function copyDir(from, to, visited = null) {
  const seen = visited || new Set()
  if (!visited) {
    try { seen.add(realpathSync(from)) } catch {}
  }
  mkdirSync(to, { recursive: true })
  for (const entry of readdirSync(from, { withFileTypes: true })) {
    const src = join(from, entry.name)
    const dest = join(to, entry.name)
    if (entry.isDirectory()) {
      copyDir(src, dest, seen)
    } else if (entry.isSymbolicLink()) {
      let st
      try { st = statSync(src) } catch { continue }
      if (st.isDirectory()) {
        let realDir
        try { realDir = realpathSync(src) } catch { continue }
        if (seen.has(realDir)) continue
        seen.add(realDir)
        copyDir(src, dest, seen)
      } else if (st.isFile()) {
        copyFileSync(src, dest)
      }
    } else {
      copyFileSync(src, dest)
    }
  }
}

/** Recursively copy a directory asynchronously using a bounded concurrent worker pool. */
export async function copyDirAsync(from, to, { concurrency = 32, excludeNames = null } = {}) {
  const seen = new Set()
  try { seen.add(await realpath(from)) } catch {}
  const dirs = [to]
  const files = []
  async function scan(curFrom, curTo) {
    const entries = await readdir(curFrom, { withFileTypes: true })
    for (const entry of entries) {
      if (excludeNames?.has(entry.name)) continue
      const src = join(curFrom, entry.name)
      const dest = join(curTo, entry.name)
      if (entry.isDirectory()) {
        dirs.push(dest)
        await scan(src, dest)
      } else if (entry.isFile()) {
        files.push([src, dest])
      } else if (entry.isSymbolicLink()) {
        let st
        try { st = await stat(src) } catch { continue }
        if (st.isDirectory()) {
          let realDir
          try { realDir = await realpath(src) } catch { continue }
          if (seen.has(realDir)) continue
          seen.add(realDir)
          dirs.push(dest)
          await scan(src, dest)
        } else if (st.isFile()) {
          files.push([src, dest])
        }
      }
    }
  }
  await scan(from, to)
  for (const dir of dirs) {
    await mkdir(dir, { recursive: true })
  }
  if (files.length === 0) return
  let firstErr = null
  let idx = 0
  const workerCount = Math.max(1, Math.min(concurrency, files.length))
  async function worker() {
    while (!firstErr && idx < files.length) {
      const [src, dest] = files[idx++]
      try {
        await copyFile(src, dest)
      } catch (err) {
        if (!firstErr) firstErr = err
      }
    }
  }
  await Promise.all(Array.from({ length: workerCount }, worker))
  if (firstErr) throw firstErr
}
