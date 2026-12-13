// Hub-only persistence and request identity. These maps are shared across
// registration, discovery and plugin lifecycle operations. The @dsh namespace
// only stores per-tool preferences, never host configurations or credentials.
import { readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { dshHome, writeConfigFileAtomic } from '../store.js'

export const MCP_ACTIVATIONS = new Map()
export const MEMORY_TOOLS_CACHE = new Map()
export const MCP_TOOLS_INFLIGHT = new Map()

/** MCP Tools Cache & State store */
export const MCP_TOOLS_STATE_PATH = () => join(dshHome(), '.mcp-tools-state.json')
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
  return cloneMcpToolsState(cachedToolsState())
}

// Keep the shared snapshot private. The execution guard needs preferences,
// not a deep copy of every tool schema on every call.
function cachedToolsState() {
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
    return MCP_TOOLS_STATE_CACHE.state
  }
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8')) || {}
    MCP_TOOLS_STATE_CACHE = { file, mtimeMs: stat.mtimeMs, ctimeMs: stat.ctimeMs, size: stat.size, state: parsed }
    return parsed
  } catch {
    MCP_TOOLS_STATE_CACHE = null
    return {}
  }
}

export function writeMcpToolsState(state, { required = false } = {}) {
  try {
    const file = MCP_TOOLS_STATE_PATH()
    const nextState = cloneMcpToolsState(state)
    writeConfigFileAtomic(file, JSON.stringify(nextState))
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

export function rememberPluginOAuthUrls(pluginName, connectorName, ...urls) {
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
  const state = cachedToolsState()
  const key = `${pluginName}::${connectorName}`
  return Array.isArray(state[key]?.disabledTools) ? [...state[key].disabledTools] : []
}

export function disabledDshTools() {
  const entries = new Map()
  for (const [key, saved] of Object.entries(cachedToolsState())) {
    if (!key.startsWith('@dsh::') || !Array.isArray(saved?.disabledTools)) continue
    const names = saved.disabledTools.filter(tool => typeof tool === 'string' && tool.length > 0)
    if (names.length) entries.set(key.slice('@dsh::'.length), names)
  }
  return entries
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
  writeMcpToolsState(state, { required: true })

  return state[key].disabledTools
}
