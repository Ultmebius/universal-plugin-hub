// Fresh and cached requests for the same connector must share request identity.
import { readState } from '../store.js'
import { remoteConfigFromEntry, OAUTH_EXPIRED_MESSAGE, isOAuthExpiredError } from '../oauth-config.js'
import { currentPluginEpoch } from '../install/transaction.js'
import {
  getConnectorEntry, oauthConnectorStatus, connectorDefinition,
  savedConnectorDefinition, setRemoteVerification, connectorRequiresAuth,
} from './definitions.js'
import { enableConnector } from './connectors.js'
import { probeConnectorDefinition } from './transport.js'
import { readMcpToolsState, writeMcpToolsState, MEMORY_TOOLS_CACHE, MCP_TOOLS_INFLIGHT } from './tools-state.js'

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
  const failure = { disabledTools, message: probeError, ...(probe.timedOut && { timedOut: true, stage: probe.stage }) }
  if (hasCachedTools) return { ...failure, ok: true, stale: true, tools: cached }
  return { ...failure, ok: false, tools: [] }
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

export function warmInstalledConnectorTools(pluginName, connectors, record, epoch = currentPluginEpoch(pluginName)) {
  const canEnable = () => currentPluginEpoch(pluginName) === epoch && readState().plugins.some(item =>
    item.name === pluginName && item.sourceId === record.sourceId && item.installedAt === record.installedAt && item.enabled !== false)
  for (const connector of connectors) {
    const entry = getConnectorEntry(pluginName, connector.name)
    const saved = readMcpToolsState()[`${pluginName}::${connector.name}`]
    if (!entry && saved?.pluginActivation === 'off') continue
    if (connector.registryOnly && !entry) {
      // Discovery alone cannot start a connection. Restore only an explicit
      // prior enable, and probe the user's saved endpoint, never the new URL.
      const manual = saved?.pluginActivation === 'manual' && saved?.verifiedRemoteConfig !== null
      const prior = manual && (saved.savedConnectorTemplate || saved.savedConnectorDefinition || saved.savedOAuthRemoteConfig)
      if (prior?.url || prior?.command) {
        void enableConnector(pluginName, connector.name, prior, { pluginOwned: true, reuseStdioCache: false, canEnable }).catch(() => {})
      }
      continue
    }
    if (!entry && !connectorRequiresAuth(connector) && !saved?.savedConnectorDefinition && !saved?.savedConnectorTemplate && !saved?.savedOAuthRemoteConfig) {
      // Installation stays responsive. DSH watches the profile patch and loads
      // the connector once its background probe succeeds.
      void enableConnector(pluginName, connector.name, connector, {
        pluginOwned: true, automatic: true, rememberDefinition: false, reuseStdioCache: false, canEnable,
      }).catch(() => {})
    } else if (entry) {
      void fetchConnectorTools(pluginName, connector.name, true).catch(() => {})
    }
  }
}
