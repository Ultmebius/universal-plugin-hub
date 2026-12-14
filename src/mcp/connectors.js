// Hub user servers and third-party plugin connectors share activation and
// verification semantics. Native DSH servers stay in the separate host adapter.
import { existsSync } from 'node:fs'
import { installedDir, readState, writeState } from '../store.js'
import { connectorTransport } from '../parser.js'
import { beginOAuthVerification, completeOAuthVerification, saveCustomOAuthClient, readSavedOAuthClient } from '../oauth.js'
import { isOAuthExpiredError, isOAuthMode, oauthCredentialKey, OAUTH_EXPIRED_MESSAGE, remoteConfigFromEntry } from '../oauth-config.js'
import { readOAuthRecord, writeOAuthRecord, deleteOAuthRecord } from '../oauth-store.js'
import { readCordisPatch, writeCordisPatch } from '../host/patch.js'
import { resolveCommandPath } from '../host/command.js'
import {
  getConnectorId, getConnectorEntry, getPluginConnectors, connectorRequiresAuth, registerConnector,
  connectorIdConflict, CONNECTOR_ID_CONFLICT,
  canonicalConnectorSpec, stripSyntheticRuntimeEnv, userMcpConfig, savedConnectorDefinition,
  connectorTemplateDefinition, connectorDefinition, oauthConnectorRegistration,
  remoteConfigFingerprint, stdioConfigFingerprint, setRemoteVerification,
} from './definitions.js'
import { probeConnectorDefinition, cancelActivePluginProbes, MCP_AUTH_TIMEOUT_MS } from './transport.js'
import { equivalentPluginStartingOrEnabled, pluginConnectorGroupKey } from './equivalence.js'
import {
  readMcpToolsState, writeMcpToolsState, rememberPluginOAuthUrls,
  MEMORY_TOOLS_CACHE, MCP_TOOLS_INFLIGHT, MCP_ACTIVATIONS,
} from './tools-state.js'

export function unregisterConnector(pluginName, connectorName, { keepDefinition = false } = {}) {
  const key = `${pluginName}::${connectorName}`
  MCP_ACTIVATIONS.delete(key)
  MCP_TOOLS_INFLIGHT.delete(key)
  MEMORY_TOOLS_CACHE.delete(key)
  cancelActivePluginProbes(pluginName, connectorName)
  const patch = readCordisPatch()
  const id = getConnectorId(pluginName, connectorName, patch)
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
      && !manifestDefault.registryOnly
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

export function toggleConnector(pluginName, connectorName, enabled, { canEnable } = {}) {
  if (!enabled) {
    const key = `${pluginName}::${connectorName}`
    const state = readMcpToolsState()
    // Persist the choice before removing the live registration. These writes
    // are synchronous, so no other plugin can modify state between them.
    writeMcpToolsState({ ...state, [key]: { ...state[key], pluginActivation: 'off' } }, { required: true })
    try {
      return unregisterConnector(pluginName, connectorName, { keepDefinition: true })
    } catch (error) {
      writeMcpToolsState(state, { required: true })
      throw error
    }
  }
  const saved = readMcpToolsState()[`${pluginName}::${connectorName}`]
  const rememberDefinition = Boolean(
    saved?.savedConnectorDefinition || saved?.savedConnectorTemplate || saved?.savedOAuthRemoteConfig,
  )
  return enableConnector(pluginName, connectorName, undefined, { pluginOwned: true, rememberDefinition, canEnable })
}

function cleanOAuthProbeError(err) {
  const raw = String(err || '').trim()
  const marker = /MCP error -32000:\s*Connection closed[：:]\s*/i
  const match = marker.exec(raw)
  if (match) return raw.slice(match.index + match[0].length).trim() || raw
  return raw.replace(/^无法启动\s+.+?:\s+(?!\/\/)/, '').trim() || raw
}

// Only forward public diagnostics. Probes may also contain the private definition.
export function probeFailure({ error, stage, timedOut, authExpired, authHint }) {
  return { ok: false, error, ...(stage && { stage }), ...(timedOut && { timedOut }),
    ...(authExpired && { authExpired }), ...(authHint && { authHint }) }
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
    ...(probe.error ? probeFailure({ ...probe, error: errorMessage }) : { ok: true }),
    ...(probeOnly ? { mode: 'probe' } : {}),
    message: errorMessage || 'MCP 连接和工具列表验证通过',
    server: connectorName,
    transport,
    endpoint: url || definition.command || '',
    status: !probe.error ? (probe.status || 200) : (authExpired ? 401 : probe.status),
    duration: Date.now() - started,
    ...(Array.isArray(probe.tools) ? { toolsCount: probe.tools.length } : {}),
  }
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

export async function enableConnector(pluginName, connectorName, payload, options = {}) {
  if (connectorIdConflict(pluginName, connectorName)) return { ok: false, error: CONNECTOR_ID_CONFLICT }
  const key = `${pluginName}::${connectorName}`
  const attempt = { automatic: options.automatic, canEnable: options.canEnable }
  const input = payload ?? savedConnectorDefinition(pluginName, connectorName) ?? {}
  try {
    const definition = connectorDefinition(pluginName, connectorName, input, options.pluginOwned)
    const toolsState = readMcpToolsState()
    const savedState = toolsState[key]
    attempt.groupKey = pluginConnectorGroupKey(pluginName, { ...input, name: connectorName }, null, savedState, definition)
    // Reserve synchronously, before the first await. A manual enable always
    // wins, including one started while an automatic probe was outstanding.
    const duplicate = state => options.automatic &&
      equivalentPluginStartingOrEnabled(pluginName, connectorName, attempt.groupKey, state)
    if (options.automatic) {
      const pending = MCP_ACTIVATIONS.get(key)
      // A superseded install may still be winding down. Only retire a stale
      // automatic attempt. Never displace a manual enable or a current probe.
      const obsolete = pending?.automatic && pending.canEnable?.() === false
      if ((pending && !obsolete) || savedState?.pluginActivation === 'off' || duplicate(toolsState)) {
        return { ok: false, skipped: true }
      }
      if (obsolete) cancelActivePluginProbes(pluginName, connectorName)
    }
    MCP_ACTIVATIONS.set(key, attempt)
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
      return probeFailure(probe)
    }
    if (options.automatic && duplicate(readMcpToolsState())) return { ok: false, skipped: true }
    return saveConnectorAuth(pluginName, connectorName, input, { ...options, probe })
  } finally {
    if (MCP_ACTIVATIONS.get(key) === attempt) MCP_ACTIVATIONS.delete(key)
  }
}

export function saveConnectorAuth(pluginName, connectorName, payload, { pluginOwned = pluginName !== 'user-mcp', rememberDefinition = true, automatic = false, probe } = {}) {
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
    if (pluginOwned) saved.pluginActivation = automatic ? 'auto' : 'manual'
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
