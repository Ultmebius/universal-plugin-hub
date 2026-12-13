/**
 * Third-party formats only. Disk access, checkout selection and host operations
 * are injected by the parser; the descriptor is scoped to one operation.
 */
type Metadata = Record<string, unknown> & {
  name?: string
  author?: string | { name?: string }
  displayName?: string
  description?: string
  version?: string
  homepage?: string
  interface?: Metadata & { shortDescription?: string; longDescription?: string; developerName?: string; websiteURL?: string }
  extensions?: { 'com.openai'?: Metadata }
  'claude-plugin'?: Metadata
  plugins?: Metadata[]
  metadata?: Metadata
  owner?: { name?: string }
}

export function formatDisplayName(name?: string) {
  if (!name) return ''
  return name.replace(/[-_]+/g, ' ').replace(/^\w/, (c) => c.toUpperCase())
}

/** Preserve free-form versions, removing only the redundant numeric "v" prefix. */
export function normalizeVersion(value: unknown) {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  return trimmed ? trimmed.replace(/^v(?=\d)/i, '') : undefined
}

type Source = string | Record<string, unknown>

/** Codex local rows, Claude relative roots, and Git rows share the same source selection. */
export function resolveMarketplacePluginSource(
  rawSource: Source | undefined,
  pluginRootMeta: unknown,
  normalizeRemote: (source: Source) => Source,
) {
  if (rawSource && typeof rawSource === 'object') {
    if (rawSource.source !== 'local') return normalizeRemote(rawSource)
    const localPath = typeof rawSource.path === 'string' ? rawSource.path.trim() : ''
    return localPath.startsWith('./') ? localPath : null
  }
  if (typeof rawSource !== 'string') return './'
  const trimmed = rawSource.trim()
  if (!trimmed || trimmed === '.' || trimmed === './') return './'
  if (trimmed.startsWith('./')) return trimmed
  if (/^https?:\/\//i.test(trimmed) || /^git@/i.test(trimmed)) return normalizeRemote(trimmed)
  if (trimmed.startsWith('/') || trimmed.includes('..') || /^[a-z]:/i.test(trimmed)) return null
  const rawBase = typeof pluginRootMeta === 'string' ? pluginRootMeta.trim() : ''
  if (rawBase && (rawBase.includes('..') || rawBase.startsWith('/') || /^[a-z]:/i.test(rawBase))) return null
  const baseRoot = rawBase.replace(/^\.\//, '').replace(/^\/+|\/+$/g, '')
  return './' + (baseRoot ? baseRoot + '/' + trimmed.replace(/^\/+/, '') : trimmed)
}

export const MARKETPLACE_COMPONENT_KEYS = ['mcpServers', 'lspServers', 'hooks', 'skills', 'commands', 'agents', 'prompts'] as const

/** The same precedence is used for preview and for materializing an installed copy. */
export function marketplaceComponentOverrides(manifest: Metadata | null, row: Metadata) {
  return MARKETPLACE_COMPONENT_KEYS.filter(key =>
    row[key] !== undefined && (row.strict === false || !manifest || manifest[key] === undefined))
}

export function mergeManifestWithRow(manifest: Metadata | null, row?: Metadata) {
  if (!row || typeof row !== 'object') return manifest
  const base: Metadata = manifest && typeof manifest === 'object' ? { ...manifest } : {}
  for (const key of marketplaceComponentOverrides(manifest, row)) base[key] = row[key]
  return Object.keys(base).length > 0 ? base : null
}

// Preserve the normal fallback for display without treating it as an author's title.
export const GENERATED_DISPLAY_NAME = Symbol('generated display name')
function titleMetadata(name?: string, displayName?: string) {
  return displayName ? { displayName } : { displayName: formatDisplayName(name), [GENERATED_DISPLAY_NAME]: true }
}

function packageMetadata(raw: Metadata) {
  const claude = raw['claude-plugin']
  if (claude) return { ...claude, version: normalizeVersion(claude.version) || normalizeVersion(raw.version) }
  return {
    name: raw.name,
    ...titleMetadata(raw.name, raw.displayName),
    description: raw.description,
    version: normalizeVersion(raw.version),
    author: raw.author,
    mcpServers: raw.mcpServers,
    lspServers: raw.lspServers,
  }
}

function marketplaceMetadata(raw: Metadata, matched: Metadata) {
  return {
    name: matched.name || raw.name,
    ...titleMetadata(matched.name || raw.name, matched.displayName),
    description: matched.description || raw.metadata?.description || '',
    version: normalizeVersion(matched.version)
      || normalizeVersion(matched.interface?.version)
      || normalizeVersion(matched.extensions?.['com.openai']?.version)
      || normalizeVersion(raw.metadata?.version)
      || normalizeVersion(raw.version),
    author: matched.author || raw.owner?.name || undefined,
    strict: matched.strict,
    ...Object.fromEntries(MARKETPLACE_COMPONENT_KEYS.map(key => [key, matched[key]])),
  }
}

type ManifestContext = {
  isPackage: boolean
  matches: (name?: string) => boolean
  readCodexOverlay: () => Metadata | undefined
  readPackageVersion: () => string | undefined
}

/** Claude/portable metadata wins. An embedded OpenAI extension precedes a Codex sidecar. */
export function adaptManifest(raw: Metadata, context: ManifestContext): Metadata {
  if (context.isPackage) return packageMetadata(raw)
  if (Array.isArray(raw.plugins) && raw.plugins.length > 0) {
    return marketplaceMetadata(raw, raw.plugins.find(row => context.matches(row.name)) || raw.plugins[0])
  }
  const openai = raw.extensions?.['com.openai']
  const overlay = openai && typeof openai === 'object' && !Array.isArray(openai) ? openai : context.readCodexOverlay()
  const iface = overlay?.interface || raw.interface || {}
  return {
    ...overlay,
    ...raw,
    name: raw.name || overlay?.name,
    version: normalizeVersion(raw.version)
      || normalizeVersion(overlay?.version)
      || normalizeVersion(iface.version)
      || context.readPackageVersion(),
    displayName: raw.displayName || iface.displayName,
    description: raw.description || iface.shortDescription || iface.longDescription || '',
    author: raw.author || iface.developerName,
    homepage: raw.homepage || iface.websiteURL,
  }
}

/** Keep only declarative auth hints. Never copy token values or client secrets into the ownership index. */
export function connectorAuthentication(cfg: Record<string, unknown>) {
  const oauth = cfg.oauth
  return {
    ...(oauth === 'custom' || oauth === 'auto_register' || oauth === 'none' ? { oauth } : {}),
    ...(typeof cfg.oauthScope === 'string' ? { oauthScope: cfg.oauthScope } : {}),
    ...(typeof cfg.oauthCallbackPort === 'string' || typeof cfg.oauthCallbackPort === 'number'
      ? { oauthCallbackPort: cfg.oauthCallbackPort } : {}),
    headers: Object.keys(cfg.headers || {}),
    env: Object.keys(cfg.env || {}),
  }
}

type Identity = {
  name: string
  sourceId: string
  source: Source
  installDir: string
  dataDir: string
  manifest: Metadata | null
  rowFallback?: Metadata
}

type Named = { name: string }
type Commands = { entries: Named[]; inlineFallbacks: unknown[] }
type Authentication = Map<string, ReturnType<typeof connectorAuthentication>>
type Readers = {
  icons: () => unknown
  commands: () => Commands
  skills: (commands: Commands) => Named[]
  agents: () => Named[]
  prompts: () => string[]
  connectors: (auth: Authentication) => Named[]
  hooks: () => string[]
  lspServers: () => Named[]
}

function once<T>(load: () => T) {
  let result: T
  let loaded = false
  return () => {
    if (!loaded) {
      result = load()
      loaded = true
    }
    return result
  }
}

const nameOf = (value: Named) => value.name

/**
 * A capability is scanned only on first access. In particular, an uninstall can
 * inspect connectors without opening unrelated files, while installation reads
 * skills only once the command mirrors and subagent skills have been written.
 * Ownership is descriptive, not permission to delete a shared host resource.
 */
export function createPluginDescriptor(identity: Identity, read: Readers) {
  const { name, sourceId, source, installDir, dataDir, manifest, rowFallback } = identity
  const id = sourceId ? sourceId + '/' + name : name
  const author = manifest?.author
  const icons = once(read.icons)
  const commands = once(read.commands)
  const skills = once(() => read.skills(commands()))
  const agents = once(read.agents)
  const prompts = once(read.prompts)
  const authentication: Authentication = new Map()
  const connectors = once(() => read.connectors(authentication))
  const hooks = once(read.hooks)
  const lspServers = once(read.lspServers)
  return {
    id, name, sourceId, source, installDir, dataDir, manifest,
    displayName: manifest?.displayName || rowFallback?.displayName || formatDisplayName(name),
    description: manifest?.description || rowFallback?.description || '',
    author: (typeof author === 'object' ? author?.name : undefined) || (typeof author === 'string' ? author : rowFallback?.author),
    version: manifest?.version || rowFallback?.version,
    get icons() { return icons() },
    get commands() { return commands().entries },
    get skills() { return skills() },
    get agents() { return agents() },
    get prompts() { return prompts() },
    get connectors() { return connectors() },
    get authentication() { connectors(); return authentication },
    get hooks() { return hooks() },
    get lspServers() { return lspServers() },
    ownership: {
      id, sourceId, pluginName: name, installDir, dataDir,
      get skills() { return skills().map(nameOf) },
      get commands() { return commands().entries.map(nameOf) },
      get agents() { return agents().map(nameOf) },
      get prompts() { return prompts().slice() },
      get connectors() { return connectors().map(nameOf) },
      get hooks() { return hooks().slice() },
      get lspServers() { return lspServers().map(nameOf) },
    },
  }
}
