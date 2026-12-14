// Connector ownership rules for plugin install, refresh, toggle and removal.
// The installer controls ordering relative to Skills, LSP, Hooks and files.
import { installedDir, readState, pluginDataDir } from '../store.js'
import { expandPluginVars, connectorTransport, resolveConnectorDisplay, hasUnresolvedVarPlaceholder } from '../parser.js'
import { readSavedOAuthClient, cancelPluginOAuthVerifications, standaloneOAuthConnectorNames } from '../oauth.js'
import { remoteConfigFromEntry, oauthCredentialKey } from '../oauth-config.js'
import { deleteOAuthRecord } from '../oauth-store.js'
import { resolveCommandPath } from '../host/command.js'
import { withCordisPatchBatch } from '../host/patch.js'
import {
  getConnectorId, getConnectorEntry, connectorDefinition, stdioConfigFingerprint, connectorRequiresAuth, canonicalConnectorSpec,
  connectorAuthenticated, connectorActive, stripSyntheticRuntimeEnv, oauthConnectorStatus,
} from './definitions.js'
import { enableConnector, unregisterConnector, saveConnectorAuth } from './connectors.js'
import { equivalentPluginStartingOrEnabled, pluginConnectorGroupKey } from './equivalence.js'
import { readMcpToolsState, writeMcpToolsState, MCP_ACTIVATIONS, MEMORY_TOOLS_CACHE, MCP_TOOLS_INFLIGHT } from './tools-state.js'

export function clearPluginToolCache(pluginName) {
  for (const key of MEMORY_TOOLS_CACHE.keys()) {
    if (key.startsWith(pluginName + '::')) MEMORY_TOOLS_CACHE.delete(key)
  }
}

// Resolve old defaults while relative commands, cwd and manifest fallbacks
// still refer to the previous installation. Never infer ownership by name.
export function legacyConnectorDefaults(pluginName, connectors) {
  const defaults = new Map()
  const state = readMcpToolsState()
  for (const c of connectors) {
    const saved = state[`${pluginName}::${c.name}`]
    if (!saved?.pluginConnectorOwned || saved.pluginActivation != null || c.registryOnly || connectorRequiresAuth(c)
      || saved.savedConnectorDefinition || saved.savedConnectorTemplate || saved.savedOAuthRemoteConfig) continue
    const definition = connectorDefinition(pluginName, c.name, c, true)
    defaults.set(c.name, canonicalConnectorSpec(definition, pluginName, installedDir(pluginName)))
  }
  return defaults
}

export function invalidateInstalledTools(pluginName, connectors, oldDefaults = new Map()) {
  // The new copy may ship different tools behind an unchanged command/URL.
  const toolsState = readMcpToolsState()
  let changed = false
  for (const connector of connectors) {
    const key = `${pluginName}::${connector.name}`
    MEMORY_TOOLS_CACHE.delete(key)
    MCP_TOOLS_INFLIGHT.delete(key)
    const saved = toolsState[key]
    if (!saved) continue
    // Only replace defaults that Hub itself enabled. Re-probing an obsolete
    // registration would keep using its old endpoint, even after an update
    // introduced a login requirement or another owner of the new endpoint.
    const legacy = saved.pluginActivation == null && saved.pluginConnectorOwned && oldDefaults.has(connector.name)
    if ((saved.pluginActivation === 'auto' || legacy) && !saved.savedConnectorDefinition
      && !saved.savedConnectorTemplate && !saved.savedOAuthRemoteConfig) {
      const live = getConnectorEntry(pluginName, connector.name)?.config
      if (live && !remoteConfigFromEntry(live)) {
        const spec = definition => canonicalConnectorSpec(definition, pluginName, installedDir(pluginName))
        const current = spec(live)
        if ((!legacy || current === oldDefaults.get(connector.name)) &&
          (connector.registryOnly || connectorRequiresAuth(connector) ||
          current !== spec(connectorDefinition(pluginName, connector.name, connector, true)))) {
          unregisterConnector(pluginName, connector.name)
        }
      }
    }
    for (const field of ['cachedTools', 'cachedToolsResolved', 'verifiedStdioConfig', 'verifiedRemoteConfig']) {
      if (Object.hasOwn(saved, field)) {
        delete saved[field]
        changed = true
      }
    }
  }
  if (changed) writeMcpToolsState(toolsState, { required: true })
}

function standaloneIds(pluginName) {
  return new Set([
    ...(readState().userMcps || []).map(mcp => mcp.name),
    ...standaloneOAuthConnectorNames(),
  ].map(name => getConnectorId(pluginName, name)))
}

export function stopPluginVerifications(pluginName) {
  const sharedNamespace = pluginName === 'user-mcp'
  const claimed = sharedNamespace ? standaloneIds(pluginName) : new Set()
  return cancelPluginOAuthVerifications(pluginName, name => !claimed.has(getConnectorId(pluginName, name)))
}

export function unregisterPluginConnectors(pluginName, plugin, priorToolsState) {
  const sharedNamespace = pluginName === 'user-mcp'
  const prefix = `${pluginName}::`
  const declared = new Map((plugin?.connectors || []).map(c => [c.name, c.url]))
  // Standalone definitions and in-flight sign-ins take precedence in the
  // shared namespace. Other cached entries are eligible only with provenance.
  const claimed = sharedNamespace ? standaloneIds(pluginName) : new Set()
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
  return ownedNames
}

export function clearOwnedTools(pluginName, ownedNames) {
  const prefix = `${pluginName}::`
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
}

export function restorePluginConnectors(pluginName, pluginConnectors, canEnable, options) {
  const toolsState = readMcpToolsState()
  const pendingConnectors = []
  withCordisPatchBatch(() => {
    for (const c of pluginConnectors) {
      if (!canEnable()) break
      if (getConnectorEntry(pluginName, c.name)) continue
      const savedState = toolsState[`${pluginName}::${c.name}`]
      if (savedState?.pluginActivation === 'off') continue
      const savedDef = savedState?.savedConnectorTemplate || savedState?.savedConnectorDefinition || savedState?.savedOAuthRemoteConfig || null
      if (!savedDef && (c.registryOnly || connectorRequiresAuth(c))) continue
      const input = savedDef || {}
      const def = connectorDefinition(pluginName, c.name, input, true)
      // Keep explicit and legacy registrations independent. Only a new default
      // or one known to have been started automatically can be suppressed.
      const automatic = savedState?.pluginActivation === 'auto' || (!savedState?.pluginActivation &&
        !savedDef && !savedState?.pluginConnectorOwned && !savedState?.verifiedStdioConfig && !savedState?.verifiedRemoteConfig)
      if (automatic && equivalentPluginStartingOrEnabled(pluginName, c.name,
        pluginConnectorGroupKey(pluginName, c, null, savedState, def), toolsState)) continue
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
          automatic,
          rememberDefinition,
          probe: { ok: true, tools: savedState.cachedTools || [], definition: def },
        })
      } else {
        pendingConnectors.push({ name: c.name, automatic, rememberDefinition, input: savedDef || c })
      }
    }
  })
  const pendingConnectorNames = pendingConnectors.map((item) => item.name)
  for (const item of pendingConnectors) {
    if (!canEnable()) break
    // Probe unverified connectors asynchronously so plugin switches return immediately.
    void enableConnector(pluginName, item.name, item.input, {
      pluginOwned: true, automatic: item.automatic, rememberDefinition: item.rememberDefinition, canEnable,
    })
      .then((res) => {
        if (res?.ok && canEnable()) options.onConnectorReady?.(getConnectorId(pluginName, item.name))
      })
      .catch(() => {})
  }
  return pendingConnectorNames
}

// Editor suggestions only. Don't turn a template into a saved credential, or
// start an OAuth flow when the user simply opens the plugin.
function pluginAuthHint(c) {
  if (c.oauth || !c.url) return
  for (const [key, value] of Object.entries(c.headers || {})) {
    if (/^authorization$/i.test(key)) {
      return /^Bearer\s+/i.test(value) && hasUnresolvedVarPlaceholder(value) ? 'bearer' : undefined
    }
    if (/auth|token|key|secret|cookie/i.test(key)) return
  }
  let url
  try { url = new URL(c.url) } catch { return }
  if (url.username || url.password || [...url.searchParams.keys()].some(k => /token|key|secret/i.test(k))) return
  const endpoint = url.origin + url.pathname.replace(/\/+$/, '')
  if (endpoint === 'https://api.githubcopilot.com/mcp') return 'bearer'
  if (['https://mcp.heygen.com/mcp/hyperframes', 'https://mcp.notion.com/mcp',
    'https://mcp.linear.app/mcp', 'https://mcp.figma.com/mcp'].includes(endpoint)) return 'auto_register'
  return 'discover'
}

export function installedConnectorDetails(rec, target, connectors, getPatchEntries, getToolsState) {
  return connectors.map((c) => {
    const needsAuth = connectorRequiresAuth(c)
    const entries = getPatchEntries()
    const savedEntry = entries.get(getConnectorId(rec.name, c.name, entries))
    const toolsKey = `${rec.name}::${c.name}`
    const toolState = () => getToolsState()[toolsKey]
    const authenticated = connectorAuthenticated(c, savedEntry)
    const connected = connectorActive(savedEntry, () => authenticated, toolState)
    const toolStateObj = toolState()
    const storedTemplate = toolStateObj?.savedConnectorTemplate
    const storedDefinition = toolStateObj?.savedConnectorDefinition
    const savedConfig = savedEntry?.config || storedDefinition || {}
    const remote = remoteConfigFromEntry(savedConfig) || (!savedEntry ? toolStateObj?.savedOAuthRemoteConfig : null)
    // A registration created from an older default may have no saved
    // template. Its endpoint and headers must be displayed as one unit.
    const liveHttp = savedEntry && !remote && savedConfig.url && !storedTemplate && !storedDefinition
    const editableUrl = remote ? remote.url : (storedTemplate?.url ?? storedDefinition?.url ?? savedConfig.url ?? c.url ?? null)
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
      : liveHttp && savedConfig.url !== c.url ? (savedConfig.headers ?? {})
      : (storedTemplate?.headers ?? storedDefinition?.headers ?? (hasCustomPatchHeaders ? savedConfig.headers : undefined) ?? c.headers ?? {})
    const savedTransport = remote ? 'http' : connectorTransport(
      storedTemplate?.transport || storedTemplate?.type || savedConfig.transport || savedConfig.type,
      editableUrl,
      editableCmd,
    )
    const savedClient = remote?.oauth === 'custom' ? readSavedOAuthClient(rec.name, c.name, editableUrl, remote.oauth) : null
    const oauthStatus = oauthConnectorStatus(rec.name, c.name, remote, getToolsState())
    const configured = !!(savedEntry || storedDefinition || storedTemplate || remote)
    const authHint = !configured && savedTransport === 'http' && pluginAuthHint(c)
    const groupKey = pluginConnectorGroupKey(rec.name, c, savedEntry, toolStateObj)
    const disp = resolveConnectorDisplay({
      url: editableUrl,
      command: editableCmd,
      args: editableArgs,
      ...(rawCwd !== undefined ? { cwd: rawCwd } : {}),
    }, target, dataDir)

    return {
      ...c,
      ...(groupKey ? { groupKey } : {}),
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
      configured,
      ...(authHint && { authHint }),
      needsAuth,
      authenticated,
      ...oauthStatus,
      enabled: !!savedEntry && !oauthStatus.authExpired,
      connected: connected && !oauthStatus.authExpired,
      pending: MCP_ACTIVATIONS.has(toolsKey) || (!connected && MCP_TOOLS_INFLIGHT.get(toolsKey)?.forceFresh === true),
    }
  })
}
