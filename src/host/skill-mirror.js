// Keep the filesystem provider in sync until all supported runtimes can
// provide the same resource paths, lifecycle and slash-command discovery.
import { existsSync, lstatSync, mkdirSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { setImmediate as yieldToHost } from 'node:timers/promises'
import { readState, installedDir, dshSkillsDir, removeManagedDir } from '../store.js'
import { isUploadedSkillTarget } from '../skill-uploads.js'
import { withPluginLock } from '../install/transaction.js'
import { replaceManagedDirAsync, retryManagedDirOperation } from '../install/files.js'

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
export async function syncPluginSkillsToDsh(pluginName, shouldSync = () => true, { repairOnly = false } = {}) {
  const target = installedDir(pluginName)
  const pluginSkillsDir = join(target, 'skills')
  if (!existsSync(pluginSkillsDir)) return []

  const dshSkills = dshSkillsDir()
  mkdirSync(dshSkills, { recursive: true })

  const keepExisting = path => !shouldSync() || isUploadedSkillTarget(path)
  const candidates = []
  for (const entry of readdirSync(pluginSkillsDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue
    const srcSkillDir = join(pluginSkillsDir, entry.name)
    if (!existsSync(join(srcSkillDir, 'SKILL.md'))) continue
    candidates.push({ name: entry.name, srcSkillDir, destSkillDir: join(dshSkills, entry.name) })
  }

  const synced = []
  if (repairOnly) {
    for (const item of candidates) {
      if (await replaceManagedDirAsync(item.srcSkillDir, item.destSkillDir, keepExisting, true, { allowTrash: true })) {
        synced.push(item.name)
      }
      await yieldToHost()
    }
    return synced
  }

  const settled = await Promise.allSettled(candidates.map(async (item) => {
    if (await replaceManagedDirAsync(item.srcSkillDir, item.destSkillDir, keepExisting, false, { allowTrash: true, deferCleanup: true })) {
      synced.push(item.name)
    }
  }))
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

function skillOwnedByOtherEnabledPlugin(pluginName, skillName, plugins = readState().plugins) {
  for (const rec of plugins || []) {
    if (!rec || rec.name === pluginName || rec.enabled === false) continue
    const otherSkillDir = join(installedDir(rec.name), 'skills', skillName)
    if (existsSync(join(otherSkillDir, 'SKILL.md')) || existsSync(join(otherSkillDir, 'skill.md'))) {
      return true
    }
  }
  return false
}

export async function removePluginSkillsFromDsh(pluginName, { allowQuarantine = true, preserveOtherEnabled = true, deferCleanup = false } = {}) {
  const target = installedDir(pluginName)
  const pluginSkillsDir = join(target, 'skills')
  const dshSkills = dshSkillsDir()
  if (!existsSync(dshSkills)) return []

  const otherEnabledPlugins = preserveOtherEnabled
    ? (readState().plugins || []).filter((rec) => rec && rec.name !== pluginName && rec.enabled !== false)
    : []
  const targets = []
  if (existsSync(pluginSkillsDir)) {
    for (const entry of readdirSync(pluginSkillsDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue
      const destSkillDir = join(dshSkills, entry.name)
      if (isUploadedSkillTarget(destSkillDir)) continue
      if (preserveOtherEnabled && skillOwnedByOtherEnabledPlugin(pluginName, entry.name, otherEnabledPlugins)) continue
      if (pathMayExist(destSkillDir)) targets.push({ name: entry.name, dest: destSkillDir })
    }
  }

  // Older installs may have exposed the compiled subagent hub separately.
  const subagentHubDir = join(dshSkills, `${pluginName}-agents`)
  if (!isUploadedSkillTarget(subagentHubDir) && pathMayExist(subagentHubDir)) {
    targets.push({ name: `${pluginName}-agents`, dest: subagentHubDir })
  }

  const removed = []
  const settled = await Promise.allSettled(targets.map(async ({ name, dest }) => {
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
    results[plugin.name] = await withPluginLock(plugin.name, async () => {
      const stillEnabled = () => readState().plugins.some(current =>
        current.name === plugin.name && current.installedAt === plugin.installedAt && current.enabled !== false)
      if (!stillEnabled()) return []
      return syncPluginSkillsToDsh(plugin.name, stillEnabled, { repairOnly: true })
    })
  }
  return results
}
