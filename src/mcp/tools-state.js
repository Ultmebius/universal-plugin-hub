// Hub-only persistence and request identity. These maps are shared across
// registration, discovery and plugin lifecycle operations, never native DSH rows.
import { mkdirSync, readFileSync, writeFileSync, statSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { dshHome } from '../store.js'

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
