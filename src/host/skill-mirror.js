// Keep the filesystem provider in sync until all supported runtimes can
// provide the same resource paths, lifecycle and slash-command discovery.
import { existsSync, lstatSync, mkdirSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { setImmediate as yieldToHost } from 'node:timers/promises'
import { readState, installedDir, dshSkillsDir, removeManagedDir } from '../store.js'
import { isUploadedSkillTarget } from '../skill-uploads.js'
import { withPluginLock } from '../install/transaction.js'
import { hasMatchingSkillCopy, replaceManagedDirAsync, retryManagedDirOperation } from '../install/files.js'

const mirrorLocks = new Map()
const mirrorKey = name => process.platform === 'win32' ? name.toLowerCase() : name

// The existing plugin lock protects one record. Two plugins can also write
// the same native directory. Reserve their folder names together, before any
// await, and hold them until the matching state change has been committed.
export async function withSkillMirrorLock(pluginName, run, checkout, projected = []) {
  const names = new Set([mirrorKey(`${pluginName}-agents`)])
  for (const name of projected) names.add(mirrorKey(name))
  for (const root of [installedDir(pluginName), checkout]) {
    if (!root || !existsSync(join(root, 'skills'))) continue
    for (const entry of readdirSync(join(root, 'skills'), { withFileTypes: true })) {
      if (entry.isDirectory()) names.add(mirrorKey(entry.name))
    }
  }
  const waiting = new Set()
  let release
  const done = new Promise(resolve => { release = resolve })
  for (const name of names) {
    const previous = mirrorLocks.get(name)
    if (previous) waiting.add(previous)
    mirrorLocks.set(name, done)
  }
  try {
    if (waiting.size) await Promise.all(waiting)
    return await run()
  } finally {
    for (const name of names) if (mirrorLocks.get(name) === done) mirrorLocks.delete(name)
    release()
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

/**
 * Synchronize all skills from an installed plugin into $DSH_HOME/skills.
 * This ensures DSH Desktop's @deepseek-ai/dsh-skill-filesystem discovers them
 * natively and hot-reloads them into the composer's "/" slash command menu.
 */
export async function syncPluginSkillsToDsh(pluginName, shouldSync = () => true, { repairOnly = false, preferred, owners, recovery } = {}) {
  const target = installedDir(pluginName)
  const pluginSkillsDir = join(target, 'skills')
  if (!existsSync(pluginSkillsDir)) return []

  const dshSkills = dshSkillsDir()
  mkdirSync(dshSkills, { recursive: true })

  const keepExisting = path => !shouldSync() || isUploadedSkillTarget(path)
  const providers = enabledProviders(pluginName)
  const candidates = []
  for (const entry of readdirSync(pluginSkillsDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue
    const srcSkillDir = join(pluginSkillsDir, entry.name)
    if (!existsSync(join(srcSkillDir, 'SKILL.md'))) continue
    candidates.push({ name: entry.name, srcSkillDir, destSkillDir: join(dshSkills, entry.name) })
  }

  const synced = []
  const sync = async ({ name, srcSkillDir, destSkillDir }) => {
    const others = providers(name)
    if (others.length) {
      if (keepExisting(destSkillDir)) return
      const owner = preferred?.has(name) ? pluginName
        : await currentProvider(pluginName, srcSkillDir, destSkillDir, others, name)
      owners?.set(name, owner)
      if (owner !== pluginName) return
    }
    if (recovery && !keepExisting(destSkillDir)) recovery.preserve(destSkillDir)
    if (await replaceManagedDirAsync(srcSkillDir, destSkillDir, keepExisting, repairOnly || !!others.length,
        { allowTrash: true, deferCleanup: !repairOnly })) synced.push(name)
  }
  if (repairOnly) {
    for (const item of candidates) {
      await sync(item)
      await yieldToHost()
    }
    return synced
  }

  const settled = await Promise.allSettled(candidates.map(sync))
  const rejected = settled.find((item) => item.status === 'rejected')
  if (rejected) throw rejected.reason
  return synced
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

const installOrder = rec => rec.firstInstalledAt ?? rec.installedAt ?? 0

function enabledProviders(pluginName) {
  const others = readState().plugins
    .filter(rec => rec && rec.enabled !== false && rec.name !== pluginName)
    .sort((a, b) => installOrder(a) - installOrder(b))
  return skillName => others.flatMap(rec => {
    const dir = join(installedDir(rec.name), 'skills', skillName)
    return existsSync(join(dir, 'SKILL.md')) || existsSync(join(dir, 'skill.md')) ? [{ rec, dir }] : []
  })
}

// Commit choices together with the plugin record. A failed update leaves the
// last good choice intact even if the native copy needs repair after restart.
export function updateSkillOwners(state, pluginName, owners) {
  const choices = new Map(Object.entries(state.sharedSkillOwners || {}))
  for (const [name, owner] of choices) if (owner === pluginName) choices.delete(name)
  for (const [name, owner] of owners || []) choices.set(name, owner)
  if (choices.size) state.sharedSkillOwners = Object.fromEntries(choices)
  else delete state.sharedSkillOwners
}

async function currentProvider(pluginName, src, dest, others, name) {
  const state = readState()
  const rec = state.plugins.find(p => p.name === pluginName && p.enabled !== false)
  const candidates = rec ? [...others, { rec, dir: src }].sort((a,b) => installOrder(a.rec) - installOrder(b.rec)) : others
  if (candidates.length === 1) return candidates[0].rec.name
  const owner = state.sharedSkillOwners?.[name]
  if (candidates.some(p => p.rec.name === owner)) return owner
  // Legacy installs lack an owner. Compare the full skill, including its assets.
  for (const provider of candidates) {
    if (await hasMatchingSkillCopy(provider.dir, dest)) return provider.rec.name
  }
  return candidates[0].rec.name
}

export async function removePluginSkillsFromDsh(pluginName, { allowQuarantine = true, preserveOtherEnabled = true, deferCleanup = false, preferred } = {}) {
  const target = installedDir(pluginName)
  const pluginSkillsDir = join(target, 'skills')
  const dshSkills = dshSkillsDir()
  if (!existsSync(dshSkills)) return []

  const providers = preserveOtherEnabled ? enabledProviders(pluginName) : () => []
  const targets = []
  if (existsSync(pluginSkillsDir)) {
    for (const entry of readdirSync(pluginSkillsDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue
      const destSkillDir = join(dshSkills, entry.name)
      if (isUploadedSkillTarget(destSkillDir)) continue
      const others = providers(entry.name)
      if (others.length || pathMayExist(destSkillDir)) targets.push({ name: entry.name, dest: destSkillDir, others })
    }
  }

  // Older installs may have exposed the compiled subagent hub separately.
  const hub = `${pluginName}-agents`
  const subagentHubDir = join(dshSkills, hub)
  if (pathMayExist(subagentHubDir) && !isUploadedSkillTarget(subagentHubDir) &&
      !targets.some(target => mirrorKey(target.name) === mirrorKey(hub)) && !providers(hub).length) {
    targets.push({ name: hub, dest: subagentHubDir })
  }

  const removed = []
  const settled = await Promise.allSettled(targets.map(async ({ name, dest, others }) => {
    if (others?.length) {
      const owner = await currentProvider(pluginName, join(pluginSkillsDir, name), dest, others, name)
      if (owner === pluginName) preferred?.add(name)
      const fallback = others.find(p => p.rec.name === owner) || others[0]
      await replaceManagedDirAsync(fallback.dir, dest, isUploadedSkillTarget, true, { allowTrash: allowQuarantine, deferCleanup })
      return
    }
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
    results[plugin.name] = await withPluginLock(plugin.name, () => withSkillMirrorLock(plugin.name, () => {
      const stillEnabled = () => readState().plugins.some(current =>
        current.name === plugin.name && current.installedAt === plugin.installedAt && current.enabled !== false)
      if (!stillEnabled()) return []
      return syncPluginSkillsToDsh(plugin.name, stillEnabled, { repairOnly: true })
    }))
  }
  return results
}
