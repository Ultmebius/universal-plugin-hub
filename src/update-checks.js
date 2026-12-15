// One instance per mounted Hub. Keep only version metadata for installed
// entries, never the filtered rows or the credentials of a marketplace.
export function createUpdateChecks({
  readState, catalog, refresh, complete = () => true, now = Date.now, later = setTimeout, cancel = clearTimeout,
}) {
  const sources = new Map()
  const instance = Date.now()
  const queue = []
  const backoff = [15_000, 60_000]
  let running = 0
  let disposed = false
  let revision = 0

  function clearRetry(item) {
    if (item.timer != null) cancel(item.timer)
    item.timer = null
    item.retryAt = null
  }

  function merge(item, rows, authoritative, baseline) {
    const byName = new Map(rows.filter(r => r?.sourceId === item.id).map(r => [r.name, r]))
    for (const name of item.names) {
      // Only protect a name whose version actually changed mid-request.
      // A repeated detail read of the old version must not mask a fresh pull.
      const current = item.entries.get(name)
      if (baseline && baseline.get(name) !== current) continue
      const row = byName.get(name)
      const version = row?.version || row?.detail?.version
      if (version && !row.sourceMissing && current?.version !== version) {
        item.entries.set(name, { sourceId: item.id, name, version })
      } else if (authoritative && row && !version) {
        item.entries.set(name, { sourceId: item.id, name })
      } else if (authoritative && !row && !current?.sourceMissing) {
        item.entries.set(name, { sourceId: item.id, name, sourceMissing: true })
      }
    }
    revision++
  }

  function reconcile() {
    if (disposed) return
    const state = readState()
    const active = new Set()
    for (const source of state.sources) {
      const id = source.id
      if (source.virtual) continue
      const names = new Set(state.plugins.filter(p => p.sourceId === id).map(p => p.name))
      if (!names.size) continue
      active.add(id)
      let item = sources.get(id)
      const unversioned = new Set(state.plugins.filter(p => p.sourceId === id && !p.version).map(p => p.name))
      const key = JSON.stringify([source.url, [...names].sort(), [...unversioned].sort()])
      if (item?.key === key) continue
      if (item) clearRetry(item)
      item = {
        id, key, names, unversioned, entries:new Map(), success:-Infinity, attempts:0,
        local:id === 'local' || /^local(?:-upload|-market)?:\/\//i.test(source.url || ''),
      }
      sources.set(id, item)
      try { merge(item, catalog(id, names), false) } catch { item.failed = true }
    }
    for (const [id, item] of sources) {
      if (!active.has(id)) { clearRetry(item); sources.delete(id); revision++ }
    }
  }

  function current(item) {
    return !disposed && sources.get(item.id) === item
  }

  function pump() {
    while (running < 2 && queue.length) {
      const { item, resolve, reject } = queue.shift()
      if (!current(item)) { resolve([]); continue }
      running++
      Promise.resolve().then(async () => {
        reconcile()
        if (!current(item)) return []
        const baseline = new Map(item.entries)
        const rows = await refresh(item.id)
        reconcile()
        if (!current(item)) return []
        // A parser returning no usable rows is ambiguous. Do not silently
        // discard the last known versions after a broken or partial checkout.
        if (!Array.isArray(rows) || !rows.some(r => r?.sourceId === item.id && r.name)) {
          throw new Error('未能确认市场清单')
        }
        const missing = [...item.names].some(name => !rows.some(r => r.name === name))
        if (missing && !complete(item.id, rows)) {
          merge(item, rows, false, baseline)
          throw new Error('部分插件未能解析，保留上次检查结果')
        }
        merge(item, rows, true, baseline)
        item.success = now()
        item.failed = false
        item.attempts = 0
        return rows
      }).catch(error => {
        if (current(item)) {
          item.failed = true
          const ms = !item.local && backoff[item.attempts++]
          if (ms) {
            item.retryAt = now() + ms
            item.timer = later(() => {
              clearRetry(item)
              if (current(item)) enqueue(item).catch(() => {})
            }, ms)
            item.timer?.unref?.()
          }
        }
        throw error
      }).finally(() => {
        running--
        item.pending = null
        revision++
        pump()
      }).then(resolve, reject)
    }
  }

  function enqueue(item) {
    if (item.pending) return item.pending
    clearRetry(item)
    item.pending = new Promise((resolve, reject) => queue.push({ item, resolve, reject }))
    revision++
    pump()
    return item.pending
  }

  function snapshot() {
    reconcile()
    const all = [...sources.values()]
    const retry = all.map(s=>s.retryAt).filter(Boolean)
    return {
      instance, revision, entries:all.flatMap(s=>[...s.entries.values()]),
      unknown: all.flatMap(s => [...s.names].filter(name => s.unversioned.has(name) ||
        !s.entries.has(name)).map(name => ({ sourceId: s.id, name }))),
      refreshed: Object.fromEntries(all.filter(s=>Number.isFinite(s.success)).map(s=>[s.id,s.success])),
      failed:all.filter(s=>s.failed).map(s=>s.id),
      checking:all.filter(s=>s.pending).map(s=>s.id),
      retryAt:retry.length ? Math.min(...retry) : null,
    }
  }

  function check({ reconnect = false } = {}) {
    reconcile()
    for (const item of sources.values()) {
      if (item.pending || (!reconnect && item.timer != null)) continue
      try {
        const rows = catalog(item.id, item.names)
        merge(item, rows, false)
        if (item.local) item.failed = !rows.length
      } catch { item.failed = true }
      if (item.local || item.unversioned.size === item.names.size) continue
      if (!item.failed && now() - item.success < 300_000) continue
      item.attempts = 0
      enqueue(item).catch(() => {})
    }
    return snapshot()
  }

  return {
    snapshot, check,
    observe(id, rows) {
      reconcile()
      const item = sources.get(id)
      if (item) merge(item, rows, false)
    },
    pull(id) {
      reconcile()
      const item = sources.get(id)
      if (!item) return refresh(id)
      if (!item.pending) item.attempts = 0
      return enqueue(item)
    },
    dispose() {
      disposed = true
      for (const item of sources.values()) clearRetry(item)
      sources.clear()
      pump()
    },
  }
}
