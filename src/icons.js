import { statSync, realpathSync, readFileSync, readdirSync, openSync, readSync, closeSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { mkdir, readFile, writeFile, stat, realpath, rename, rm } from 'node:fs/promises'
import { dirname, join, relative, isAbsolute, posix } from 'node:path'
import { createHash, randomUUID } from 'node:crypto'
import { PNG } from 'pngjs'
import { marketRoot, sourceCacheDir, isSameOrInsidePath } from './store.js'
import { pluginPath } from './market.js'

const MAX_BYTES = 2 * 1024 * 1024
const CACHE_TTL = 7 * 24 * 60 * 60 * 1000
const MEMORY_LIMIT = 256
const PREVIEW_MEMORY_LIMIT = 512
const FAILURES_LIMIT = 256
const LOCAL_ICON_MEMORY_LIMIT = 512
const LOCAL_ICON_MAX_CACHE_BYTES = 256 * 1024
const LOCAL_ICON_MEMORY_MAX_BYTES = 32 * 1024 * 1024
const memory = new Map()
const pending = new Map()
const downloads = new Map()
const failures = new Map()
const bundledCache = new Map()
const bundledPending = new Map()
const localIconMemory = new Map()
const localIconPending = new Map()
let localIconMemoryBytes = 0
let localIconCacheRevisionCounter = 0
const bundledIconRoot = new URL('../assets/fluent-3d/', import.meta.url)
const bundledIconFiles = new Map(Object.values(JSON.parse(readFileSync(new URL('manifest.json', bundledIconRoot), 'utf8')).icons).map(icon => [icon.url, icon.file]))
const ICON_MANIFEST_PATHS = ['.codex-plugin/plugin.json', 'plugin.json', '.antigravity-plugin/plugin.json', '.claude-plugin/plugin.json']
const remoteManifestCache = new Map()
const remoteManifestRequests = new Map()

/** Compute a strong HTTP ETag from raw bytes. */
export function computeEtag(buffer) {
  return `"${createHash('sha256').update(buffer).digest('base64url')}"`
}

/** Promote an existing Map entry to most-recently-used. */
export function touchLru(map, key, value) {
  map.delete(key)
  map.set(key, value)
  return value
}

/** Insert or update a bounded Map entry with true LRU eviction. */
export function setLru(map, limit, key, value) {
  if (map.has(key)) map.delete(key)
  else if (map.size >= limit) map.delete(map.keys().next().value)
  map.set(key, value)
  return value
}

export function imageContentType(buffer) {
  if (!buffer?.length) return null
  if (buffer.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) return 'image/png'
  if (buffer[0] === 255 && buffer[1] === 216 && buffer[2] === 255) return 'image/jpeg'
  if (/^GIF8[79]a/.test(buffer.subarray(0, 6).toString())) return 'image/gif'
  if (buffer.subarray(0, 4).toString() === 'RIFF' && buffer.subarray(8, 12).toString() === 'WEBP') return 'image/webp'
  if (buffer.subarray(4, 8).toString() === 'ftyp' && /avif|avis/.test(buffer.subarray(8, 32).toString())) return 'image/avif'
  if (buffer[0] === 0 && buffer[1] === 0 && buffer[2] === 1 && buffer[3] === 0) return 'image/x-icon'
  const head = buffer.subarray(0, 4096).toString('utf8').replace(/^\uFEFF/, '').trim()
  if (/^(?:<\?xml[^>]*>\s*)?(?:<!--[\s\S]*?-->\s*)*<svg[\s>]/i.test(head)) return 'image/svg+xml'
  return null
}

export function readLocalIcon(root, path) {
  const file = realpathSync(pluginPath(root, path))
  const rel = relative(realpathSync(root), file)
  if (isAbsolute(rel) || rel === '..' || rel.startsWith('../') || rel.startsWith('..\\')) throw new Error('Icon is outside plugin directory')
  const info = statSync(file)
  if (!info.isFile() || info.size > MAX_BYTES) throw new Error('Invalid icon size')
  const buffer = readFileSync(file)
  const contentType = imageContentType(buffer)
  if (!contentType) throw new Error('Unsupported icon content')
  return { buffer, contentType }
}

function deleteLocalIconEntry(key) {
  const existing = localIconMemory.get(key)
  if (!existing) return false
  localIconMemoryBytes = Math.max(0, localIconMemoryBytes - existing.buffer.length)
  return localIconMemory.delete(key)
}

function setLocalIconEntry(key, entry) {
  const size = entry.buffer.length
  if (size > LOCAL_ICON_MAX_CACHE_BYTES) return entry
  deleteLocalIconEntry(key)
  while (
    localIconMemory.size > 0
    && (localIconMemory.size >= LOCAL_ICON_MEMORY_LIMIT || localIconMemoryBytes + size > LOCAL_ICON_MEMORY_MAX_BYTES)
  ) {
    deleteLocalIconEntry(localIconMemory.keys().next().value)
  }
  localIconMemory.set(key, entry)
  localIconMemoryBytes += size
  return entry
}

/** Snapshot local icon cache entry count and retained bytes. */
export function getLocalIconCacheStats() {
  return {
    size: localIconMemory.size,
    bytes: localIconMemoryBytes,
    maxItemBytes: LOCAL_ICON_MAX_CACHE_BYTES,
    maxTotalBytes: LOCAL_ICON_MEMORY_MAX_BYTES,
  }
}

/**
 * Resolve, verify containment, and read/cache a local icon asynchronously.
 * Always validates directory traversal containment and current file stat so
 * removed or out-of-bounds files fail immediately instead of hitting cache.
 * Skips caching payloads above 256 KB and caps total retained memory at 32 MB.
 */
export async function readLocalIconCached(root, path, scopeParts = []) {
  const candidate = pluginPath(root, path)
  const [realRoot, realFile] = await Promise.all([realpath(root), realpath(candidate)])
  const rel = relative(realRoot, realFile)
  if (isAbsolute(rel) || rel === '..' || rel.startsWith('../') || rel.startsWith('..\\')) {
    throw new Error('Icon is outside plugin directory')
  }
  const info = await stat(realFile)
  if (!info.isFile() || info.size > MAX_BYTES) throw new Error('Invalid icon size')
  const fileVersion = `${info.mtimeMs}-${info.size}`
  const scopePrefix = JSON.stringify(scopeParts)
  const key = `${scopePrefix}\0${realFile}\0${fileVersion}\0${info.ctimeMs}`
  const hit = localIconMemory.get(key)
  if (hit) return touchLru(localIconMemory, key, hit)
  const inflight = localIconPending.get(key)
  if (inflight) return inflight
  const task = (async () => {
    const buffer = await readFile(realFile)
    const contentType = imageContentType(buffer)
    if (!contentType) throw new Error('Unsupported icon content')
    const entry = { buffer, contentType, etag: computeEtag(buffer), fileVersion }
    return setLocalIconEntry(key, entry)
  })()
  localIconPending.set(key, task)
  try { return await task } finally { localIconPending.delete(key) }
}

/** Monotonic counter incremented when cached local icons are invalidated. */
export function localIconCacheRevision() {
  return localIconCacheRevisionCounter
}

/** Drop cached local icon bytes for one sourceId (or all entries when omitted). */
export function invalidateLocalIconCache(sourceId) {
  localIconCacheRevisionCounter += 1
  if (!sourceId) {
    localIconMemory.clear()
    localIconMemoryBytes = 0
    return
  }
  const prefix = JSON.stringify([sourceId])
  const head = prefix.slice(0, -1) + ','
  for (const key of [...localIconMemory.keys()]) {
    if (key.startsWith(head)) deleteLocalIconEntry(key)
  }
}

// For packages without usable icon declarations, matching a fixed list of
// nine filenames missed most artwork, which sent those rows to the
// network for the author's GitHub avatar: the wrong picture, and a round trip
// on every cold start.
const ICON_FILE = /\.(?:svg|png|webp|jpe?g|ico)$/i
// Names that promise artwork, names that promise a different kind of picture.
const ICON_STRONG = /(?:^|[-_. ])(?:app[-_]?icon|icon|glyph|favicon|emblem)(?:[-_. ]|$)/i
const ICON_WEAK = /(?:^|[-_. ])(?:logo|brand|avatar|mark)(?:[-_. ]|$)/i
// Anchored like the two patterns above: an unanchored substring test rejected
// `heroku-icon.png` on "hero" and `photon-logo.png` on "photo", which is the
// very failure this discovery is meant to remove.
const ICON_NOISE = /(?:^|[-_. ])(?:screenshots?|screen[-_]?shots?|examples?|previews?|banners?|covers?|thumbs?|thumbnails?|hero|demo|readme|illustrations?|diagrams?|charts?|backgrounds?|wallpapers?|social|samples?|fixtures?|mocks?|placeholders?|spinners?|loaders?|sprites?|swatches?|captures?|photos?)(?:[-_. ]|$)/i
const ICON_SKIP_DIRS = new Set([
  'node_modules', '.git', '.github', 'skills', 'skill', 'commands', 'command', 'agents', 'hooks',
  'docs', 'doc', 'tests', 'test', '__tests__', 'scripts', 'src', 'lib', 'dist', 'build',
  'examples', 'templates', 'locales', 'i18n',
])

/**
 * Pixel size read from a file header.
 *
 * Cheap enough to run on every candidate, and it is the only signal that
 * separates an icon from a banner or a screenshot regardless of its name.
 *
 * The format is decided by `imageContentType` so there is one answer to "what
 * is this file" — the PNG branch below only reads fields, it does not re-sniff
 * magic numbers. Note the PNG branch needs a full 24-byte IHDR, which is
 * checked before reading.
 */
function imageSize(file) {
  let handle
  try {
    handle = openSync(file, 'r')
    const head = Buffer.alloc(4096)
    const read = readSync(handle, head, 0, head.length, 0)
    const bytes = head.subarray(0, read)
    const kind = imageContentType(bytes)
    if (kind === 'image/png') {
      if (bytes.length < 24) return null
      return { width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20) }
    }
    if (kind !== 'image/svg+xml') return null
    const svg = bytes.toString('utf8').match(/<svg\b[^>]*>/i)
    if (!svg) return null
    const attribute = (name) => {
      const found = svg[0].match(new RegExp(`\\b${name}\\s*=\\s*["']\\s*([0-9.]+)`, 'i'))
      return found ? Number(found[1]) : null
    }
    const width = attribute('width')
    const height = attribute('height')
    if (width > 0 && height > 0) return { width, height }
    const box = svg[0].match(/\bviewBox\s*=\s*["']\s*([-\d.]+)[ ,]+([-\d.]+)[ ,]+([\d.]+)[ ,]+([\d.]+)/i)
    if (box && Number(box[3]) > 0 && Number(box[4]) > 0) return { width: Number(box[3]), height: Number(box[4]) }
  } catch {
  } finally {
    if (handle !== undefined) try { closeSync(handle) } catch {}
  }
  return null
}

/**
 * Icon files a plugin ships without declaring, best candidate first.
 *
 * Ranked the way a desktop picks an application icon: artwork by name first,
 * then squareness and size, then how close the file sits to the plugin root.
 * A file needs at least one naming signal, so a passing diagram cannot win.
 */
function discoverIconFiles(dir, pluginName) {
  if (!dir) return []
  const key = String(pluginName || '').replace(/[^a-z0-9]/gi, '').toLowerCase()
  const found = []
  let visited = 0

  const walk = (relative, depth) => {
    if (depth > 2 || visited > 400) return
    let entries
    try { entries = readdirSync(relative ? join(dir, relative) : dir, { withFileTypes: true }) } catch { return }
    for (const entry of entries) {
      const path = relative ? `${relative}/${entry.name}` : entry.name
      if (entry.isDirectory()) {
        if (!ICON_SKIP_DIRS.has(entry.name.toLowerCase())) walk(path, depth + 1)
        continue
      }
      visited++
      if (!ICON_FILE.test(entry.name) || ICON_NOISE.test(entry.name)) continue

      const base = entry.name.replace(/\.[^.]+$/, '').toLowerCase()
      const flat = base.replace(/[^a-z0-9]/g, '')
      let score = 0
      if (ICON_STRONG.test(base)) score += 12
      else if (ICON_WEAK.test(base)) score += 8
      if (key && (flat === key || (flat.length >= 3 && key.startsWith(flat)) || (key.length >= 3 && flat.startsWith(key)))) score += 9
      if (score === 0) continue

      const size = imageSize(join(dir, path))
      // A portrait mark is a logotype, not an app tile: it is authored to sit on
      // the publisher's own background, so drawing it into our rounded container
      // shows a bare glyph over whatever our well is. Exa's 151x182 blue line
      // art looked like a blank blue tile this way. It is kept — dropping it
      // only moved the problem to a GitHub avatar — but flagged so it is tried
      // after the brand artwork the client already knows.
      const portrait = !!size && Math.abs(size.width - size.height) / Math.max(size.width, size.height) > 0.15
      if (size && !portrait) {
        // An icon is square, and a 4:1 file is a banner however it is named.
        score += 6
        const edge = Math.min(size.width, size.height)
        if (edge >= 96) score += 3
        else if (edge < 32) score -= 14
        // A file too small to read is not artwork at any shape.
        if (edge < 24) score -= 20
      }
      score += Math.max(0, 3 - depth)
      if (/\.svg$/i.test(entry.name)) score += 1
      found.push({ path, score, dark: /dark/i.test(base), portrait })
    }
  }

  walk('', 0)
  return found.sort((a, b) => b.score - a.score || a.path.localeCompare(b.path))
}

// Small local artwork can travel in the row directly. Larger PNGs use a
// bounded 96px preview, cached separately from the original. Remote images
// only contribute a preview when bytes already exist in the proxy cache;
// parsing a catalog never waits on an upstream image request.

const INLINE_LIMIT = 12 * 1024
// A preview is carried once per URL rather than duplicated in both theme arrays.
// This covers ordinary raster logos while keeping large artwork out of list JSON.
const PREVIEW_LIMIT = 64 * 1024
// Decoding runs synchronously inside catalog parsing, once per row, so the
// bound has to cover the decode itself and not just the file size.
const PREVIEW_MAX_PIXELS = 262144
const LOCAL_PREVIEW_MAX_PIXELS = 1536 * 1536
const PREVIEWS_DIR = 'previews'
const PREVIEW_CACHE_KEEP = 200
const previewMemory = new Map()
let lastPreviewPrune = 0

/** A local file's bytes as a data URL, or null when it is too big or unreadable. */
function inlineFile(file) {
  try {
    const info = statSync(file)
    if (!info.isFile() || info.size > INLINE_LIMIT) return null
    const buffer = readFileSync(file)
    const contentType = imageContentType(buffer)
    return contentType ? `data:${contentType};base64,${buffer.toString('base64')}` : null
  } catch { return null }
}

function buildSamplingAxes(srcLen, dstLen) {
  const starts = new Int32Array(dstLen)
  const ends = new Int32Array(dstLen)
  const weights = new Array(dstLen)
  const spans = new Float64Array(dstLen)
  for (let i = 0; i < dstLen; i++) {
    const start = (i * srcLen) / dstLen
    const end = ((i + 1) * srcLen) / dstLen
    const s0 = Math.floor(start)
    const s1 = Math.min(srcLen, Math.ceil(end))
    const w = new Float64Array(s1 - s0)
    for (let s = s0; s < s1; s++) w[s - s0] = Math.min(end, s + 1) - Math.max(start, s)
    starts[i] = s0
    ends[i] = s1
    weights[i] = w
    spans[i] = end - start
  }
  return { starts, ends, weights, spans }
}

function inlinePreview(buffer, maxPixels = PREVIEW_MAX_PIXELS) {
  const contentType = imageContentType(buffer)
  if (!contentType) return null
  if (contentType === 'image/png' && buffer.length > INLINE_LIMIT) {
    if (buffer.length < 24) return null
    const w = buffer.readUInt32BE(16), h = buffer.readUInt32BE(20)
    // Reject before decoding: the decode is the expensive part.
    if (!w || !h || w * h > maxPixels) return null
    // Version the derived cache by content and algorithm, so replacing artwork
    // cannot leave an old thumbnail behind. Originals are never overwritten.
    const key = createHash('sha256').update(buffer).digest('hex')
    const directory = join(marketRoot(), 'icons', PREVIEWS_DIR)
    const file = join(directory, `96-v1-${key}.png`)
    try {
      const saved = readFileSync(file)
      if (saved.length <= INLINE_LIMIT && imageContentType(saved) === 'image/png') return `data:image/png;base64,${saved.toString('base64')}`
    } catch {}
    let image
    try { image = PNG.sync.read(buffer) } catch { return null }
    const ratio = Math.min(1, 96 / Math.max(w, h))
    const width = Math.max(1, Math.round(w * ratio)), height = Math.max(1, Math.round(h * ratio))
    const data = Buffer.alloc(width * height * 4)
    // Precompute source index spans and overlap weights outside inner pixel loops.
    const xAxis = buildSamplingAxes(w, width)
    const yAxis = buildSamplingAxes(h, height)
    const src = image.data
    const rowStride = w * 4
    // Area sampling with premultiplied alpha preserves fine edges on both
    // themes; simply averaging transparent RGB creates dark logo fringes.
    for (let y = 0; y < height; y++) {
      const sy0 = yAxis.starts[y], sy1 = yAxis.ends[y], yw = yAxis.weights[y], ySpan = yAxis.spans[y]
      const dstRow = y * width * 4
      for (let x = 0; x < width; x++) {
        const sx0 = xAxis.starts[x], sx1 = xAxis.ends[x], xw = xAxis.weights[x]
        const area = xAxis.spans[x] * ySpan
        let red = 0, green = 0, blue = 0, alpha = 0
        for (let sy = sy0, yi = 0; sy < sy1; sy++, yi++) {
          const wy = yw[yi]
          let rowOff = sy * rowStride + sx0 * 4
          for (let sx = sx0, xi = 0; sx < sx1; sx++, xi++, rowOff += 4) {
            const aByte = src[rowOff + 3]
            if (aByte === 0) continue
            const a = aByte * xw[xi] * wy
            alpha += a
            red += src[rowOff] * a
            green += src[rowOff + 1] * a
            blue += src[rowOff + 2] * a
          }
        }
        const dst = dstRow + x * 4
        if (alpha) {
          data[dst] = Math.round(red / alpha)
          data[dst + 1] = Math.round(green / alpha)
          data[dst + 2] = Math.round(blue / alpha)
        }
        data[dst + 3] = Math.round(alpha / area)
      }
    }
    const thumbnail = PNG.sync.write({ width, height, data }, { deflateLevel: 6, deflateStrategy: 0 })
    if (thumbnail.length > INLINE_LIMIT) return null
    try {
      mkdirSync(directory, { recursive: true })
      writeFileSync(file, thumbnail)
      prunePreviewCache(directory)
    } catch {}
    return `data:image/png;base64,${thumbnail.toString('base64')}`
  }
  return buffer.length <= PREVIEW_LIMIT ? `data:${contentType};base64,${buffer.toString('base64')}` : null
}

export function compactWebsiteArtwork(buffer) {
  if (imageContentType(buffer) === 'image/x-icon' && buffer.length > INLINE_LIMIT && buffer.length >= 22) {
    const frames = []
    const count = Math.min(buffer.readUInt16LE(4), Math.floor((buffer.length - 6) / 16))
    for (let i = 0; i < count; i++) {
      const entry = buffer.subarray(6 + i * 16, 22 + i * 16)
      const bytes = entry.readUInt32LE(8), offset = entry.readUInt32LE(12)
      if (!bytes || offset < 6 + count * 16 || offset + bytes > buffer.length || bytes + 22 > INLINE_LIMIT) continue
      frames.push({ entry, bytes, offset, size: Math.min(entry[0] || 256, entry[1] || 256) })
    }
    frames.sort((a, b) => Math.abs(64 - a.size) - Math.abs(64 - b.size) || b.bytes - a.bytes)
    const best = frames[0]
    if (best) {
      const header = Buffer.alloc(22)
      buffer.copy(header, 0, 0, 4)
      header.writeUInt16LE(1, 4)
      best.entry.copy(header, 6)
      header.writeUInt32LE(22, 18)
      buffer = Buffer.concat([header, buffer.subarray(best.offset, best.offset + best.bytes)])
    }
  }
  return inlinePreview(buffer, LOCAL_PREVIEW_MAX_PIXELS)
}

/** Content-addressed thumbnails are never overwritten, so they need pruning. */
function prunePreviewCache(directory) {
  const now = Date.now()
  if (now - lastPreviewPrune < 60 * 60 * 1000) return
  lastPreviewPrune = now
  try {
    const files = readdirSync(directory)
      .map((entry) => {
        try { const info = statSync(join(directory, entry)); return info.isFile() ? { entry, at: info.mtimeMs } : null } catch { return null }
      })
      .filter(Boolean)
      .sort((a, b) => b.at - a.at)
    for (const stale of files.slice(PREVIEW_CACHE_KEEP)) {
      try { rmSync(join(directory, stale.entry), { force: true }) } catch {}
    }
  } catch {}
}

function previewFile(file, maxPixels = PREVIEW_MAX_PIXELS) {
  try {
    const info = statSync(file)
    if (!info.isFile() || info.size > MAX_BYTES) return null
    const key = `${file}:${info.mtimeMs}:${info.size}:${maxPixels}`
    if (previewMemory.has(key)) return touchLru(previewMemory, key, previewMemory.get(key))
    const preview = inlinePreview(readFileSync(file), maxPixels)
    return setLru(previewMemory, PREVIEW_MEMORY_LIMIT, key, preview)
  } catch { return null }
}

function cachedIconPreview(url) {
  const cached = memory.get(url)
  if (cached) {
    touchLru(memory, url, cached)
    try { return inlinePreview(cached.buffer) } catch { return null }
  }
  const bundled = bundledCache.get(url)
  if (bundled) {
    try { return inlinePreview(bundled.buffer) } catch { return null }
  }
  return previewFile(iconCacheFile(url))
}

function remoteRepositoryFiles(source) {
  let repo
  try { repo = new URL(typeof source === 'string' ? source : source?.url) } catch { return null }
  if (repo.protocol !== 'https:' || repo.username || repo.password || repo.port || repo.search || repo.hash) return null
  const project = repo.pathname.replace(/^\/|\/$/g, '').replace(/\.git$/i, '').split('/')
  if (project.length < 2 || project.some(part => !/^[a-z0-9_.-]+$/i.test(part) || part === '.' || part === '..')) return null
  const ref = source?.sha || source?.ref || 'HEAD'
  const folder = String(source?.path || '').split('/').filter(part => part && part !== '.')
  if (typeof ref !== 'string' || ref.split('/').some(part => !part || part === '.' || part === '..')
    || folder.some(part => part === '..' || /[\\:\0]/.test(part))) return null
  const projectPath = project.map(encodeURIComponent).join('/')
  const pathAt = file => [...folder, ...file.split('/')]
  const ordinaryPath = file => pathAt(file).map(encodeURIComponent).join('/')
  const revision = encodeURIComponent(ref)
  if (repo.hostname === 'github.com' && project.length === 2) {
    return file => `https://raw.githubusercontent.com/${projectPath}/${revision}/${ordinaryPath(file)}`
  }
  if (repo.hostname === 'gitlab.com') {
    return file => `https://gitlab.com/api/v4/projects/${encodeURIComponent(project.join('/'))}/repository/files/${encodeURIComponent(pathAt(file).join('/'))}/raw?ref=${revision}`
  }
  if (repo.hostname === 'codeberg.org' && project.length === 2) {
    const suffix = ref === 'HEAD' ? '' : `?ref=${revision}`
    return file => `https://codeberg.org/api/v1/repos/${projectPath}/raw/${ordinaryPath(file)}${suffix}`
  }
  return null
}

export function isRepositoryArtworkUrl(url) {
  return /^(?:https:\/\/raw\.githubusercontent\.com\/|https:\/\/gitlab\.com\/api\/v4\/projects\/[^/]+\/repository\/files\/[^/]+\/raw\?ref=|https:\/\/codeberg\.org\/api\/v1\/repos\/[^/]+\/[^/]+\/raw\/)/i.test(url)
}

function readIconManifest(dir, path) {
  try {
    const file = realpathSync(pluginPath(dir, path))
    const rel = relative(realpathSync(dir), file)
    if (isAbsolute(rel) || rel === '..' || rel.startsWith('../') || rel.startsWith('..\\')) return null
    const info = statSync(file)
    if (info.isFile() && info.size <= 256 * 1024) return JSON.parse(readFileSync(file, 'utf8'))
  } catch {}
  return null
}

function manifestIconGroups(manifest, composer) {
  const ui = manifest?.interface || {}
  const fields = composer ? [[ui, 'composerIcon']] : [
    [ui, 'logo'], [ui, 'icon'], [manifest, 'icon'], [manifest, 'logo'],
    [ui, 'iconSmall'], [ui, 'iconLarge'], [manifest, 'iconUrl'],
  ]
  return fields.map(([object, key]) => {
    const value = object?.[key]
    const common = typeof value === 'string' ? value : value?.default || value?.url || value?.src
    return { light: [object?.[key + 'Light'], value?.light, common], dark: [object?.[key + 'Dark'], value?.dark] }
  })
}

// Only an explicitly named plugin can borrow artwork. A marketplace title,
// a guessed file and an adjacent package never establish ownership.
function parentArtwork(sourceId, dir, childManifests) {
  if (!sourceId || !dir || sourceId === 'local') return
  const identity = entries => {
    const names = new Set(entries.map(entry => entry?.name).filter(name => typeof name === 'string' && name.trim()))
    return names.size === 1 ? [...names][0] : null
  }
  const child = childManifests || ICON_MANIFEST_PATHS.map(file => readIconManifest(dir, file))
  const id = identity(child)
  if (!id) return
  try {
    const root = realpathSync(sourceCacheDir(sourceId))
    let current = realpathSync(dir)
    if (!isSameOrInsidePath(current, root)) return
    while (current !== root) {
      const parent = dirname(current)
      if (parent === current || !isSameOrInsidePath(parent, root)) return
      current = parent
      const manifests = ICON_MANIFEST_PATHS.map(file => readIconManifest(parent, file))
      if (!manifests.some(Boolean)) continue
      if (identity(manifests) !== id) return
      const authors = manifests.filter(m => m?.name === id).flatMap(m => [m.extensions?.['com.openai'], m]).filter(Boolean)
      return { dir: parent, authors }
    }
  } catch { /* a concurrently removed checkout has no usable artwork */ }
}

export function declaredParentIconDir(sourceId, dir, file) {
  const owner = parentArtwork(sourceId, dir)
  if (!owner || !file) return null
  const declared = owner.authors.some(m => [false, true].some(composer =>
    manifestIconGroups(m, composer).some(g => [...g.light, ...g.dark].some(v => typeof v === 'string' && v.trim() === file))))
  return declared ? owner.dir : null
}

// Resolve the plugin's authored artwork before using marketplace hints or guesses.
export function buildPluginIcons(meta, { sourceId, name, dir, source, marketplace = false, manifests, catalogArtwork = false } = {}) {
  const [codex, root, antigravity, claude] = manifests || (dir ? ICON_MANIFEST_PATHS.map(path => readIconManifest(dir, path)) : [])
  const portable = root?.extensions?.['com.openai']
  const portableManifest = portable && typeof portable === 'object' ? portable : null
  const authored = [portableManifest || codex, antigravity || (!portableManifest ? root : null), claude, meta]
  const proxy = (url) => `/universal-plugin-hub/api/icon?v=2&u=${encodeURIComponent(url)}`
  // Local files are stat'd once here and the same File is reused for the inline
  // copy, so discovering artwork and inlining it is one pass over the disk.
  const files = new Map()
  const resolved = new Map()
  const inlineImages = new Map()
  let realRoot
  const previews = {}
  const remoteFile = !dir && remoteRepositoryFiles(source)
  const resolveUrl = (value, base = dir) => {
    if (typeof value !== 'string' || !value.trim()) return null
    value = value.trim()
    if (/^https?:\/\//i.test(value)) return proxy(value)
    if (/^data:image\/(png|jpeg|gif|webp|avif|svg\+xml);/i.test(value) && value.length <= MAX_BYTES) return value
    if (base) {
      try {
        const inherited = base !== dir
        const root = inherited ? realpathSync(base) : (realRoot ??= realpathSync(dir))
        const file = realpathSync(pluginPath(base, value))
        const rel = relative(root, file)
        if (isAbsolute(rel) || rel === '..' || rel.startsWith('../') || rel.startsWith('..\\')) return null
        const info = statSync(file)
        if (!info.isFile() || info.size > MAX_BYTES) return null
        const scope = inherited ? '&catalog=1&parent=1' : marketplace ? '&catalog=1' : ''
        const url = `/universal-plugin-hub/api/plugin-icon?sourceId=${encodeURIComponent(sourceId)}&name=${encodeURIComponent(name)}&path=${encodeURIComponent(value)}&v=${info.mtimeMs}-${info.size}${scope}`
        files.set(url, file)
        return url
      } catch { return null }
    }
    if (isAbsolute(value) || /[\\:\0]/.test(value) || value.split('/').includes('..')) return null
    return remoteFile ? proxy(remoteFile(posix.normalize(value))) : null
  }
  const toUrl = (value) => {
    if (typeof value !== 'string') return null
    if (!resolved.has(value)) resolved.set(value, resolveUrl(value))
    return resolved.get(value)
  }
  const found = discoverIconFiles(dir, name)
  // Portrait artwork is not a tile candidate: it leaves the normal ranking
  // entirely and is reported separately, so nothing can arrange it back into
  // the lead position.
  const tiles = found.filter((f) => !f.portrait)
  const guesses = [...tiles.filter(file => !file.dark), ...tiles.filter(file => file.dark)].map(file => toUrl(file.path)).filter(Boolean)
  const portrait = found.filter((f) => f.portrait).map((f) => f.path)
  const declared = (composer, items = authored, urlOf = toUrl) => items.flatMap(item => manifestIconGroups(item, composer)).flatMap(group => {
    const resolve = values => {
      for (const value of values) {
        if (typeof value !== 'string') continue
        const url = urlOf(value)
        if (url) return url
      }
    }
    const light = resolve(group.light)
    const dark = resolve(group.dark)
    if (!light && !dark) return []
    return [{ light: light || dark, ...(light && dark && light !== dark ? { dark } : {}) }]
  })
  const listing = declared(false)
  const input = declared(true)
  if ((!listing.length || !input.length) && dir && !manifests) {
    const owner = parentArtwork(sourceId, dir, [codex, root, antigravity, claude])
    if (owner) {
      const fromParent = value => resolveUrl(value, owner.dir)
      if (!listing.length) listing.push(...declared(false, owner.authors, fromParent))
      if (!input.length) input.push(...declared(true, owner.authors, fromParent))
    }
  }
  // Older packages sometimes provide only composerIcon. Its default image is
  // still useful as a shared tile when there is no listing declaration.
  const shared = listing.length ? listing : input.map(({ light }) => ({ light }))
  const previewFor = (url) => {
    if (!url) return null
    if (files.has(url) && !inlineImages.has(url)) inlineImages.set(url, inlineFile(files.get(url)))
    const inline = inlineImages.get(url)
    if (inline) return inline
    if (!Object.hasOwn(previews, url)) {
      const target = remoteIconTarget(url)
      const preview = files.has(url) ? previewFile(files.get(url), LOCAL_PREVIEW_MAX_PIXELS) : target && cachedIconPreview(target)
      if (preview) previews[url] = preview
    }
    return previews[url] || null
  }
  const build = (groups, isDark = false) => {
    const urls = [...new Set([...groups.map(group => isDark ? group.dark || group.light : group.light), ...guesses])]
    const first = urls[0]
    previewFor(first)
    const inline = inlineImages.get(first)
    return inline ? [inline, ...urls] : urls
  }
  const served = (paths) => [...new Set(paths.map(toUrl).filter(Boolean))]
  // Reported apart from the tile candidates so the client can try them after
  // the brand artwork it knows about, instead of leading every row with them.
  const light = build(shared)
  const dark = build(shared, true)
  const composer = input.length ? { light: build([...input, ...shared]), dark: build([...input, ...shared], true) } : undefined
  const distinctComposer = composer && (composer.light.join('\n') !== light.join('\n') || composer.dark.join('\n') !== dark.join('\n'))
  // Avatar-only rows already have reusable bytes in the proxy's disk cache.
  // Expose those as a preview without starting network work during parsing;
  // the normal image request still refreshes expired cache entries.
  if (!light.length || !dark.length) {
    const githubOwner = (url) => typeof url === 'string' ? url.match(/github\.com\/([^/]+)/i)?.[1] : null
    let owner = [source?.url || meta?.source?.url, meta?.homepage].map(githubOwner).find((value) => value && !value.toLowerCase().includes('anthropics'))
    const author = (typeof meta?.author === 'string' ? meta.author : meta?.author?.name || '').trim().toLowerCase()
    if (!owner && /^[a-z0-9_-]+$/i.test(author) && author !== 'anthropic') owner = author
    if (owner) {
      const url = `https://github.com/${encodeURIComponent(owner)}.png?size=80`
      const preview = cachedIconPreview(url)
      if (preview) previews[proxy(url)] = preview
    }
  }
  return {
    light,
    dark,
    ...(shared.some(group => group.dark) ? { themed: true } : {}),
    ...(catalogArtwork ? {
      listing: shared.map(({ light, dark }) => {
        const ready = (url) => {
          const preview = previewFor(url)
          // Keep the URL alongside its cached preview so an explicit refresh
          // can still ask the publisher for an image at the same address.
          return remoteIconTarget(url) ? url : preview || url
        }
        return { light: ready(light), ...(dark ? { dark: ready(dark) } : {}) }
      }),
      discovered: guesses.slice(0, 3).map(url => previewFor(url) || url),
      websites: authored.flatMap(item => [item?.interface?.websiteURL, item?.homepage]).filter(value => typeof value === 'string'),
    } : {}),
    ...(distinctComposer ? { composer } : {}),
    portrait: { light: served(portrait), dark: served(portrait) },
    ...(Object.keys(previews).length ? { previews } : {}),
  }
}

export function supportsRemoteIconManifest(source) {
  return remoteRepositoryFiles(source) !== null
}

async function fetchIconManifest(url) {
  try {
    const response = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(2200) })
    if (!response.ok) {
      await response.body?.cancel()
      return null
    }
    const parts = []
    let bytes = 0
    for await (const part of response.body) {
      bytes += part.length
      if (bytes > 256 * 1024) return null
      parts.push(part)
    }
    return JSON.parse(Buffer.concat(parts).toString('utf8'))
  } catch { return null }
}

/** Read only small icon declarations at the marketplace's exact repository/ref. */
export async function fetchRemotePluginIcons(source, { refresh = false } = {}) {
  const fileUrl = remoteRepositoryFiles(source)
  if (!fileUrl) return null
  const manifestUrls = ICON_MANIFEST_PATHS.map(fileUrl)
  const key = manifestUrls[0]
  const cached = remoteManifestCache.get(key)
  if ((!refresh || source?.sha) && cached?.until > Date.now()) return touchLru(remoteManifestCache, key, cached).icons
  const pending = remoteManifestRequests.get(key)
  if (pending) return pending
  const request = Promise.all(manifestUrls.map(fetchIconManifest)).then(manifests => {
    const icons = manifests.some(Boolean) ? buildPluginIcons({}, { source, manifests, catalogArtwork: true }) : null
    return setLru(remoteManifestCache, 1024, key, { icons, until: Date.now() + (icons ? 3600_000 : 180_000) }).icons
  }).finally(() => remoteManifestRequests.delete(key))
  remoteManifestRequests.set(key, request)
  return request
}

function remoteIconTarget(url) {
  return url?.startsWith('/universal-plugin-hub/api/icon?') ? new URL(url, 'http://localhost').searchParams.get('u') : null
}

/** Only an explicit pair from the same manifest field may switch with theme. */
export async function readyCatalogIcon(icons, { loadRemote, discoveries = false, refresh = false } = {}) {
  const candidates = discoveries
    ? (icons?.discovered || []).map(light => ({ light }))
    : icons?.listing || []
  const read = async (url) => {
    if (url?.startsWith('data:image/') && url.length <= 96 * 1024) return url
    // A declared local original remains usable when it is too large to build
    // a thumbnail. The browser can decode it without blocking catalog scans.
    if (!discoveries && url?.startsWith('/universal-plugin-hub/api/plugin-icon?')) return url
    const target = remoteIconTarget(url)
    if (!target) return null
    if (refresh && loadRemote) {
      const fresh = await loadRemote(target)
      if (fresh) return fresh
    }
    return cachedIconPreview(target) || (!refresh && loadRemote ? await loadRemote(target) : null)
  }
  for (const { light, dark } of candidates) {
    const src = await read(light)
    const alternative = dark ? await read(dark) : null
    if (src || alternative) return { src: src || alternative, ...(src && alternative && src !== alternative ? { dark: alternative } : {}) }
  }
  return null
}

export function githubPublisherIcon(source, metadata) {
  const owner = [source?.url, metadata?.repository?.url || metadata?.repository, metadata?.homepage].map(value => {
    if (typeof value !== 'string') return null
    return value.match(/^https:\/\/github\.com\/([a-z0-9-]+)\/[a-z0-9_.-]+(?:[/?#]|$)/i)?.[1]
  }).find(Boolean)
  return owner && `https://github.com/${owner.toLowerCase()}.png?size=80`
}

export async function readyPublisherIcon(url, remote = false) {
  if (!url) return null
  try {
    const src = cachedIconPreview(url) || (remote && compactWebsiteArtwork((await getOrFetchIcon(url)).buffer))
    return src ? { src, publisher: true } : null
  } catch { return null }
}

function remember(key, value) {
  failures.delete(key)
  const entry = {
    ...value,
    etag: value.etag || computeEtag(value.buffer),
    immutable: Boolean(value.immutable),
    time: Date.now(),
  }
  return setLru(memory, MEMORY_LIMIT, key, entry)
}

function iconCacheFile(url) {
  return join(marketRoot(), 'icons', `icon_${createHash('md5').update(url).digest('hex')}.bin`)
}

async function fetchIconBytes(url) {
  const response = await fetch(url, { signal: AbortSignal.timeout(4000), headers: { Accept: 'image/avif,image/webp,image/svg+xml,image/*;q=0.8' } })
  if (!response.ok) throw new Error(`Icon request failed: ${response.status}`)
  if (Number(response.headers.get('content-length')) > MAX_BYTES) { await response.body?.cancel(); throw new Error('Icon too large') }
  const chunks = []
  let size = 0
  for await (const chunk of response.body) {
    size += chunk.length
    if (size > MAX_BYTES) throw new Error('Icon too large')
    chunks.push(chunk)
  }
  return Buffer.concat(chunks)
}

/** Fetch one icon from upstream and store it. Throws so callers can decide. */
async function downloadIcon(url, file, fetchBytes) {
  const buffer = await fetchBytes(url)
  const contentType = imageContentType(buffer)
  if (!contentType) throw new Error('Unsupported icon content')
  const temporary = `${file}.${randomUUID()}.tmp`
  try {
    await mkdir(join(marketRoot(), 'icons'), { recursive: true })
    await writeFile(temporary, buffer)
    await rename(temporary, file)
  } catch {
  } finally {
    await rm(temporary, { force: true }).catch(() => {})
  }
  return { buffer, contentType }
}

function fetchAndRememberIcon(url, fetchBytes = fetchIconBytes) {
  if (downloads.has(url)) return downloads.get(url)
  const task = downloadIcon(url, iconCacheFile(url), fetchBytes).then(fresh => remember(url, fresh)).finally(() => downloads.delete(url))
  downloads.set(url, task)
  return task
}

/** Share concurrent loads, cache successful images, and briefly suppress failed URLs. */
export async function getOrFetchIcon(url, { refresh = false, fetchBytes } = {}) {
  if (typeof url !== 'string' || !/^https?:\/\//i.test(url)) throw new Error('Invalid icon URL')
  // Named paths on the avatar CDN return a generic image; GitHub resolves the
  // account name to the actual numeric avatar URL before redirecting.
  const parsed = new URL(url)
  if (parsed.hostname === 'avatars.githubusercontent.com' && /^\/[a-z0-9_-]+\/?$/i.test(parsed.pathname)) {
    url = `https://github.com/${parsed.pathname.split('/')[1]}.png?size=${parsed.searchParams.get('s') || '80'}`
  }
  const bundledFile = bundledIconFiles.get(url)
  if (bundledFile) {
    const hit = bundledCache.get(url)
    if (hit) return hit
    if (bundledPending.has(url)) return bundledPending.get(url)
    const load = (async () => {
      const buffer = await readFile(new URL(bundledFile, bundledIconRoot))
      const entry = { buffer, contentType: 'image/png', etag: computeEtag(buffer), immutable: true }
      bundledCache.set(url, entry)
      return entry
    })()
    bundledPending.set(url, load)
    try { return await load } finally { bundledPending.delete(url) }
  }
  if (refresh) return fetchAndRememberIcon(url, fetchBytes)
  const now = Date.now()
  const cached = memory.get(url)
  if (cached) {
    if (now - cached.time < CACHE_TTL) return touchLru(memory, url, cached)
    memory.delete(url)
  }
  const failedUntil = failures.get(url)
  if (failedUntil !== undefined) {
    if (failedUntil > now) {
      touchLru(failures, url, failedUntil)
      throw new Error('Icon temporarily unavailable')
    }
    failures.delete(url)
  }
  if (pending.has(url)) return pending.get(url)
  const task = (async () => {
    const file = iconCacheFile(url)
    let expired = null
    try {
      const info = await stat(file)
      if (info.size <= MAX_BYTES) {
        const buffer = await readFile(file)
        const contentType = imageContentType(buffer)
        if (contentType) {
          if (Date.now() - info.mtimeMs < CACHE_TTL) return remember(url, { buffer, contentType })
          expired = { buffer, contentType }
        }
      }
    } catch {}
    // Stale-while-revalidate: an expired copy is still the right picture, so
    // hand it back immediately and refresh behind the scenes. Waiting on the
    // network here is what made those icons appear to reload on every restart —
    // and a failed refresh must never turn a usable icon into a 502.
    if (expired) {
      // Record the failure in the same cooldown the foreground path uses, or a
      // permanently dead URL launches a fresh 4s fetch on every request while
      // continuing to serve the stale bytes.
      fetchAndRememberIcon(url)
        .catch(() => {
          setLru(failures, FAILURES_LIMIT, url, Date.now() + 60_000)
        })
      return remember(url, expired)
    }
    return fetchAndRememberIcon(url)
  })()
  pending.set(url, task)
  try { return await task } catch (error) {
    setLru(failures, FAILURES_LIMIT, url, Date.now() + 60_000)
    throw error
  } finally { pending.delete(url) }
}
