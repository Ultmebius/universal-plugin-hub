import { createHash, randomUUID } from 'node:crypto'
import { closeSync, openSync, readSync } from 'node:fs'
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { setImmediate } from 'node:timers/promises'
import { compactWebsiteArtwork, fetchRemotePluginIcons, getOrFetchIcon, githubPublisherIcon, isRepositoryArtworkUrl, readyCatalogIcon, readyPublisherIcon, setLru } from './icons.js'
import { marketplaceArtworkRevision, readMarketplace, readMarketplaceIconRows } from './parser.js'
import { cachedWebsiteArtwork, isArtworkWebsite, readPublicArtwork, readWebsiteArtwork } from './website-artwork.js'
import { safeSegment } from './market.js'
import { marketRoot, readState, sourceCacheDir } from './store.js'
import { loadVerifiedBrands } from './brand-artwork.js'

const artworkJobs = new Map()
const artworkCache = new Map()
const ARTWORK_CACHE_LIMIT = 4
export const ARTWORK_FORMAT = 8
const INLINE_BUDGET = 8 * 1024 * 1024
const STARTUP_BUDGET = 128 * 1024
const ARTWORK_RETRY_MS = 6 * 60 * 60 * 1000
const OPENING_CARD_COUNT = 24
const OPENING_WAIT_MS = 1100
const remoteQueue = []
let remoteActive = 0

function processRemoteQueue() {
  while (remoteActive < 6 && remoteQueue.length) {
    const run = remoteQueue.shift()
    remoteActive++
    void run().finally(() => { remoteActive--; processRemoteQueue() })
  }
}

function resolveInBackground(work) {
  return new Promise(resolve => {
    remoteQueue.push(async () => { try { resolve(await work()) } catch { resolve(null) } })
    processRemoteQueue()
  })
}

function artworkWebsites(links) {
  return [...new Set(links.filter(isArtworkWebsite))].slice(0, 2)
}

function snapshotPath(sourceId, format = ARTWORK_FORMAT) {
  const filename = `${safeSegment(sourceId, 'source id')}.json`
  const root = join(marketRoot(), 'catalog-artwork')
  return format ? join(root, `v${format}`, filename) : join(root, filename)
}

function retireLegacyArtwork(sourceId) {
  return Promise.all([0, 7].map(format => rm(snapshotPath(sourceId, format), { force: true }).catch(() => {})))
}

async function readCheckoutRevision(sourceId) {
  const git = join(sourceCacheDir(sourceId), '.git')
  try {
    const head = (await readFile(join(git, 'HEAD'), 'utf8')).trim()
    const ref = head.match(/^ref: (refs\/[\w./-]+)$/)?.[1]
    if (!ref || ref.split('/').includes('..')) return head
    try { return (await readFile(join(git, ref), 'utf8')).trim() } catch {
      const packed = await readFile(join(git, 'packed-refs'), 'utf8')
      return packed.split(/\r?\n/).find(line => line.endsWith(' ' + ref))?.split(' ')[0] || head
    }
  } catch { return '' }
}

async function saveArtwork(file, artwork, job) {
  const temporary = `${file}.${randomUUID()}.tmp`
  try {
    await mkdir(dirname(file), { recursive: true })
    const { head, scannedRevision, ...snapshot } = artwork
    // Keep the bounded boot payload and the full snapshot in one atomic file.
    await writeFile(temporary, JSON.stringify({ format: ARTWORK_FORMAT, updatedAt: snapshot.updatedAt, icons: head }) + '\n' + JSON.stringify(snapshot))
    if (job.obsolete) return false
    await rename(temporary, file)
    return true
  } finally {
    await rm(temporary, { force: true }).catch(() => {})
  }
}

function artworkIdentity({ name, version, source, homepage }) {
  return JSON.stringify([name, version, source, homepage])
}

function firstMarketSource() {
  try {
    return readState().sources.find(source => source?.id && !source.virtual)?.id
  } catch {
    return undefined
  }
}

export function startupMarketplaceArtwork(sourceId = firstMarketSource()) {
  if (!sourceId) return null
  const cached = artworkCache.get(sourceId)
  if (cached) return { sourceId, format: ARTWORK_FORMAT, icons: cached.head, updatedAt: cached.updatedAt }
  let descriptor
  try {
    descriptor = openSync(snapshotPath(sourceId), 'r')
    const bytes = Buffer.alloc(STARTUP_BUDGET + 1)
    const size = readSync(descriptor, bytes, 0, bytes.length, 0)
    const newline = bytes.subarray(0, size).indexOf(10)
    if (newline < 0) return null
    const saved = JSON.parse(bytes.toString('utf8', 0, newline))
    return saved.format === ARTWORK_FORMAT && saved.icons ? { sourceId, format: ARTWORK_FORMAT, updatedAt: saved.updatedAt, icons: saved.icons } : null
  } catch { return null } finally {
    if (descriptor !== undefined) closeSync(descriptor)
  }
}

function makeStartupPreview(rows, icons) {
  const head = Object.create(null)
  let remaining = STARTUP_BUDGET - 64
  for (const { name } of rows.slice(0, 40)) {
    if (!icons[name]) continue
    const bytes = Buffer.byteLength(JSON.stringify(icons[name])) + name.length + 4
    if (bytes > remaining) continue
    remaining -= bytes
    head[name] = icons[name]
  }
  return head
}

async function readSavedArtwork(file) {
  try {
    const contents = await readFile(file, 'utf8')
    const index = contents.indexOf('\n')
    if (index < 0) return null
    const header = JSON.parse(contents.slice(0, index))
    const snapshot = JSON.parse(contents.slice(index + 1))
    if (header.format === ARTWORK_FORMAT && snapshot.format === ARTWORK_FORMAT && header.icons && snapshot.icons && snapshot.identities) {
      return { ...snapshot, head: header.icons }
    }
  } catch {}
  return null
}

async function buildArtwork(sourceId, job) {
  const file = snapshotPath(sourceId)
  let cached = artworkCache.get(sourceId)
  if (!cached) {
    cached = await readSavedArtwork(file)
    if (cached && !job.obsolete && !job.rebuild) {
      job.showLocal(cached)
      if (cached.retryAfter > Date.now()) job.showOpening(cached)
    }
    if (cached && !job.obsolete) await retireLegacyArtwork(sourceId)
  }
  const rows = readMarketplace(sourceId, undefined, { compactCatalog: true })
  const fingerprint = createHash('sha256').update(await readCheckoutRevision(sourceId)).update(JSON.stringify(rows.map(artworkIdentity))).digest('hex')
  const scannedRevision = job.sourceRevision
  if (!job.rebuild && cached?.fingerprint === fingerprint && cached.scannedRevision === scannedRevision
    && cached.retryAfter > Date.now()) {
    job.showLocal(cached)
    return setLru(artworkCache, ARTWORK_CACHE_LIMIT, sourceId, cached)
  }
  const installedNames = new Set(readState().plugins.map(plugin => plugin.name))
  const verifiedBrandArt = await loadVerifiedBrands()
  const sorted = [...rows].sort((a, b) => Number(installedNames.has(b.name)) - Number(installedNames.has(a.name))
    || (a.displayName || a.name).localeCompare(b.displayName || b.name))
  const firstCards = new Set(sorted.slice(0, OPENING_CARD_COUNT).map(row => row.name))
  const icons = Object.create(null)
  const identities = Object.create(null)
  const remote = []
  let remaining = INLINE_BUDGET
  const add = (name, preview) => {
    if (!preview?.src) return
    const bytes = JSON.stringify(preview).length
    const previousBytes = icons[name] ? JSON.stringify(icons[name]).length : 0
    if (bytes > remaining + previousBytes) return
    remaining += previousBytes - bytes
    icons[name] = preview
  }
  let current = cached
  const publish = (retryAfter) => {
    const names = Object.keys(icons)
    const unchanged = current?.format === ARTWORK_FORMAT && current.fingerprint === fingerprint && Object.keys(current.icons).length === names.length && names.every(name => {
      const before = current.icons[name], after = icons[name]
      return before?.src === after.src && before.dark === after.dark && before.publisher === after.publisher
        && before.product === after.product && before.website === after.website
    })
    const artwork = { format: ARTWORK_FORMAT, fingerprint, revision: unchanged ? current.revision : randomUUID(),
      updatedAt: unchanged ? current.updatedAt : Math.max(Date.now(), (current?.updatedAt || 0) + 1), icons: { ...icons }, identities,
      head: unchanged ? current.head : makeStartupPreview(sorted, icons), scannedRevision, retryAfter }
    current = job.latest = setLru(artworkCache, ARTWORK_CACHE_LIMIT, sourceId, artwork)
    return current
  }
  // Keep disk and image inspection out of the handlers serving the list.
  for (let offset = 0; offset < sorted.length;) {
    await setImmediate()
    if (job.obsolete) break
    const first = offset === 0
    const batch = sorted.slice(offset, offset + (first ? OPENING_CARD_COUNT : 20))
    offset += batch.length
    const rowsByName = new Map(batch.map(row => [row.name, row]))
    for (const item of readMarketplaceIconRows(sourceId, new Set(rowsByName.keys()))) {
      const identity = artworkIdentity(rowsByName.get(item.name))
      const previous = cached?.identities?.[item.name] === identity && cached.icons[item.name]
      const manifest = await readyCatalogIcon(item.icons)
      const discovery = !manifest && await readyCatalogIcon(item.icons, { discoveries: true })
      const publisher = githubPublisherIcon(item.source, item.metadata)
      const verified = verifiedBrandArt.get(item.name)
      const repository = String(item.source?.url || '').toLowerCase().replace(/\/$/, '').replace(/\.git$/, '')
      const matchesVerified = verified && (verified.repositories.includes(repository)
        || (verified.directory ? !repository && verified.sources?.includes(sourceId) : sourceId === 'anthropic'))
      const official = matchesVerified ? { src: verified.src, product: true } : null
      const websites = artworkWebsites(item.icons.websites)
      const remoteListing = item.icons.listing.flatMap(({ light, dark }) => [light, dark])
        .filter(url => url?.startsWith('/universal-plugin-hub/api/icon?'))
      // A failed network lookup can keep its last good bytes. A removed local
      // icon or discovery should fall through to the next current candidate.
      const previousAuthored = previous?.src?.startsWith('data:image/') && !previous.publisher && !previous.product
        && (item.iconManifestRemote || remoteListing.length) ? previous : null
      const authored = manifest || previousAuthored
      const fromDirectory = official && verified.directory
      let selected = (fromDirectory ? official : authored || official) || (discovery && { ...discovery, product: true })
      if (!selected) {
        for (const website of websites) {
          const src = await cachedWebsiteArtwork(website)
          if (src) { selected = { src, product: true, website: true }; break }
        }
      }
      const previousFallback = (previous?.publisher && publisher) || (previous?.website && websites.length) ? previous : null
      selected ||= previousFallback || await readyPublisherIcon(publisher)
      identities[item.name] = identity
      add(item.name, selected)
      const retry = job.rebuild || !cached || cached.retryAfter <= Date.now() || cached.identities?.[item.name] !== identity
      const hasUnreadyListing = remoteListing.some(url => job.rebuild || !item.icons.previews?.[url])
      const needsManifest = !fromDirectory && (hasUnreadyListing || (item.iconManifestRemote && !manifest))
      if (retry && (needsManifest || ((!selected || selected.publisher || selected.website) && (websites.length || publisher)))) {
        remote.push({ ...item, publisher, websites, needsManifest, first: firstCards.has(item.name),
          priority: (item.staleCheckout ? 2 : 0) + (installedNames.has(item.name) ? 1 : 0) })
      }
    }
    if (first && !cached && offset < sorted.length && Object.keys(icons).length) {
      job.showLocal(publish(0))
    }
  }
  if (job.obsolete) return cached || { icons: {} }
  const loadRemote = async (url) => {
    if (!isRepositoryArtworkUrl(url)) return readPublicArtwork(url, undefined, { save: true })
    try { return compactWebsiteArtwork((await getOrFetchIcon(url, { refresh: job.rebuild })).buffer) } catch { return null }
  }
  const local = publish(remote.length ? 0 : Date.now() + ARTWORK_RETRY_MS)
  job.remote = remote.length > 0
  job.pendingNames = new Set(remote.filter(({ name, needsManifest }) => {
    const icon = icons[name]
    if (!icon || icon.publisher || icon.website) return true
    // A previously resolved mark for the same catalog item can stay visible
    // during periodic validation. An unverified fallback still waits.
    return needsManifest && !(cached?.retryAfter && cached.identities?.[name] === identities[name]
      && cached.icons[name]?.src === icon.src)
  }).map(item => item.name))
  job.showLocal(local)
  let openingRemaining = remote.filter(item => item.first).length
  if (!openingRemaining) job.showOpening(local)
  let pendingWrite = Promise.resolve()
  const persist = (snapshot) => {
    pendingWrite = pendingWrite.then(async () => {
      if (job.obsolete) return
      try {
        if (await saveArtwork(file, snapshot, job)) {
          job.persisted = snapshot
          await retireLegacyArtwork(sourceId)
        }
      } catch {
        snapshot.retryAfter = 0
      }
    })
    return pendingWrite
  }
  void persist(local)
  if (!remote.length || job.obsolete) {
    await pendingWrite
    return local
  }
  remote.sort((a, b) => Number(b.first) - Number(a.first) || b.priority - a.priority)
  let lastPublish = Date.now()
  for (let offset = 0; !job.obsolete && offset < remote.length;) {
    const batch = remote.slice(offset, offset + (openingRemaining ? Math.min(6, openingRemaining) : 6))
    offset += batch.length
    await Promise.all(batch.map(item => resolveInBackground(async () => {
      if (job.obsolete) return
      let upstream
      if (item.needsManifest) {
        upstream = item.iconManifestRemote && await fetchRemotePluginIcons(item.source, { refresh: job.rebuild })
        const options = { loadRemote, refresh: job.rebuild }
        const manifest = await readyCatalogIcon(upstream, options) || await readyCatalogIcon(item.icons, options)
        if (manifest) { add(item.name, manifest); return }
      }
      if (icons[item.name] && !icons[item.name].publisher && !icons[item.name].website) return
      for (const website of artworkWebsites([...item.websites, ...(upstream?.websites || [])])) {
        const src = await readWebsiteArtwork(website, { refresh: job.rebuild })
        if (src) { add(item.name, { src, product: true, website: true }); return }
      }
      if (!icons[item.name]) add(item.name, await readyPublisherIcon(item.publisher, true))
    })))
    if (job.obsolete) break
    const partial = publish(0)
    for (const item of batch) job.pendingNames.delete(item.name)
    for (const check of job.screens) check(partial)
    const openingReady = openingRemaining > 0 && (openingRemaining -= batch.length) === 0
    if (openingReady || Date.now() - lastPublish >= 1800) {
      if (partial.revision !== job.persisted?.revision) await persist(partial)
      if (openingReady) job.showOpening(partial)
      lastPublish = Date.now()
    }
  }
  if (job.obsolete) return current
  const artwork = publish(Date.now() + ARTWORK_RETRY_MS)
  job.remote = false
  await persist(artwork)
  return artwork
}

function artworkJob(sourceId, rebuild = false) {
  const pending = artworkJobs.get(sourceId)
  const sourceRevision = marketplaceArtworkRevision(sourceId)
  if (pending && !pending.obsolete && pending.sourceRevision === sourceRevision && (!rebuild || pending.rebuild)) return pending
  const entry = { rebuild, sourceRevision, screens: new Set() }
  entry.local = new Promise(resolve => { entry.showLocal = resolve })
  entry.opening = new Promise(resolve => { entry.showOpening = resolve })
  if (pending) pending.obsolete = true
  entry.promise = Promise.resolve(pending?.promise).catch(() => {}).then(() => buildArtwork(sourceId, entry))
  artworkJobs.set(sourceId, entry)
  const finish = value => {
    entry.showLocal(value)
    entry.showOpening(value)
    for (const check of entry.screens) check(value, true)
    if (artworkJobs.get(sourceId) === entry) artworkJobs.delete(sourceId)
  }
  entry.promise.then(finish, () => finish(null))
  return entry
}

export function prepareMarketplaceArtwork(sourceId, { rebuild = false } = {}) {
  return artworkJob(sourceId, rebuild).promise
}

export async function visibleMarketplaceArtwork(sourceId) {
  const cached = artworkCache.get(sourceId)
  if (!artworkJobs.has(sourceId) && cached?.scannedRevision === marketplaceArtworkRevision(sourceId) && cached.retryAfter > Date.now()) return cached
  const job = artworkJob(sourceId)
  // Paint saved artwork while the scan identifies the remaining work.
  const artwork = job.latest || cached || await job.local
  const pending = artworkJobs.get(sourceId) === job && job.remote !== false
  const scanning = pending && job.remote === undefined && !(artwork?.retryAfter > 0)
  // A completed disk snapshot also settled the rows with no artwork.
  // They can use their normal badge immediately during the restart scan.
  const pendingNames = job.pendingNames ? [...job.pendingNames] : artwork?.retryAfter > 0 ? [] : null
  return { ...artwork, pending, ...(scanning ? { scanning } : {}), ...(pending && pendingNames ? { pendingNames } : {}) }
}

export async function openingMarketplaceArtwork(sourceId, names = []) {
  const cached = artworkCache.get(sourceId)
  if (!artworkJobs.has(sourceId) && cached?.scannedRevision === marketplaceArtworkRevision(sourceId) && cached.retryAfter > Date.now()) return cached
  const job = artworkJob(sourceId)
  // A saved screen is ready immediately. On a new source the default
  // preview may end before the requested rows. Follow only those rows,
  // under the same deadline, without waiting for the whole catalog.
  let check
  const opening = names.length ? new Promise(resolve => {
    check = (snapshot, finished = false) => {
      if (finished || !names.some(name => job.pendingNames?.has(name))) resolve(snapshot)
    }
    job.screens.add(check)
    job.local.then(local => {
      if (names.every(name => Object.hasOwn(local?.icons || {}, name))) resolve(local)
    })
    job.opening.then(snapshot => check(job.latest || snapshot))
  }) : job.opening
  let deadline
  const timeout = new Promise(resolve => {
    deadline = setTimeout(() => resolve(job.latest || job.persisted || cached), OPENING_WAIT_MS)
  })
  try { return await Promise.race([opening, timeout]) } finally {
    clearTimeout(deadline)
    job.screens.delete(check)
  }
}

export function markMarketplaceArtworkChanged(sourceId) {
  const pending = artworkJobs.get(sourceId)
  if (pending) pending.obsolete = true
  const cached = artworkCache.get(sourceId)
  if (cached) cached.scannedRevision = undefined
}

export async function discardMarketplaceArtwork(sourceId) {
  const pending = artworkJobs.get(sourceId)
  markMarketplaceArtworkChanged(sourceId)
  await pending?.promise.catch(() => {})
  artworkCache.delete(sourceId)
  await Promise.all([
    rm(snapshotPath(sourceId), { force: true }).catch(() => {}),
    retireLegacyArtwork(sourceId),
  ])
}
