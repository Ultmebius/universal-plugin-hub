import { createHash, createHmac, randomBytes } from 'node:crypto'
import { win32 } from 'node:path'
import { resolveOptionalService } from '../store.js'
import { disabledDshTools } from '../mcp/tools-state.js'

// A profile may retain custom rows after the experimental Connectors UI
// (and therefore its watchServers remote) has been switched off.
const managerPackage = '@deepseek-ai/dsh-mcp-manager'
const serverPackage = managerPackage + '/server'
const revisionKey = randomBytes(32)
const writes = new WeakMap()

// The loader represents a !!js node as a map with __jsExpr. As with DSH's
// holdsExpression(), a node anywhere in the config makes the *entire* row
// read-only. Recheck on every write, even when a caller knows its revision.
function plain(value, depth = 0) {
  if (depth > 64) return false
  if (value == null || typeof value === 'number' || typeof value === 'boolean') return true
  if (typeof value === 'string') return !value.replace(/\$\{credential:[A-Za-z_][A-Za-z0-9_]*\}/g, '').includes('${')
  if (Array.isArray(value)) return value.every(item => plain(item, depth + 1))
  if (typeof value !== 'object') return false
  const proto = Object.getPrototypeOf(value)
  return (proto === null || proto === Object.prototype) && !Object.hasOwn(value, '__jsExpr')
    && Object.values(value).every(item => plain(item, depth + 1))
}

function safeEndpoint(config) {
  if (!config || !plain(config)) return
  if (config.transport === 'stdio' && typeof config.command === 'string' && config.command.trim() && !config.command.includes('${')) {
    // Accept both Windows and POSIX path separators on any host.
    return { transport: 'stdio', command: win32.basename(config.command.trim()) }
  }
  if (config.transport === 'streamable-http' && typeof config.url === 'string') {
    try {
      const url = new URL(config.url)
      if (!['http:', 'https:'].includes(url.protocol) || url.origin.includes('${')) return
      const headers = Object.entries(config.headers ?? {})
      const bearer = headers.some(([key, value]) => key.toLowerCase() === 'authorization' && typeof value === 'string' && /^Bearer\s/i.test(value))
      const authKind = config.oauth != null ? 'oauth' : bearer ? 'token' : headers.length ? 'headers' : 'none'
      return { transport: config.transport, url: url.origin, authKind }
    } catch { /* unrecognized rows stay visible without a switch */ }
  }
}

function readFallback(ctx) {
  const editor = resolveOptionalService(ctx, 'configEditor')
  const manager = resolveOptionalService(ctx, 'pluginManager')
  const connectors = resolveOptionalService(ctx, 'connectors')
  const settings = resolveOptionalService(ctx, 'settings')
  if (typeof editor?.configuration !== 'function') return { available: false, servers: [], revision: '' }
  const nativeSwitch = typeof connectors?.setServerEnabled === 'function'
  const canWriteRows = !nativeSwitch && typeof manager?.setPluginEnabled === 'function'
  const canWriteSettings = settings?.writable === true && typeof settings.mutate === 'function'
  const digest = canWriteRows || canWriteSettings ? createHmac('sha256', revisionKey) : null
  const servers = []
  const ids = new Map()
  const namespaces = new Set()
  const add = (row, operation) => {
    ids.set(row.id, ids.has(row.id) ? null : operation)
    servers.push(row)
  }
  for (const { entry, inserted } of editor.configuration()) {
    const module = entry.options?.name
    const config = entry.options?.config
    if (module === managerPackage && typeof entry.options.id === 'string') namespaces.add(entry.options.id)
    if (module !== serverPackage) continue
    const key = entry.options.id ?? entry.id
    if (key == null) continue
    const id = String(key)
    let state
    try { state = entry.disabled ? 'off' : entry.fiber?.state === 2 ? 'on' : 'failed' }
    catch { state = 'failed' }
    const named = typeof config?.serverName === 'string' && /^[A-Za-z0-9_-]{1,32}$/.test(config.serverName)
    const name = named ? config.serverName : id
    const raw = named && plain(entry.options.disabled) ? safeEndpoint(config) : undefined
    if (digest) digest.update(JSON.stringify([id, entry.id, !!inserted, state, raw && config]))
    add({ id, name, state, raw, inherited: !inserted }, canWriteRows && inserted && raw && entry.id != null
      ? { kind: 'row', entryId: entry.id } : null)
  }
  // 0.2.2 stores native servers inside the manager's volatile Settings map,
  // rather than individual composition rows. Do not migrate either format.
  let descriptors = []
  if (namespaces.size && typeof settings?.describe === 'function') {
    try { descriptors = settings.describe({ redactSecrets: true }) ?? [] } catch { /* host settings unavailable */ }
  }
  for (const { ns, revision, value } of descriptors) {
    if (!namespaces.has(ns) || !value?.servers || typeof value.servers !== 'object') continue
    for (const [name, config] of Object.entries(value.servers)) {
      if (!/^[A-Za-z0-9_-]{1,32}$/.test(name)) continue
      const id = 'legacy:' + ns + ':' + name
      const state = config?.enabled === false ? 'off' : 'on'
      const raw = safeEndpoint(config)
      digest?.update(JSON.stringify([id, revision, state, raw]))
      add({ id, name, state, raw, legacy: true }, canWriteSettings && raw && Number.isSafeInteger(revision)
        ? { kind: 'settings', ns, name, revision } : null)
    }
  }
  for (const row of servers) if (ids.get(row.id) != null) row.writable = true
  return { available: true, servers, revision: digest?.digest('hex') ?? '', manager, settings, ids }
}

// DSH's probe reports raw tool names. The live registry and execution
// pipeline use dsh-mcp-client's publicToolName, including its hash suffix.
function publicToolName(server, tool) {
  const joined = `mcp__${server}__${tool}`
  const normalized = joined.replace(/[^A-Za-z0-9_-]/g, '_')
  if (normalized === joined && joined.length <= 64) return joined
  const hash = createHash('sha256').update(`${server}\0${tool}`).digest('hex').slice(0, 12)
  return normalized.slice(0, 51) + '_' + hash
}

export function bindDshToolGuard(ctx) {
  let active = false
  ctx.inject(['tools'], scope => {
    if (typeof scope.tools.guard !== 'function') return
    scope.effect(() => {
      const dispose = scope.tools.guard(({ name }) => {
        if (!name?.startsWith('mcp__')) return
        const disabled = disabledDshTools()
        if (!disabled.size) return
        for (const server of readFallback(scope).servers) {
          if (!name.startsWith(`mcp__${server.name}__`)) continue
          if (disabled.get(server.id)?.some(tool => publicToolName(server.name, tool) === name)) {
            return '此 MCP 工具已在 Plugin Hub 中停用。'
          }
        }
      })
      active = true
      return () => { active = false; dispose() }
    }, 'universal-plugin-hub: DSH tool permissions')
  })
  return () => active
}

export function fallbackServers(ctx, canToggleTools = false) {
  const { available, servers, revision } = readFallback(ctx)
  // Read existing registrations only. A probe would start another process
  // and could run a command merely because the user opened the page.
  const catalog = []
  let tools = []
  try { tools = resolveOptionalService(ctx, 'tools')?.getAll?.() ?? [] }
  catch { /* an optional tool registry can be absent during startup */ }
  const saved = canToggleTools && servers.length ? disabledDshTools() : new Map()
  for (const { id, name, state } of servers) {
    if (state !== 'on') continue
    const prefix = `mcp__${name}__`
    const disabledTools = saved.get(id) ?? []
    // Keep a probe's raw key when the same tool later appears in the
    // registry under a normalized name. Re-enabling must clear that key.
    const original = new Map(disabledTools.map(tool => [publicToolName(name, tool), tool]))
    const registered = tools.filter(t => t.name?.startsWith(prefix) && t.guidance?.section !== `mcp:${name}:tools`).map(t => ({
      name: original.get(t.name) ?? t.name.slice(prefix.length), description: typeof t.description === 'string' ? t.description : '',
      inputSchema: { properties: Object.fromEntries(Object.keys(t.parameters?.properties ?? {}).map(key => [key, {}])),
        required: Array.isArray(t.parameters?.required) ? t.parameters.required : [] },
    }))
    catalog.push({ id, name, tools: registered, canToggleTools, disabledTools })
  }
  return { available, servers, revision, ...(catalog.length ? { catalog } : {}) }
}

function refused(code, message) {
  return Object.assign(new Error(message), { code })
}

export function toggleFallbackServer(ctx, input) {
  const { id, enabled, revision } = input ?? {}
  if (typeof id !== 'string' || !id || id.length > 512 || typeof enabled !== 'boolean'
    || typeof revision !== 'string' || !/^[a-f0-9]{64}$/.test(revision)) {
    return Promise.reject(refused('invalid', '无效的 DSH 服务器开关请求'))
  }
  if (!ctx || (typeof ctx !== 'object' && typeof ctx !== 'function')) {
    return Promise.reject(refused('unsupported', '不支持从 Hub 切换此配置'))
  }
  const operation = (writes.get(ctx) ?? Promise.resolve()).then(async () => {
    const current = readFallback(ctx)
    if (!current.revision) throw refused('unsupported', '不支持从 Hub 切换此配置')
    if (current.revision !== revision) throw refused('conflict', '配置已变更，请刷新后重试')
    const target = current.ids.get(id)
    if (!target) throw refused('unsupported', '不支持从 Hub 切换此配置')
    // Write only the enable bit through the host's API, not to its patch file.
    if (target.kind === 'settings') {
      try {
        await current.settings.mutate(target.ns, [{ op: 'set', path: ['servers', target.name, 'enabled'], value: enabled }], target.revision)
      } catch (error) {
        if (error?.code === 'SETTINGS_CONFLICT') throw refused('conflict', '配置已变更，请刷新后重试')
        throw error
      }
      return { application: 'applied' }
    }
    const result = await current.manager.setPluginEnabled(target.entryId, enabled)
    if (result?.application === 'overridden') throw refused('unsupported', '此开关由 DSH 上层配置控制')
    if (result?.application !== 'applied' && result?.application !== 'restart-required') {
      throw refused('unsupported', 'DSH 未能切换此服务，请检查连接器设置')
    }
    return { application: result.application }
  })
  writes.set(ctx, operation.catch(() => {}))
  return operation
}
