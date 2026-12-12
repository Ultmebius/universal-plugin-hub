import { existsSync } from 'node:fs'
import { installedDir, pluginDataDir, slugify } from '../store.js'
import { expandPluginVars, listLspServers, resolvePluginCommand } from '../parser.js'
import { readCordisPatch, writeCordisPatch } from './patch.js'
import { resolveCommandPath } from './command.js'
import { LSP_CORE_ID, LSP_TOOL_ID, LSP_DEF_PKG, LSP_STDIO_PKG, LSP_TOOL_PKG } from './lsp.js'

// ── LSP server registration (cordis.patch.yml → @deepseek-ai/dsh-lsp-stdio) ──
//
// DSH exposes LSP as a capability seam with three packages:
//   @deepseek-ai/dsh-lsp         (service definition, mounted once)
//   @deepseek-ai/dsh-lsp-stdio   (stdio provider, one instance per server)
//   @deepseek-ai/dsh-tool-lsp    (model-facing tool, mounted once)
// Claude plugin marketplaces declare these in the `lspServers` field, whose
// shape (command/args/extensionToLanguage/env) matches dsh-lsp-stdio's
// `servers` table directly, so registration is a straight pass-through.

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
  const resolved = expandPluginVars(serverConfig || {}, pluginRoot, dataDir)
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
  return registerLspDefinitions(pluginName, getPluginLspServers(pluginName))
}

export function registerLspDefinitions(pluginName, servers) {
  const results = []
  for (const s of servers) {
    results.push(registerLspServer(pluginName, s.name, s))
  }
  return results
}

/** Active state for one LSP server of an installed plugin. */
export function isLspActive(pluginName, serverName) {
  return !!getLspEntry(pluginName, serverName)
}

/** Return true when at least one declared LSP server passes pre-flight resolution. */
export function canRegisterAnyLsp(pluginRoot, dataDir, servers) {
  for (const s of servers) {
    const resolved = expandPluginVars(s || {}, pluginRoot, dataDir)
    const resolvedCmd = resolvePluginCommand(s?.command, pluginRoot, dataDir)
    if (!resolvedCmd || typeof resolvedCmd !== 'string' || !resolvedCmd.trim()) continue
    if (!resolved.extensionToLanguage || typeof resolved.extensionToLanguage !== 'object' || Object.keys(resolved.extensionToLanguage).length === 0) continue
    if (resolveCommandPath(resolvedCmd, process.env, { cwd: pluginRoot })) return true
  }
  return false
}
