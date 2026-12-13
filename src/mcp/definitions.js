// Resolve Hub-owned manifests and saved templates into a concrete host entry.
// Configuration lookup and registration must derive the same ID and fingerprint.
import { existsSync, mkdirSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { basename, resolve } from 'node:path'
import { createHash } from 'node:crypto'
import { installedDir, pluginDataDir, readState, slugify, statePath, stateRevision } from '../store.js'
import {
  listConnectors, connectorTransport, isRemoteTransportName, PLUGIN_RUNTIME_ENV_KEYS,
  hasUnresolvedVarPlaceholder, expandPluginVars, resolvePluginCommand, resolvePluginCwd,
} from '../parser.js'
import { bridgeRuntimeEnv, encodeOAuthConfig, isOAuthMode, oauthCredentialKey, oauthRuntimeConfig, remoteConfigFromEntry } from '../oauth-config.js'
import { oauthStoreDir, readOAuthRecord } from '../oauth-store.js'
import { readCordisPatch, writeCordisPatch } from '../host/patch.js'
import { readMcpToolsState, writeMcpToolsState } from './tools-state.js'

const OAUTH_BRIDGE_PATH = fileURLToPath(new URL('../oauth-bridge.js', import.meta.url))

// Old plugin IDs use a lossy slug. Reserve a separate namespace for a new
// owner on collision, and keep it on that owner's record after either removal.
// Build the index at most once per Hub state revision, not per displayed row.
let namespaces
function connectorNamespaces() {
  const path = statePath()
  const revision = stateRevision()
  if (namespaces?.path === path && namespaces.revision === revision) return namespaces
  const owners = new Map()
  const scoped = new Set()
  const conflicts = new Set()
  for (const plugin of existsSync(path) ? readState().plugins : []) {
    if (plugin.mcpScopedIds) {
      scoped.add(plugin.name)
      continue
    }
    const slug = slugify(plugin.name)
    if (!owners.has(slug)) owners.set(slug, new Set())
    owners.get(slug).add(plugin.name)
  }
  // Pre-existing ambiguous records have no namespace marker. Only inspect
  // manifests for actual colliding owners. Never show another owner's patch.
  for (const group of owners.values()) {
    if (group.size < 2) continue
    const claims = new Map()
    const state = readMcpToolsState()
    let missingOwner = false
    for (const owner of group) {
      const dir = installedDir(owner)
      const names = new Set()
      if (existsSync(dir)) {
        for (const c of listConnectors(dir, undefined, undefined, () => true)) names.add(c.name)
      } else missingOwner = true
      // A missing copy can still own a registration. Keep that claim during
      // repair and never infer the owner from another plugin's folder.
      const prefix = owner + '::'
      for (const [key, saved] of Object.entries(state)) {
        if (key.startsWith(prefix) && (saved?.pluginConnectorOwned || saved?.pluginOAuthOwned)) {
          names.add(key.slice(prefix.length))
        }
      }
      for (const name of names) {
        const slug = slugify(name)
        if (!claims.has(slug)) claims.set(slug, [])
        claims.get(slug).push(prefix + name)
      }
    }
    for (const keys of claims.values()) {
      if (keys.length < 2 && !missingOwner) continue
      const known = keys.filter(key => state[key]?.pluginConnectorOwned || state[key]?.pluginOAuthOwned)
      for (const key of keys) if (known.length !== 1 || key !== known[0]) conflicts.add(key)
    }
  }
  return namespaces = { path, revision, owners, scoped, conflicts }
}

export function usesScopedConnectorIds(pluginName) {
  if (pluginName === 'user-mcp') return false
  const { owners, scoped } = connectorNamespaces()
  const group = owners.get(slugify(pluginName))
  return scoped.has(pluginName) || Boolean(group && !group.has(pluginName))
}

export function connectorIdConflict(pluginName, connectorName) {
  return pluginName !== 'user-mcp' && connectorNamespaces().conflicts.has(pluginName + '::' + connectorName)
}

export const CONNECTOR_ID_CONFLICT = '旧版连接器标识冲突，无法安全确认所属插件。请移除冲突的副本后重新安装。'

function findRegistration(patch, id) {
  if (patch instanceof Map) return patch.get(id)
  for (const block of patch) {
    if (!Array.isArray(block?.insert)) continue
    const entry = block.insert.find(item => item?.id === id)
    if (entry) return entry
  }
}

export function getConnectorId(pluginName, connectorName, patch) {
  const slug = slugify(pluginName) + '-' + slugify(connectorName)
  const legacy = 'mcp-' + slug
  if (pluginName === 'user-mcp') return legacy
  const scoped = usesScopedConnectorIds(pluginName) || connectorIdConflict(pluginName, connectorName)
  // Plugin and connector names can share a hyphen boundary, or two server
  // names can normalize to the same slug. Preserve the original registration.
  let existing
  if (!scoped) {
    patch ??= readCordisPatch()
    existing = findRegistration(patch, legacy)
    // Old DSH entries predate config.serverName. Their ID is the only key.
    if (existing && (!existing.config?.serverName || existing.config.serverName === connectorName)) return legacy
  }
  const suffix = createHash('sha256').update(JSON.stringify([pluginName, connectorName])).digest('hex').slice(0, 16)
  const unique = `mcp-${suffix}--${slug}`
  // Continue using an active scoped entry after the legacy owner is removed.
  return (scoped || existing || findRegistration(patch, unique)) ? unique : legacy
}

export function getConnectorEntry(pluginName, connectorName, patch = readCordisPatch()) {
  return findRegistration(patch, getConnectorId(pluginName, connectorName, patch)) || null
}

export function connectorRequiresAuth(cfg) {
  if (!cfg) return true
  if (isOAuthMode(cfg.oauth)) return true
  const isHttp = (connectorTransport(cfg.type, cfg.url, cfg.command) === 'http')

  // 1. If HTTP / SSE connector has NO valid URL or empty placeholder URL, it ALWAYS requires configuration/auth!
  if (isHttp) {
    if (!cfg.url || typeof cfg.url !== 'string' || !cfg.url.trim() || !/^https?:\/\//i.test(cfg.url.trim())) {
      return true
    }
  } else {
    // Stdio connector with NO command ALWAYS requires configuration/auth!
    if (!cfg.command || typeof cfg.command !== 'string' || !cfg.command.trim()) {
      return true
    }
  }

  // 2. If URL explicitly embeds a concrete API key / token query parameter (e.g. Tavily: ?api_key=tvly-...)
  if (cfg.url && typeof cfg.url === 'string' && /[?&](api_key|apiKey|token|key|access_token)=([^&]+)/i.test(cfg.url)) {
    const match = cfg.url.match(/[?&](api_key|apiKey|token|key|access_token)=([^&]+)/i)
    if (match && !hasUnresolvedVarPlaceholder(match[2]) && match[2].trim().length > 3) {
      return false // Ready to connect directly without separate header
    }
  }
  // 3. Explicit template placeholders in headers (e.g. ${GITHUB_PERSONAL_ACCESS_TOKEN})
  if (cfg.headers && typeof cfg.headers === 'object') {
    if (Object.values(cfg.headers).some((v) => typeof v === 'string' && hasUnresolvedVarPlaceholder(v))) return true
    if (Object.keys(cfg.headers).some((k) => /auth|token|key|secret/i.test(k) && !cfg.headers[k])) return true
  }
  // 4. Explicit template placeholders in env (e.g. ${NOTION_API_KEY} or ${API_KEY})
  if (cfg.env && typeof cfg.env === 'object') {
    if (Object.values(cfg.env).some((v) => typeof v === 'string' && hasUnresolvedVarPlaceholder(v))) return true
    if (Object.keys(cfg.env).some((k) => /auth|token|key|secret|password/i.test(k) && !cfg.env[k])) return true
  }
  // 5. Known cloud MCP services that mandate authentication tokens
  const nameLower = String(cfg.name || '').toLowerCase()
  if (['github', 'notion', 'discord', 'gitlab', 'figma', 'linear', 'slack', 'sentry', 'atlassian', 'box', 'gong', 'granola', 'jira', 'confluence', 'hubspot', 'salesforce', 'zendesk', 'stripe', 'intercom', 'airtable', 'asana', 'clickup', 'trello', 'benchling'].includes(nameLower)) {
    return true
  }
  // 6. Headers with auth/token keywords
  if (cfg.headers && typeof cfg.headers === 'object' && Object.keys(cfg.headers).some((k) => /auth|token|key|secret/i.test(k))) {
    return true
  }
  // 7. Remote HTTP / SSE MCP services (public cloud endpoints require authentication unless local or public)
  if (isHttp) {
    if (cfg.url && /^https?:\/\//i.test(cfg.url) && !/localhost|127\.0\.0\.1/i.test(cfg.url)) {
      const authHeader = cfg.headers?.Authorization || cfg.headers?.authorization
      if (!authHeader || hasUnresolvedVarPlaceholder(authHeader)) {
        return true
      }
    }
  }
  return false
}

export function isConnectorAuthenticated(pluginName, connectorName) {
  const target = installedDir(pluginName)
  const connectors = existsSync(target) ? getPluginConnectors(target) : []
  const found = connectors.find((c) => c.name === connectorName)
  return connectorAuthenticated(found, getConnectorEntry(pluginName, connectorName))
}

export function connectorAuthenticated(found, entry) {
  const cfg = entry?.config || found || {}

  const isHttp = (isRemoteTransportName(entry?.config?.transport) || isRemoteTransportName(found?.type) || (!found?.command && (found?.url || cfg.url)) || (!found?.command && !found?.args?.length))
  if (isHttp) {
    const url = cfg.url || found?.url || ''
    if (!url || typeof url !== 'string' || !/^https?:\/\//i.test(url.trim())) {
      return false
    }
  } else {
    const cmd = cfg.command || found?.command || ''
    if (!cmd || typeof cmd !== 'string' || !cmd.trim()) {
      return false
    }
  }

  if (!found || !connectorRequiresAuth(found)) {
    return true
  }
  if (!entry) return false

  // Check embedded URL token
  const url = cfg.url || found.url || ''
  if (url && typeof url === 'string' && /[?&](api_key|apiKey|token|key|access_token)=([^&]+)/i.test(url)) {
    const match = url.match(/[?&](api_key|apiKey|token|key|access_token)=([^&]+)/i)
    if (match && !hasUnresolvedVarPlaceholder(match[2]) && match[2].trim().length > 3) {
      return true
    }
  }
  const authHeader = cfg.headers?.Authorization || cfg.headers?.authorization || ''
  if (authHeader && !hasUnresolvedVarPlaceholder(authHeader) && authHeader.trim().length > 0) {
    return true
  }
  if (cfg.headers && Object.values(cfg.headers).some((v) => typeof v === 'string' && !hasUnresolvedVarPlaceholder(v) && v.trim().length > 0)) {
    return true
  }
  if (cfg.env && Object.values(cfg.env).some((v) => typeof v === 'string' && !hasUnresolvedVarPlaceholder(v) && v.trim().length > 0)) {
    return true
  }
  return false
}

function isRemoteConnector(config = {}) {
  return isRemoteTransportName(config.transport) || isRemoteTransportName(config.type) || (!config.command && (!!config.url || !config.args?.length))
}

export function stdioConfigFingerprint(definition = {}) {
  const normalized = {
    transport: 'stdio',
    command: String(definition.command || '').trim(),
    args: Array.isArray(definition.args) ? definition.args.map(String) : [],
    ...(definition.cwd ? { cwd: String(definition.cwd) } : {}),
    env: Object.fromEntries(
      Object.entries(definition.env || {}).sort(([a], [b]) => a.localeCompare(b)),
    ),
  }
  return createHash('sha256').update(JSON.stringify(normalized)).digest('hex')
}

export function remoteConfigFingerprint(config = {}) {
  const usesOAuth = isOAuthMode(config.oauth)
  const normalized = {
    transport: 'http',
    url: String(config.url || '').trim(),
    headers: Object.fromEntries(Object.entries(config.headers || {}).filter(([key]) => {
      const name = key.toLowerCase()
      return name !== 'content-type' && (!usesOAuth || name !== 'authorization')
    }).sort(([a], [b]) => a.localeCompare(b))),
    oauth: usesOAuth ? config.oauth : 'none',
    oauthClientId: usesOAuth ? config.oauthClientId || '' : '',
    oauthScope: usesOAuth ? config.oauthScope || '' : '',
    oauthCallbackPort: usesOAuth ? Number(config.oauthCallbackPort) || null : null,
  }
  return createHash('sha256').update(JSON.stringify(normalized)).digest('hex')
}

export function setRemoteVerification(pluginName, connectorName, payload, verified) {
  const fingerprint = remoteConfigFingerprint(payload)
  const live = getConnectorEntry(pluginName, connectorName)?.config
  if (live && remoteConfigFingerprint(remoteConfigFromEntry(live) || live) !== fingerprint) return
  const key = `${pluginName}::${connectorName}`
  const state = readMcpToolsState()
  const nextFingerprint = verified ? fingerprint : null
  if (state[key]?.verifiedRemoteConfig === nextFingerprint) return
  state[key] = {
    ...(state[key] || {}),
    verifiedRemoteConfig: nextFingerprint,
  }
  writeMcpToolsState(state)
}

export function oauthConnectorStatus(pluginName, connectorName, remote, toolsState) {
  if (!remote || !isOAuthMode(remote.oauth) || !remote.credentialKey) return { oauthAuthenticated: false, authExpired: false }
  const record = readOAuthRecord(remote.credentialKey)
  const authExpired = !(record.tokens?.access_token || record.tokens?.refresh_token)
    || (remote.oauth === 'custom' && record.customClient?.client_id !== remote.oauthClientId)
  const stateEntry = (toolsState || readMcpToolsState())[`${pluginName}::${connectorName}`]
  return { oauthAuthenticated: !authExpired && stateEntry?.verifiedRemoteConfig === remoteConfigFingerprint(remote), authExpired }
}

export function isConnectorActive(pluginName, connectorName) {
  const entry = getConnectorEntry(pluginName, connectorName)
  if (oauthConnectorStatus(pluginName, connectorName, remoteConfigFromEntry(entry?.config)).authExpired) return false
  return connectorActive(entry, () => isConnectorAuthenticated(pluginName, connectorName),
    () => readMcpToolsState()[`${pluginName}::${connectorName}`])
}

export function connectorActive(entry, authenticated, toolState) {
  if (!entry) return false
  const remote = remoteConfigFromEntry(entry.config)
  if (!remote && !isRemoteConnector(entry.config)) return authenticated()
  return toolState()?.verifiedRemoteConfig === remoteConfigFingerprint(remote || entry.config)
}

// Only the managed copy can retain a secondary source. Marketplace previews
// must never consult host entries or expose local configuration.
export function getPluginConnectors(dir, manifest, authentication) {
  const pluginName = basename(dir)
  if (resolve(dir) !== resolve(installedDir(pluginName))) return listConnectors(dir, manifest, authentication)
  let state, patch
  return listConnectors(dir, manifest, authentication, name => {
    state ??= readMcpToolsState()
    const saved = state[pluginName + '::' + name]
    return Boolean(saved?.savedConnectorDefinition || saved?.savedConnectorTemplate ||
      saved?.savedOAuthRemoteConfig || getConnectorEntry(pluginName, name, patch ??= readCordisPatch()))
  }, function* savedRegistry(base) {
    state ??= readMcpToolsState()
    const registrations = readCordisPatch()
    const prefix = pluginName + '::'
    const names = new Set(Object.keys(state).filter(key => key.startsWith(prefix)).map(key => key.slice(prefix.length)))
    for (const block of registrations) {
      if (Array.isArray(block?.insert)) for (const item of block.insert) names.add(item?.config?.serverName)
    }
    for (const name of names) {
      if (typeof name !== 'string' || !name.startsWith(base + '-') || !/^(?:[2-9]|[1-9]\d+)$/.test(name.slice(base.length + 1))) continue
      const saved = state[prefix + name]
      const entry = getConnectorEntry(pluginName, name, registrations)
      const cfg = remoteConfigFromEntry(entry?.config) || entry?.config || saved?.savedOAuthRemoteConfig ||
        saved?.savedConnectorTemplate || saved?.savedConnectorDefinition
      if (cfg?.url) yield { name, type: 'http', url: cfg.url }
    }
  })
}

export function substitutePluginRoot(val, pluginRoot, explicitDataDir) {
  return expandPluginVars(val, pluginRoot, explicitDataDir)
}

export function stripSyntheticRuntimeEnv(envObj, pluginName, pluginRoot) {
  if (!envObj || typeof envObj !== 'object') return {}
  const normRoot = pluginRoot ? pluginRoot.replace(/\\/g, '/') : ''
  const normData = pluginName && pluginName !== 'user-mcp' ? pluginDataDir(pluginName).replace(/\\/g, '/') : ''
  const out = {}
  for (const [k, v] of Object.entries(envObj)) {
    if (PLUGIN_RUNTIME_ENV_KEYS.includes(k)) {
      const val = typeof v === 'string' ? v.replace(/\\/g, '/') : v
      if (val === normRoot || val === normData) continue
    }
    out[k] = v
  }
  return out
}

function pluginRuntimeEnv(pluginName, pluginRoot, existingEnv = {}, pluginOwned = pluginName !== 'user-mcp') {
  if (!pluginOwned || !pluginRoot) return { ...(existingEnv || {}) }
  const normRoot = pluginRoot.replace(/\\/g, '/')
  const dataDir = pluginDataDir(pluginName)
  mkdirSync(dataDir, { recursive: true })
  const normData = dataDir.replace(/\\/g, '/')
  return {
    PLUGIN_ROOT: normRoot,
    PLUGIN_DATA: normData,
    CLAUDE_PLUGIN_ROOT: normRoot,
    CLAUDE_PLUGIN_DATA: normData,
    ...(existingEnv || {}),
  }
}

export function registerConnector(pluginName, connectorName, connectorConfig) {
  if (connectorIdConflict(pluginName, connectorName)) return { ok: false, error: CONNECTOR_ID_CONFLICT }
  const patch = readCordisPatch()
  const id = getConnectorId(pluginName, connectorName, patch)
  const pluginOwned = pluginName !== 'user-mcp'
  const pluginRoot = pluginOwned ? installedDir(pluginName) : ''
  const dataDir = pluginOwned ? pluginDataDir(pluginName) : ''
  const resolvedConfig = substitutePluginRoot(connectorConfig || {}, pluginRoot, dataDir)

  let insertBlock = patch.find((item) => item && Array.isArray(item.insert))
  if (!insertBlock) {
    insertBlock = { insert: [] }
    patch.push(insertBlock)
  }

  insertBlock.insert = insertBlock.insert.filter((item) => item && item.id !== id)

  const isHttp = connectorTransport(resolvedConfig.type || resolvedConfig.transport, resolvedConfig.url, resolvedConfig.command) === 'http'
  if (isHttp && (!resolvedConfig.url || !resolvedConfig.url.trim() || !/^https?:\/\//i.test(resolvedConfig.url.trim()))) {
    return { ok: false, connected: false, error: '缺少有效的服务 URL' }
  }

  const clientConfig = {
    serverName: connectorName,
    transport: isHttp ? 'streamable-http' : 'stdio',
  }

  if (resolvedConfig.url) clientConfig.url = resolvedConfig.url
  if (resolvedConfig.headers && Object.keys(resolvedConfig.headers).length > 0) {
    clientConfig.headers = resolvedConfig.headers
  }
  if (!isHttp) {
    const resolvedCmd = resolvePluginCommand(connectorConfig?.command, pluginRoot, dataDir)
    if (resolvedCmd) clientConfig.command = resolvedCmd
    if (resolvedConfig.args && resolvedConfig.args.length > 0) clientConfig.args = resolvedConfig.args
    const resolvedCwd = resolvePluginCwd(connectorConfig?.cwd, pluginRoot, dataDir, {
      command: connectorConfig?.command,
      args: connectorConfig?.args,
    })
    if (resolvedCwd) clientConfig.cwd = resolvedCwd
    const isOAuthBridge = Array.isArray(resolvedConfig.args) && resolvedConfig.args[0] === OAUTH_BRIDGE_PATH
    const mergedEnv = isOAuthBridge
      ? (resolvedConfig.env || {})
      : pluginRuntimeEnv(pluginName, pluginRoot, resolvedConfig.env, pluginOwned)
    if (Object.keys(mergedEnv).length > 0) clientConfig.env = mergedEnv
  } else {
    if (resolvedConfig.command) clientConfig.command = resolvedConfig.command
    if (resolvedConfig.args && resolvedConfig.args.length > 0) clientConfig.args = resolvedConfig.args
    if (resolvedConfig.env && Object.keys(resolvedConfig.env).length > 0) clientConfig.env = resolvedConfig.env
  }

  insertBlock.insert.push({
    id,
    name: '@deepseek-ai/dsh-mcp-client',
    config: clientConfig,
  })

  writeCordisPatch(patch)
  return { ok: true, connected: true }
}

export function canonicalConnectorSpec(cfg = {}, pluginName, pluginRoot) {
  const isHttp = isRemoteConnector(cfg)
  const rawEnv = cfg.env ? stripSyntheticRuntimeEnv(cfg.env, pluginName, pluginRoot) : {}
  const sortEntries = (obj) => Object.entries(obj || {}).sort(([a], [b]) => a.localeCompare(b))
  return JSON.stringify({
    transport: isHttp ? 'http' : 'stdio',
    url: isHttp ? (cfg.url || null) : null,
    command: cfg.command || null,
    args: Array.isArray(cfg.args) ? cfg.args : [],
    cwd: !isHttp ? (cfg.cwd || '') : '',
    headers: sortEntries(cfg.headers),
    env: sortEntries(rawEnv),
  })
}

/**
 * Normalize one saved user MCP definition. `fallback` supplies the previous
 * record, so a body that omits a field inherits the stored value instead of
 * resetting it.
 */
export function userMcpConfig(name, body = {}, fallback = {}) {
  // Only a *missing* field inherits the stored value. An explicit empty string
  // is the user clearing the field; treating it as "keep previous" would make
  // the editor unable to remove a callback port, scope or client id.
  const pick = (value, previous) => (value === undefined ? previous : value)
  // Remember every URL this server has used. A credential file is named by a
  // hash of its URL, so once a server is edited to a new URL the old sign-in is
  // unreachable unless its URL was recorded here.
  const usedUrls = new Set(Array.isArray(fallback.usedUrls) ? fallback.usedUrls : [])
  for (const candidate of [fallback.url, body.url]) {
    if (typeof candidate === 'string' && candidate.trim()) usedUrls.add(candidate)
  }
  const rawCwd = pick(body.cwd, fallback.cwd ?? null)
  const cwd = typeof rawCwd === 'string' && rawCwd.trim() ? rawCwd.trim() : null
  return {
    name,
    usedUrls: [...usedUrls],
    transport: connectorTransport(body.transport || fallback.transport, body.url ?? fallback.url, body.command ?? fallback.command),
    url: pick(body.url, fallback.url ?? null),
    command: pick(body.command, fallback.command ?? null),
    args: Array.isArray(body.args) ? body.args : (fallback.args || []),
    ...(cwd ? { cwd } : {}),
    env: body.env && typeof body.env === 'object' ? body.env : (fallback.env || {}),
    headers: body.headers && typeof body.headers === 'object' ? body.headers : (fallback.headers || {}),
    oauth: body.oauth || fallback.oauth || 'none',
    oauthClientId: pick(body.oauthClientId, fallback.oauthClientId || ''),
    oauthCallbackPort: pick(body.oauthCallbackPort, fallback.oauthCallbackPort ?? null),
    oauthScope: pick(body.oauthScope, fallback.oauthScope || ''),
  }
}

export function savedConnectorDefinition(pluginName, connectorName) {
  const entry = getConnectorEntry(pluginName, connectorName)
  const state = readMcpToolsState()[`${pluginName}::${connectorName}`]
  const saved = state?.savedConnectorDefinition
  if (entry) {
    return remoteConfigFromEntry(entry.config) || {
      ...entry.config,
      transport: connectorTransport(entry.config.transport, entry.config.url, entry.config.command),
    }
  }
  return state?.savedConnectorTemplate || saved || state?.savedOAuthRemoteConfig
}

function connectorEnvironment(found, payload) {
  if (payload?.env && typeof payload.env === 'object' && !Array.isArray(payload.env)) {
    return { ...payload.env }
  }
  return Object.fromEntries(Object.entries(found?.env || {}).filter(([, value]) =>
    typeof value !== 'string' || !hasUnresolvedVarPlaceholder(value)))
}

export function connectorTemplateDefinition(pluginName, connectorName, payload = {}, pluginOwned = pluginName !== 'user-mcp') {
  const target = pluginOwned ? installedDir(pluginName) : ''
  const found = (pluginOwned && getPluginConnectors(target).find(c => c.name === connectorName)) || {}
  const transport = connectorTransport(payload.transport || payload.type || found.type, payload.url ?? found.url, payload.command ?? found.command)
  const headers = new Map()
  const headerSource = (payload?.headers && typeof payload.headers === 'object' && !Array.isArray(payload.headers))
    ? payload.headers
    : payload?.url && payload.url !== found.url ? {}
    : Object.fromEntries(Object.entries(found.headers || {}).filter(([, value]) =>
      typeof value !== 'string' || !hasUnresolvedVarPlaceholder(value)))
  for (const [key, value] of Object.entries(headerSource)) {
    headers.set(key.toLowerCase(), [key, value])
  }
  const token = (typeof payload === 'string' ? payload : payload.token)?.trim()
  const oauth = transport === 'stdio' ? 'none' : (payload.oauth || 'none')
  if (token && !isOAuthMode(oauth) && !headers.has('authorization')) {
    headers.set('authorization', ['Authorization', token.startsWith('Bearer ') ? token : `Bearer ${token}`])
  }
  const rawCwd = payload.cwd !== undefined
    ? (typeof payload.cwd === 'string' ? payload.cwd.trim() : '')
    : (found.cwd !== undefined ? String(found.cwd).trim() : undefined)
  return {
    transport,
    type: transport,
    ...(found.declaredTransport === 'sse' || payload.transport === 'sse' || payload.type === 'sse' ? { declaredTransport: 'sse' } : {}),
    url: transport === 'http' ? (payload.url ?? found.url ?? (connectorName === 'notion' ? 'https://mcp.notion.com/mcp' : null))?.trim() : null,
    command: payload.command ?? found.command ?? null,
    args: Array.isArray(payload.args) ? payload.args : (found.args || []),
    ...(rawCwd !== undefined ? { cwd: rawCwd } : {}),
    env: stripSyntheticRuntimeEnv(connectorEnvironment(found, payload), pluginName, target),
    headers: Object.fromEntries(headers.values()),
    oauth,
    oauthClientId: String(payload.oauthClientId || '').trim(),
    oauthCallbackPort: payload.oauthCallbackPort,
    oauthScope: payload.oauthScope || '',
  }
}

export function connectorDefinition(pluginName, connectorName, payload = {}, pluginOwned = pluginName !== 'user-mcp') {
  const rawTpl = connectorTemplateDefinition(pluginName, connectorName, payload, pluginOwned)
  const target = pluginOwned ? installedDir(pluginName) : ''
  const dataDir = pluginOwned ? pluginDataDir(pluginName) : ''
  const resolved = resolveConnectorTemplate(rawTpl, target, dataDir)
  if (resolved.transport === 'stdio' && pluginOwned) resolved.env = pluginRuntimeEnv(pluginName, target, resolved.env, true)
  return resolved
}

// Reading connector details must not create plugin data directories.
export function resolveConnectorTemplate(rawTpl, target, dataDir) {
  const resolved = substitutePluginRoot(rawTpl, target, dataDir)
  if (resolved.transport === 'stdio') {
    resolved.command = resolvePluginCommand(rawTpl.command, target, dataDir)
    const resolvedCwd = resolvePluginCwd(rawTpl.cwd, target, dataDir, {
      command: rawTpl.command,
      args: rawTpl.args,
    })
    if (resolvedCwd) resolved.cwd = resolvedCwd
    else delete resolved.cwd
  } else {
    delete resolved.cwd
  }
  return resolved
}

export function oauthConnectorRegistration(pluginName, connectorName, definition) {
  const { url, headers, oauth, oauthClientId, oauthCallbackPort, oauthScope } = definition
  const remote = oauthRuntimeConfig({
    url, headers, credentialKey: oauthCredentialKey(pluginName, connectorName, url, oauth),
    oauth: { mode: oauth, clientId: oauthClientId, callbackPort: Number(oauthCallbackPort) || null, scope: oauthScope },
  })
  return {
    type: 'stdio', command: process.execPath, args: [OAUTH_BRIDGE_PATH],
    env: bridgeRuntimeEnv({ UPH_MCP_REMOTE_CONFIG: encodeOAuthConfig(remote), UPH_OAUTH_STORE_DIR: oauthStoreDir() }),
  }
}
