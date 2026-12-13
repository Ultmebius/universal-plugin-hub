// Only the opaque result leaves the process. A private, ephemeral HMAC key
// prevents guessing low-entropy headers or environment values from a group ID.
import { createHmac, randomBytes } from 'node:crypto'
import { installedDir, pluginDataDir, readState } from '../store.js'
import { connectorTransport, hasUnresolvedVarPlaceholder, PLUGIN_RUNTIME_ENV_KEYS } from '../parser.js'
import { readCordisPatch } from '../host/patch.js'
import { remoteConfigFromEntry } from '../oauth-config.js'
import {
  connectorIdConflict, connectorRequiresAuth, getConnectorId, getPluginConnectors, remoteConfigFingerprint,
  resolveConnectorTemplate, stripSyntheticRuntimeEnv,
} from './definitions.js'
import { MCP_ACTIVATIONS } from './tools-state.js'

// Group keys are valid only within this Hub process. Never persist them.
const secret = randomBytes(32)
const resolved = value => typeof value === 'string' && !hasUnresolvedVarPlaceholder(value)

function sortedFields(fields = {}, headers = false) {
  if (!fields || typeof fields !== 'object' || Array.isArray(fields)) return null
  const values = new Map()
  for (const [key, value] of Object.entries(fields)) {
    if (!resolved(key) || !resolved(value)) return null
    // HTTP field names are case-insensitive. Repeated names can have
    // order-dependent values, so do not suppress either service in that case.
    const name = headers ? key.toLowerCase() : key
    if (values.has(name)) return null
    values.set(name, value)
  }
  return [...values.keys()].sort().map(key => [key, values.get(key)])
}

export function connectorGroupKey(definition) {
  const { name, command, url, args = [], cwd = '', disabledTools = [], oauth } = definition
  if (!name || (oauth && oauth !== 'none') || definition.credentialKey || definition.authExpired) return null
  const transport = definition.declaredTransport || definition.transport || definition.type
  const headers = sortedFields(definition.headers, true)
  const env = sortedFields(definition.env)
  if (!headers || !env || !Array.isArray(disabledTools) || !disabledTools.every(resolved)) return null
  if (!Array.isArray(args) || !args.every(resolved) || !resolved(cwd)) return null
  if (transport === 'stdio') {
    if (!resolved(command) || !command.trim()) return null
  } else {
    if (!['sse', 'http', 'streamable-http', 'streamableHttp'].includes(transport)) return null
    if (!resolved(url) || !/^https?:\/\//i.test(url) || !URL.canParse(url)) return null
  }
  const identity = [
    name, transport, url || '', command || '', args, cwd, env, headers, [...new Set(disabledTools)].sort(),
  ]
  return createHmac('sha256', secret).update(JSON.stringify(identity)).digest('base64url')
}

// Compare the live registration first. For a disabled source, expand its own
// saved template or manifest, never a different owner's registration.
export function pluginConnectorGroupKey(owner, connector, entry, saved, activating) {
  if (owner === 'user-mcp' || !connector || (entry && entry.config?.serverName !== connector.name)) return null
  if (connectorIdConflict(owner, connector.name)) return null
  const target = installedDir(owner)
  const config = activating || entry?.config || saved?.savedConnectorTemplate || saved?.savedConnectorDefinition || connector
  if (remoteConfigFromEntry(config) || (!entry && !activating && saved?.savedOAuthRemoteConfig)) return null
  const transport = connectorTransport(config.transport || config.type, config.url, config.command)
  if (!activating && transport === 'http' && saved?.verifiedRemoteConfig === null) return null
  const definition = (entry || activating) ? config
    : resolveConnectorTemplate({ ...config, transport }, target, pluginDataDir(owner))
  if (transport === 'stdio') {
    // The runtime adds per-owner directories. They are only incidental when
    // the command neither references them nor declares its own overrides.
    const declared = saved?.savedConnectorTemplate?.env || connector.env || {}
    const invocation = [definition.command, ...(Array.isArray(definition.args) ? definition.args : []), definition.cwd].join(' ')
    if (PLUGIN_RUNTIME_ENV_KEYS.some(key => Object.hasOwn(declared, key) || invocation.includes(key))) return null
  }
  const effective = {
    ...definition, name: connector.name, type: transport, transport,
    declaredTransport: transport === 'http' && (config.declaredTransport || connector.declaredTransport || config.transport === 'sse') ? 'sse' : undefined,
    env: stripSyntheticRuntimeEnv(definition.env, owner, target),
    disabledTools: saved?.disabledTools,
  }
  if (connectorRequiresAuth(effective) && (transport !== 'http'
    || saved?.verifiedRemoteConfig !== remoteConfigFingerprint(effective))) return null
  return connectorGroupKey(effective)
}

export function equivalentPluginStartingOrEnabled(owner, name, groupKey, toolsState) {
  if (!groupKey) return false
  const key = owner + '::' + name
  for (const [other, attempt] of MCP_ACTIVATIONS) {
    if (other !== key && attempt.groupKey === groupKey) return true
  }
  const entries = new Map()
  for (const block of readCordisPatch()) {
    if (!Array.isArray(block?.insert)) continue
    for (const entry of block.insert) {
      if (entry?.config?.serverName === name) entries.set(entry.id, entry)
    }
  }
  if (!entries.size) return false
  return readState().plugins.some(({ name: other, enabled }) => {
    if (other === owner || other === 'user-mcp' || enabled === false) return false
    const entry = entries.get(getConnectorId(other, name, entries))
    if (!entry) return false
    const connector = getPluginConnectors(installedDir(other)).find(c => c.name === name)
    return pluginConnectorGroupKey(other, connector, entry, toolsState[other + '::' + name]) === groupKey
  })
}
