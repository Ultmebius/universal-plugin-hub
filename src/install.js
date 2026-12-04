/**
 * Install / uninstall / toggle / update lifecycle for plugins.
 *
 * On install the plugin directory is copied into the hub's own
 * `installed/` tree and its `skills/` directory is registered in the
 * dsh-agent-skills scan state (`$DSH_HOME/agent-skills/state.json`), so the
 * next DSH restart (or registry re-scan) exposes the plugin's skills to
 * agents.
 */
import { existsSync, lstatSync, mkdirSync, rmSync, readFileSync, writeFileSync, renameSync, readdirSync, copyFileSync, statSync, accessSync, constants as fsConstants } from 'node:fs'
import { copyFile, lstat, readdir, readFile, readlink, stat, symlink, unlink } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { dirname, join, basename, isAbsolute, resolve, extname, delimiter, sep } from 'node:path'
import { execFile, execFileSync } from 'node:child_process'
import { gunzipSync } from 'node:zlib'
import { createHash } from 'node:crypto'
import { homedir } from 'node:os'
import { setImmediate as yieldToHost, setTimeout as delay } from 'node:timers/promises'
import semver from 'semver'
import * as yaml from 'js-yaml'
import { installedDir, pluginDataDir, compiledHooksPath, marketRoot, readState, writeState, slugify, dshHome, dshSkillsDir, safeRmDir, removeManagedDir, quarantineFileToTrash, sourceCacheDir, trashRoot, isSameOrInsidePath } from './store.js'
import { materializePlugin, pullSource, sourceRepositoryDir, normalizeRemotePluginSource, remoteCheckoutDir, pluginPath } from './market.js'
import { copyDir, copyDirAsync, normalizeVersion, listSkills, listAgents, listPrompts, listConnectors, listHooks, listLspServers, readPluginManifest, readPluginShortDescription, formatDisplayName, invalidateParserCaches, invalidateMarketplaceCache, readMarketplace, connectorTransport, isRemoteTransportName, PLUGIN_RUNTIME_ENV_KEYS, hasUnresolvedVarPlaceholder, isDotRelativePath, expandPluginVars, resolvePluginCommand, resolvePluginCwd, resolvePluginSpecPath, resolveConnectorDisplay, resolvePluginCommandEntries, compileResolvedHooks, mergeManifestWithRow, MARKETPLACE_COMPONENT_KEYS } from './parser.js'
import { parseAgentDefinition, compileSubagentsHubSkill, cleanupLegacyPresets } from './agents-map.js'
import { isUploadedSkillTarget } from './skill-uploads.js'
import { buildPluginIcons } from './icons.js'
import { beginOAuthVerification, completeOAuthVerification, cancelPluginOAuthVerifications, standaloneOAuthConnectorNames, saveCustomOAuthClient, readSavedOAuthClient } from './oauth.js'
import { bridgeRuntimeEnv, encodeOAuthConfig, isOAuthExpiredError, isOAuthMode, oauthCredentialKey, oauthRuntimeConfig, OAUTH_EXPIRED_MESSAGE, remoteConfigFromEntry } from './oauth-config.js'
import { oauthStoreDir, readOAuthRecord, writeOAuthRecord, deleteOAuthRecord, expireOAuthTokens, openOAuthRecordWriter } from './oauth-store.js'
import { invalidateHooksCache } from './hooks.js'

const OAUTH_BRIDGE_PATH = fileURLToPath(new URL('./oauth-bridge.js', import.meta.url))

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

/** Sentinel wrapper distinguishing DSH `!!js` YAML expressions from plain objects. */
class CordisJsExpr {
  constructor(expr) {
    this.expr = expr
  }
}

// DSH's Cordis loader (@deepseek-ai/cordis-plugin-include) extends YAML with `!!js` scalar expressions.
const CORDIS_JS_TAG = yaml.defineScalarTag('tag:yaml.org,2002:js', {
  resolve: (source) => new CordisJsExpr(source),
  identify: (value) => value instanceof CordisJsExpr,
  represent: (value) => value.expr,
})

const CORDIS_LOAD_SCHEMA = yaml.CORE_SCHEMA.withTags(CORDIS_JS_TAG)
const CORDIS_DUMP_SCHEMA = yaml.DUMP_SCHEMA.withTags(CORDIS_JS_TAG)

// js-yaml v4 (used by DSH's loader) rejects unquoted empty `!!js` scalars; force single quotes when empty.
// js-yaml 5.3 uses a Style object while 5.4+ uses numeric SCALAR_STYLE values.
function quoteEmptyJsTags(docs) {
  yaml.visit(docs, (node) => {
    if (node.kind === 'scalar' && (node.tag === '!!js' || node.tag === 'tag:yaml.org,2002:js') && node.value === '') {
      if (node.style && typeof node.style === 'object') {
        node.style.singleQuoted = true
      } else {
        node.style = yaml.SCALAR_STYLE.SINGLE_QUOTED
      }
    }
  })
}

/** Extract a concise single-line YAML parse location and reason for UI error toasts. */
function formatCordisYamlError(error) {
  const reason = typeof error?.reason === 'string' && error.reason.trim()
    ? error.reason.trim()
    : String(error?.message || error || '').split(/\r?\n/)[0].trim()
  const mark = error?.mark
  if (mark && Number.isInteger(mark.line) && Number.isInteger(mark.column)) {
    const loc = `第 ${mark.line + 1} 行第 ${mark.column + 1} 列`
    return reason ? `${loc}：${reason}` : loc
  }
  return reason
}

function loadCordisPatch(file) {
  let source
  try {
    source = readFileSync(file, 'utf8')
  } catch (error) {
    if (error.code === 'ENOENT') return []
    throw new Error(`无法读取 ${file}，已中止写入以保护现有配置。`, { cause: error })
  }
  // Strip UTF-8 BOM once: Windows Notepad writes one, and js-yaml v5 rejects BOM before comments.
  const text = source.charCodeAt(0) === 0xFEFF ? source.slice(1) : source
  // js-yaml can reject an empty stream. An explicit null value is still a document.
  if (text.split(/\r\n?|\n/).every((line) => /^[ \t]*(?:#.*)?$/.test(line))) return []

  let parsed
  try {
    parsed = yaml.load(text, { schema: CORDIS_LOAD_SCHEMA })
  } catch (error) {
    const detail = formatCordisYamlError(error)
    const suffix = detail ? `（${detail}）` : ''
    throw new Error(`无法解析 ${file}${suffix}，已中止写入以保护现有配置。请通过 DSH 配置文件手动修改。`, { cause: error })
  }
  if (!Array.isArray(parsed)) {
    throw new Error(`${file} 的顶层必须是数组，已中止写入以保护现有配置。`)
  }
  return parsed
}

let PATCH_TMP_SEQ = 0
let ACTIVE_CORDIS_BATCH = null

function readCordisPatchRaw() {
  try {
    return loadCordisPatch(cordisPatchPath())
  } catch {
    return []
  }
}

function writeCordisPatchRaw(patch) {
  const file = cordisPatchPath()
  // A tolerant read can return [] for a damaged document.
  // Check the on-disk document before any mutation can replace it.
  loadCordisPatch(file)
  mkdirSync(dirname(file), { recursive: true })
  const content = yaml.dump(patch, {
    schema: CORDIS_DUMP_SCHEMA,
    indent: 2,
    lineWidth: -1,
    transform: quoteEmptyJsTags,
  })
  const seq = (PATCH_TMP_SEQ = (PATCH_TMP_SEQ + 1) & 0xffffff).toString(36)
  const tmp = join(dirname(file), `.cordis.patch.${process.pid}.${Date.now().toString(36)}.${seq}.tmp`)
  try {
    writeFileSync(tmp, content, 'utf8')
    renameSync(tmp, file)
  } catch (error) {
    try { rmSync(tmp, { force: true }) } catch {}
    throw error
  }
}

export function readCordisPatch() {
  if (ACTIVE_CORDIS_BATCH) {
    return (ACTIVE_CORDIS_BATCH.patch ??= readCordisPatchRaw())
  }
  return readCordisPatchRaw()
}

export function writeCordisPatch(patch) {
  if (ACTIVE_CORDIS_BATCH) {
    ACTIVE_CORDIS_BATCH.patch = patch
    ACTIVE_CORDIS_BATCH.dirty = true
    return
  }
  writeCordisPatchRaw(patch)
}

function withCordisPatchBatch(fn) {
  if (ACTIVE_CORDIS_BATCH) return fn()
  const batch = { patch: null, dirty: false }
  ACTIVE_CORDIS_BATCH = batch
  let completed = false
  try {
    const result = fn()
    completed = true
    return result
  } finally {
    ACTIVE_CORDIS_BATCH = null
    if (batch.dirty && batch.patch !== null) {
      if (completed) writeCordisPatchRaw(batch.patch)
      else {
        try { writeCordisPatchRaw(batch.patch) } catch {}
      }
    }
  }
}

export function getConnectorId(pluginName, connectorName) {
  return `mcp-${slugify(pluginName)}-${slugify(connectorName)}`
}

export function getConnectorEntry(pluginName, connectorName) {
  const patch = readCordisPatch()
  const id = getConnectorId(pluginName, connectorName)
  for (const block of patch) {
    if (block && Array.isArray(block.insert)) {
      const found = block.insert.find((item) => item && item.id === id)
      if (found) return found
    }
  }
  return null
}

export function connectorRequiresAuth(cfg) {
  if (!cfg) return true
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

function connectorAuthenticated(found, entry) {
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

function stdioConfigFingerprint(definition = {}) {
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

function remoteConfigFingerprint(config = {}) {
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

function setRemoteVerification(pluginName, connectorName, payload, verified) {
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

function connectorActive(entry, authenticated, toolState) {
  if (!entry) return false
  const remote = remoteConfigFromEntry(entry.config)
  if (!remote && !isRemoteConnector(entry.config)) return authenticated()
  return toolState()?.verifiedRemoteConfig === remoteConfigFingerprint(remote || entry.config)
}

export const getPluginConnectors = listConnectors

export function substitutePluginRoot(val, pluginRoot, explicitDataDir) {
  return expandPluginVars(val, pluginRoot, explicitDataDir)
}

function stripSyntheticRuntimeEnv(envObj, pluginName, pluginRoot) {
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
  const patch = readCordisPatch()
  const id = getConnectorId(pluginName, connectorName)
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

function canonicalConnectorSpec(cfg = {}, pluginName, pluginRoot) {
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

export function unregisterConnector(pluginName, connectorName, { keepDefinition = false } = {}) {
  const key = `${pluginName}::${connectorName}`
  MCP_ACTIVATIONS.delete(key)
  MCP_TOOLS_INFLIGHT.delete(key)
  MEMORY_TOOLS_CACHE.delete(key)
  cancelActivePluginProbes(pluginName, connectorName)
  const patch = readCordisPatch()
  const id = getConnectorId(pluginName, connectorName)
  let existingEntry = null
  let changed = false
  for (const item of patch) {
    if (item && Array.isArray(item.insert)) {
      const nextInsert = []
      for (const entry of item.insert) {
        if (entry && entry.id === id) {
          if (!existingEntry) existingEntry = entry
          changed = true
        } else if (entry) {
          nextInsert.push(entry)
        } else {
          changed = true
        }
      }
      if (nextInsert.length !== item.insert.length) item.insert = nextInsert
    }
  }
  const config = existingEntry?.config
  const remote = remoteConfigFromEntry(config)
  if (remote || (keepDefinition && config)) {
    const state = readMcpToolsState()
    const prevSaved = state[key]
    const pluginTarget = pluginName !== 'user-mcp' ? installedDir(pluginName) : ''
    const cleanedConfig = config?.env
      ? { ...config, env: stripSyntheticRuntimeEnv(config.env, pluginName, pluginTarget) }
      : config
    const manifestDefault = !remote && pluginTarget && existsSync(pluginTarget)
      ? getPluginConnectors(pluginTarget).find((c) => c.name === connectorName)
      : null
    const matchesDefault = Boolean(
      manifestDefault
      && !connectorRequiresAuth(manifestDefault)
      && !prevSaved?.savedConnectorDefinition
      && !prevSaved?.savedConnectorTemplate
      && canonicalConnectorSpec(cleanedConfig, pluginName, pluginTarget)
        === canonicalConnectorSpec(connectorDefinition(pluginName, connectorName, manifestDefault, true), pluginName, pluginTarget),
    )
    if (remote || !matchesDefault) {
      const prev = state[key]
      const saved = (state[key] = prev ? { ...prev } : {})
      let changedEntry = !prev
      if (remote) {
        if (JSON.stringify(saved.savedOAuthRemoteConfig) !== JSON.stringify(remote)) {
          saved.savedOAuthRemoteConfig = remote
          changedEntry = true
        }
      } else {
        const nextDef = {
          ...cleanedConfig,
          transport: connectorTransport(cleanedConfig.transport, cleanedConfig.url, cleanedConfig.command),
        }
        if (JSON.stringify(saved.savedConnectorDefinition) !== JSON.stringify(nextDef)) {
          saved.savedConnectorDefinition = nextDef
          changedEntry = true
        }
        if (saved.pluginConnectorOwned !== true) {
          saved.pluginConnectorOwned = true
          changedEntry = true
        }
      }
      if (changedEntry) writeMcpToolsState(state, { required: keepDefinition })
    }
  }

  const cleaned = patch.filter((item) => !item || !Array.isArray(item.insert) || item.insert.length > 0)
  if (changed || cleaned.length !== patch.length) {
    writeCordisPatch(cleaned)
  }
  return { ok: true, connected: false }
}

/**
 * Delete a user-added MCP server completely: registration, saved definition,
 * per-tool state and any OAuth credentials. `unregisterConnector` alone is the
 * "turn it off" path and deliberately keeps the saved remote config so the
 * server can be switched back on; a delete must leave nothing behind, or
 * re-adding the same name would silently inherit the old sign-in.
 */
export function removeUserMcp(connectorName) {
  const state = readState()
  const saved = (Array.isArray(state.userMcps) ? state.userMcps : []).find((x) => x && x.name === connectorName)
  if (!saved) throw new Error(`MCP 不存在：${connectorName}`)

  // Credential keys cover both OAuth modes; the mode the server was saved with
  // decides which file exists, and deleting a missing one is a no-op.
  const remote = remoteConfigFromEntry(getConnectorEntry('user-mcp', connectorName)?.config) || saved
  // A server can have been edited to a new URL since it signed in, so clear the
  // record for every URL it is known to have used — the live one and the stored
  // one — or the old sign-in survives the delete and is inherited on re-add.
  const urls = new Set([remote?.url, saved.url, ...(Array.isArray(saved.usedUrls) ? saved.usedUrls : [])]
    .filter((u) => typeof u === 'string' && u.trim()))
  const credentialKeys = [...urls].flatMap((u) =>
    ['auto_register', 'custom'].map((mode) => oauthCredentialKey('user-mcp', connectorName, u, mode)))
  const url = remote?.url || saved.url || null

  unregisterConnector('user-mcp', connectorName)

  const toolsKey = `user-mcp::${connectorName}`
  const toolsState = readMcpToolsState()
  if (Object.prototype.hasOwnProperty.call(toolsState, toolsKey)) {
    delete toolsState[toolsKey]
    writeMcpToolsState(toolsState)
  }
  MEMORY_TOOLS_CACHE.delete(toolsKey)
  for (const key of credentialKeys) {
    try { deleteOAuthRecord(key) } catch {}
  }

  state.userMcps = (Array.isArray(state.userMcps) ? state.userMcps : []).filter((x) => x && x.name !== connectorName)
  writeState(state)
  return { ok: true, name: connectorName }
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

/**
 * Rename a user-added MCP. Everything that is keyed by the server name has to
 * move with it: the cordis registration id, the saved OAuth record (its file
 * name is a hash of the name, so a rename without this copy would look like a
 * fresh, unauthenticated server), and per-tool state. OAuth records are copied
 * before the re-registration so the new registration reuses the existing
 * sign-in instead of starting a new browser handshake.
 */
export function renameUserMcp(oldName, newName, payload, { enable = false, probe } = {}) {
  if (oldName === newName) {
    return saveConnectorAuth('user-mcp', newName, payload)
  }
  const state = readState()
  if (!Array.isArray(state.userMcps)) state.userMcps = []
  const idx = state.userMcps.findIndex((x) => x && x.name === oldName)
  if (idx < 0) throw new Error(`MCP 不存在：${oldName}`)
  if (state.userMcps.some((x) => x && x.name === newName)) throw new Error(`已存在同名 MCP：${newName}`)

  const saved = state.userMcps[idx]
  // One lookup for both facts: `readCordisPatch` re-reads and re-parses the
  // patch file on every call, and this runs inside a user-visible action.
  const entry = getConnectorEntry('user-mcp', oldName)
  const wasEnabled = !!entry
  const remote = remoteConfigFromEntry(entry?.config)
  const url = remote?.url || saved.url || payload?.url || null
  const modes = ['auto_register', 'custom']
  // Carry every URL this server has used, exactly as `removeUserMcp` clears
  // them: the sign-in may belong to a URL the server has since been edited
  // away from, and copying only the current one would strand it.
  const urls = [...new Set([url, saved.url, ...(Array.isArray(saved.usedUrls) ? saved.usedUrls : [])]
    .filter((u) => typeof u === 'string' && u.trim()))]

  const copiedRecords = new Map()
  for (const source of urls) {
    for (const mode of modes) {
      const from = oauthCredentialKey('user-mcp', oldName, source, mode)
      const to = oauthCredentialKey('user-mcp', newName, source, mode)
      const record = readOAuthRecord(from)
      const existing = readOAuthRecord(to)
      if (Object.keys(record).length > 0 && !existing.tokens) {
        writeOAuthRecord(to, record)
        copiedRecords.set(to, existing)
      }
    }
  }

  if (wasEnabled || enable) {
    const clientId = url ? readSavedOAuthClient('user-mcp', newName, url, 'custom').clientId : ''
    // `saveConnectorAuth` reports failure both by returning `{ok:false}` and by
    // throwing (e.g. a missing OAuth client id), so the rollback lives in one
    // place that both paths reach.
    const rollback = () => {
      for (const [key, record] of copiedRecords) {
        if (Object.keys(record).length > 0) writeOAuthRecord(key, record)
        else deleteOAuthRecord(key)
      }
    }
    let result
    try {
      result = saveConnectorAuth('user-mcp', newName, {
        ...payload,
        // A cleared field stays cleared: falling back to the stored id would put
        // the old client back into the live registration while the definition
        // says empty, and the next toggle would fail on the mismatch.
        oauthClientId: payload?.oauthClientId !== undefined ? payload.oauthClientId : (clientId || ''),
      }, { probe })
    } catch (error) {
      // Leave the old server untouched: a failed rename must not strand the
      // user with neither name registered.
      rollback()
      throw error
    }
    if (!result || !result.ok) {
      rollback()
      return result
    }
    // Only drop the old registration when it is a different entry. Names are
    // normalized but ids are slugified, so `a.dot` and `a-dot` share one id —
    // unregistering by the old name would delete the entry just written and
    // leave the server silently disabled.
    if (wasEnabled && getConnectorId('user-mcp', oldName) !== getConnectorId('user-mcp', newName)) {
      unregisterConnector('user-mcp', oldName)
    }
  }

  const toolsState = readMcpToolsState()
  const oldKey = `user-mcp::${oldName}`
  const newKey = `user-mcp::${newName}`
  if (toolsState[oldKey] || toolsState[newKey]) {
    const merged = { ...(toolsState[oldKey] || {}), ...(toolsState[newKey] || {}) }
    if (Array.isArray(toolsState[oldKey]?.disabledTools)) merged.disabledTools = toolsState[oldKey].disabledTools
    if (!probe?.ok) {
      delete merged.cachedTools
      delete merged.cachedToolsResolved
    }
    toolsState[newKey] = merged
    delete toolsState[oldKey]
    writeMcpToolsState(toolsState)
  }
  MEMORY_TOOLS_CACHE.delete(oldKey)
  MEMORY_TOOLS_CACHE.delete(newKey)
  for (const source of urls) for (const mode of modes) deleteOAuthRecord(oauthCredentialKey('user-mcp', oldName, source, mode))

  // Keep the whole edited form, not just the name: `/mcps/update` routes a
  // rename here with the same body a plain save sends, so a rename that also
  // edits command/url/args/env/headers must persist those edits — and on an
  // enabled server the patch was already written from them, so storing the old
  // record would silently revert the edit on the next toggle.
  state.userMcps[idx] = userMcpConfig(newName, payload, saved)
  writeState(state)
  return { ok: true, name: newName, previousName: oldName }
}

// ── LSP server registration (cordis.patch.yml → @deepseek-ai/dsh-lsp-stdio) ──
//
// DSH exposes LSP as a capability seam with three packages:
//   @deepseek-ai/dsh-lsp         (service definition, mounted once)
//   @deepseek-ai/dsh-lsp-stdio   (stdio provider, one instance per server)
//   @deepseek-ai/dsh-tool-lsp    (model-facing tool, mounted once)
// Claude plugin marketplaces declare these in the `lspServers` field, whose
// shape (command/args/extensionToLanguage/env) matches dsh-lsp-stdio's
// `servers` table directly, so registration is a straight pass-through.

/**
 * Replicate @deepseek-ai/dsh-subprocess-local's `resolveExecutable` check to
 * test whether a bare command name would be resolvable at DSH load time.
 *
 * Returns the resolved absolute path, or null when no PATH entry satisfies
 * `stat.isFile()` + `X_OK` — the same probe DSH runs when wiring up a
 * stdio LSP provider. Without this pre-flight, registering a server whose
 * binary is missing poisons `cordis.patch.yml`: the loader resolves the
 * package fine, then `lsp-stdio.apply()` rejects the command at load time
 * and the entire DSH plugin tree fails to come up.
 */
function findExecutable(basePath, exts) {
  for (const ext of exts) {
    const candidate = basePath + ext
    try {
      if (!statSync(candidate).isFile()) continue
      accessSync(candidate, fsConstants.X_OK)
      return candidate
    } catch {
      // try next extension candidate
    }
  }
  return null
}

export function resolveCommandPath(command, env = process.env, { cwd } = {}) {
  if (typeof command !== 'string') return null
  const trimmed = command.trim()
  if (!trimmed) return null
  const exts = process.platform === 'win32' && !extname(trimmed)
    ? String(env?.PATHEXT || '.COM;.EXE;.BAT;.CMD').split(';').filter(Boolean)
    : ['']
  if (isAbsolute(trimmed)) return findExecutable(trimmed, exts)
  if (cwd && isDotRelativePath(trimmed)) return findExecutable(resolve(cwd, trimmed), exts)
  if (trimmed.includes('/') || (process.platform === 'win32' && trimmed.includes('\\'))) {
    return null
  }
  const pathEnv = (env && (env.PATH || env.Path)) || ''
  if (!pathEnv) return null
  for (const dir of pathEnv.split(delimiter).filter(Boolean)) {
    const hit = findExecutable(resolve(dir, trimmed), exts)
    if (hit) return hit
  }
  return null
}

export const LSP_CORE_ID = 'lsp-core'
export const LSP_TOOL_ID = 'lsp-tool'
const LSP_DEF_PKG = '@deepseek-ai/dsh-lsp'
const LSP_STDIO_PKG = '@deepseek-ai/dsh-lsp-stdio'
const LSP_TOOL_PKG = '@deepseek-ai/dsh-tool-lsp'

/** Host-side packages that LSP registration depends on (installed into the DSH installation). */
export const LSP_HOST_PACKAGES = [LSP_DEF_PKG, LSP_STDIO_PKG, LSP_TOOL_PKG]

/** Legacy external Claude Code hook bridge package name (used only to migrate old cordis.patch.yml entries). */
const LEGACY_HOOK_BRIDGE_PKG = '@deepseek-ai/dsh-hooks-claude-code'

const NPM_BIN = process.platform === 'win32' ? 'npm.cmd' : 'npm'

/**
 * Locate the running DSH installation's node_modules.
 *
 * A user-started `dsh web` (npx) boots the cordis loader without a
 * `bareModuleBaseUrl`, so bare package names in cordis.patch.yml resolve from
 * the loader's own location — the DSH installation's node_modules, which npm
 * puts under the npx cache (`~/.npm/_npx/<hash>/node_modules` on POSIX,
 * `%LocalAppData%\npm-cache\_npx\<hash>\node_modules` on Windows). We also
 * accept profile and global install trees so other install modes provision
 * host packages (hooks bridge, LSP) into the tree DSH actually loads from.
 */
/** Candidate base installation directories for DeepSeek Harness Desktop across platforms. */
function resolveDesktopCandidateDirs() {
  const dirs = [
    dirname(process.execPath),
    process.env.LOCALAPPDATA && join(process.env.LOCALAPPDATA, 'Programs', 'DeepSeek Harness'),
    join(homedir(), 'AppData', 'Local', 'Programs', 'DeepSeek Harness'),
    '/Applications/DeepSeek Harness.app/Contents/Resources',
    '/opt/DeepSeek Harness/resources',
  ]
  if (process.platform === 'win32') {
    try {
      const regOut = String(execFileSync('reg', ['query', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall', '/s', '/f', 'DeepSeek Harness'], { encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] }))
      const match = regOut.match(/InstallLocation\s+REG_SZ\s+(.+)/i)
      if (match && match[1]) dirs.unshift(match[1].trim())
    } catch {}
  }
  return dirs.filter(Boolean)
}

/**
 * Locate the `node_modules` root containing `@deepseek-ai/dsh-app-boot`.
 *
 * Scans in priority order:
 *   1) $DSH_HOME/profiles/node_modules (shared runtime directory)
 *   2) $DSH_HOME/profiles/<profile>/node_modules (per-profile directory)
 *   2.5) Desktop application bundle resources (Electron app)
 *   3) NODE_PATH (set by npx exec)
 *   4) npm npx cache (_npx/<hash>/node_modules)
 *   5) Global npm install (`npm root -g`)
 */
export function findDshMainNodeModules() {
  const hasLoader = (nm) => existsSync(join(nm, '@deepseek-ai', 'dsh-app-boot'))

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

  // 2.5) Desktop application bundle resources (Electron app)
  for (const base of resolveDesktopCandidateDirs()) {
    for (const sub of [
      join(base, 'resources', 'app.asar.unpacked', 'dsh', 'node_modules'),
      join(base, 'resources', 'app.asar', 'dsh', 'node_modules'),
    ]) {
      try {
        if (existsSync(sub) && hasLoader(sub)) return sub
      } catch {}
    }
  }
  // 3) NODE_PATH (npx exec sets it to the cached install for bin scripts)
  const np = process.env.NODE_PATH
  if (np) {
    for (const p of np.split(/[;:]/).filter(Boolean)) {
      if (hasLoader(p)) return p
    }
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
  return /(?:^|[\\/])[^\\/]+\.asar(?:[\\/]|$)/i.test(String(targetPath || ''))
}

function isInsideDesktopBundle(targetPath) {
  if (!targetPath) return false
  for (const base of resolveDesktopCandidateDirs()) {
    const resourcesDir = basename(base).toLowerCase() === 'resources' ? base : join(base, 'resources')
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

function readInstalledManifest(rootDir, packageName) {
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
  for (const desktopDir of resolveDesktopCandidateDirs()) {
    try {
      const runtimeJsonPath = join(desktopDir, 'resources', 'runtime', 'primary-runtime', 'runtime.json')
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
function semverGt(a, b) {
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
      let url = meta.versionsMap?.[ver]?.dist?.tarball || null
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
      if (!existsSync(join(staging, 'package.json'))) {
        safeRmDir(staging)
        return { ok: false, error: `${name} 解包后缺少 package.json（tarball 可能不完整）`, installed }
      }
      safeRmDir(dest)
      try {
        renameSync(staging, dest)
      } catch {
        copyDir(staging, dest)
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

export function getLspServerId(pluginName, serverName) {
  return `lsp-${slugify(pluginName)}-${slugify(serverName)}`
}

function getLspEntry(pluginName, serverName) {
  const patch = readCordisPatch()
  const id = getLspServerId(pluginName, serverName)
  for (const block of patch) {
    if (block && Array.isArray(block.insert)) {
      const found = block.insert.find((item) => item && item.id === id)
      if (found) return found
    }
  }
  return null
}

function hasLspEntryWithName(patch, pkgName) {
  for (const block of patch) {
    if (block && Array.isArray(block.insert)) {
      if (block.insert.some((item) => item && item.name === pkgName)) return true
    }
  }
  return false
}

function ensureInsertBlock(patch) {
  let block = patch.find((item) => item && Array.isArray(item.insert))
  if (!block) {
    block = { insert: [] }
    patch.push(block)
  }
  return block
}

/** Mount the shared LSP service definition + model tool once (idempotent). */
function ensureLspInfra(patch) {
  const block = ensureInsertBlock(patch)
  if (!hasLspEntryWithName(patch, LSP_DEF_PKG)) {
    block.insert.push({ id: LSP_CORE_ID, name: LSP_DEF_PKG })
  }
  if (!hasLspEntryWithName(patch, LSP_TOOL_PKG)) {
    block.insert.push({ id: LSP_TOOL_ID, name: LSP_TOOL_PKG })
  }
}

/** Read LSP servers declared by an installed plugin (from its manifest copy). */
export function getPluginLspServers(pluginName) {
  const target = installedDir(pluginName)
  if (!existsSync(target)) return []
  return listLspServers(target)
}

/** Register one LSP server into cordis.patch.yml (idempotent). */
export function registerLspServer(pluginName, serverName, serverConfig) {
  const patch = readCordisPatch()
  const id = getLspServerId(pluginName, serverName)
  const pluginRoot = installedDir(pluginName)
  const dataDir = pluginDataDir(pluginName)
  const resolved = substitutePluginRoot(serverConfig || {}, pluginRoot, dataDir)
  const resolvedCmd = resolvePluginCommand(serverConfig?.command, pluginRoot, dataDir)

  if (!resolvedCmd || typeof resolvedCmd !== 'string' || !resolvedCmd.trim()) {
    return { ok: false, active: false, error: `LSP server ${serverName} 缺少有效的 command` }
  }
  if (!resolved.extensionToLanguage || typeof resolved.extensionToLanguage !== 'object' || Object.keys(resolved.extensionToLanguage).length === 0) {
    return { ok: false, active: false, error: `LSP server ${serverName} 缺少 extensionToLanguage 映射` }
  }

  // Pre-flight: refuse to write the patch entry when the binary cannot be
  // resolved. DSH's lsp-stdio provider calls `resolveExecutable` at load
  // time and throws if the command is missing — that exception aborts the
  // entire plugin tree. Returning here keeps DSH bootable and surfaces a
  // concrete remediation hint to the caller (UI / install result).
  if (!resolveCommandPath(resolvedCmd, process.env, { cwd: pluginRoot })) {
    return {
      ok: false,
      active: false,
      error: `LSP server ${serverName} 注册失败：未找到可执行文件 "${resolvedCmd}"。` +
        `请先安装并确保其在 PATH 中（常见做法：npm install -g ${resolvedCmd}），` +
        `然后在管理页点击「更新」重新注册。`,
    }
  }

  ensureLspInfra(patch)

  const block = ensureInsertBlock(patch)
  block.insert = block.insert.filter((item) => item && item.id !== id)

  const serverEntry = {
    command: resolvedCmd,
    extensionToLanguage: resolved.extensionToLanguage,
  }
  if (Array.isArray(resolved.args) && resolved.args.length > 0) serverEntry.args = resolved.args
  if (resolved.env && typeof resolved.env === 'object' && Object.keys(resolved.env).length > 0) serverEntry.env = resolved.env
  if (resolved.initializationOptions != null) serverEntry.initializationOptions = resolved.initializationOptions
  if (resolved.configuration != null) serverEntry.configuration = resolved.configuration

  block.insert.push({
    id,
    name: LSP_STDIO_PKG,
    config: { servers: { [serverName]: serverEntry } },
  })

  writeCordisPatch(patch)
  return { ok: true, active: true }
}

/** Remove a plugin's LSP server entries; reclaim shared infra when unused. */
export function unregisterPluginLsp(pluginName) {
  const patch = readCordisPatch()
  const prefix = `lsp-${slugify(pluginName)}-`
  let changed = false
  for (const block of patch) {
    if (block && Array.isArray(block.insert)) {
      const before = block.insert.length
      block.insert = block.insert.filter((item) => !(item && typeof item.id === 'string' && item.id.startsWith(prefix)))
      if (block.insert.length !== before) changed = true
    }
  }

  if (changed) {
    const hasAnyServer = patch.some((block) => block && Array.isArray(block.insert) && block.insert.some((item) => item && item.name === LSP_STDIO_PKG))
    if (!hasAnyServer) {
      for (const block of patch) {
        if (block && Array.isArray(block.insert)) {
          block.insert = block.insert.filter((item) => !(item && (item.id === LSP_CORE_ID || item.id === LSP_TOOL_ID)))
        }
      }
    }
    const cleaned = patch.filter((item) => !item || !Array.isArray(item.insert) || item.insert.length > 0)
    writeCordisPatch(cleaned)
  }

  return { ok: true, active: false }
}

/** Register every LSP server of an installed plugin. */
export function registerPluginLsp(pluginName) {
  const servers = getPluginLspServers(pluginName)
  const results = []
  for (const s of servers) {
    results.push(registerLspServer(pluginName, s.name, s))
  }
  return results
}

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
function registerPluginHooksSync(pluginName) {
  const target = installedDir(pluginName)
  const dataDir = pluginDataDir(pluginName)
  const compiled = compileResolvedHooks(target, readPluginManifest(target), dataDir)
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

/** Active state for one LSP server of an installed plugin. */
export function isLspActive(pluginName, serverName) {
  return !!getLspEntry(pluginName, serverName)
}

/**
 * LSP servers this process has already auto-activated via `installedDetails`.
 * Once a server is auto-registered, we never auto-register it again, even if
 * it later disappears from the patch — the user manually removing the entry
 * (e.g. to disable the LSP without uninstalling the plugin) must be honored.
 */
const autoActivatedLspServers = new Set()

export function toggleConnector(pluginName, connectorName, enabled, { canEnable } = {}) {
  if (!enabled) return unregisterConnector(pluginName, connectorName, { keepDefinition: true })
  const saved = readMcpToolsState()[`${pluginName}::${connectorName}`]
  const rememberDefinition = Boolean(
    saved?.savedConnectorDefinition || saved?.savedConnectorTemplate || saved?.savedOAuthRemoteConfig,
  )
  return enableConnector(pluginName, connectorName, undefined, { pluginOwned: true, rememberDefinition, canEnable })
}

function savedConnectorDefinition(pluginName, connectorName) {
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

function cleanOAuthProbeError(err) {
  const raw = String(err || '').trim()
  const marker = /MCP error -32000:\s*Connection closed[：:]\s*/i
  const match = marker.exec(raw)
  if (match) return raw.slice(match.index + match[0].length).trim() || raw
  return raw.replace(/^无法启动\s+.+?:\s+(?!\/\/)/, '').trim() || raw
}

export async function verifyConnectorAuth(pluginName, connectorName, payload, { pluginOwned = pluginName !== 'user-mcp' } = {}) {
  const definition = connectorDefinition(pluginName, connectorName, payload, pluginOwned)
  const { transport, url } = definition
  const isOAuthRemote = transport !== 'stdio' && url && isOAuthMode(definition.oauth)
  const probeOnly = payload?.probeOnly === true
  if (isOAuthRemote && !probeOnly) {
    payload = { ...payload, ...definition }
    try {
      if (pluginOwned) rememberPluginOAuthUrls(pluginName, connectorName, url)
      saveCustomOAuthClient(pluginName, connectorName, payload)
      let session
      session = beginOAuthVerification(pluginName, connectorName, { ...payload, url }, {
        pluginOwned,
        onFinished: (result) => {
          if (!session?.cancelled) setRemoteVerification(pluginName, connectorName, payload, result.ok === true)
        },
      })
      const result = await Promise.race([
        completeOAuthVerification(session),
        new Promise((resolve) => setTimeout(() => resolve({ pending: true, sessionId: session.id, status: session.status, message: session.message || '正在准备 OAuth 授权…' }), 250)),
      ])
      if (!session.cancelled && !result.pending) setRemoteVerification(pluginName, connectorName, payload, result.ok === true)
      return { ...result, server: connectorName, transport: 'http', endpoint: url, statusCode: result.statusCode ?? result.status }
    } catch (error) {
      return { ok: false, message: error.message, server: connectorName, transport: 'http', endpoint: url }
    }
  }

  const started = Date.now()
  if (isOAuthRemote && probeOnly) {
    const credKey = oauthCredentialKey(pluginName, connectorName, url, definition.oauth)
    const oauthRecord = readOAuthRecord(credKey)
    const missingClient = definition.oauth === 'custom' && (
      !oauthRecord?.customClient ||
      oauthRecord.customClient.client_id !== definition.oauthClientId ||
      (payload?.oauthClientSecret && oauthRecord.customClient.client_secret !== payload.oauthClientSecret)
    )
    if (!(oauthRecord.tokens?.access_token || oauthRecord.tokens?.refresh_token) || missingClient) {
      return {
        ok: false,
        mode: 'probe',
        authExpired: true,
        message: OAUTH_EXPIRED_MESSAGE,
        server: connectorName,
        transport: 'http',
        endpoint: url,
        status: 401,
        statusCode: 401,
        duration: 0,
      }
    }
  }

  const probe = await probeConnectorDefinition(pluginName, connectorName, definition, MCP_AUTH_TIMEOUT_MS)
  const errorMessage = probe.error ? (isOAuthRemote ? cleanOAuthProbeError(probe.error) : probe.error) : null
  const authExpired = isOAuthRemote && probe.authExpired === true
  if (!probeOnly && transport !== 'stdio') {
    setRemoteVerification(pluginName, connectorName, definition, !probe.error)
  }
  return {
    ok: !probe.error,
    ...(probeOnly ? { mode: 'probe' } : {}),
    ...(authExpired ? { authExpired: true } : {}),
    message: errorMessage || 'MCP 连接和工具列表验证通过',
    server: connectorName,
    transport,
    endpoint: url || definition.command || '',
    status: !probe.error ? (probe.status || 200) : (authExpired ? 401 : probe.status),
    duration: Date.now() - started,
    ...(Array.isArray(probe.tools) ? { toolsCount: probe.tools.length } : {}),
  }
}

function connectorTemplateDefinition(pluginName, connectorName, payload = {}, pluginOwned = pluginName !== 'user-mcp') {
  const target = pluginOwned ? installedDir(pluginName) : ''
  const found = (pluginOwned && getPluginConnectors(target).find(c => c.name === connectorName)) || {}
  const transport = connectorTransport(payload.transport || payload.type || found.type, payload.url ?? found.url, payload.command ?? found.command)
  const headers = new Map()
  const headerSource = (payload?.headers && typeof payload.headers === 'object' && !Array.isArray(payload.headers))
    ? payload.headers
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

function connectorDefinition(pluginName, connectorName, payload = {}, pluginOwned = pluginName !== 'user-mcp') {
  const rawTpl = connectorTemplateDefinition(pluginName, connectorName, payload, pluginOwned)
  const target = pluginOwned ? installedDir(pluginName) : ''
  const dataDir = pluginOwned ? pluginDataDir(pluginName) : ''
  const resolved = substitutePluginRoot(rawTpl, target, dataDir)
  if (resolved.transport === 'stdio') {
    resolved.command = resolvePluginCommand(rawTpl.command, target, dataDir)
    const resolvedCwd = resolvePluginCwd(rawTpl.cwd, target, dataDir, {
      command: rawTpl.command,
      args: rawTpl.args,
    })
    if (resolvedCwd) resolved.cwd = resolvedCwd
    else delete resolved.cwd
    if (pluginOwned) resolved.env = pluginRuntimeEnv(pluginName, target, resolved.env, true)
  } else {
    delete resolved.cwd
  }
  return resolved
}

function oauthConnectorRegistration(pluginName, connectorName, definition) {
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

const ACTIVE_PLUGIN_PROBES = new Map()

function trackPluginProbe(pluginName, connectorName, run) {
  if (!pluginName) return run(undefined)
  const controller = new AbortController()
  let probes = ACTIVE_PLUGIN_PROBES.get(pluginName)
  if (!probes) {
    probes = new Set()
    ACTIVE_PLUGIN_PROBES.set(pluginName, probes)
  }
  const entry = { connectorName, controller, settled: null }
  entry.settled = (async () => run(controller.signal))().finally(() => {
    probes.delete(entry)
    if (probes.size === 0 && ACTIVE_PLUGIN_PROBES.get(pluginName) === probes) {
      ACTIVE_PLUGIN_PROBES.delete(pluginName)
    }
  })
  probes.add(entry)
  return entry.settled
}

export function cancelActivePluginProbes(pluginName, connectorName) {
  const probes = ACTIVE_PLUGIN_PROBES.get(pluginName)
  if (!probes || probes.size === 0) return []
  const batch = []
  for (const entry of probes) {
    if (!connectorName || entry.connectorName === connectorName) {
      entry.controller.abort()
      batch.push(entry.settled)
    }
  }
  return batch
}

async function abortPluginConnectorProbes(pluginName, connectorName) {
  // Background warm-up probes spawn stdio processes whose cwd may be inside the
  // plugin directory; abort and await process exit before removing or replacing it.
  while (true) {
    const batch = cancelActivePluginProbes(pluginName, connectorName)
    if (batch.length === 0) break
    await Promise.allSettled(batch)
  }
}

async function probeConnectorDefinition(pluginName, connectorName, definition, timeout) {
  return trackPluginProbe(pluginName, connectorName, (signal) => {
    if (definition.transport === 'stdio') {
      return definition.command
        ? queryStdioToolsList(definition.command, definition.args, definition.env, { cwd: definition.cwd, signal })
        : { tools: [], error: '未配置有效的 stdio 启动命令 (command)' }
    }
    if (!/^https?:\/\//i.test(definition.url || '')) return { tools: [], error: '缺少有效的服务 URL' }
    if (isOAuthMode(definition.oauth)) {
      return queryOAuthHttpToolsList(pluginName, connectorName, definition, timeout, signal)
    }
    return queryHttpToolsList(definition.url, definition.headers, timeout, signal)
  })
}

export async function probeConnectorAuth(pluginName, connectorName, payload, { pluginOwned, definition: prebuiltDefinition } = {}) {
  const definition = prebuiltDefinition || connectorDefinition(pluginName, connectorName, payload, pluginOwned)
  if (definition.oauth === 'custom' && definition.url) {
    const key = oauthCredentialKey(pluginName, connectorName, definition.url, 'custom')
    const client = readOAuthRecord(key)?.customClient
    if (!client || client.client_id !== definition.oauthClientId ||
      (payload?.oauthClientSecret && client.client_secret !== payload.oauthClientSecret)) {
      return { ok: false, error: '请先点击「登录并连接」完成 OAuth 授权' }
    }
  }
  const probe = await probeConnectorDefinition(pluginName, connectorName, definition, MCP_AUTH_TIMEOUT_MS)
  return { ...probe, definition, ok: !probe.error }
}

export function probeUserMcpUpdate(oldName, newName, payload) {
  // The editor may have just authorized the renamed draft. Otherwise an
  // unchanged sign-in still belongs to the existing name until rename commits.
  const newRecord = oldName !== newName && isOAuthMode(payload.oauth) && payload.url
    ? readOAuthRecord(oauthCredentialKey('user-mcp', newName, payload.url.trim(), payload.oauth))
    : null
  return probeConnectorAuth('user-mcp', newRecord?.tokens ? newName : oldName, payload)
}

const MCP_ACTIVATIONS = new Map()

export async function enableConnector(pluginName, connectorName, payload, options = {}) {
  const key = `${pluginName}::${connectorName}`
  const attempt = Symbol()
  MCP_ACTIVATIONS.set(key, attempt)
  const input = payload ?? savedConnectorDefinition(pluginName, connectorName) ?? {}
  try {
    const definition = connectorDefinition(pluginName, connectorName, input, options.pluginOwned)
    const toolsState = readMcpToolsState()
    const savedState = toolsState[key]
    const hasCachedTools = savedState?.cachedToolsResolved === true
      || (Array.isArray(savedState?.cachedTools) && savedState.cachedTools.length > 0)
    if (options.reuseStdioCache !== false && hasCachedTools && definition.transport === 'stdio') {
      const stdioMatch = savedState?.verifiedStdioConfig === stdioConfigFingerprint(definition)
      const hasCmd = Boolean(definition.command && resolveCommandPath(definition.command, process.env, definition.cwd ? { cwd: definition.cwd } : undefined))
      if (stdioMatch && hasCmd) {
        if (MCP_ACTIVATIONS.get(key) !== attempt || options.canEnable?.() === false) {
          return { ok: false, error: 'MCP 配置或开关已变更，请刷新后重试' }
        }
        return saveConnectorAuth(pluginName, connectorName, input, {
          ...options,
          probe: { ok: true, tools: savedState.cachedTools || [], definition },
        })
      }
    }

    const probe = await probeConnectorAuth(pluginName, connectorName, input, { ...options, definition })
    if (MCP_ACTIVATIONS.get(key) !== attempt || options.canEnable?.() === false) {
      return { ok: false, error: 'MCP 配置或开关已变更，请刷新后重试' }
    }
    if (!probe.ok) {
      if (definition.transport === 'http' && (probe.status === 401 || probe.status === 403 || isOAuthExpiredError(probe.error))) {
        setRemoteVerification(pluginName, connectorName, definition, false)
      }
      return { ok: false, error: probe.error, ...(probe.authExpired ? { authExpired: true } : {}) }
    }
    return saveConnectorAuth(pluginName, connectorName, input, { ...options, probe })
  } finally {
    if (MCP_ACTIVATIONS.get(key) === attempt) MCP_ACTIVATIONS.delete(key)
  }
}

export function saveConnectorAuth(pluginName, connectorName, payload, { pluginOwned = pluginName !== 'user-mcp', rememberDefinition = true, probe } = {}) {
  const definition = probe?.definition || connectorDefinition(pluginName, connectorName, payload, pluginOwned)
  const { transport, url, oauth } = definition
  const isStdio = transport === 'stdio'
  let registration = definition
  if (pluginOwned) {
    const previousRemote = remoteConfigFromEntry(getConnectorEntry(pluginName, connectorName)?.config)
    rememberPluginOAuthUrls(pluginName, connectorName, !isStdio && isOAuthMode(oauth) ? url : null, previousRemote?.url)
  }
  if (!isStdio && isOAuthMode(oauth)) {
    saveCustomOAuthClient(pluginName, connectorName, payload)
    registration = oauthConnectorRegistration(pluginName, connectorName, definition)
  }
  const result = registerConnector(pluginName, connectorName, registration)
  if (result.ok) {
    const key = `${pluginName}::${connectorName}`
    const state = readMcpToolsState()
    const prevEntryJson = state[key] ? JSON.stringify(state[key]) : null
    const saved = state[key] ||= {}
    if (pluginOwned && !isOAuthMode(oauth)) {
      if (rememberDefinition) {
        saved.savedConnectorDefinition = definition
        saved.savedConnectorTemplate = connectorTemplateDefinition(pluginName, connectorName, payload, pluginOwned)
      }
      saved.pluginConnectorOwned = true
    } else {
      delete saved.savedConnectorDefinition
      delete saved.savedConnectorTemplate
    }
    const remote = remoteConfigFromEntry(registration)
    if (remote) saved.savedOAuthRemoteConfig = remote
    else delete saved.savedOAuthRemoteConfig
    if (!isStdio) {
      delete saved.verifiedStdioConfig
      const fingerprint = remoteConfigFingerprint(remote || definition)
      if (probe?.ok) saved.verifiedRemoteConfig = fingerprint
      else if (saved.verifiedRemoteConfig !== fingerprint) saved.verifiedRemoteConfig = null
    } else {
      delete saved.verifiedRemoteConfig
      const stdioFingerprint = stdioConfigFingerprint(definition)
      if (probe?.ok) saved.verifiedStdioConfig = stdioFingerprint
      else if (saved.verifiedStdioConfig !== stdioFingerprint) saved.verifiedStdioConfig = null
    }
    if (probe?.ok) {
      saved.cachedTools = probe.tools
      saved.cachedToolsResolved = true
    } else {
      delete saved.cachedTools
      delete saved.cachedToolsResolved
    }
    if (JSON.stringify(saved) !== prevEntryJson) writeMcpToolsState(state)
    MEMORY_TOOLS_CACHE.delete(key)
    // A probe still running against the old configuration must not be reused.
    MCP_TOOLS_INFLIGHT.delete(key)
  }
  return result
}

/** MCP Tools Cache & State store */
const MCP_TOOLS_STATE_PATH = () => join(dshHome(), '.mcp-tools-state.json')
let MCP_TOOLS_STATE_CACHE = null

function cloneMcpToolsEntry(v) {
  return v && typeof v === 'object' ? structuredClone(v) : v
}

function cloneMcpToolsState(state) {
  const out = {}
  for (const [k, v] of Object.entries(state || {})) {
    out[k] = cloneMcpToolsEntry(v)
  }
  return out
}

export function readMcpToolsState() {
  const file = MCP_TOOLS_STATE_PATH()
  let stat
  try {
    stat = statSync(file)
  } catch {
    MCP_TOOLS_STATE_CACHE = null
    return {}
  }
  if (
    MCP_TOOLS_STATE_CACHE
    && MCP_TOOLS_STATE_CACHE.file === file
    && MCP_TOOLS_STATE_CACHE.mtimeMs === stat.mtimeMs
    && MCP_TOOLS_STATE_CACHE.ctimeMs === stat.ctimeMs
    && MCP_TOOLS_STATE_CACHE.size === stat.size
  ) {
    return cloneMcpToolsState(MCP_TOOLS_STATE_CACHE.state)
  }
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8')) || {}
    const cached = cloneMcpToolsState(parsed)
    MCP_TOOLS_STATE_CACHE = { file, mtimeMs: stat.mtimeMs, ctimeMs: stat.ctimeMs, size: stat.size, state: cached }
    return cloneMcpToolsState(cached)
  } catch {
    MCP_TOOLS_STATE_CACHE = null
    return {}
  }
}

export function writeMcpToolsState(state, { required = false } = {}) {
  try {
    const file = MCP_TOOLS_STATE_PATH()
    mkdirSync(dirname(file), { recursive: true })
    const nextState = cloneMcpToolsState(state)
    writeFileSync(file, JSON.stringify(nextState), 'utf8')
    try {
      const stat = statSync(file)
      MCP_TOOLS_STATE_CACHE = { file, mtimeMs: stat.mtimeMs, ctimeMs: stat.ctimeMs, size: stat.size, state: nextState }
    } catch {
      MCP_TOOLS_STATE_CACHE = null
    }
  } catch (error) {
    if (required) throw error
  }
}

function rememberPluginOAuthUrls(pluginName, connectorName, ...urls) {
  const key = `${pluginName}::${connectorName}`
  const state = readMcpToolsState()
  const entry = state[key] || {}
  const history = new Set(Array.isArray(entry.oauthUrls) ? entry.oauthUrls : [])
  const size = history.size
  for (const url of [...urls, entry.savedOAuthRemoteConfig?.url]) {
    if (typeof url === 'string' && url.trim()) history.add(url)
  }
  if (history.size !== size) {
    state[key] = { ...entry, oauthUrls: [...history], ...(pluginName === 'user-mcp' ? { pluginOAuthOwned: true } : {}) }
    // Record ownership before a verification child can write the credential.
    writeMcpToolsState(state, { required: true })
  }
}

export function getDisabledTools(pluginName, connectorName) {
  const state = readMcpToolsState()
  const key = `${pluginName}::${connectorName}`
  return Array.isArray(state[key]?.disabledTools) ? state[key].disabledTools : []
}

export function setToolDisabled(pluginName, connectorName, toolName, disabled) {
  const state = readMcpToolsState()
  const key = `${pluginName}::${connectorName}`
  if (!state[key]) state[key] = {}
  const list = new Set(Array.isArray(state[key].disabledTools) ? state[key].disabledTools : [])
  if (disabled) {
    list.add(toolName)
  } else {
    list.delete(toolName)
  }
  state[key].disabledTools = Array.from(list)
  writeMcpToolsState(state)

  return state[key].disabledTools
}

const MCP_STARTUP_TIMEOUT_MS = 180000
const MCP_TOOLS_TIMEOUT_MS = 60000
const MCP_AUTH_TIMEOUT_MS = 8000
const STDERR_TAIL_BYTES = 8192

/** Use the same MCP transport as DSH, including Windows command shim resolution. */
export async function queryStdioToolsList(cmd, args, extraEnv = {}, options = {}) {
  const externalSignal = options?.signal
  if (externalSignal?.aborted) {
    return { tools: [], error: 'MCP 探测已取消' }
  }
  const [{ Client }, { StdioClientTransport }, { ErrorCode }] = await Promise.all([
    import('@modelcontextprotocol/sdk/client/index.js'),
    import('@modelcontextprotocol/sdk/client/stdio.js'),
    import('@modelcontextprotocol/sdk/types.js'),
  ])
  if (externalSignal?.aborted) return { tools: [], error: 'MCP 探测已取消' }
  // Windows treats env names case-insensitively. Normalize before merging so
  // an explicit Path/PATH overrides both the parent and the SDK default.
  const env = process.platform === 'win32'
    ? Object.fromEntries([...Object.entries(process.env), ...Object.entries(extraEnv)].map(([key, value]) => [key.toUpperCase(), value]))
    : { ...process.env, ...extraEnv }
  const transport = new StdioClientTransport({
    command: cmd,
    args: Array.isArray(args) ? args : [],
    env,
    ...(options?.cwd ? { cwd: options.cwd } : {}),
    stderr: 'pipe',
  })
  const client = new Client({ name: 'universal-plugin-hub', version: '1.0.0' })
  // The SDK starts cleanup itself if initialization fails. Wait for the same
  // close operation in finally before returning the probe result.
  const close = transport.close.bind(transport)
  let closing
  transport.close = () => closing ??= close()

  let stderr = ''
  transport.stderr?.setEncoding('utf8').on('data', (chunk) => {
    stderr = (stderr + chunk).slice(-STDERR_TAIL_BYTES)
  })
  const onAbort = () => { void transport.close().catch(() => {}) }
  externalSignal?.addEventListener('abort', onAbort, { once: true })
  const combineSignal = (timeoutSignal) => (externalSignal ? AbortSignal.any([timeoutSignal, externalSignal]) : timeoutSignal)

  let phase = '启动'
  let timeout = MCP_STARTUP_TIMEOUT_MS
  let timeoutSignal = AbortSignal.timeout(timeout)
  let signal = combineSignal(timeoutSignal)
  try {
    await client.connect(transport, { timeout, signal })
    phase = '工具解析'
    timeout = MCP_TOOLS_TIMEOUT_MS
    timeoutSignal = AbortSignal.timeout(timeout)
    signal = combineSignal(timeoutSignal)
    return { tools: await listMcpTools(client, { timeout, signal }), error: null }
  } catch (error) {
    const message = error?.message || String(error)
    const detail = stderr.trim().split('\n').filter(Boolean).slice(-2).join(' ')
    const reason = externalSignal?.aborted
      ? 'MCP 探测已取消'
      : timeoutSignal.aborted || error?.code === ErrorCode.RequestTimeout
        ? `MCP ${phase}超时（${timeout / 1000} 秒）`
        : phase === '启动' ? `无法启动 ${cmd}: ${message}` : message
    return { tools: [], error: detail ? `${reason}：${detail}` : reason }
  } finally {
    externalSignal?.removeEventListener('abort', onAbort)
    await transport.close()
  }
}

async function listMcpTools(client, options) {
  const tools = []
  if (!client.getServerCapabilities()?.tools) return tools
  const cursors = new Set()
  let cursor
  do {
    const result = await client.listTools(cursor === undefined ? undefined : { cursor }, options)
    tools.push(...result.tools)
    cursor = result.nextCursor
    if (cursor === undefined) return tools
    if (cursors.has(cursor)) throw new Error('MCP 服务返回了重复的工具分页游标')
    cursors.add(cursor)
  } while (true)
}

async function connectHttpAndFetchTools(
  url,
  { headers, authProvider } = {},
  timeout = MCP_TOOLS_TIMEOUT_MS,
  externalSignal,
) {
  if (externalSignal?.aborted) return { tools: [], error: 'MCP 探测已取消' }
  const timeoutSignal = AbortSignal.timeout(timeout)
  const signal = externalSignal ? AbortSignal.any([timeoutSignal, externalSignal]) : timeoutSignal
  let transport
  let requestTimeoutCode
  try {
    const [{ Client }, { StreamableHTTPClientTransport }, { ErrorCode }] = await Promise.all([
      import('@modelcontextprotocol/sdk/client/index.js'),
      import('@modelcontextprotocol/sdk/client/streamableHttp.js'),
      import('@modelcontextprotocol/sdk/types.js'),
    ])
    requestTimeoutCode = ErrorCode.RequestTimeout
    signal.throwIfAborted()
    transport = new StreamableHTTPClientTransport(new URL(url), {
      requestInit: { headers: headers || {} },
      ...(authProvider ? { authProvider } : {}),
      fetch: (input, init) => fetch(input, {
        ...init, signal: init?.signal ? AbortSignal.any([signal, init.signal]) : signal,
      }),
    })
    const client = new Client({ name: 'universal-plugin-hub', version: '1.0.0' })
    await client.connect(transport, { timeout, signal })
    const tools = await listMcpTools(client, { timeout, signal })
    return { tools, error: null, status: 200 }
  } catch (error) {
    const status = Number.isInteger(error?.code) && error.code >= 400 && error.code <= 599 ? error.code : undefined
    const authExpired = !!authProvider && !signal.aborted && (error?.oauthAuthRequired === true || isOAuthExpiredError(error))
    const message = externalSignal?.aborted
      ? 'MCP 探测已取消'
      : timeoutSignal.aborted || (requestTimeoutCode !== undefined && error?.code === requestTimeoutCode) || error?.name === 'TimeoutError'
        ? `连接或解析 MCP 工具超时（${timeout / 1000} 秒）`
        : authExpired
          ? OAUTH_EXPIRED_MESSAGE
          : status === 401 || status === 403 ? `MCP 服务返回 HTTP ${status}，请检查 Headers 或 OAuth 授权`
            : status ? `MCP 服务返回 HTTP ${status}`
            : `连接或解析 MCP 工具失败：${error.message}`
    return { tools: [], error: message, status, ...(authExpired ? { authExpired: true } : {}) }
  } finally {
    if (transport?.sessionId && !signal.aborted) await transport.terminateSession().catch(() => {})
    await transport?.close().catch(() => {})
  }
}

async function queryHttpToolsList(url, headers, timeout = MCP_TOOLS_TIMEOUT_MS, externalSignal) {
  return connectHttpAndFetchTools(url, { headers }, timeout, externalSignal)
}

function createNonInteractiveOAuthProvider(remote, recordState) {
  const persist = (mutator) => {
    const next = { ...recordState.record }
    if (!mutator(next)) return
    recordState.record = next
    recordState.writer?.write(next)
  }
  const hasSecret = Boolean(recordState.record?.customClient?.client_secret)
  const callback = recordState.record?.clientInformation?.redirect_uris?.[0]
    || `http://localhost:${Number(remote.oauth?.callbackPort) || 0}/callback`
  const clientMetadata = {
    client_name: 'DeepSeek Harness',
    client_uri: 'https://www.deepseek.com/harness/',
    redirect_uris: [callback],
    grant_types: ['authorization_code', 'refresh_token'],
    response_types: ['code'],
    token_endpoint_auth_method: hasSecret ? 'client_secret_post' : 'none',
    ...(remote.oauth?.scope ? { scope: remote.oauth.scope } : {}),
  }
  const authError = () => Object.assign(new Error(OAUTH_EXPIRED_MESSAGE), { oauthAuthRequired: true })
  return {
    get redirectUrl() { return callback },
    get clientMetadata() { return clientMetadata },
    clientInformation() {
      const rec = recordState.record
      if (remote.oauth?.mode === 'custom') {
        const clientId = remote.oauth.clientId || rec?.customClient?.client_id
        if (!clientId) return undefined
        return rec?.clientInformation?.client_id === clientId
          ? { ...rec.clientInformation, ...rec.customClient, client_id: clientId }
          : { ...rec?.customClient, client_id: clientId }
      }
      return rec?.clientInformation
    },
    saveClientInformation(info) {
      if (JSON.stringify(recordState.record?.clientInformation) === JSON.stringify(info)) return
      persist((next) => { next.clientInformation = info; return true })
    },
    tokens() { return recordState.record?.tokens },
    saveTokens(tokens) {
      if (JSON.stringify(recordState.record?.tokens) === JSON.stringify(tokens)) return
      persist((next) => { next.tokens = tokens; return true })
    },
    codeVerifier() { return recordState.record?.codeVerifier || '' },
    saveCodeVerifier() {},
    discoveryState() { return recordState.record?.discovery },
    saveDiscoveryState(discovery) {
      if (JSON.stringify(recordState.record?.discovery) === JSON.stringify(discovery)) return
      persist((next) => { next.discovery = discovery; return true })
    },
    invalidateCredentials(scope) {
      if (scope === 'tokens') {
        expireOAuthTokens(remote.credentialKey, recordState.record.tokens, recordState.writer)
        recordState.record = { ...recordState.record, tokens: undefined }
        return
      }
      persist((next) => {
        let changed = false
        if (scope === 'all' && 'tokens' in next) { delete next.tokens; changed = true }
        if ((scope === 'all' || scope === 'client') && 'clientInformation' in next) { delete next.clientInformation; changed = true }
        if ((scope === 'all' || scope === 'client' || scope === 'discovery') && 'discovery' in next) { delete next.discovery; changed = true }
        if ((scope === 'all' || scope === 'verifier') && 'codeVerifier' in next) { delete next.codeVerifier; changed = true }
        return changed
      })
    },
    redirectToAuthorization() {
      // The SDK can fall back to interactive authorization after a temporary
      // failure at the token endpoint, even when the refresh token is valid.
      if (recordState.record.tokens?.refresh_token) throw new Error('OAuth 凭证刷新失败，请稍后重试。')
      throw authError()
    },
  }
}

async function queryOAuthHttpToolsList(pluginName, connectorName, definition, timeout = MCP_TOOLS_TIMEOUT_MS, externalSignal) {
  const { url, headers, oauth, oauthClientId, oauthCallbackPort, oauthScope } = definition
  const remote = oauthRuntimeConfig({
    url,
    headers,
    credentialKey: oauthCredentialKey(pluginName, connectorName, url, oauth),
    oauth: { mode: oauth, clientId: oauthClientId, callbackPort: Number(oauthCallbackPort) || null, scope: oauthScope },
  })
  const writer = openOAuthRecordWriter(remote.credentialKey)
  const initial = readOAuthRecord(remote.credentialKey)
  if (!writer || (!initial?.tokens?.access_token && !initial?.tokens?.refresh_token)) {
    writer?.close()
    return { tools: [], error: OAUTH_EXPIRED_MESSAGE, authExpired: true }
  }
  const recordState = { record: { ...initial }, writer }
  try {
    const result = await connectHttpAndFetchTools(
      remote.url,
      { headers: remote.headers, authProvider: createNonInteractiveOAuthProvider(remote, recordState) },
      timeout,
      externalSignal,
    )
    if (result.authExpired) {
      expireOAuthTokens(remote.credentialKey, recordState.record.tokens, writer)
      const { tokens } = readOAuthRecord(remote.credentialKey)
      if (tokens?.access_token || tokens?.refresh_token) return { tools: [], error: 'OAuth 凭证已更新，请重试连接。' }
    }
    return result
  } finally {
    writer.close()
  }
}

const MEMORY_TOOLS_CACHE = new Map()
const MCP_TOOLS_INFLIGHT = new Map()

export async function fetchConnectorTools(pluginName, connectorName, forceFresh = false) {
  const key = `${pluginName}::${connectorName}`
  const inflight = MCP_TOOLS_INFLIGHT.get(key)
  // A caller asking for a fresh probe must never be served a background
  // probe's stale answer (e.g. right after the user fixed a bad URL).
  if (inflight && !(forceFresh && !inflight.forceFresh)) return inflight.promise
  const entry = { forceFresh, promise: null }
  entry.promise = discoverConnectorTools(pluginName, connectorName, forceFresh, () => MCP_TOOLS_INFLIGHT.get(key) === entry)
  MCP_TOOLS_INFLIGHT.set(key, entry)
  try {
    const result = await entry.promise
    // A failure is transient; remembering it with no expiry pinned the UI to
    // "解析失败" until the process restarted.
    if (MCP_TOOLS_INFLIGHT.get(key) === entry) {
      if (result.ok === false || result.stale) MEMORY_TOOLS_CACHE.delete(key)
      else MEMORY_TOOLS_CACHE.set(key, { tools: result.tools || [], ok: result.ok, message: result.message })
    }
    return result
  } finally {
    if (MCP_TOOLS_INFLIGHT.get(key) === entry) MCP_TOOLS_INFLIGHT.delete(key)
  }
}

async function discoverConnectorTools(pluginName, connectorName, forceFresh, isCurrent) {
  const key = `${pluginName}::${connectorName}`
  const state = readMcpToolsState()
  const disabledTools = Array.isArray(state[key]?.disabledTools) ? state[key].disabledTools : []
  const entry = getConnectorEntry(pluginName, connectorName)
  const remote = remoteConfigFromEntry(entry?.config) || (!entry ? state[key]?.savedOAuthRemoteConfig : null)
  if (oauthConnectorStatus(pluginName, connectorName, remote, state).authExpired) {
    return { ok: false, authExpired: true, tools: [], disabledTools, message: OAUTH_EXPIRED_MESSAGE }
  }

  if (!forceFresh && MEMORY_TOOLS_CACHE.has(key)) {
    const mem = MEMORY_TOOLS_CACHE.get(key)
    return { ok: mem.ok !== false, cached: true, tools: mem.tools || [], disabledTools, ...(mem.message ? { message: mem.message } : {}) }
  }

  const cached = state[key]?.cachedTools || []
  const hasCachedTools = cached.length > 0 || state[key]?.cachedToolsResolved === true
  const inactiveStandalone = pluginName === 'user-mcp' && !entry
  if (hasCachedTools && (!forceFresh || inactiveStandalone)) return { ok: true, cached: true, tools: cached, disabledTools }
  if (inactiveStandalone) return { ok: false, tools: [], disabledTools, message: 'MCP 服务未启用' }

  const definition = connectorDefinition(pluginName, connectorName,
    entry ? { ...entry.config, ...remoteConfigFromEntry(entry.config) } : savedConnectorDefinition(pluginName, connectorName))
  const probe = await probeConnectorDefinition(pluginName, connectorName, definition)
  const probeError = probe.error
  // A response from the previous registration must not replace the current cache.
  const sameRegistration = isCurrent() && JSON.stringify(getConnectorEntry(pluginName, connectorName)) === JSON.stringify(entry)
  if (!probeError) {
    if (sameRegistration) {
      cacheConnectorTools(key, probe.tools)
      if (entry && definition.transport === 'http') setRemoteVerification(pluginName, connectorName, definition, true)
    }
    return { ok: true, tools: probe.tools, disabledTools }
  }
  const authFailure = probe.status === 401 || probe.status === 403 || probe.statusCode === 401 || probe.statusCode === 403
    || isOAuthExpiredError(probe.error) || /\bHTTP 403\b/i.test(String(probe.error || ''))
  if (entry && definition.transport === 'http' && sameRegistration && authFailure) {
    setRemoteVerification(pluginName, connectorName, definition, false)
  }
  if (probe.authExpired && sameRegistration) {
    return { ok: false, authExpired: true, tools: [], disabledTools, message: OAUTH_EXPIRED_MESSAGE }
  }

  // A probe that never reached the server is an error, not an empty tool list;
  // reporting ok:true with an empty list made the UI claim the server exposes
  // no tools. A cached list is different: it is still usable, and surfacing it
  // as an error replaced the whole row (and its toggles) with a failure notice.
  if (hasCachedTools) return { ok: true, stale: true, tools: cached, disabledTools, message: probeError }
  return { ok: false, tools: [], disabledTools, message: probeError }
}

function cacheConnectorTools(key, tools) {
  // A probe started before an uninstall can finish afterwards; writing then
  // resurrects the removed plugin's tool table for the next install of the
  // same name.
  const owner = key.slice(0, key.indexOf('::'))
  if (owner !== 'user-mcp' && !readState().plugins.some((p) => p.name === owner)) return
  const state = readMcpToolsState()
  const prev = state[key]
  const unchanged = prev?.cachedToolsResolved === true
    && JSON.stringify(prev.cachedTools || []) === JSON.stringify(tools || [])
  if (!unchanged) {
    state[key] = { ...prev, cachedTools: tools, cachedToolsResolved: true }
    writeMcpToolsState(state)
  }
  MEMORY_TOOLS_CACHE.set(key, { tools })
}

function warmInstalledConnectorTools(pluginName, connectors, record, epoch = currentPluginEpoch(pluginName)) {
  const canEnable = () => currentPluginEpoch(pluginName) === epoch && readState().plugins.some(item =>
    item.name === pluginName && item.sourceId === record.sourceId && item.installedAt === record.installedAt && item.enabled !== false)
  for (const connector of connectors) {
    const entry = getConnectorEntry(pluginName, connector.name)
    const saved = readMcpToolsState()[`${pluginName}::${connector.name}`]
    if (!connectorRequiresAuth(connector) && !saved?.savedConnectorDefinition && !saved?.savedConnectorTemplate && !saved?.savedOAuthRemoteConfig) {
      // Installation stays responsive. DSH watches the profile patch and loads
      // the connector once its background probe succeeds.
      void enableConnector(pluginName, connector.name, connector, { pluginOwned: true, rememberDefinition: false, reuseStdioCache: false, canEnable }).catch(() => {})
    } else if (entry) {
      void fetchConnectorTools(pluginName, connector.name, true).catch(() => {})
    }
  }
}

export function isScanDirRegistered(path) {
  const state = readState()
  const target = (path || '').replace(/\\/g, '/').toLowerCase().replace(/\/+$/, '')
  const plugin = state.plugins.find((p) => {
    const pPath = join(installedDir(p.name), 'skills').replace(/\\/g, '/').toLowerCase().replace(/\/+$/, '')
    return pPath === target
  })
  return plugin ? plugin.enabled !== false : existsSync(path)
}

function ensureSkillFrontmatter(content, skillName, description) {
  const desc = description || skillName
  if (content.startsWith('---')) {
    const end = content.indexOf('---', 3)
    if (end > 0) {
      const yamlStr = content.slice(3, end)
      let extra = ''
      if (!/^\s*name\s*:/m.test(yamlStr)) {
        extra += `name: ${skillName}\n`
      }
      if (!/^\s*description\s*:/m.test(yamlStr)) {
        extra += `description: ${desc}\n`
      }
      if (!/^\s*user-invocable\s*:/m.test(yamlStr)) {
        extra += `user-invocable: true\n`
      }
      if (extra) {
        return `---\n${extra}${yamlStr.trim()}\n---` + content.slice(end + 3)
      }
      return content
    }
  }
  return `---\nname: ${skillName}\ndescription: ${desc}\nuser-invocable: true\n---\n\n` + content
}

/**
 * Synchronize all skills from an installed plugin into $DSH_HOME/skills.
 * This ensures DSH Desktop's @deepseek-ai/dsh-skill-filesystem discovers them
 * natively and hot-reloads them into the composer's "/" slash command menu.
 */
export async function syncPluginSkillsToDsh(pluginName, shouldSync = () => true, { repairOnly = false } = {}) {
  const target = installedDir(pluginName)
  const pluginSkillsDir = join(target, 'skills')
  if (!existsSync(pluginSkillsDir)) return []

  const dshSkills = dshSkillsDir()
  mkdirSync(dshSkills, { recursive: true })

  const keepExisting = path => !shouldSync() || isUploadedSkillTarget(path)
  const candidates = []
  for (const entry of readdirSync(pluginSkillsDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue
    const srcSkillDir = join(pluginSkillsDir, entry.name)
    if (!existsSync(join(srcSkillDir, 'SKILL.md'))) continue
    candidates.push({ name: entry.name, srcSkillDir, destSkillDir: join(dshSkills, entry.name) })
  }

  const synced = []
  if (repairOnly) {
    for (const item of candidates) {
      if (await replaceManagedDirAsync(item.srcSkillDir, item.destSkillDir, keepExisting, true, { allowTrash: true })) {
        synced.push(item.name)
      }
      await yieldToHost()
    }
    return synced
  }

  const settled = await Promise.allSettled(candidates.map(async (item) => {
    if (await replaceManagedDirAsync(item.srcSkillDir, item.destSkillDir, keepExisting, false, { allowTrash: true, deferCleanup: true })) {
      synced.push(item.name)
    }
  }))
  const rejected = settled.find((item) => item.status === 'rejected')
  if (rejected) throw rejected.reason
  return synced
}

async function hasMatchingSkillCopy(source, destination) {
  try {
    // A link must still be repaired, even if its target currently matches.
    if (!(await lstat(destination)).isDirectory()) return false
    const [entries, copies] = await Promise.all([source, destination].map(path => readdir(path, { withFileTypes: true })))
    const existing = new Map(copies.map(entry => [entry.name, entry]))
    if (entries.length !== existing.size) return false
    for (const entry of entries) {
      const other = existing.get(entry.name)
      const from = join(source, entry.name)
      const to = join(destination, entry.name)
      if (entry.isDirectory()) {
        if (!other?.isDirectory() || !(await hasMatchingSkillCopy(from, to))) return false
        continue
      }
      if (!entry.isFile() || !other?.isFile()) return false
      if (process.platform !== 'win32') {
        const [sourceStat, copyStat] = await Promise.all([stat(from), stat(to)])
        if ((sourceStat.mode & 0o777) !== (copyStat.mode & 0o777)) return false
      }
      const [original, copy] = await Promise.all([readFile(from), readFile(to)])
      if (!original.equals(copy)) return false
    }
    return true
  } catch {
    return false
  }
}

const PLUGIN_LOCKS = new Map()
const SOURCE_LOCKS = new Map()
const PLUGIN_EPOCHS = new Map()

function pluginLockKey(pluginName) {
  return pluginName == null ? '' : String(pluginName).toLowerCase()
}

function currentPluginEpoch(pluginName) {
  return PLUGIN_EPOCHS.get(pluginLockKey(pluginName)) || 0
}

function bumpPluginEpoch(pluginName) {
  const key = pluginLockKey(pluginName)
  const next = (PLUGIN_EPOCHS.get(key) || 0) + 1
  PLUGIN_EPOCHS.set(key, next)
  return next
}

async function acquireKeyedLock(locks, key, fn) {
  if (!key) return fn()
  const prior = locks.get(key)
  let release
  const current = new Promise((resolve) => { release = resolve })
  locks.set(key, current)
  try {
    if (prior) await prior
    return await fn()
  } finally {
    if (locks.get(key) === current) locks.delete(key)
    release()
  }
}

/**
 * Serialize lifecycle operations on the same plugin while running immediately
 * when the lock is idle so startup repair reaches its first fs attempt synchronously.
 */
export function withPluginLock(pluginName, fn) {
  return acquireKeyedLock(PLUGIN_LOCKS, pluginLockKey(pluginName), fn)
}

/**
 * Serialize source-level mutations (clone, refresh, uninstall-source, install/update).
 * Always acquire after withPluginLock when both locks are required.
 */
export function withSourceLock(sourceId, fn) {
  return acquireKeyedLock(SOURCE_LOCKS, sourceId, fn)
}

async function retryManagedDirOperation(operation, destination) {
  for (let attempt = 0; ; attempt++) {
    try {
      return await operation()
    } catch (err) {
      // Windows can keep a deleted directory name reserved until the last
      // handle closes. Keep retries scoped to directory cleanup and creation.
      const insideDestination = !destination || !err.path || isSameOrInsidePath(err.path, destination)
      if (process.platform !== 'win32' || attempt >= 5 || !insideDestination ||
        ![undefined, 'lstat', 'stat', 'scandir', 'unlink', 'rmdir', 'rm', 'mkdir', 'rename'].includes(err.syscall) ||
        !['EPERM', 'EACCES', 'EBUSY', 'ENOTEMPTY'].includes(err.code)) throw err
      await delay(50 * 2 ** attempt)
    }
  }
}

export async function removeManagedDirAsync(dir, options) {
  return retryManagedDirOperation(() => removeManagedDir(dir, options), dir)
}

async function clearDirContentsBestEffort(dir) {
  let entries
  try { entries = await readdir(dir, { withFileTypes: true }) } catch { return }
  for (const entry of entries) {
    const child = join(dir, entry.name)
    try {
      removeManagedDir(child, { allowTrash: true, deferCleanup: true })
    } catch (err) {
      if (entry.isDirectory() && ['EPERM', 'EACCES', 'EBUSY', 'ENOTEMPTY'].includes(err?.code)) {
        await clearDirContentsBestEffort(child)
      }
    }
  }
}

async function copyFileOverwritingLocked(srcPath, dstPath) {
  try {
    await copyFile(srcPath, dstPath)
  } catch (err) {
    if (process.platform === 'win32' && ['EPERM', 'EACCES', 'EBUSY'].includes(err?.code) && quarantineFileToTrash(dstPath)) {
      await copyFile(srcPath, dstPath)
      return
    }
    throw err
  }
}

/**
 * Mirror `from` onto an existing `to` directory without removing `to` itself.
 * Required on Windows when an active child process (e.g. a stdio MCP server)
 * holds `to` as its working directory and blocks directory rename/rmdir.
 */
async function syncDirInPlaceAsync(from, to, { excludeNames = null } = {}) {
  mkdirSync(to, { recursive: true })
  const srcEntries = await readdir(from, { withFileTypes: true })
  const copiedNames = new Set()

  for (const entry of srcEntries) {
    if (excludeNames?.has(entry.name)) continue
    copiedNames.add(entry.name)
    const srcPath = join(from, entry.name)
    const dstPath = join(to, entry.name)

    let existingStat = null
    try { existingStat = await lstat(dstPath) } catch {}

    if (entry.isDirectory()) {
      if (existingStat && !existingStat.isDirectory()) {
        try { await unlink(dstPath) } catch { removeManagedDir(dstPath, { allowTrash: true, deferCleanup: true }) }
      }
      await syncDirInPlaceAsync(srcPath, dstPath, { excludeNames })
    } else if (entry.isSymbolicLink()) {
      if (existingStat) {
        try { removeManagedDir(dstPath, { allowTrash: true, deferCleanup: true }) } catch {}
      }
      try {
        await symlink(await readlink(srcPath), dstPath)
      } catch {
        let targetStat = null
        try { targetStat = await stat(srcPath) } catch {}
        if (targetStat?.isDirectory()) {
          await syncDirInPlaceAsync(srcPath, dstPath, { excludeNames })
        } else if (targetStat) {
          await copyFileOverwritingLocked(srcPath, dstPath)
        }
      }
    } else {
      if (existingStat?.isDirectory()) {
        removeManagedDir(dstPath, { allowTrash: true, deferCleanup: true })
      }
      await copyFileOverwritingLocked(srcPath, dstPath)
    }
  }

  let dstEntries = []
  try { dstEntries = await readdir(to, { withFileTypes: true }) } catch {}
  for (const entry of dstEntries) {
    if (copiedNames.has(entry.name) || excludeNames?.has(entry.name)) continue
    const dstPath = join(to, entry.name)
    try {
      removeManagedDir(dstPath, { allowTrash: true, deferCleanup: true })
    } catch (err) {
      if (process.platform === 'win32' && ['EPERM', 'EACCES', 'EBUSY', 'ENOTEMPTY'].includes(err?.code)) {
        if (entry.isDirectory()) await clearDirContentsBestEffort(dstPath)
        else quarantineFileToTrash(dstPath)
      } else {
        throw err
      }
    }
  }
}

export async function replaceManagedDirAsync(from, to, keepExisting, repairOnly = false, { allowTrash = false, deferCleanup = false, excludeNames = null, inPlaceFallback = false } = {}) {
  return retryManagedDirOperation(async () => {
    if (keepExisting?.(to)) return false
    if (repairOnly) {
      if (await hasMatchingSkillCopy(from, to)) return true
      if (keepExisting?.(to)) return false
    }
    try {
      removeManagedDir(to, { allowTrash, deferCleanup })
    } catch (err) {
      if (inPlaceFallback && ['EPERM', 'EACCES', 'EBUSY', 'ENOTEMPTY'].includes(err?.code) && existsSync(to)) {
        await syncDirInPlaceAsync(from, to, { excludeNames })
        return true
      }
      throw err
    }
    await copyDirAsync(from, to, { excludeNames })
    return true
  }, to)
}

/**
 * Remove a plugin's skills from $DSH_HOME/skills upon uninstall or disabling.
 */
function pathMayExist(targetPath) {
  try {
    if (lstatSync(targetPath, { throwIfNoEntry: false })) return true
    return existsSync(targetPath)
  } catch {
    return true
  }
}

function skillOwnedByOtherEnabledPlugin(pluginName, skillName, plugins = readState().plugins) {
  for (const rec of plugins || []) {
    if (!rec || rec.name === pluginName || rec.enabled === false) continue
    const otherSkillDir = join(installedDir(rec.name), 'skills', skillName)
    if (existsSync(join(otherSkillDir, 'SKILL.md')) || existsSync(join(otherSkillDir, 'skill.md'))) {
      return true
    }
  }
  return false
}

export async function removePluginSkillsFromDsh(pluginName, { allowQuarantine = true, preserveOtherEnabled = true, deferCleanup = false } = {}) {
  const target = installedDir(pluginName)
  const pluginSkillsDir = join(target, 'skills')
  const dshSkills = dshSkillsDir()
  if (!existsSync(dshSkills)) return []

  const otherEnabledPlugins = preserveOtherEnabled
    ? (readState().plugins || []).filter((rec) => rec && rec.name !== pluginName && rec.enabled !== false)
    : []
  const targets = []
  if (existsSync(pluginSkillsDir)) {
    for (const entry of readdirSync(pluginSkillsDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue
      const destSkillDir = join(dshSkills, entry.name)
      if (isUploadedSkillTarget(destSkillDir)) continue
      if (preserveOtherEnabled && skillOwnedByOtherEnabledPlugin(pluginName, entry.name, otherEnabledPlugins)) continue
      if (pathMayExist(destSkillDir)) targets.push({ name: entry.name, dest: destSkillDir })
    }
  }

  // Older installs may have exposed the compiled subagent hub separately.
  const subagentHubDir = join(dshSkills, `${pluginName}-agents`)
  if (!isUploadedSkillTarget(subagentHubDir) && pathMayExist(subagentHubDir)) {
    targets.push({ name: `${pluginName}-agents`, dest: subagentHubDir })
  }

  const removed = []
  const settled = await Promise.allSettled(targets.map(async ({ name, dest }) => {
    const didRemove = await retryManagedDirOperation(() => {
      if (isUploadedSkillTarget(dest)) return false
      removeManagedDir(dest, { allowTrash: allowQuarantine, deferCleanup })
      return true
    }, dest)
    if (didRemove) removed.push(name)
  }))
  const rejected = settled.find((item) => item.status === 'rejected')
  if (rejected) {
    rejected.reason.removedSkills = removed
    throw rejected.reason
  }
  return removed
}

/**
 * Sync all installed and enabled plugins into $DSH_HOME/skills.
 * Called at boot or after configuration change.
 */
export async function syncAllInstalledSkillsToDsh() {
  const state = readState()
  const dshSkills = dshSkillsDir()
  mkdirSync(dshSkills, { recursive: true })

  const results = {}
  for (const plugin of state.plugins || []) {
    if (plugin.enabled === false) continue
    results[plugin.name] = await withPluginLock(plugin.name, async () => {
      const stillEnabled = () => readState().plugins.some(current =>
        current.name === plugin.name && current.installedAt === plugin.installedAt && current.enabled !== false)
      if (!stillEnabled()) return []
      return syncPluginSkillsToDsh(plugin.name, stillEnabled, { repairOnly: true })
    })
  }
  return results
}

/**
 * Install a plugin from the marketplace into the installed tree.
 * Returns a result summary for the UI.
 */
const marketplaceInstalls = new Set()
const activePluginUpdates = new Set()

export async function installPlugin(options) {
  const { pluginName } = options
  const lockKey = pluginLockKey(pluginName)
  if (marketplaceInstalls.has(lockKey)) {
    throw Object.assign(new Error(`插件 ${pluginName} 正在安装`), { status: 409 })
  }
  if (activePluginUpdates.has(lockKey)) {
    throw Object.assign(new Error(`插件 ${pluginName} 正在更新`), { status: 409 })
  }
  marketplaceInstalls.add(lockKey)
  bumpPluginEpoch(pluginName)
  cancelActivePluginProbes(pluginName)
  try {
    return await withPluginLock(pluginName, () => installMarketplacePluginUnlocked(options))
  } finally {
    marketplaceInstalls.delete(lockKey)
  }
}

async function installMarketplacePluginUnlocked(options) {
  return withSourceLock(options.sourceId, () => installMarketplacePluginFromSourceLocked(options))
}

/** Return true when at least one declared LSP server passes pre-flight resolution. */
function canRegisterAnyLsp(pluginRoot, dataDir, servers) {
  for (const s of servers) {
    const resolved = substitutePluginRoot(s || {}, pluginRoot, dataDir)
    const resolvedCmd = resolvePluginCommand(s?.command, pluginRoot, dataDir)
    if (!resolvedCmd || typeof resolvedCmd !== 'string' || !resolvedCmd.trim()) continue
    if (!resolved.extensionToLanguage || typeof resolved.extensionToLanguage !== 'object' || Object.keys(resolved.extensionToLanguage).length === 0) continue
    if (resolveCommandPath(resolvedCmd, process.env, { cwd: pluginRoot })) return true
  }
  return false
}

/** Return true when installing/updating this plugin may mutate cordis.patch.yml. */
function installMayWriteCordisPatch(pluginName, dir, row, target, prevConnectors, initialEnabled) {
  const incomingManifest = mergeManifestWithRow(readPluginManifest(dir), row)
  const incomingConnectors = listConnectors(dir, incomingManifest)
  if (prevConnectors.some((name) => !incomingConnectors.some((c) => c.name === name))) return true
  if (hasLegacyHookBridgeEntry(pluginName)) return true

  const dataDir = pluginDataDir(pluginName)
  if (existsSync(target)) {
    if (listLspServers(target).length > 0) return true
    if (!initialEnabled && prevConnectors.length > 0) return true
  }
  if (!initialEnabled) return false

  return canRegisterAnyLsp(dir, dataDir, listLspServers(dir, incomingManifest))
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

  const { dir } = await materializePlugin(sourceId, pluginName, row.source, {
    refresh: effectiveRefresh,
    sourcePulled,
    allowStaleFallback,
  })
  const target = installedDir(pluginName)

  // Reinstalling must not inherit the previous copy's registrations: skills it
  // no longer ships and MCP servers it dropped would otherwise stay visible.
  await abortPluginConnectorProbes(pluginName)
  const prevConnectors = existsSync(target) ? getPluginConnectors(target).map((c) => c.name) : []
  if (installMayWriteCordisPatch(pluginName, dir, row, target, prevConnectors, initialEnabled)) {
    loadCordisPatch(cordisPatchPath())
  }

  try {
    return await materializeAndRegisterPlugin({ sourceId, pluginName, row, dir, target, installed, prevConnectors, initialEnabled })
  } catch (error) {
    if (!installed) await rollbackFreshInstall(pluginName, target)
    throw error
  }
}

function isPureSkillPackage(target, manifest) {
  return (
    listPrompts(target, manifest).length === 0 &&
    listConnectors(target, manifest).length === 0 &&
    listHooks(target, manifest).length === 0 &&
    listLspServers(target, manifest).length === 0 &&
    listAgents(target, manifest).length === 0 &&
    resolvePluginCommandEntries(target, manifest).entries.length === 0
  )
}

function canMoveTopLevelSkillDir(target, skillDir, manifestOrPure) {
  const isPure = typeof manifestOrPure === 'boolean'
    ? manifestOrPure
    : isPureSkillPackage(target, manifestOrPure)
  if (!isPure) return false
  if (resolve(dirname(skillDir)) !== resolve(target)) return false
  for (const name of ['SKILL.md', 'skill.md']) {
    const skillMdPath = join(skillDir, name)
    if (!existsSync(skillMdPath)) continue
    try {
      return !/\$\{(?:CLAUDE_PLUGIN_ROOT|PLUGIN_ROOT)\}|\$(?:CLAUDE_PLUGIN_ROOT|PLUGIN_ROOT)\b/.test(readFileSync(skillMdPath, 'utf8'))
    } catch {
      return false
    }
  }
  return false
}

async function mirrorSkillDir(target, skillDir, dest, pureSkill) {
  if (resolve(dest) === resolve(skillDir)) return
  if (!existsSync(dest) && canMoveTopLevelSkillDir(target, skillDir, pureSkill)) {
    try {
      renameSync(skillDir, dest)
      return
    } catch {}
  }
  await copyDirAsync(skillDir, dest)
}

async function materializeAndRegisterPlugin({ sourceId, pluginName, row, dir, target, installed, prevConnectors, initialEnabled }) {
  if (existsSync(target)) {
    await removePluginSkillsFromDsh(pluginName, { allowQuarantine: true, preserveOtherEnabled: true, deferCleanup: true })
  }

  // Idempotent reinstall: clear the previous copy first (with in-place Windows fallback when locked by a live child process cwd).
  await replaceManagedDirAsync(dir, target, undefined, false, { deferCleanup: true, inPlaceFallback: true, excludeNames: new Set(['.git']) })

  // Persist marketplace-declared components into the installed copy's manifest
  // when `strict: false` or when absent on disk, preserving any existing
  // `.codex-plugin/plugin.json` / root `plugin.json` metadata.
  const existingDiskManifest = readPluginManifest(target)
  const keysToPersist = MARKETPLACE_COMPONENT_KEYS.filter((k) =>
    row[k] !== undefined && (row.strict === false || !existingDiskManifest || existingDiskManifest[k] === undefined))
  if (keysToPersist.length > 0) {
    const manifestDir = join(target, '.claude-plugin')
    mkdirSync(manifestDir, { recursive: true })
    const manifestPath = join(manifestDir, 'plugin.json')
    let installedManifest = existingDiskManifest && typeof existingDiskManifest === 'object' ? { ...existingDiskManifest } : {}
    try {
      if (existsSync(manifestPath)) installedManifest = { ...installedManifest, ...JSON.parse(readFileSync(manifestPath, 'utf8')) }
    } catch {
      // ignore malformed existing manifest
    }
    if (!installedManifest.name) installedManifest.name = row.name
    if (!installedManifest.version && row.version) installedManifest.version = row.version
    if (!installedManifest.description && row.description) installedManifest.description = row.description
    if (row.strict !== undefined) installedManifest.strict = row.strict
    for (const k of keysToPersist) installedManifest[k] = row[k]
    writeFileSync(manifestPath, JSON.stringify(installedManifest, null, 2), 'utf8')
  }

  // Ensure skills/ directory exists
  const skillsDir = join(target, 'skills')
  mkdirSync(skillsDir, { recursive: true })

  // Codex / Agent Plugins manifests may declare `skills: ["."]` or custom paths outside skills/.
  const NON_SKILL_COPY_DIRS = new Set([
    'skills', 'commands', 'agents', '.agents', '.claude-plugin', '.codex-plugin', '.well-known',
    'hooks', 'prompts', 'mcp', 'lsp', 'scripts', 'server', 'node_modules', '.git', 'assets', 'docs',
  ])
  const installedManifest = readPluginManifest(target)
  const rootSkillMd = ['SKILL.md', 'skill.md'].map((f) => join(target, f)).find(existsSync)
  const pureSkill = !rootSkillMd && isPureSkillPackage(target, installedManifest)
  const declaredSkills = installedManifest?.skills
  const skillPaths = typeof declaredSkills === 'string'
    ? (isDotRelativePath(declaredSkills) ? [declaredSkills] : [])
    : (Array.isArray(declaredSkills) ? declaredSkills.filter((p) => typeof p === 'string' && isDotRelativePath(p)) : [])
  for (const path of skillPaths) {
    const root = resolvePluginSpecPath(target, path)
    if (!root || !existsSync(root) || resolve(root) === resolve(skillsDir)) continue
    if (statSync(root).isFile()) {
      const base = basename(root)
      if (/^skill\.md$/i.test(base)) {
        const parent = dirname(root)
        if (resolve(parent) !== resolve(target)) {
          const dest = join(skillsDir, basename(parent))
          await mirrorSkillDir(target, parent, dest, pureSkill)
        }
      } else if (/\.md$/i.test(base) && !['README.md', 'CONTRIBUTING.md', 'LICENSE.md', 'CHANGELOG.md'].includes(base)) {
        const skillName = base.replace(/\.md$/i, '')
        const singleDir = join(skillsDir, skillName)
        if (!existsSync(singleDir)) {
          mkdirSync(singleDir, { recursive: true })
          const rawContent = readFileSync(root, 'utf8')
          writeFileSync(join(singleDir, 'SKILL.md'), ensureSkillFrontmatter(rawContent, skillName), 'utf8')
        }
      }
      continue
    }
    const dirs = existsSync(join(root, 'SKILL.md')) || existsSync(join(root, 'skill.md'))
      ? [root]
      : readdirSync(root, { withFileTypes: true })
          .filter((e) => e.isDirectory() && !NON_SKILL_COPY_DIRS.has(e.name) && !e.name.startsWith('.'))
          .map((e) => join(root, e.name))
    for (const dir of dirs) {
      if (resolve(dir) === resolve(target)) continue // handled as a root skill below
      if (!existsSync(join(dir, 'SKILL.md')) && !existsSync(join(dir, 'skill.md'))) continue
      const dest = join(skillsDir, basename(dir))
      await mirrorSkillDir(target, dir, dest, pureSkill)
    }
  }

  // 1. Mirror commands/ (nested subdirs, manifest string/array/object paths & inline commands) into skills/
  const { entries: commandEntries } = resolvePluginCommandEntries(target, installedManifest)
  for (const cmd of commandEntries) {
    const cmdSkillDir = join(skillsDir, cmd.name)
    if (existsSync(cmdSkillDir)) continue
    if (cmd.filePath) {
      if (/^skill\.md$/i.test(basename(cmd.filePath))) {
        mkdirSync(cmdSkillDir, { recursive: true })
        await copyDirAsync(dirname(cmd.filePath), cmdSkillDir)
      } else {
        mkdirSync(cmdSkillDir, { recursive: true })
        const rawContent = readFileSync(cmd.filePath, 'utf8')
        const formatted = ensureSkillFrontmatter(rawContent, cmd.name, cmd.description)
        writeFileSync(join(cmdSkillDir, 'SKILL.md'), formatted, 'utf8')
      }
    } else if (typeof cmd.content === 'string') {
      mkdirSync(cmdSkillDir, { recursive: true })
      const formatted = ensureSkillFrontmatter(cmd.content, cmd.name, cmd.description)
      writeFileSync(join(cmdSkillDir, 'SKILL.md'), formatted, 'utf8')
    }
  }

  // 2. If the plugin has a root SKILL.md, mirror it into skills/<pluginName>/SKILL.md
  if (rootSkillMd) {
    const rootSkillDir = join(skillsDir, pluginName)
    if (!existsSync(rootSkillDir)) {
      mkdirSync(rootSkillDir, { recursive: true })
      // Keep relative scripts/references/assets usable when DSH copies the skill.
      for (const entry of readdirSync(target, { withFileTypes: true })) {
        if (entry.isDirectory() && !['skills', '.git', 'node_modules'].includes(entry.name)) await copyDirAsync(join(target, entry.name), join(rootSkillDir, entry.name))
        else if (entry.isFile()) copyFileSync(join(target, entry.name), join(rootSkillDir, entry.name))
      }
      const rawContent = readFileSync(rootSkillMd, 'utf8')
      const formatted = ensureSkillFrontmatter(rawContent, pluginName)
      writeFileSync(join(rootSkillDir, 'SKILL.md'), formatted, 'utf8')
    }
  }

  // 2.5. Skill directories beside a root SKILL.md belong to that one skill.
  // Only expand them when the package has no root skill of its own.
  try {
    if (!rootSkillMd) for (const entry of readdirSync(target, { withFileTypes: true })) {
      if (
        entry.isDirectory() &&
        entry.name !== 'skills' &&
        entry.name !== 'commands' &&
        entry.name !== 'agents' &&
        entry.name !== '.agents' &&
        entry.name !== 'node_modules' &&
        entry.name !== '.git'
      ) {
        const sMd = join(target, entry.name, 'SKILL.md')
        if (existsSync(sMd) && !existsSync(join(skillsDir, entry.name))) {
          const subDir = join(skillsDir, entry.name)
          await mirrorSkillDir(target, join(target, entry.name), subDir, pureSkill)
        }
      }
    }
  } catch {}

  // 4. Compile Claude Agents into a clean Subagents Hub Skill (task-level specialized delegates)
  const agents = listAgents(target)
  const validAgents = []
  const convertErrors = []

  for (const agent of agents) {
    const text = agent.raw || readAgentYaml(target, agent.file)
    const parsed = parseAgentDefinition(pluginName, agent.file, text)
    if (parsed?.error) {
      convertErrors.push(parsed.error)
    } else if (parsed) {
      validAgents.push(parsed)
      // Also generate individual skill for direct user invocation and model task-delegation
      const agentSkillDir = join(skillsDir, parsed.name)
      mkdirSync(agentSkillDir, { recursive: true })
      const agentSkillContent = ensureSkillFrontmatter(
        `# ${parsed.displayName || parsed.name}\n\n` +
        `Specialized subagent from **${pluginName}**.\n\n` +
        `${parsed.description}\n\n` +
        `## Autonomous Subagent Delegation\n` +
        `When delegating a task to this specialized agent using the \`subagent\` tool:\n\n` +
        '```markdown\n' +
        parsed.instructions + '\n' +
        '```\n',
        parsed.name,
        parsed.description
      )
      writeFileSync(join(agentSkillDir, 'SKILL.md'), agentSkillContent, 'utf8')
    }
  }

  let subagentsHub = null
  if (validAgents.length > 0) {
    subagentsHub = compileSubagentsHubSkill(pluginName, row.displayName || pluginName, validAgents, skillsDir)
  }

  // Ensure all SKILL.md in skills/ have valid frontmatter with name: and expanded runtime vars
  const dataDir = pluginDataDir(pluginName)
  for (const entry of readdirSync(skillsDir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      const skillFile = join(skillsDir, entry.name, 'SKILL.md')
      const altSkillFile = join(skillsDir, entry.name, 'skill.md')
      if (!existsSync(skillFile) && existsSync(altSkillFile)) copyFileSync(altSkillFile, skillFile)
      if (existsSync(skillFile)) {
        const raw = readFileSync(skillFile, 'utf8')
        const fixed = expandPluginVars(ensureSkillFrontmatter(raw, entry.name), target, dataDir)
        if (fixed !== raw) {
          writeFileSync(skillFile, fixed, 'utf8')
        }
      }
    }
  }

  // Clean any legacy preset directories left by prior versions
  cleanupLegacyPresets(pluginName)

  const skills = listSkills(target)
  const prompts = listPrompts(target)
  const connectors = listConnectors(target)
  const hooks = listHooks(target)

  // Sync skills and subagent delegates to DSH native skills directory when enabled.
  if (initialEnabled && existsSync(skillsDir)) {
    await syncPluginSkillsToDsh(pluginName)
  }

  // Auto-register and connect any MCP connectors defined in the plugin that do NOT require auth and have valid URLs/commands.
  const pluginConnectors = getPluginConnectors(target)
  if (installed) {
    // The new copy may ship different tools behind an unchanged command/URL.
    const toolsState = readMcpToolsState()
    let changed = false
    for (const connector of pluginConnectors) {
      const key = `${pluginName}::${connector.name}`
      MEMORY_TOOLS_CACHE.delete(key)
      MCP_TOOLS_INFLIGHT.delete(key)
      const saved = toolsState[key]
      if (!saved) continue
      for (const field of ['cachedTools', 'cachedToolsResolved', 'verifiedStdioConfig', 'verifiedRemoteConfig']) {
        if (Object.hasOwn(saved, field)) {
          delete saved[field]
          changed = true
        }
      }
    }
    if (changed) writeMcpToolsState(toolsState, { required: true })
  }

  const lspServers = listLspServers(target)
  const lspErrors = []
  withCordisPatchBatch(() => {
    for (const name of prevConnectors) {
      if (!pluginConnectors.some((c) => c.name === name)) unregisterConnector(pluginName, name)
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
      for (const r of registerPluginLsp(pluginName)) {
        if (!r.ok && r.error) lspErrors.push(r.error)
      }

      // Register the plugin's Claude/Codex hooks into DSH via the hooks bridge.
      // The bridge package was pre-provisioned by the hub's `apply()`; this is a
      // single patch write.
      registerPluginHooksSync(pluginName)
    } else {
      for (const c of pluginConnectors) {
        toggleConnector(pluginName, c.name, false)
      }
      unregisterPluginHooks(pluginName)
    }
  })

  const record = {
    id: `${sourceId}/${pluginName}`,
    sourceId,
    name: pluginName,
    displayName: row.displayName || pluginName,
    description: row.description || '',
    author: row.author ?? null,
    enabled: initialEnabled,
    installedAt: Date.now(),
    skillCount: skills.length,
    agentCount: agents.length,
    promptCount: prompts.length,
    connectorCount: connectors.length,
    hookCount: hooks.length,
    lspServerCount: lspServers.length,
    version: readInstalledVersion(target) ?? row.version ?? null,
  }
  // Materialization can overlap edits to other plugins and to standalone MCPs.
  const latest = readState()
  latest.plugins = [...latest.plugins.filter((p) => p.name !== pluginName), record]
  writeState(latest)
  invalidateParserCaches()

  if (initialEnabled) {
    warmInstalledConnectorTools(pluginName, pluginConnectors, record)
  }

  return {
    ok: true,
    plugin: record,
    skills: skills.map((s) => s.command),
    subagents: validAgents,
    converted: validAgents,
    subagentsHub,
    connectors: connectors.map((c) => c.name),
    lspServers: lspServers.map((s) => s.name),
    lspErrors: lspErrors.length > 0 ? lspErrors : undefined,
    convertErrors,
    droppedFields: [],
    restartRequired: false,
  }
}

function readAgentYaml(target, file) {
  const candidates = [
    join(target, 'agents', file),
    join(target, '.agents', file),
    join(target, '.claude-plugin', 'agents', file),
    join(target, file),
    join(target, '.well-known', file),
  ]
  for (const p of candidates) {
    if (existsSync(p)) {
      try {
        return readFileSync(p, 'utf8')
      } catch {}
    }
  }
  return ''
}

function readInstalledVersion(target) {
  const manifest = readPluginManifest(target)
  return manifest?.version
}

/** Uninstall: remove copy, unregister scan dir, clean legacy presets and connectors. */
export async function uninstallPlugin(pluginName) {
  bumpPluginEpoch(pluginName)
  cancelActivePluginProbes(pluginName)
  return withPluginLock(pluginName, () => uninstallPluginUnlocked(pluginName))
}

async function uninstallPluginUnlocked(pluginName) {
  const sharedNamespace = pluginName === 'user-mcp'
  const standaloneIds = () => new Set([
    ...(readState().userMcps || []).map(mcp => mcp.name),
    ...standaloneOAuthConnectorNames(),
  ].map(name => getConnectorId(pluginName, name)))
  const stopVerifications = () => {
    const claimed = sharedNamespace ? standaloneIds() : new Set()
    return cancelPluginOAuthVerifications(pluginName, name => !claimed.has(getConnectorId(pluginName, name)))
  }
  let stopping = stopVerifications()
  while (stopping) {
    await stopping
    stopping = stopVerifications()
  }
  await abortPluginConnectorProbes(pluginName)
  const target = installedDir(pluginName)
  await removePluginSkillsFromDsh(pluginName, { allowQuarantine: true, preserveOtherEnabled: true })
  const prefix = `${pluginName}::`
  const priorToolsState = readMcpToolsState()
  const declared = new Map((existsSync(target) ? getPluginConnectors(target) : []).map(c => [c.name, c.url]))
  // Standalone definitions and in-flight sign-ins take precedence in the
  // shared namespace. Other cached entries are eligible only with provenance.
  const claimed = sharedNamespace ? standaloneIds() : new Set()
  const cachedNames = Object.entries(priorToolsState)
    .filter(([key, saved]) => key.startsWith(prefix) && (!sharedNamespace || saved?.pluginOAuthOwned || saved?.pluginConnectorOwned))
    .map(([key]) => key.slice(prefix.length))
  const ownedNames = new Set()
  for (const name of new Set([...declared.keys(), ...cachedNames])) {
    if (claimed.has(getConnectorId(pluginName, name))) continue
    const saved = priorToolsState[prefix + name]
    const entry = getConnectorEntry(pluginName, name)
    if (sharedNamespace && entry && entry.config?.serverName !== name) continue
    const remote = remoteConfigFromEntry(entry?.config)
    const ownsRegistration = remote && remote.credentialKey === oauthCredentialKey(pluginName, name, remote.url, remote.oauth)
    if (sharedNamespace && remote && !ownsRegistration) continue
    if (sharedNamespace && !entry && !saved?.pluginOAuthOwned && !saved?.pluginConnectorOwned) continue
    ownedNames.add(name)
    MCP_ACTIVATIONS.delete(prefix + name)
    if (remote ? ownsRegistration : declared.has(name)) unregisterConnector(pluginName, name)
    const oauthUrls = new Set([
      ...(Array.isArray(saved?.oauthUrls) ? saved.oauthUrls : []),
      saved?.savedOAuthRemoteConfig?.url,
      ownsRegistration ? remote.url : null,
    ])
    for (const url of new Set([declared.get(name), ...oauthUrls])) {
      if (typeof url !== 'string' || !url.trim()) continue
      for (const mode of ['auto_register', 'custom']) {
        deleteOAuthRecord(oauthCredentialKey(pluginName, name, url, mode), {
          required: true,
          ifPresent: !oauthUrls.has(url),
        })
      }
    }
  }
  unregisterPluginLsp(pluginName)
  unregisterPluginHooks(pluginName)
  await abortPluginConnectorProbes(pluginName)
  await removeManagedDirAsync(target, { allowTrash: false })
  if (!sharedNamespace) await removeManagedDirAsync(pluginDataDir(pluginName), { allowTrash: false })

  // Clean any legacy preset directories left by prior versions
  cleanupLegacyPresets(pluginName)

  // Clean MCP tools state and memory cache for this plugin
  const mcpToolsState = readMcpToolsState()
  let mcpToolsStateChanged = false
  for (const k of Object.keys(mcpToolsState)) {
    if (k.startsWith(prefix) && ownedNames.has(k.slice(prefix.length))) {
      delete mcpToolsState[k]
      mcpToolsStateChanged = true
      MEMORY_TOOLS_CACHE.delete(k)
      MCP_TOOLS_INFLIGHT.delete(k)
    }
  }
  if (mcpToolsStateChanged) {
    writeMcpToolsState(mcpToolsState, { required: true })
  }

  // Re-read state after awaits so concurrent mutations to other plugins are preserved.
  const latestState = readState()
  latestState.plugins = latestState.plugins.filter((p) => p.name !== pluginName)
  writeState(latestState)
  invalidateParserCaches()
  return { ok: true }
}

/** Toggle a plugin's skills scanning and connectors on/off. */
export async function togglePlugin(pluginName, enabled, options = {}) {
  const epoch = bumpPluginEpoch(pluginName)
  cancelActivePluginProbes(pluginName)
  return withPluginLock(pluginName, () => togglePluginUnlocked(pluginName, enabled, epoch, options))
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
  const rollbackEnable = async () => {
    try { unregisterPluginHooks(pluginName) } catch {}
    try { unregisterPluginLsp(pluginName) } catch {}
    await removePluginSkillsFromDsh(pluginName, { allowQuarantine: true, preserveOtherEnabled: true }).catch(() => {})
  }

  if (enabled) {
    try {
      if (existsSync(skillsDir)) {
        await syncPluginSkillsToDsh(pluginName, () => stillCurrent() && readState().plugins.some(sameInstall))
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
    try {
      await removePluginSkillsFromDsh(pluginName, { allowQuarantine: true, preserveOtherEnabled: true })
      withCordisPatchBatch(() => {
        for (const c of pluginConnectors) {
          toggleConnector(pluginName, c.name, false)
        }
        unregisterPluginLsp(pluginName)
        unregisterPluginHooks(pluginName)
      })
    } catch (err) {
      if (rec.enabled !== false && existsSync(skillsDir)) {
        await syncPluginSkillsToDsh(
          pluginName,
          () => stillCurrent() && readState().plugins.some(item => sameInstall(item) && item.enabled !== false),
          { repairOnly: true },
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
  writeState({ ...latest, plugins: latest.plugins.map(item => sameInstall(item) ? { ...item, enabled } : item) })
  let pendingConnectorNames = []
  if (enabled && pluginConnectors.length > 0) {
    const canEnable = () => stillCurrent() && readState().plugins.some(item => sameInstall(item) && item.enabled !== false)
    if (canEnable()) {
      const toolsState = readMcpToolsState()
      const pendingConnectors = []
      withCordisPatchBatch(() => {
        for (const c of pluginConnectors) {
          if (!canEnable()) break
          if (getConnectorEntry(pluginName, c.name)) continue
          const savedState = toolsState[`${pluginName}::${c.name}`]
          const savedDef = savedState?.savedConnectorTemplate || savedState?.savedConnectorDefinition || savedState?.savedOAuthRemoteConfig || null
          if (!savedDef && connectorRequiresAuth(c)) continue
          const input = savedDef || {}
          const def = connectorDefinition(pluginName, c.name, input, true)
          const isStdio = def.transport === 'stdio'
          const hasCachedTools = savedState?.cachedToolsResolved === true
            || (Array.isArray(savedState?.cachedTools) && savedState.cachedTools.length > 0)
          const verifiedBefore = isStdio && hasCachedTools
            && Boolean(def.command && resolveCommandPath(def.command, process.env, def.cwd ? { cwd: def.cwd } : undefined))
            && (savedState?.verifiedStdioConfig
              ? savedState.verifiedStdioConfig === stdioConfigFingerprint(def)
              : (Boolean(savedState?.savedConnectorDefinition || savedState?.savedConnectorTemplate) || !connectorRequiresAuth(c)))
          const rememberDefinition = Boolean(savedDef)
          if (verifiedBefore) {
            saveConnectorAuth(pluginName, c.name, input, {
              pluginOwned: true,
              rememberDefinition,
              probe: { ok: true, tools: savedState.cachedTools || [], definition: def },
            })
          } else {
            pendingConnectors.push({ name: c.name, rememberDefinition })
          }
        }
      })
      pendingConnectorNames = pendingConnectors.map((item) => item.name)
      for (const item of pendingConnectors) {
        if (!canEnable()) break
        // Probe unverified connectors asynchronously so plugin switches return immediately.
        void enableConnector(pluginName, item.name, undefined, { pluginOwned: true, rememberDefinition: item.rememberDefinition, canEnable })
          .then((res) => {
            if (res?.ok && canEnable()) options.onConnectorReady?.(getConnectorId(pluginName, item.name))
          })
          .catch(() => {})
      }
    }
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
  const lockKey = pluginLockKey(pluginName)
  if (activePluginUpdates.has(lockKey)) {
    throw Object.assign(new Error(`插件 ${pluginName} 正在更新`), { status: 409 })
  }
  if (marketplaceInstalls.has(lockKey)) {
    throw Object.assign(new Error(`插件 ${pluginName} 正在安装`), { status: 409 })
  }
  activePluginUpdates.add(lockKey)
  bumpPluginEpoch(pluginName)
  cancelActivePluginProbes(pluginName)
  try {
    return await withPluginLock(pluginName, async () => {
      const initialRec = readState().plugins.find((p) => p.name === pluginName)
      if (!initialRec) throw new Error(`plugin not installed: ${pluginName}`)
      return withSourceLock(initialRec.sourceId, async () => {
        const state = readState()
        const rec = state.plugins.find((p) => p.name === pluginName)
        if (!rec) throw new Error(`plugin not installed: ${pluginName}`)
        if (rec.sourceId === 'local' && !readMarketplace('local').some(row => row.name === pluginName)) {
          throw new Error('本地插件的原始来源不可用，请重新导入后再更新')
        }
        const source = state.sources.find((s) => s.id === rec.sourceId)
        let sourcePulled = false
        if (source && typeof source.url === 'string') {
          const cacheDir = sourceCacheDir(rec.sourceId)
          if (existsSync(join(cacheDir, '.git'))) {
            await pullSource(rec.sourceId)
            sourcePulled = true
          }
        }

        // Clear memory cache so fresh MCP tool lists can be queried
        for (const k of Array.from(MEMORY_TOOLS_CACHE.keys())) {
          if (k.startsWith(`${pluginName}::`)) {
            MEMORY_TOOLS_CACHE.delete(k)
          }
        }

        // The marketplace rows are cached for 30s; without this the install below
        // re-reads the pre-pull catalog and installs the old revision.
        invalidateMarketplaceCache(rec.sourceId)

        // Freshly materialized install (re-copies, re-registers, re-converts).
        return installMarketplacePluginFromSourceLocked({
          sourceId: rec.sourceId,
          pluginName,
          refresh: true,
          sourcePulled,
          initialEnabled: rec.enabled !== false,
        })
      })
    })
  } finally {
    activePluginUpdates.delete(lockKey)
  }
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
      for (const k of Array.from(MEMORY_TOOLS_CACHE.keys())) {
        if (k.startsWith(`${current.name}::`)) MEMORY_TOOLS_CACHE.delete(k)
      }
      invalidateMarketplaceCache(sourceId)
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
    if (byServer.get(server) === getConnectorId(owner, server)) owners.add(owner)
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
      if (byServer.get(name) !== getConnectorId(rec.name, name)) continue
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
    groups.push({
      plugin: {
        ...installedPluginIconIdentity(rec, target, manifest, rowsBySource.get(rec.sourceId).get(rec.name)),
        displayName: rec.displayName || rec.name,
      },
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
  if (installed && !PLUGIN_LOCKS.has(pluginLockKey(rec.name))) {
    const skillsDir = join(target, 'skills')
    try {
      for (const entry of readdirSync(target, { withFileTypes: true })) {
        if (
          entry.isDirectory() &&
          entry.name !== 'skills' &&
          entry.name !== 'commands' &&
          entry.name !== 'agents' &&
          entry.name !== '.agents' &&
          entry.name !== 'node_modules' &&
          entry.name !== '.git'
        ) {
          const sMd = join(target, entry.name, 'SKILL.md')
          if (existsSync(sMd) && !existsSync(join(skillsDir, entry.name))) {
            const subDir = join(skillsDir, entry.name)
            mkdirSync(subDir, { recursive: true })
            copyDir(join(target, entry.name), subDir)
          }
        }
      }
    } catch {}
  }
  const targetManifest = installed ? readPluginManifest(target) : null
  const connectors = installed ? getPluginConnectors(target, targetManifest).map((c) => {
    const needsAuth = connectorRequiresAuth(c)
    const savedEntry = getPatchEntries().get(getConnectorId(rec.name, c.name))
    const toolsKey = `${rec.name}::${c.name}`
    const toolState = () => getToolsState()[toolsKey]
    const authenticated = connectorAuthenticated(c, savedEntry)
    const connected = connectorActive(savedEntry, () => authenticated, toolState)
    const toolStateObj = toolState()
    const storedTemplate = toolStateObj?.savedConnectorTemplate
    const storedDefinition = toolStateObj?.savedConnectorDefinition
    const savedConfig = savedEntry?.config || storedDefinition || {}
    const remote = remoteConfigFromEntry(savedConfig) || (!savedEntry ? toolStateObj?.savedOAuthRemoteConfig : null)
    const editableUrl = remote ? remote.url : (storedTemplate?.url ?? storedDefinition?.url ?? c.url ?? savedConfig.url ?? null)
    const editableCmd = remote ? null : (storedTemplate?.command ?? storedDefinition?.command ?? c.command ?? savedConfig.command ?? null)
    const editableArgs = remote ? [] : (storedTemplate?.args ?? storedDefinition?.args ?? c.args ?? savedConfig.args ?? [])
    const hasStoredTplCwd = !!(storedTemplate && 'cwd' in storedTemplate)
    const hasStoredDefCwd = !!(storedDefinition && 'cwd' in storedDefinition)
    const rawCwd = hasStoredTplCwd
      ? storedTemplate.cwd
      : (hasStoredDefCwd ? storedDefinition.cwd : c.cwd)
    const editableCwd = remote ? null : (rawCwd ?? null)
    const editableEnv = remote ? {} : stripSyntheticRuntimeEnv(
      storedTemplate?.env ?? storedDefinition?.env ?? c.env ?? savedConfig.env ?? {},
      rec.name,
      target,
    )
    const dataDir = pluginDataDir(rec.name)
    const expandedManifestHeaders = expandPluginVars(c.headers || {}, target, dataDir)
    const sortHeaders = (obj) => JSON.stringify(Object.entries(obj || {}).sort(([a], [b]) => a.localeCompare(b)))
    const hasCustomPatchHeaders = Boolean(
      savedConfig.headers
      && Object.keys(savedConfig.headers).length > 0
      && sortHeaders(savedConfig.headers) !== sortHeaders(expandedManifestHeaders),
    )
    const editableHeaders = remote
      ? remote.headers
      : (storedTemplate?.headers ?? storedDefinition?.headers ?? (hasCustomPatchHeaders ? savedConfig.headers : undefined) ?? c.headers ?? {})
    const savedTransport = remote ? 'http' : connectorTransport(
      storedTemplate?.transport || storedTemplate?.type || savedConfig.transport || savedConfig.type,
      editableUrl,
      editableCmd,
    )
    const savedClient = remote?.oauth === 'custom' ? readSavedOAuthClient(rec.name, c.name, editableUrl, remote.oauth) : null
    const oauthStatus = oauthConnectorStatus(rec.name, c.name, remote, getToolsState())
    const disp = resolveConnectorDisplay({
      url: editableUrl,
      command: editableCmd,
      args: editableArgs,
      ...(rawCwd !== undefined ? { cwd: rawCwd } : {}),
    }, target, dataDir)

    return {
      ...c,
      type: savedTransport,
      command: editableCmd,
      url: editableUrl,
      ...(editableCwd !== null ? { cwd: editableCwd } : {}),
      headers: editableHeaders,
      env: editableEnv,
      args: editableArgs,
      ...disp,
      oauth: remote?.oauth || savedConfig.oauth || c.oauth || 'none',
      oauthClientId: savedClient?.clientId || '',
      oauthHasClientSecret: savedClient?.hasClientSecret || false,
      oauthCallbackPort: remote?.oauthCallbackPort || '',
      oauthScope: remote?.oauthScope || '',
      configured: !!(savedEntry || storedDefinition || storedTemplate || remote),
      needsAuth,
      authenticated,
      ...oauthStatus,
      enabled: !!savedEntry && !oauthStatus.authExpired,
      connected: connected && !oauthStatus.authExpired,
      pending: MCP_ACTIVATIONS.has(toolsKey) || (!connected && MCP_TOOLS_INFLIGHT.get(toolsKey)?.forceFresh === true),
    }
  }) : []
  let lspServers = installed ? listLspServers(target, targetManifest) : []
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
  const detail = installed ? {
    icons: identity.icons,
    skills: listSkills(target, targetManifest),
    agents: listAgents(target, targetManifest),
    prompts: listPrompts(target, targetManifest),
    connectors,
    hooks: listHooks(target, targetManifest),
    lspServers,
    version: targetManifest?.version ?? rec.version ?? null,
  } : { skills: [], agents: [], prompts: [], connectors: [], hooks: [], lspServers: [], version: rec.version ?? null }
  const shortDescription = rec.shortDescription || (installed ? readPluginShortDescription(target) : '') || marketRow?.shortDescription || ''
  return {
    ...rec,
    ...detail,
    displayName: rec.displayName || targetManifest?.displayName || marketRow?.displayName || formatDisplayName(rec.name),
    description: rec.description || targetManifest?.description || marketRow?.description || '',
    ...(shortDescription ? { shortDescription } : {}),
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
