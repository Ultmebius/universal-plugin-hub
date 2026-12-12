// An operation owns a plugin lane before acquiring its source lane. A newer
// intent invalidates outstanding discovery before it waits for either lock.
const PLUGIN_LOCKS = new Map()
const SOURCE_LOCKS = new Map()
const PLUGIN_EPOCHS = new Map()

function pluginLockKey(pluginName) {
  return pluginName == null ? '' : String(pluginName).toLowerCase()
}

export function currentPluginEpoch(pluginName) {
  return PLUGIN_EPOCHS.get(pluginLockKey(pluginName)) || 0
}

export function bumpPluginEpoch(pluginName) {
  const key = pluginLockKey(pluginName)
  const next = (PLUGIN_EPOCHS.get(key) || 0) + 1
  PLUGIN_EPOCHS.set(key, next)
  return next
}

async function acquireKeyedLock(locks, key, fn) {
  if (!key) return fn()
  const prior = locks.get(key)
  let release
  const current = new Promise((resolve) => { release = resolve })
  locks.set(key, current)
  try {
    if (prior) await prior
    return await fn()
  } finally {
    if (locks.get(key) === current) locks.delete(key)
    release()
  }
}

/**
 * Serialize lifecycle operations on the same plugin while running immediately
 * when the lock is idle so startup repair reaches its first fs attempt synchronously.
 */
export function withPluginLock(pluginName, fn) {
  return acquireKeyedLock(PLUGIN_LOCKS, pluginLockKey(pluginName), fn)
}

/**
 * Serialize source-level mutations (clone, refresh, uninstall-source, install/update).
 * Always acquire after withPluginLock when both locks are required.
 */
export function withSourceLock(sourceId, fn) {
  return acquireKeyedLock(SOURCE_LOCKS, sourceId, fn)
}


export function isPluginLocked(pluginName) {
  return PLUGIN_LOCKS.has(pluginLockKey(pluginName))
}

const mutations = new Map()

export async function withPluginMutation(pluginName, kind, cancelProbes, run) {
  const key = pluginLockKey(pluginName)
  const active = mutations.get(key)
  if (active) {
    const label = active === 'install' ? '安装' : '更新'
    throw Object.assign(new Error('插件 ' + pluginName + ' 正在' + label), { status: 409 })
  }
  mutations.set(key, kind)
  try {
    bumpPluginEpoch(pluginName)
    cancelProbes(pluginName)
    return await withPluginLock(pluginName, run)
  } finally {
    mutations.delete(key)
  }
}
