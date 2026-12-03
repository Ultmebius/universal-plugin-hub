import { createHash, randomUUID } from 'node:crypto'
import { lookup } from 'node:dns'
import { mkdir, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises'
import { get } from 'node:https'
import { BlockList, isIP } from 'node:net'
import { join } from 'node:path'
import { compactWebsiteArtwork, getOrFetchIcon, setLru } from './icons.js'
import { marketRoot } from './store.js'

const privateNetworks = new BlockList()
for (const [network, mask] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8],
  ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24],
  ['192.168.0.0', 16], ['198.18.0.0', 15], ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 3],
]) privateNetworks.addSubnet(network, mask)

const proxyDnsNetworks = new BlockList()
proxyDnsNetworks.addSubnet('198.18.0.0', 15)
const publicDns = new Map()

function resolvePublicDns(hostname) {
  const cached = publicDns.get(hostname)
  if (cached?.until > Date.now()) return cached.result
  const request = new URL('https://dns.google/resolve')
  request.searchParams.set('name', hostname)
  request.searchParams.set('type', 'A')
  const result = (async () => {
    try {
      const response = await fetch(request, { redirect: 'error', signal: AbortSignal.timeout(2000) })
      if (!response.ok) { await response.body?.cancel(); return [] }
      const data = await response.json()
      return (data.Answer || []).filter(item => item.type === 1 && isIP(item.data) === 4 && !privateNetworks.check(item.data))
        .map(item => ({ address: item.data, family: 4 }))
    } catch { return [] }
  })()
  setLru(publicDns, 256, hostname, { result, until: Date.now() + 60_000 })
  return result
}

function publicLookup(hostname, options, callback) {
  lookup(hostname, { family: 4, all: true }, async (error, addresses) => {
    if (error) return callback(error)
    let address = addresses.find(({ address }) => !privateNetworks.check(address))
    // Some local proxies return synthetic addresses. Resolve and pin a public
    // address in this case, just as for direct DNS and every redirect.
    if (!address && addresses.some(({ address }) => proxyDnsNetworks.check(address))) {
      const [resolved] = await resolvePublicDns(hostname)
      address = resolved
    }
    if (!address) return callback(new Error('Website has no public address'))
    if (options.all) return callback(null, [address])
    callback(null, address.address, address.family)
  })
}

function publicUrl(value, base) {
  try {
    const url = new URL(value, base)
    if (url.protocol === 'https:' && !url.username && !url.password && !url.port
      && url.hostname.includes('.') && !isIP(url.hostname)) return url
  } catch {}
  return null
}

async function readPublicResource(url, signal, { html = false, redirects = 3 } = {}) {
  const response = await new Promise((resolve, reject) => {
    get(url, { lookup: publicLookup, signal, agent: false, headers: {
      Accept: html ? 'text/html' : 'image/svg+xml,image/png,image/*;q=0.8',
      'User-Agent': 'UniversalPluginHub/1.6 (plugin icon discovery)',
    } }, resolve).on('error', reject)
  })
  if (response.statusCode >= 300 && response.statusCode < 400) {
    response.destroy()
    const next = response.headers.location && publicUrl(response.headers.location, url)
    return next && redirects ? readPublicResource(next, signal, { html, redirects: redirects - 1 }) : null
  }
  if (response.statusCode !== 200) { response.destroy(); return null }
  const parts = []
  let bytes = 0
  const limit = html ? 384 * 1024 : 512 * 1024
  for await (const chunk of response) {
    parts.push(chunk)
    bytes += chunk.length
    if (html && (/<\/head\s*>/i.test(chunk.toString()) || bytes >= limit)) break
    if (!html && bytes > limit) return null
  }
  return { url, buffer: Buffer.concat(parts).subarray(0, limit) }
}

export function declaredWebsiteIcons(html, base) {
  const head = html.split(/<\/head\s*>/i, 1)[0].replace(/<!--[\s\S]*?-->|<script\b[\s\S]*?<\/script\s*>/gi, '')
  const icons = []
  for (const match of head.matchAll(/<link\b[^>]*>/gi)) {
    const fields = Object.fromEntries([...match[0].matchAll(/([\w-]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/g)]
      .map(([, key, a, b, c]) => [key.toLowerCase(), a ?? b ?? c]))
    if (!fields.href || !/(?:^|\s)(?:icon|apple-touch-icon)(?:\s|$)/i.test(fields.rel || '')) continue
    const url = publicUrl(fields.href.replace(/&(?:amp|#38);/g, '&'), base)
    if (!url) continue
    const size = String(fields.sizes || '').match(/(\d+)x(\d+)/i)
    const edge = size ? Math.min(Number(size[1]), Number(size[2])) : 0
    const vector = /\.svg$/i.test(url.pathname) || fields.type === 'image/svg+xml'
    // Use the neutral mark first. Site media hints do not create plugin themes.
    const theme = /dark/i.test(fields.media || '') ? 0 : fields.media ? 1 : 2
    const score = theme * 250 + (vector ? 180 : Math.min(edge, 160))
    icons.push({ url: url.href, score })
  }
  return [...new Set(icons.sort((a, b) => b.score - a.score).map(({ url }) => url))]
}

const siteRequests = new Map()
const siteCache = new Map()
const siteReads = new Map()
const WEBSITE_CACHE_LIMIT = 256
const WEBSITE_CACHE_AGE = 7 * 24 * 60 * 60 * 1000
let lastWebsitePrune = 0

function productWebsite(value) {
  if (typeof value !== 'string' || !value) return null
  const url = publicUrl(value)
  if (!url || /(^|\.)(?:github(?:usercontent)?\.com|gitlab\.com|codeberg\.org|bitbucket\.org|gitee\.com)$/i.test(url.hostname)) return null
  url.search = ''
  url.hash = ''
  return url
}

export function isArtworkWebsite(value) {
  return productWebsite(value) !== null
}

function websiteCacheFile(website) {
  const dir = join(marketRoot(), 'icons', 'websites')
  const key = createHash('sha256').update(website.href).digest('hex')
  return { dir, file: join(dir, `${key}.txt`) }
}

async function readCachedWebsite(website) {
  const { file } = websiteCacheFile(website)
  const hit = siteCache.get(file)
  if (hit) return hit
  if (siteReads.has(file)) return siteReads.get(file)
  const request = (async () => {
    try {
      const info = await stat(file)
      if (!info.isFile() || info.size > 96 * 1024) return null
      const src = await readFile(file, 'utf8')
      if (/^data:image\/[a-z0-9.+-]+;base64,[A-Za-z0-9+/=]+$/.test(src)) {
        return setLru(siteCache, WEBSITE_CACHE_LIMIT, file, { src, updatedAt: info.mtimeMs })
      }
    } catch {}
    return null
  })().finally(() => siteReads.delete(file))
  siteReads.set(file, request)
  return request
}

export async function cachedWebsiteArtwork(value) {
  const website = productWebsite(value)
  return website && (await readCachedWebsite(website))?.src || null
}

async function pruneWebsiteArtwork(dir) {
  const now = Date.now()
  if (now - lastWebsitePrune < 60 * 60 * 1000) return
  lastWebsitePrune = now
  const files = (await readdir(dir)).filter(name => /^[0-9a-f]{64}\.txt$/.test(name)).map(name => join(dir, name))
  if (files.length <= WEBSITE_CACHE_LIMIT) return
  const dates = await Promise.all(files.map(async file => ({ file, time: (await stat(file).catch(() => null))?.mtimeMs || 0 })))
  dates.sort((a, b) => b.time - a.time)
  await Promise.all(dates.slice(WEBSITE_CACHE_LIMIT).map(({ file }) => rm(file, { force: true }).catch(() => {})))
}

async function saveWebsiteArtwork(website, src) {
  const { dir, file } = websiteCacheFile(website)
  const staging = `${file}.${randomUUID()}.tmp`
  setLru(siteCache, WEBSITE_CACHE_LIMIT, file, { src, updatedAt: Date.now() })
  try {
    await mkdir(dir, { recursive: true })
    await writeFile(staging, src)
    await rename(staging, file)
    void pruneWebsiteArtwork(dir).catch(() => {})
  } catch {
  } finally {
    await rm(staging, { force: true }).catch(() => {})
  }
  return src
}

export function readWebsiteArtwork(value, { refresh = false } = {}) {
  const url = productWebsite(value)
  if (!url) return null
  const key = websiteCacheFile(url).file
  if (siteRequests.has(key)) return siteRequests.get(key)
  const task = (async () => {
    const cached = await readCachedWebsite(url)
    if (!refresh && cached && Date.now() - cached.updatedAt < WEBSITE_CACHE_AGE) return cached.src
    const signal = AbortSignal.timeout(5000)
    const page = await readPublicResource(url, signal, { html: true }).catch(() => null)
      || (url.pathname !== '/' && await readPublicResource(new URL('/', url), signal, { html: true }).catch(() => null))
    const base = page?.url || url
    const links = page ? declaredWebsiteIcons(page.buffer.toString('utf8'), base).slice(0, 3) : []
    links.push(new URL('/favicon.ico', base).href)
    for (const link of new Set(links)) {
      const src = await readPublicArtwork(link, signal)
      if (src) return saveWebsiteArtwork(url, src)
    }
    return cached?.src || null
  })().finally(() => siteRequests.delete(key))
  siteRequests.set(key, task)
  return task
}

export async function readPublicArtwork(value, signal = AbortSignal.timeout(3500), { save = false } = {}) {
  const url = publicUrl(value)
  if (!url) return null
  try {
    if (save) {
      const { buffer } = await getOrFetchIcon(url.href, { refresh: true, fetchBytes: async () => {
        const response = await readPublicResource(url, signal)
        if (!response) throw new Error('Published artwork is unavailable')
        return response.buffer
      } })
      return compactWebsiteArtwork(buffer)
    }
    const response = await readPublicResource(url, signal)
    return response ? compactWebsiteArtwork(response.buffer) : null
  } catch { return null }
}
