import { createHmac, randomBytes } from 'node:crypto'
import { basename } from 'node:path'
import { resolveOptionalService } from '../store.js'

// A profile may retain custom rows after the experimental Connectors UI
// (and therefore its watchServers remote) has been switched off.
const managerPackage = '@deepseek-ai/dsh-mcp-manager'
const serverPackage = managerPackage + '/server'
const revisionKey = randomBytes(32)
const writes = new WeakMap()

function plain(value) {
  if (value == null || typeof value === 'number' || typeof value === 'boolean') return true
  if (typeof value === 'string') return !value.includes('${') || value.includes('${credential:')
  if (Array.isArray(value)) return value.every(plain)
  if (typeof value !== 'object') return false
  const proto = Object.getPrototypeOf(value)
  return (proto === null || proto === Object.prototype) && Object.values(value).every(plain)
}

function safeEndpoint(config) {
  if (!config || !plain(config)) return
  if (config.transport === 'stdio' && typeof config.command === 'string') {
    return { transport: 'stdio', command: basename(config.command) }
  }
  if (config.transport === 'streamable-http') {
    try {
      const url = new URL(config.url)
      if (['http:', 'https:'].includes(url.protocol)) return { transport: config.transport, url: url.origin }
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
    const name = typeof config?.serverName === 'string' ? config.serverName : id
    const raw = safeEndpoint(config)
    if (digest) digest.update(JSON.stringify([id, entry.id, !!inserted, state, raw && config]))
    add({ id, name, state, raw }, canWriteRows && inserted && raw && entry.id != null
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

export function fallbackServers(ctx) {
  const { available, servers, revision } = readFallback(ctx)
  return { available, servers, revision }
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
    if (result?.application !== 'applied' && result?.application !== 'restart-required') {
      throw refused('unsupported', 'DSH 未能切换此服务，请检查连接器设置')
    }
    return { application: result.application }
  })
  writes.set(ctx, operation.catch(() => {}))
  return operation
}
