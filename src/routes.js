/**
 * webServer REST routes bridging the browser UI to the host.
 * This layer only parses requests, calls service modules, and serializes.
 * Mutations are same-origin only.
 */
import { existsSync } from 'node:fs'
import { fallbackServers, toggleFallbackServer } from './host/connectors.js'
import { randomUUID } from 'node:crypto'
import { join, dirname } from 'node:path'
import { sendJson, readJsonBody, sameOrigin } from './http.js'
import {
  readState, writeState, sourceIdFromGitUrl, suggestSourceName, parseGitUrl, normalizeGitRepoUrl, findDuplicateSource, installedDir, sourceCacheDir, safeRmDir, marketRoot,
} from './store.js'
import { ensureSourceCloned, pullSource, safeSegment, materializePlugin } from './market.js'
import { readMarketplace, readMarketplaceName, pluginDetail, invalidateMarketplaceCache, resolveMarketplacePluginDir, completeMarketplaceListing } from './parser.js'
import { mountUpdateChecks } from './update-checks.js'
import { getOrFetchIcon, readLocalIconCached, invalidateLocalIconCache, declaredParentIconDir } from './icons.js'
import { readBrandIcon } from './brand-artwork.js'
import { ARTWORK_FORMAT, discardMarketplaceArtwork, markMarketplaceArtworkChanged, openingMarketplaceArtwork, prepareMarketplaceArtwork, startupMarketplaceArtwork, visibleMarketplaceArtwork } from './catalog-artwork.js'
import {
  installPlugin, uninstallPlugin, togglePlugin, updatePlugin, installedDetails, installedPluginDetail, isScanDirRegistered, toolCallIconGroups,
  isLspActive, readCordisPatch, withPluginLock, withSourceLock, removeManagedDirAsync, requiredHostPackagesForPlugin,
} from './install.js'
import { getConnectorEntry, getConnectorId, isConnectorActive, oauthConnectorStatus, userMcpConfig } from './mcp/definitions.js'
import {
  toggleConnector, verifyConnectorAuth, saveConnectorAuth, enableConnector, probeConnectorAuth, probeUserMcpUpdate, probeFailure,
  unregisterConnector, removeUserMcp, renameUserMcp,
} from './mcp/connectors.js'
import { fetchConnectorTools } from './mcp/discovery.js'
import { setToolDisabled, readMcpToolsState } from './mcp/tools-state.js'
import { cancelActivePluginProbes } from './mcp/transport.js'
import { inspectLocalPlugin, importLocalPlugin, importLocalSkills, importLocalMarketplace, deleteLocalPlugin, saveUploadedZip, saveUploadedStream, MAX_UPLOAD_BYTES } from './local.js'
import { uninstallUploadedSkill, uploadedSkillRecord } from './skill-uploads.js'
import { getOAuthVerification, cancelOAuthVerification, readSavedOAuthClient } from './oauth.js'
import { remoteConfigFromEntry } from './oauth-config.js'
import { scheduledResult } from './runtime.js'
import { listAtPlugins, invalidateAtPluginsCache } from './at-plugins.js'

function scheduledIfOk(result, applyProfile, ids) {
  if (!result || result.ok === false) return result
  const scheduled = scheduledResult(result, applyProfile, ids)
  // Reconcile the saved profile while preserving any specific provisioning error.
  return result.application === 'failed' ? result : scheduled
}

async function ensurePluginHostPackages(ensureHostPackages, pluginName, result, enabled = true) {
  if (!enabled || result?.ok === false || typeof ensureHostPackages !== 'function') return result
  const needed = requiredHostPackagesForPlugin(pluginName)
  if (needed.length === 0) return result
  let error
  try {
    const provisioning = await ensureHostPackages(needed)
    if (provisioning?.ok !== false) return result
    error = provisioning.error
  } catch (err) {
    error = err?.message || String(err)
  }
  return {
    ...result,
    application: 'failed',
    applicationError: error ? `无法准备 LSP 依赖：${error}` : '无法准备 LSP 依赖',
  }
}

function createNdjsonStream(req, res) {
  const wantsStream = String(req?.headers?.accept || '').toLowerCase().includes('application/x-ndjson')
  let started = false
  let ended = false
  const ensureStarted = () => {
    if (started) return
    started = true
    res.writeHead(200, {
      'Content-Type': 'application/x-ndjson; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      'X-Accel-Buffering': 'no',
    })
    res.flushHeaders?.()
  }
  const writeLine = (payload) => {
    res.write(JSON.stringify(payload) + '\n')
    res.flush?.()
  }
  return {
    wantsStream,
    get started() { return started },
    progress(event) {
      if (!wantsStream || ended || res.writableEnded) return
      ensureStarted()
      writeLine({ type: 'progress', ...(event || {}) })
    },
    result(data) {
      if (ended) return
      ended = true
      if (started) {
        if (!res.writableEnded) {
          writeLine({ type: 'result', percent: 100, data })
          res.end()
        }
        return
      }
      sendJson(res, 200, data)
    },
    error(err) {
      if (!started || ended) return false
      ended = true
      if (!res.writableEnded) {
        writeLine({
          type: 'error',
          status: (err && typeof err === 'object' && err.status) ? err.status : 500,
          error: err instanceof Error ? err.message : String(err),
        })
        res.end()
      }
      return true
    },
  }
}

function withPluginDetail(outcome, pluginName) {
  return outcome && outcome.ok !== false ? { ...outcome, plugin: installedPluginDetail(pluginName) } : outcome
}

const API_PREFIX = '/universal-plugin-hub/api'
const STAGED_UPLOADS = new Map()
const STAGED_UPLOAD_TTL = 3_600_000
const STAGED_UPLOAD_LIMIT = 8

function sweepStagedUploads() {
  const cutoff = Date.now() - STAGED_UPLOAD_TTL
  for (const [id, entry] of STAGED_UPLOADS) {
    if (entry.createdAt < cutoff) {
      STAGED_UPLOADS.delete(id)
      safeRmDir(entry.uploadDir)
    }
  }
}

function registerStagedUpload(file, uploadDir) {
  sweepStagedUploads()
  while (STAGED_UPLOADS.size >= STAGED_UPLOAD_LIMIT) {
    const oldestKey = STAGED_UPLOADS.keys().next().value
    const oldest = STAGED_UPLOADS.get(oldestKey)
    STAGED_UPLOADS.delete(oldestKey)
    if (oldest?.uploadDir) safeRmDir(oldest.uploadDir)
  }
  const id = randomUUID()
  STAGED_UPLOADS.set(id, { file, uploadDir, createdAt: Date.now() })
  return id
}

function discardStagedUpload(id) {
  const key = String(id || '').trim()
  if (!key) return false
  const entry = STAGED_UPLOADS.get(key)
  if (!entry) return false
  STAGED_UPLOADS.delete(key)
  safeRmDir(entry.uploadDir)
  return true
}

function cleanupAllStagedUploads() {
  for (const [, entry] of STAGED_UPLOADS) {
    if (entry?.uploadDir) safeRmDir(entry.uploadDir)
  }
  STAGED_UPLOADS.clear()
}

function disableUploadTimeouts(req, res) {
  try { req?.setTimeout?.(0) } catch {}
  try { req?.socket?.setTimeout?.(0) } catch {}
  try { res?.setTimeout?.(0) } catch {}
}

async function resolveLocalImportTarget(body) {
  if (body?.uploadId) {
    sweepStagedUploads()
    const id = String(body.uploadId)
    const entry = STAGED_UPLOADS.get(id)
    if (!entry || !existsSync(entry.file)) {
      const error = new Error('上传缓存已过期，请重新选择文件上传')
      error.status = 410
      throw error
    }
    return { target: entry.file, stagedId: id, tempUploadDir: null }
  }
  if (body?.data) {
    const target = await saveUploadedZip(body.data, body.filename)
    return { target, stagedId: null, tempUploadDir: dirname(target) }
  }
  return { target: body?.path, stagedId: null, tempUploadDir: null }
}

export function mountRoutes(webServer, skills = null, applyProfile = null, ensureHostPackages = null, host = null, hasDshToolGuard = () => false) {
  const sessionKey = host && JSON.stringify([marketRoot(), process.env.DSH_PROFILE])
  const { checks, release } = mountUpdateChecks(sessionKey, {
    readState, catalog: readMarketplace, complete: completeMarketplaceListing,
    refresh: sourceId => withSourceLock(sourceId, async () => {
      await ensureMarketCheckout(sourceId, sourceUrlOf(sourceId))
      await pullSource(sourceId)
      invalidateMarketplaceCache(sourceId)
      // Some markets publish an immutable external SHA instead of a version.
      // Probe just those installed pins with the normal verified checkout.
      // Never update a moving branch or install code on a version check.
      const state = readState()
      const installed = new Set(state.plugins.filter(p => p.sourceId === sourceId && p.version).map(p => p.name))
      const url = state.sources.find(s => s.id === sourceId)?.url
      if (installed.size && /^https?:\/\//i.test(url)) {
        const rows = readMarketplace(sourceId, undefined, { compactCatalog: true })
        let changed = false
        for (const row of rows) {
          if (!installed.has(row.name) || row.version || !row.source?.sha) continue
          try {
            await materializePlugin(sourceId, row.name, row.source, { sourcePulled: true })
            changed = true
          } catch { /* An unresolved pin is reported as an unknown version. */ }
        }
        if (changed) invalidateMarketplaceCache(sourceId)
      }
      invalidateLocalIconCache(sourceId)
      invalidateAtPluginsCache()
      markMarketplaceArtworkChanged(sourceId)
      return readMarketplace(sourceId, undefined, { compactCatalog: true })
    }),
  }, host?.logger)
  const r = webServer.register({
    kind: 'prefix',
    path: API_PREFIX,
    handler: (req, res) => handle(req, res, API_PREFIX, skills, applyProfile, ensureHostPackages, host, hasDshToolGuard, checks),
  })
  return () => {
    release()
    cleanupAllStagedUploads()
    try { if (typeof r === 'function') r() } catch {}
  }
}

function normalizeMcpName(value) {
  return String(value || '').trim().toLowerCase().replace(/[^a-z0-9._-]+/g, '-').replace(/^[.-]+|-+$/g, '') || 'mcp'
}

// The old client reads headers directly. New clients request a masked editor
// snapshot and send only a keep flag when the password field was left blank.
function bearerOf(headers) {
  const entries = Object.entries(headers || {}).filter(([key]) => key.toLowerCase() === 'authorization')
  if (entries.length !== 1) return null
  const value = String(entries[0][1] ?? '').trim()
  return /^Bearer\s+\S+$/i.test(value) && !value.includes('$' + '{') ? value : null
}

function maskUserBearer(row) {
  if (row.oauth && row.oauth !== 'none') return row
  const bearer = bearerOf(row.headers)
  if (!bearer) return row
  // Expose only a coarse size class, never the stored token or its exact length.
  const bearerSize = Math.min(4, Math.ceil(bearer.replace(/^Bearer\s+/i, '').length / 16))
  const headers = Object.fromEntries(Object.entries(row.headers).filter(([key]) => key.toLowerCase() !== 'authorization'))
  return { ...row, headers, hasBearer: true, bearerSize }
}

function savedUserBearer(name, url, saved) {
  if (!name || !url) return null
  const entry = getConnectorEntry('user-mcp', name)?.config
  const previous = saved || readState().userMcps?.find(item => item.name === name)
  if (!previous || url !== String(previous.url || '').trim() || (entry && entry.url !== url)) return null
  if ((previous.oauth && previous.oauth !== 'none') || (entry?.oauth && entry.oauth !== 'none')) return null
  // The live registration omits headers when the last one was removed.
  // Only an absent registration may fall back to the saved definition.
  return bearerOf(entry ? entry.headers : previous.headers)
}

function retainUserBearer(body, name, saved) {
  if (!body.keepBearer) return body
  if (body.transport !== 'http' || body.oauth !== 'none') {
    throw Object.assign(new Error('当前连接或认证方式不支持沿用 Bearer Token，请检查配置'), { status: 400 })
  }
  const bearer = savedUserBearer(name, String(body.url || '').trim(), saved)
  if (!bearer || Object.keys(body.headers || {}).some(key => key.trim().toLowerCase() === 'authorization')) {
    throw Object.assign(new Error('已保存的令牌不可用于此配置，请重新输入 Bearer Token'), { status: 400 })
  }
  return { ...body, headers: { ...body.headers, Authorization: bearer } }
}

const ICON_CSP = "default-src 'none'; img-src data:; style-src 'unsafe-inline'; sandbox"

function etagMatches(ifNoneMatch, etag) {
  if (!ifNoneMatch || !etag) return false
  const raw = Array.isArray(ifNoneMatch) ? ifNoneMatch.join(',') : String(ifNoneMatch)
  const trimmed = raw.trim()
  if (!trimmed) return false
  if (trimmed === '*') return true
  const bare = (tag) => (tag.startsWith('W/') ? tag.slice(2) : tag)
  const target = bare(etag.trim())
  const tokens = trimmed.match(/(?:W\/)?"(?:\\.|[^"])*"|\*/g)
  if (!tokens) return false
  return tokens.some((token) => token === '*' || bare(token) === target)
}

function sendIconResponse(req, res, { buffer, contentType, etag, cacheControl }) {
  const baseHeaders = {
    'Cache-Control': cacheControl,
    ...(etag ? { 'ETag': etag } : {}),
    'X-Content-Type-Options': 'nosniff',
    'Content-Security-Policy': ICON_CSP,
  }
  if (etag && etagMatches(req.headers?.['if-none-match'], etag)) {
    res.writeHead(304, baseHeaders)
    return res.end()
  }
  res.writeHead(200, {
    'Content-Type': contentType || 'image/png',
    ...baseHeaders,
  })
  return res.end(buffer)
}

/**
 * Resolve one plugin's directory in O(1) without calling readMarketplace()
 * across every sibling plugin and icon in the marketplace.
 */
function resolvePluginIconDir(sourceId, name) {
  const cleanName = name.toLowerCase()
  const record = readState().plugins.find((p) => p.name.toLowerCase() === cleanName && p.sourceId === sourceId)
  if (record) {
    const inst = installedDir(record.name)
    if (existsSync(inst)) return inst
  }
  return resolveMarketplacePluginDir(sourceId, name)
}


async function handle(req, res, prefix = API_PREFIX, skills = null, applyProfile = null, ensureHostPackages = null, host = null, hasDshToolGuard = () => false, checks) {
  const url = new URL(req.url, 'http://localhost')
  const path = url.pathname.slice(prefix.length).replace(/\/+$/, '') || '/'
  const method = req.method ?? 'GET'

  try {
    // ── icon local cache & proxy ─────────────────────────────────────────
    if (method === 'GET' && path === '/brand-icon') {
      const icon = await readBrandIcon(url.searchParams.get('kind'), url.searchParams.get('name'), url.searchParams.get('v'))
      if (!icon) return sendJson(res, 404, { error: 'Brand icon not found' })
      return sendIconResponse(req, res, { ...icon,
        cacheControl: icon.immutable ? 'public, max-age=31536000, immutable' : 'public, max-age=0, must-revalidate' })
    }

    if (method === 'GET' && path === '/icon') {
      const targetUrl = url.searchParams.get('u')
      if (!targetUrl) return sendJson(res, 400, { error: 'missing u parameter' })
      try {
        const { buffer, contentType, etag, immutable } = await getOrFetchIcon(targetUrl)
        return sendIconResponse(req, res, {
          buffer,
          contentType,
          etag,
          cacheControl: immutable ? 'public, max-age=31536000, immutable' : 'public, max-age=604800',
        })
      } catch (err) {
        return sendJson(res, 502, { error: err.message })
      }
    }

    if (method === 'GET' && path === '/plugin-icon') {
      try {
        const sourceId = safeSegment(url.searchParams.get('sourceId'), 'source id')
        const name = safeSegment(url.searchParams.get('name'), 'plugin name')
        const relPath = url.searchParams.get('path')
        const pluginDir = url.searchParams.get('catalog') === '1'
          ? resolveMarketplacePluginDir(sourceId, name)
          : resolvePluginIconDir(sourceId, name)
        const dir = url.searchParams.get('parent') === '1'
          ? declaredParentIconDir(sourceId, pluginDir, relPath) : pluginDir
        if (!dir) return sendJson(res, 404, { error: 'Plugin icon not found' })
        const { buffer, contentType, etag, fileVersion } = await readLocalIconCached(dir, relPath, [sourceId, name, relPath])
        const requestedVersion = url.searchParams.get('v')
        const cacheControl = requestedVersion
          ? (requestedVersion === fileVersion ? 'public, max-age=31536000, immutable' : 'public, max-age=0, must-revalidate')
          : 'public, max-age=604800'
        return sendIconResponse(req, res, { buffer, contentType, etag, cacheControl })
      } catch {
        return sendJson(res, 404, { error: 'Plugin icon not found' })
      }
    }

    // ── state ────────────────────────────────────────────────────────────
    if (method === 'GET' && path === '/tool-call-icons') {
      return sendJson(res, 200, { groups: toolCallIconGroups() })
    }

    if (method === 'GET' && path === '/at-plugins') {
      return sendJson(res, 200, { plugins: listAtPlugins() })
    }

    if (path === '/updates' && method === 'POST') {
      requireSameOrigin(req)
      await readJsonBody(req)
      // Older panels POST on focus/reconnect. Only the host's boot timer
      // starts the automatic check. Standalone servers have no boot timer.
      return sendJson(res, 200, host ? checks.snapshot() : checks.check())
    }
    if (path === '/updates' && method === 'GET') return sendJson(res, 200, checks.snapshot())
    if (method === 'GET' && path === '/state') {
      const state = readState()
      const details = installedDetails()
      let sources = state.sources.map((source) => source.id === 'local' ? { ...source, pluginCount: new Set([...readMarketplace('local').map(p => p.name), ...details.filter(p => p.sourceId === 'local' && existsSync(installedDir(p.name))).map(p => p.name)]).size } : source)
      if (skills && skills.entries().length) {
        const skillSource = { id: 'skills-local', name: 'Skills', virtual: true }
        const ordered = Array.isArray(state.tabOrder) ? state.tabOrder : []
        if (ordered.includes(skillSource.id)) {
          const order = new Map(ordered.map((id, index) => [id, index]))
          sources = [...sources, skillSource].sort((a, b) => (order.get(a.id) ?? 1e9) - (order.get(b.id) ?? 1e9))
        } else {
          const anthropic = sources.findIndex(s => s.id === 'anthropic')
          sources.splice(anthropic < 0 ? 0 : anthropic + 1, 0, skillSource)
        }
      }
      return sendJson(res, 200, {
        sources,
        updateChecks: checks.snapshot(),
        plugins: details.map((p) => ({
          ...p,
          skillsEnabled: isScanDirRegistered(join(installedDir(p.name), 'skills')),
        })),
      })
    }

    // The runtime outcome of the last saved change. It is intentionally a
    // separate read: applying a change can restart this plugin, so the write
    // answers immediately and the result arrives here.
    if (method === 'GET' && path === '/apply-status') {
      const token = Number(url.searchParams.get('token'))
      return sendJson(res, 200, {
        ok: true,
        ...(typeof applyProfile?.status === 'function'
          ? applyProfile.status(Number.isFinite(token) ? token : undefined)
          : { application: 'unknown' }),
      })
    }

    if (path === '/skills' && method === 'GET' && skills) return sendJson(res, 200, { skills: await skills.list() })
    if (path === '/skills/refresh' && method === 'POST' && skills) {
      requireSameOrigin(req); skills.refresh()
      return sendJson(res, 200, { skills: await skills.list() })
    }
    if (path === '/skills/toggle' && method === 'POST' && skills) {
      requireSameOrigin(req)
      const body = await readJsonBody(req)
      if (typeof body.enabled !== 'boolean') throw new Error('无效的开关状态')
      return sendJson(res, 200, await skills.toggle(body.id, body.enabled))
    }
    if (path === '/skills/detail' && method === 'GET' && skills) {
      const skill = skills.detail(url.searchParams.get('id'), false)
      return sendJson(res, 200, { skill: { ...skill, uploaded: !!uploadedSkillRecord(skill.name) } })
    }
    if (path === '/skills/uninstall' && method === 'POST' && skills) {
      requireSameOrigin(req)
      const body = await readJsonBody(req)
      const name = String(body.name || '')
      if (!uploadedSkillRecord(name)) throw new Error('只能卸载通过本插件上传的 Skill')
      uninstallUploadedSkill(name)
      skills.refresh()
      return sendJson(res, 200, { ok: true, skills: await skills.list() })
    }
    if (path === '/skills/resource' && method === 'GET' && skills) return sendJson(res, 200, { content: skills.resource(url.searchParams.get('id'), url.searchParams.get('path')) })
    if (path === '/skills/icon' && method === 'GET' && skills) {
      try {
        const item = skills.detail(url.searchParams.get('id'), false)
        const { buffer, contentType, etag } = await readLocalIconCached(item.directory, item.iconPath, ['skill', item.id, item.iconPath])
        return sendIconResponse(req, res, { buffer, contentType, etag, cacheControl: 'public, max-age=3600' })
      } catch { return sendJson(res, 404, { error: 'Icon not found' }) }
    }

    // ── market listing / refresh ─────────────────────────────────────────
    if (method === 'GET' && path === '/market/artwork') {
      const sourceId = safeSegment(url.searchParams.get('sourceId'), 'source id')
      if (url.searchParams.get('opening') === '1') {
        const names = url.searchParams.getAll('name')
        const artwork = await openingMarketplaceArtwork(sourceId, names)
        const icons = artwork?.icons || {}
        return sendJson(res, 200, { format: ARTWORK_FORMAT, revision: artwork?.revision || 'opening', updatedAt: artwork?.updatedAt || 0,
          icons: names.length ? Object.fromEntries(names.filter(name => Object.hasOwn(icons, name)).map(name => [name, icons[name]])) : icons,
          openingNames: Object.keys(artwork?.head || {}) })
      }
      const { revision, updatedAt, icons, pending, pendingNames, scanning } = await visibleMarketplaceArtwork(sourceId)
      const unchanged = revision && revision === url.searchParams.get('revision')
      return sendJson(res, 200, { format: ARTWORK_FORMAT, revision, updatedAt, ...(unchanged ? {} : { icons }), ...(scanning ? { scanning } : {}), ...(pending ? { pending, pendingNames } : {}) })
    }

    const compactCatalog = req.headers?.['x-uph-catalog-view'] === 'compact'
    if (method === 'GET' && path === '/market') {
      const rawSource = url.searchParams.get('sourceId') || url.searchParams.get('source') || 'anthropic'
      const sourceId = safeSegment(rawSource, 'source id')
      const rows = await withSourceLock(sourceId, async () => {
        await ensureMarketCheckout(sourceId, sourceUrlOf(sourceId))
        let plugins = readMarketplace(sourceId, undefined, { compactCatalog })
        if (sourceId === 'local') {
          const names = new Set(plugins.map(r => r.name))
          plugins = [...plugins, ...installedDetails().filter(p => p.sourceId === 'local' && existsSync(installedDir(p.name)) && !names.has(p.name)).map(p => ({ ...p, sourceMissing: true }))]
        }
        return plugins
      })
      const artworkPreview = compactCatalog && startupMarketplaceArtwork(sourceId)
      return sendJson(res, 200, { plugins: rows, ...(artworkPreview ? { artworkPreview } : {}) })
    }

    if (method === 'POST' && path === '/market/refresh') {
      requireSameOrigin(req)
      const body = await readJsonBody(req)
      const sourceId = safeSegment(body.sourceId || 'anthropic', 'source id')
      const compact = await checks.pull(sourceId)
      let plugins = compactCatalog ? compact : readMarketplace(sourceId)
      if (sourceId === 'local') {
        const names = new Set(plugins.map(r => r.name))
        plugins = [...plugins, ...installedDetails().filter(p => p.sourceId === 'local' && existsSync(installedDir(p.name)) && !names.has(p.name)).map(p => ({ ...p, sourceMissing: true }))]
      }
      if (req.headers?.['x-uph-refresh-artwork'] === '1') void prepareMarketplaceArtwork(sourceId, { rebuild: true }).catch(() => {})
      return sendJson(res, 200, { ok: true, plugins, updateChecks: checks.snapshot() })
    }

    // ── sources ──────────────────────────────────────────────────────────
    if (method === 'POST' && path === '/sources/ensure') {
      requireSameOrigin(req)
      const body = await readJsonBody(req)
      const rawInput = String(body.url || '').trim()
      const url = normalizeGitRepoUrl(rawInput)
      if (!url || !/^https?:\/\//i.test(url)) {
        throw new Error('请输入有效的 Git 仓库地址或 owner/repo（例如 anthropics/claude-plugins-community）')
      }
      const parsed = parseGitUrl(url)
      const id = sourceIdFromGitUrl(url)
      if (!id) throw new Error('无法从该地址识别仓库')

      const { plugins, marketName } = await withSourceLock(id, async () => {
        // Check duplicates BEFORE cloning
        const state = readState()
        const duplicate = findDuplicateSource(state, id, url)
        if (duplicate) {
          throw new Error(`该插件源已存在（${duplicate.name}）`)
        }
        // Validate by cloning into the cache
        const checkout = await ensureMarketCheckout(id, url)
        return { plugins: readMarketplace(id, undefined, { compactCatalog: true }), marketName: readMarketplaceName(checkout) }
      })

      const repoLabel = parsed ? `${parsed.owner}/${parsed.repo}` : (url.replace(/^https?:\/\//i, '').replace(/\.git$/i, ''))

      if (plugins.length) void prepareMarketplaceArtwork(id).catch(() => {})

      return sendJson(res, 200, {
        ok: true,
        sourceId: id,
        repoLabel,
        normalizedUrl: url,
        pluginCount: plugins.length,
        suggestedName: suggestSourceName(url, marketName),
      })
    }

    // ── local plugin inspection & import ──────────────────────────────────
    if (method === 'POST' && path === '/plugins/local/inspect') {
      requireSameOrigin(req)
      disableUploadTimeouts(req, res)
      const stream = createNdjsonStream(req, res)
      const contentType = String(req.headers?.['content-type'] || '').toLowerCase()
      let target = ''
      let stagedUpload = null
      if (contentType.includes('application/octet-stream')) {
        const rawHeaderName = String(req.headers?.['x-upload-filename'] || '')
        let filename = url.searchParams.get('filename') || ''
        if (rawHeaderName) {
          try { filename = decodeURIComponent(rawHeaderName) } catch { filename = rawHeaderName }
        }
        stagedUpload = await saveUploadedStream(req, filename, MAX_UPLOAD_BYTES)
        target = stagedUpload.file
      } else {
        const body = await readJsonBody(req, 30_000_000)
        if (body.data) {
          const file = await saveUploadedZip(body.data, body.filename)
          stagedUpload = { file, uploadDir: dirname(file) }
          target = file
        } else {
          target = body.path
        }
      }
      const inspectStart = stagedUpload ? 30 : 5
      if (stagedUpload) {
        stream.progress({ stage: 'extracting', percent: 30, detail: '文件已就绪，开始解压…' })
      } else {
        stream.progress({ stage: 'extracting', percent: 5, detail: '正在解析本地路径与清单…' })
      }
      let result
      try {
        try {
          result = await inspectLocalPlugin(target, {
            onProgress: (evt) => {
              const raw = Math.max(0, Math.min(100, Number(evt?.percent) || 0))
              const scaled = inspectStart + Math.round((raw / 100) * (96 - inspectStart))
              stream.progress({ ...evt, percent: scaled })
            },
          })
        } catch (err) {
          if (stagedUpload) safeRmDir(stagedUpload.uploadDir)
          throw err
        }
        // The extraction is only for this preview: clean up the temp extract dir,
        // while staging valid streamed uploads behind an opaque token so confirm does not re-upload.
        stream.progress({ stage: 'finalizing', percent: 97, detail: '正在整理预览信息…' })
        if (result.tempExtractDir) safeRmDir(result.tempExtractDir)
        if (!result.ok && stagedUpload) {
          safeRmDir(stagedUpload.uploadDir)
        }
        const uploadId = (result.ok && stagedUpload) ? registerStagedUpload(stagedUpload.file, stagedUpload.uploadDir) : undefined
        const { tempExtractDir, effectiveDir, entries, ...preview } = result
        return stream.result(uploadId ? { ...preview, uploadId } : preview)
      } catch (err) {
        if (stream.error(err)) return
        throw err
      }
    }

    if (method === 'POST' && path === '/plugins/local/upload-cancel') {
      requireSameOrigin(req)
      const body = await readJsonBody(req)
      discardStagedUpload(body?.uploadId)
      return sendJson(res, 200, { ok: true })
    }

    if (method === 'POST' && path === '/plugins/local/import') {
      requireSameOrigin(req)
      disableUploadTimeouts(req, res)
      const stream = createNdjsonStream(req, res)
      const body = await readJsonBody(req, 30_000_000)
      const { target, stagedId, tempUploadDir } = await resolveLocalImportTarget(body)
      stream.progress({ stage: 'extracting', percent: 5, detail: '正在准备导入文件…' })
      let result
      try {
        try {
          result = await importLocalPlugin({
            path: target,
            overwrite: body.overwrite,
            sourceName: body.sourceName,
            onProgress: (evt) => stream.progress(evt),
          })
        } finally {
          if (tempUploadDir) safeRmDir(tempUploadDir)
        }
        if (stagedId) discardStagedUpload(stagedId)
        invalidateLocalIconCache('local')
        invalidateAtPluginsCache()
        if (Array.isArray(result?.refreshed) && result.refreshed.length > 0) {
          for (const refreshedName of result.refreshed) {
            result = await ensurePluginHostPackages(ensureHostPackages, refreshedName, result)
          }
          return stream.result(scheduledIfOk(result, applyProfile))
        }
        return stream.result(result)
      } catch (err) {
        if (stream.error(err)) return
        throw err
      }
    }

    // Pure skill packages bypass the plugin pipeline: upload, private copy,
    // junction into $DSH_HOME/skills, then a hot refresh of the Skills tab.
    if (method === 'POST' && path === '/skills/import') {
      requireSameOrigin(req)
      disableUploadTimeouts(req, res)
      const stream = createNdjsonStream(req, res)
      const body = await readJsonBody(req, 30_000_000)
      const { target, stagedId, tempUploadDir } = await resolveLocalImportTarget(body)
      stream.progress({ stage: 'extracting', percent: 5, detail: '正在准备导入 Skill…' })
      let result
      try {
        try {
          result = await importLocalSkills(target, {
            overwrite: body.overwrite === true,
            overwriteNames: Array.isArray(body.overwriteNames) ? body.overwriteNames.map(String) : null,
            onProgress: (evt) => stream.progress(evt),
          })
        } finally {
          if (tempUploadDir) safeRmDir(tempUploadDir)
        }
        if (stagedId) discardStagedUpload(stagedId)
        skills?.refresh()
        return stream.result(result)
      } catch (err) {
        if (stream.error(err)) return
        throw err
      }
    }

    // An uploaded marketplace becomes its own plugin source tab.
    if (method === 'POST' && path === '/marketplaces/import') {
      requireSameOrigin(req)
      disableUploadTimeouts(req, res)
      const stream = createNdjsonStream(req, res)
      const body = await readJsonBody(req, 30_000_000)
      const { target, stagedId, tempUploadDir } = await resolveLocalImportTarget(body)
      stream.progress({ stage: 'extracting', percent: 5, detail: '正在准备导入插件市场…' })
      let result
      try {
        try {
          result = await importLocalMarketplace(target, {
            sourceName: body.sourceName,
            overwrite: body.overwrite === true,
            target: body.target,
            onProgress: (evt) => stream.progress(evt),
          })
        } finally {
          if (tempUploadDir) safeRmDir(tempUploadDir)
        }
        if (stagedId) discardStagedUpload(stagedId)
        if (result?.sourceId) {
          invalidateLocalIconCache(result.sourceId)
          markMarketplaceArtworkChanged(result.sourceId)
          void prepareMarketplaceArtwork(result.sourceId, { rebuild: true }).catch(() => {})
        }
        invalidateAtPluginsCache()
        if (Array.isArray(result?.refreshed) && result.refreshed.length > 0) {
          for (const refreshedName of result.refreshed) {
            await ensurePluginHostPackages(ensureHostPackages, refreshedName, result)
          }
          return stream.result(scheduledIfOk(result, applyProfile))
        }
        return stream.result(result)
      } catch (err) {
        if (stream.error(err)) return
        throw err
      }
    }

    if (method === 'POST' && path === '/sources') {
      requireSameOrigin(req)
      const body = await readJsonBody(req)
      const rawInput = String(body.url || '').trim()
      const url = normalizeGitRepoUrl(rawInput)
      const name = String(body.name || '').trim()
      if (!name) throw new Error('请输入源名称')
      if (!url || !/^https?:\/\//i.test(url)) {
        throw new Error('请输入有效的 Git 仓库地址或 owner/repo')
      }
      const id = sourceIdFromGitUrl(url)
      if (!id) throw new Error('无法从该地址识别仓库')

      const validateUnique = (state) => {
        const duplicate = findDuplicateSource(state, id, url)
        if (duplicate) {
          throw new Error(`该插件源已存在（${duplicate.name}）`)
        }
        if (state.sources.some((s) => s.name.trim().toLowerCase() === name.toLowerCase())) {
          throw new Error(`已存在同名的插件源「${name}」，请换一个名称`)
        }
      }

      return sendJson(res, 200, await withSourceLock(id, async () => {
        validateUnique(readState())
        await ensureMarketCheckout(id, url)
        const plugins = readMarketplace(id, undefined, { compactCatalog })

        // Re-read state after awaiting clone so concurrent mutations (e.g. plugin toggles) are preserved.
        const latestState = readState()
        validateUnique(latestState)
        const source = { id, name, url, addedAt: Date.now() }
        latestState.sources.push(source)
        writeState(latestState)
        if (plugins.length) void prepareMarketplaceArtwork(id).catch(() => {})
        return { ok: true, source, plugins, pluginCount: plugins.length }
      }))
    }

    if (method === 'POST' && path === '/sources/reorder') {
      requireSameOrigin(req)
      const body = await readJsonBody(req)
      const sourceIds = Array.isArray(body.sourceIds) ? body.sourceIds : []
      if (sourceIds.length === 0) throw new Error('无效的插件源列表')
      const state = readState()
      const sourceMap = new Map(state.sources.map((s) => [s.id, s]))
      const order = [...new Set(sourceIds.filter((id) => id === 'skills-local' || sourceMap.has(id)))]
      if (!order.includes('skills-local') && state.tabOrder?.includes('skills-local')) {
        order.splice(Math.min(state.tabOrder.indexOf('skills-local'), order.length), 0, 'skills-local')
      }
      state.tabOrder = order
      const reordered = []
      for (const id of order) {
        if (sourceMap.has(id)) {
          reordered.push(sourceMap.get(id))
          sourceMap.delete(id)
        }
      }
      // append any remaining sources not in the list
      for (const s of sourceMap.values()) {
        reordered.push(s)
        order.push(s.id)
      }
      state.tabOrder = order
      state.sources = reordered
      writeState(state)
      return sendJson(res, 200, { ok: true, sources: state.sources })
    }

    if (method === 'DELETE' && path.startsWith('/sources/')) {
      requireSameOrigin(req)
      const sourceId = safeSegment(path.slice('/sources/'.length), 'source id')
      await withSourceLock(sourceId, async () => {
        const state = readState()
        const source = state.sources.find((s) => s.id === sourceId)
        if (!source) throw new Error('插件源不存在')
        const used = state.plugins.some((p) => p.sourceId === sourceId)
        if (used) throw new Error('该源下仍有已安装插件，请先卸载')
        // The remote checkout pool is shared by marketplaces. Only remove this
        // source's own clone or uploaded marketplace copy.
        if (sourceId === 'local') cleanupAllStagedUploads()
        if (sourceId !== 'remote') {
          await removeManagedDirAsync(sourceCacheDir(sourceId), { deferCleanup: /^https?:\/\//i.test(source.url) })
        }
        const latestState = readState()
        latestState.sources = latestState.sources.filter((s) => s.id !== sourceId)
        if (Array.isArray(latestState.tabOrder)) latestState.tabOrder = latestState.tabOrder.filter((id) => id !== sourceId)
        writeState(latestState)
        invalidateMarketplaceCache(sourceId)
        invalidateLocalIconCache(sourceId)
        invalidateAtPluginsCache()
        await discardMarketplaceArtwork(sourceId)
      })
      return sendJson(res, 200, { ok: true })
    }

    // ── user-added MCP servers (standalone, not tied to an installed plugin) ──
    if (method === 'GET' && path === '/dsh-servers') {
      res.setHeader('Cache-Control', 'no-store')
      try { return sendJson(res, 200, fallbackServers(host, hasDshToolGuard())) }
      catch { return sendJson(res, 503, { error: '无法读取 DSH 服务器列表' }) }
    }
    if (method === 'POST' && path === '/dsh-servers/toggle') {
      requireSameOrigin(req)
      const body = await readJsonBody(req, 8_192)
      try { return sendJson(res, 200, await toggleFallbackServer(host, body)) }
      catch (err) {
        if (err.code === 'invalid') return sendJson(res, 400, { error: err.message })
        if (err.code === 'conflict') return sendJson(res, 409, { error: err.message, code: 'connectors/conflict' })
        if (err.code === 'unsupported') return sendJson(res, 422, { error: err.message })
        return sendJson(res, 503, { error: 'DSH 未能切换此服务，请检查连接器设置' })
      }
    }
    if (method === 'POST' && path === '/dsh-servers/tools/toggle') {
      requireSameOrigin(req)
      const { id, toolName, enabled } = await readJsonBody(req, 8192)
      if (!hasDshToolGuard()) return sendJson(res, 422, { error: '当前 DSH 不支持单独开关工具' })
      const entry = fallbackServers(host).catalog?.find(row => row.id === id)
      if (typeof enabled !== 'boolean' || !entry || typeof toolName !== 'string' || !toolName || toolName.length > 512) {
        return sendJson(res, 409, { error: 'DSH 工具列表已变更，请刷新后重试' })
      }
      return sendJson(res, 200, { ok: true, disabledTools: setToolDisabled('@dsh', id, toolName, !enabled) })
    }
    if (method === 'GET' && path === '/mcps') {
      const state = readState()
      if (!Array.isArray(state.userMcps)) state.userMcps = []
      const patch = readCordisPatch()
      const enabledIds = new Set()
      for (const block of patch) {
        if (!block || !Array.isArray(block.insert)) continue
        for (const item of block.insert) {
          if (item && typeof item.id === 'string') enabledIds.add(item.id)
        }
      }
      // Migrate legacy patch-only entries (saved before userMcps state existed)
      let changed = false
      const pluginTools = state.plugins.some(plugin => plugin.name === 'user-mcp') ? readMcpToolsState() : null
      for (const block of patch) {
        if (!block || !Array.isArray(block.insert)) continue
        for (const item of block.insert) {
          if (!item || typeof item.id !== 'string' || !item.id.startsWith(getConnectorId('user-mcp', ''))) continue
          const cfg = item.config || {}
          const ownership = pluginTools?.[`user-mcp::${cfg.serverName}`]
          if (ownership?.pluginConnectorOwned || (ownership?.pluginOAuthOwned && remoteConfigFromEntry(cfg))) continue
          if (typeof cfg.serverName === 'string' && cfg.serverName && !state.userMcps.some((x) => x && x.name === cfg.serverName)) {
            state.userMcps.push(userMcpConfig(cfg.serverName, {
              transport: cfg.transport, url: cfg.url, command: cfg.command,
              args: Array.isArray(cfg.args) ? cfg.args : [], cwd: cfg.cwd,
              env: cfg.env || {}, headers: cfg.headers || {}, oauth: cfg.oauth || 'none',
            }))
            changed = true
          }
        }
      }
      if (changed) writeState(state)
      const toolsState = readMcpToolsState()
      const mcps = state.userMcps
        .filter((x) => x && x.name)
        .map((x) => {
          const entry = getConnectorEntry('user-mcp', x.name)
          const remote = remoteConfigFromEntry(entry?.config) || (!entry ? toolsState[`user-mcp::${x.name}`]?.savedOAuthRemoteConfig : null)
          const client = remote?.oauth === 'custom' ? readSavedOAuthClient('user-mcp', x.name, remote.url, remote.oauth) : null
          const oauthStatus = oauthConnectorStatus('user-mcp', x.name, remote, toolsState)
          // The live registration says what is *running*; the saved definition
          // says what the editor should show. The client id comes from the
          // credential record, since the definition never stores the secret.
          return {
            ...x,
            ...(remote ? {
              transport: 'http', url: remote.url, headers: remote.headers,
              oauth: remote.oauth,
              oauthClientId: client?.clientId || x.oauthClientId || remote.oauthClientId,
              oauthHasClientSecret: client?.hasClientSecret || false,
              // Fall back to the live config only when the definition has no
              // opinion, so a cleared field stays cleared.
              oauthCallbackPort: x.oauthCallbackPort ?? remote.oauthCallbackPort ?? null,
              oauthScope: x.oauthScope ?? remote.oauthScope ?? '',
            } : entry?.config?.headers ? { headers: entry.config.headers } : {}),
            ...oauthStatus,
            enabled: enabledIds.has(getConnectorId('user-mcp', x.name)) && !oauthStatus.authExpired,
          }
        })
      const masked = req.headers?.['x-uph-mask-bearer'] === '1'
      return sendJson(res, 200, { ok: true, mcps: masked ? mcps.map(maskUserBearer) : mcps })
    }
    if (method === 'POST' && path === '/mcps/reveal-bearer') {
      // A plaintext preview requires a browser origin, unlike ordinary CLI requests.
      const site = req.headers['sec-fetch-site']
      if (!req.headers.origin || (site && site !== 'same-origin')) {
        return sendJson(res, 403, { ok: false, error: '需要同源请求才能查看令牌' })
      }
      requireSameOrigin(req)
      const body = await readJsonBody(req)
      if (typeof body?.name !== 'string' || typeof body?.url !== 'string') {
        return sendJson(res, 400, { ok: false, error: '请提供 MCP 名称和服务地址' })
      }
      const bearer = savedUserBearer(body.name, body.url.trim())
      if (!bearer) return sendJson(res, 404, { ok: false, error: '未找到匹配的已保存令牌' })
      return sendJson(res, 200, { ok: true, token: bearer.replace(/^Bearer\s+/i, '') })
    }
    if (path === '/mcps/oauth-status') {
      requireSameOrigin(req)
      if (method !== 'GET' && method !== 'POST') return sendJson(res, 405, { error: 'method not allowed' })
      const sessionId = String(method === 'GET' ? url.searchParams.get('sessionId') : (await readJsonBody(req)).sessionId || '')
      const result = getOAuthVerification(sessionId, { pluginName: 'user-mcp' })
      if (method === 'POST') return sendJson(res, 200, { ok: true, cancelled: result.found ? cancelOAuthVerification(sessionId, '已取消授权', { pluginName: 'user-mcp' }) : false })
      return sendJson(res, 200, result)
    }
    if (method === 'POST' && path === '/mcps/verify') {
      requireSameOrigin(req)
      const body = await readJsonBody(req)
      const name = normalizeMcpName(body.name)
      const previousName = safeSegment(normalizeMcpName(body.previousName || name), 'MCP 名称')
      const result = await verifyConnectorAuth('user-mcp', name, retainUserBearer(body, previousName))
      return sendJson(res, 200, result)
    }

    if (method === 'POST' && path === '/mcps') {
      requireSameOrigin(req)
      const body = await readJsonBody(req)
      const name = safeSegment(normalizeMcpName(body.name), 'MCP 名称')
      const probe = await probeConnectorAuth('user-mcp', name, body)
      if (!probe.ok) return sendJson(res, 200, probeFailure(probe))
      const result = saveConnectorAuth('user-mcp', name, body, { probe })
      if (result && result.ok) {
        const state = readState()
        if (!Array.isArray(state.userMcps)) state.userMcps = []
        state.userMcps = state.userMcps.filter((x) => x && x.name !== name)
        state.userMcps.push(userMcpConfig(name, { ...body, ...probe.definition }))
        writeState(state)
      }
      // A rejected create registered nothing, so there is nothing to apply.
      if (!result || !result.ok) return sendJson(res, 200, result)
      return sendJson(res, 200, scheduledResult(result, applyProfile, [getConnectorId('user-mcp', name)]))
    }

    if (method === 'POST' && path === '/mcps/update') {
      requireSameOrigin(req)
      const body = await readJsonBody(req)
      // `previousName` is only sent when the user renamed the server in the
      // editor; without it the name in the body is also the stored one.
      const previousName = body.previousName
        ? safeSegment(normalizeMcpName(body.previousName), 'MCP 名称')
        : null
      const name = safeSegment(normalizeMcpName(body.name), 'MCP 名称')
      let state = readState()
      if (!Array.isArray(state.userMcps)) state.userMcps = []
      let idx = state.userMcps.findIndex((x) => x && x.name === (previousName || name))
      if (idx < 0) throw new Error(`MCP 不存在：${previousName || name}`)
      const oldName = previousName || name
      if (oldName !== name && state.userMcps.some(item => item?.name === name)) {
        throw new Error(`已存在同名 MCP：${name}`)
      }
      const saved = state.userMcps[idx]
      const wasEnabled = !!getConnectorEntry('user-mcp', oldName)
      const enable = wasEnabled || body.enable === true
      const cfg = { ...userMcpConfig(name, retainUserBearer(body, oldName, saved), saved), oauthClientSecret: body.oauthClientSecret }
      let probe
      if (enable) {
        probe = await probeUserMcpUpdate(oldName, name, cfg)
        if (!probe.ok) return sendJson(res, 200, probeFailure(probe))
        state = readState()
        idx = state.userMcps?.findIndex(x => x?.name === oldName) ?? -1
        if (idx < 0 || JSON.stringify(state.userMcps[idx]) !== JSON.stringify(saved)
          || !!getConnectorEntry('user-mcp', oldName) !== wasEnabled) {
          return sendJson(res, 200, { ok: false, error: 'MCP 配置或开关已变更，请刷新后重试' })
        }
        Object.assign(cfg, probe.definition)
      }
      // Normalization omits an empty directory. Pass the explicit reset
      // through the final merge as well, or the previous saved cwd returns
      // on the next launch, including when a rename occurs in this edit.
      if (cfg.transport !== 'stdio' || (body.cwd !== undefined && !cfg.cwd)) cfg.cwd = ''
      if (previousName && previousName !== name) {
        const renamed = renameUserMcp(previousName, name, cfg, { enable, probe })
        // A rename that failed registered nothing, so there is nothing to apply.
        if (!renamed || !renamed.ok) return sendJson(res, 200, renamed)
        return sendJson(res, 200, scheduledResult(
          renamed, applyProfile, enable ? [getConnectorId('user-mcp', name)] : []))
      }
      let result = { ok: true }
      if (enable) {
        result = saveConnectorAuth('user-mcp', name, cfg, { probe })
        if (!result || !result.ok) return sendJson(res, 200, result)
      }
      // Pass the stored record so an edit keeps the URL history a later delete
      // needs to find every credential this server ever issued.
      state.userMcps[idx] = userMcpConfig(name, cfg, state.userMcps[idx])
      writeState(state)
      return sendJson(res, 200, enable ? scheduledResult(result, applyProfile, [getConnectorId('user-mcp', name)]) : result)
    }

    // One segment only: `/mcps/<name>/tools` belongs to the tool routes below.
    // Decode and validate before the single-segment test, or an encoded slash
    // slips past it; and reject a name that normalizes to nothing rather than
    // falling back to the literal "mcp", which could match a real server.
    if (method === 'DELETE' && path.startsWith('/mcps/')) {
      // Check segments *after* decoding: `prod%2Fdb` decodes to a two-segment
      // path and must not fall through to the server named `prod-db`.
      const decoded = decodeURIComponent(path.slice('/mcps/'.length))
      if (decoded.includes('/')) return sendJson(res, 404, { error: 'not found' })
      requireSameOrigin(req)
      const normalized = String(decoded || '').trim().toLowerCase().replace(/[^a-z0-9._-]+/g, '-').replace(/^[.-]+|-+$/g, '')
      if (!normalized) throw new Error('无效的 MCP 名称')
      const name = safeSegment(normalized, 'MCP 名称')
      const result = removeUserMcp(name)
      return sendJson(res, 200, scheduledResult(result, applyProfile))
    }

    if (method === 'POST' && path === '/mcps/toggle') {
      requireSameOrigin(req)
      const body = await readJsonBody(req)
      const name = safeSegment(normalizeMcpName(body.name), 'MCP 名称')
      const state = readState()
      const cfg = (state.userMcps || []).find((x) => x && x.name === name)
      if (!cfg) throw new Error(`MCP 不存在：${name}`)
      if (body.enabled !== false) {
        const result = await enableConnector('user-mcp', name, cfg, {
          canEnable: () => readState().userMcps?.some(item => item?.name === name && JSON.stringify(item) === JSON.stringify(cfg)),
        })
        // A rejected enable registered nothing: do not schedule a reconcile.
        if (!result || !result.ok) return sendJson(res, 200, result)
        return sendJson(res, 200, scheduledResult(result, applyProfile, [getConnectorId('user-mcp', name)]))
      }
      const liveHeaders = getConnectorEntry('user-mcp', name)?.config?.headers
      if (liveHeaders) writeState({ ...state, userMcps: state.userMcps.map(item => item === cfg ? { ...cfg, headers: liveHeaders } : item) })
      unregisterConnector('user-mcp', name)
      return sendJson(res, 200, scheduledResult({ ok: true }, applyProfile))
    }

    // ── user MCP tool list / per-tool toggle (same shape as plugin connectors) ──
    if (method === 'GET' && path.startsWith('/mcps/') && path.endsWith('/tools')) {
      const name = safeSegment(normalizeMcpName(path.slice('/mcps/'.length, -'/tools'.length)), 'MCP 名称')
      const result = await fetchConnectorTools('user-mcp', name, url.searchParams.get('fresh') === '1')
      return sendJson(res, 200, result)
    }

    if (method === 'POST' && path.startsWith('/mcps/') && path.endsWith('/tools/toggle')) {
      requireSameOrigin(req)
      const name = safeSegment(normalizeMcpName(path.slice('/mcps/'.length, -'/tools/toggle'.length)), 'MCP 名称')
      const body = await readJsonBody(req)
      const toolName = String(body.toolName || body.tool || '')
      const enabled = body.enabled !== false
      const disabledTools = setToolDisabled('user-mcp', name, toolName, !enabled)
      return sendJson(res, 200, { ok: true, disabledTools })
    }

    // ── connector routes (must precede catch-all /plugins/ routes) ────────
    if ((method === 'GET' || method === 'POST') && path.startsWith('/plugins/') && path.includes('/connectors/') && path.endsWith('/oauth-status')) {
      requireSameOrigin(req)
      const parts = path.slice('/plugins/'.length).split('/')
      const pluginName = safeSegment(parts[0], 'plugin name')
      const connectorName = safeSegment(parts[2], 'connector name')
      const sessionId = String(method === 'GET' ? url.searchParams.get('sessionId') : (await readJsonBody(req)).sessionId || '')
      const result = getOAuthVerification(sessionId, { pluginName, connectorName })
      if (method === 'POST') return sendJson(res, 200, { ok: true, cancelled: result.found ? cancelOAuthVerification(sessionId, '已取消授权', { pluginName, connectorName }) : false })
      return sendJson(res, 200, result)
    }

    if (method === 'GET' && path.startsWith('/plugins/') && path.includes('/connectors/') && path.endsWith('/tools')) {
      const parts = path.slice('/plugins/'.length).split('/')
      const pluginName = safeSegment(parts[0], 'plugin name')
      const connectorName = safeSegment(parts[2], 'connector name')
      const result = await fetchConnectorTools(pluginName, connectorName, url.searchParams.get('fresh') === '1')
      return sendJson(res, 200, result)
    }

    if (method === 'POST' && path.startsWith('/plugins/') && path.includes('/connectors/') && path.endsWith('/tools/toggle')) {
      requireSameOrigin(req)
      const parts = path.slice('/plugins/'.length).split('/')
      const pluginName = safeSegment(parts[0], 'plugin name')
      const connectorName = safeSegment(parts[2], 'connector name')
      const body = await readJsonBody(req)
      const toolName = String(body.toolName || body.tool || '')
      const enabled = body.enabled !== false
      const disabledTools = setToolDisabled(pluginName, connectorName, toolName, !enabled)
      return sendJson(res, 200, { ok: true, disabledTools })
    }

    if (method === 'POST' && path.startsWith('/plugins/') && path.includes('/connectors/') && path.endsWith('/toggle')) {
      requireSameOrigin(req)
      const parts = path.slice('/plugins/'.length).split('/')
      const pluginName = safeSegment(parts[0], 'plugin name')
      const connectorName = safeSegment(parts[2], 'connector name')
      const body = await readJsonBody(req)
      cancelActivePluginProbes(pluginName, connectorName)
      const outcome = await withPluginLock(pluginName, async () => {
        const pluginRec = readState().plugins.find(plugin => plugin.name === pluginName)
        if (!pluginRec) return { ok: false, error: '插件未安装或已卸载' }
        const canEnable = () => readState().plugins.some(plugin => plugin.name === pluginName && plugin.enabled !== false)
        if (!canEnable() && body.enabled !== false) return { ok: false, error: '请先启用所属插件' }
        const result = await toggleConnector(pluginName, connectorName, body.enabled !== false, { canEnable })
        return withPluginDetail(result, pluginName)
      })
      return sendJson(res, 200, scheduledIfOk(outcome, applyProfile, body.enabled !== false ? [getConnectorId(pluginName, connectorName)] : []))
    }

    if (method === 'POST' && path.startsWith('/plugins/') && path.includes('/connectors/') && path.endsWith('/verify')) {
      requireSameOrigin(req)
      const parts = path.slice('/plugins/'.length).split('/')
      const pluginName = safeSegment(parts[0], 'plugin name')
      const connectorName = safeSegment(parts[2], 'connector name')
      const body = await readJsonBody(req)
      if (!readState().plugins.some(plugin => plugin.name === pluginName)) {
        return sendJson(res, 404, { ok: false, error: '插件未安装或已卸载' })
      }
      const result = await verifyConnectorAuth(pluginName, connectorName, body, { pluginOwned: true })
      return sendJson(res, 200, result)
    }

    if (method === 'POST' && path.startsWith('/plugins/') && path.includes('/connectors/') && path.endsWith('/auth')) {
      requireSameOrigin(req)
      const parts = path.slice('/plugins/'.length).split('/')
      const pluginName = safeSegment(parts[0], 'plugin name')
      const connectorName = safeSegment(parts[2], 'connector name')
      const body = await readJsonBody(req)
      cancelActivePluginProbes(pluginName, connectorName)
      const outcome = await withPluginLock(pluginName, async () => {
        if (!readState().plugins.some(plugin => plugin.name === pluginName)) {
          return { status: 404, body: { ok: false, error: '插件未安装或已卸载' } }
        }
        const canEnable = () => readState().plugins.some(plugin => plugin.name === pluginName && plugin.enabled !== false)
        if (!canEnable()) return { status: 200, body: { ok: false, error: '请先启用所属插件' } }
        const result = await enableConnector(pluginName, connectorName, body, { pluginOwned: true, canEnable, reuseStdioCache: false })
        return { status: 200, body: scheduledIfOk(withPluginDetail(result, pluginName), applyProfile, [getConnectorId(pluginName, connectorName)]) }
      })
      return sendJson(res, outcome.status, outcome.body)
    }

    // ── plugin detail ────────────────────────────────────────────────────
    if (method === 'GET' && path.startsWith('/plugins/') && !path.includes('/connectors/')) {
      const rest = path.slice('/plugins/'.length)
      const slash = rest.indexOf('/')
      const rawSource = slash < 0 ? 'anthropic' : rest.slice(0, slash) || 'anthropic'
      const rawPlugin = slash < 0 ? rest : rest.slice(slash + 1)
      const sourceId = safeSegment(rawSource, 'source id')
      const pluginName = safeSegment(rawPlugin, 'plugin name')
      const names = new Set([pluginName])
      let [row] = readMarketplace(sourceId, names)
      // The installed directory is keyed by name alone. Only an explicit match
      // may supply files, saved settings or active status to a market preview.
      // The legacy /plugins/:name route still resolves the installed copy.
      let preferInstalled
      const readDetail = () => {
        preferInstalled = readState().plugins.some(record =>
          record.name === pluginName && (slash < 0 || record.sourceId === sourceId))
        return pluginDetail(sourceId, pluginName, row?.source, row, { preferInstalled })
      }
      let detail = readDetail()
      // An external plugin may not have been installed or previewed before.
      // Fetch its content for the preview, then enrich the sparse marketplace row.
      if (!detail && row?.source && typeof row.source === 'object') {
        await materializePlugin(sourceId, pluginName, row.source)
        invalidateMarketplaceCache(sourceId)
        invalidateLocalIconCache(sourceId)
        invalidateAtPluginsCache()
        markMarketplaceArtworkChanged(sourceId)
        row = readMarketplace(sourceId, names)[0] || row
        detail = readDetail()
      }
      // Defer the installed-tree scan until after a possible clone. Never
      // trigger repairs or registration on behalf of a different source.
      const installed = preferInstalled ? installedPluginDetail(pluginName) : null
      if (installed?.sourceId === sourceId && row?.version) checks.observe(sourceId, [row])
      if (!detail && installed) {
        detail = installed
        if (!row) row = installed
      }
      if (detail && Array.isArray(detail.connectors)) {
        // `pluginDetail` reads the marketplace copy, which knows nothing about
        // what the user saved here (OAuth mode, client id, callback port, the
        // URL they edited). Take the installed row's entry whenever one exists,
        // so opening a connector's settings reflects the saved configuration
        // instead of silently reverting it to `None` and the manifest URL.
        const installedConnectors = new Map((installed?.connectors || []).map((c) => [c.name, c]))
        if (installed?.sourceId === sourceId) {
          for (const connector of installedConnectors.values()) {
            if (connector.registryOnly && connector.configured && !detail.connectors.some(c => c.name === connector.name)) {
              detail.connectors.push(connector)
            }
          }
        }
        detail.connectors = detail.connectors.map((c) => ({
          ...c,
          ...(installedConnectors.get(c.name) || {}),
          name: c.name,
          connected: !!installed && isConnectorActive(pluginName, c.name),
        }))
      }
      if (detail && Array.isArray(detail.lspServers)) {
        detail.lspServers = detail.lspServers.map((s) => ({
          ...s,
          active: !!installed && isLspActive(pluginName, s.name),
        }))
      }
      return sendJson(res, 200, {
        ...(installed?.sourceId === sourceId ? { updateChecks: checks.snapshot() } : {}),
        plugin: {
          ...(row || { name: pluginName, displayName: pluginName, sourceId }),
          detail,
        },
      })
    }

    // ── install / toggle / update / uninstall ────────────────────────────
    if (method === 'POST' && path === '/plugins/install') {
      requireSameOrigin(req)
      const body = await readJsonBody(req)
      const sourceId = safeSegment(body.sourceId || '', 'source id')
      const pluginName = safeSegment(body.pluginName || '', 'plugin name')
      const result = await installPlugin({
        sourceId,
        pluginName,
      })
      invalidateMarketplaceCache(sourceId)
      invalidateLocalIconCache(sourceId)
      invalidateAtPluginsCache()
      const provisioned = await ensurePluginHostPackages(ensureHostPackages, pluginName, result)
      return sendJson(res, 200, scheduledIfOk(provisioned, applyProfile))
    }

    if (method === 'POST' && path.startsWith('/plugins/') && path.endsWith('/toggle')) {
      requireSameOrigin(req)
      const pluginName = safeSegment(path.slice('/plugins/'.length, -'/toggle'.length), 'plugin name')
      const body = await readJsonBody(req)
      const result = await togglePlugin(pluginName, body.enabled === true, { onConnectorReady: (id) => applyProfile?.([id]) })
      const payload = scheduledIfOk(withPluginDetail(await ensurePluginHostPackages(ensureHostPackages, pluginName, result, body.enabled === true), pluginName), applyProfile)
      invalidateAtPluginsCache()
      return sendJson(res, 200, payload)
    }

    if (method === 'POST' && path.startsWith('/plugins/') && path.endsWith('/update')) {
      requireSameOrigin(req)
      const pluginName = safeSegment(path.slice('/plugins/'.length, -'/update'.length), 'plugin name')
      const result = await updatePlugin(pluginName)
      invalidateMarketplaceCache()
      invalidateLocalIconCache()
      invalidateAtPluginsCache()
      const provisioned = await ensurePluginHostPackages(ensureHostPackages, pluginName, result)
      return sendJson(res, 200, scheduledIfOk(withPluginDetail(provisioned, pluginName), applyProfile))
    }

    if (method === 'POST' && path === '/restart') {
      requireSameOrigin(req)
      try {
        let restartFn = null
        try {
          const dshSkillsRestart = await import('dsh-agent-skills/lib/restart.js')
          if (dshSkillsRestart && typeof dshSkillsRestart.scheduleDshRestart === 'function') {
            restartFn = dshSkillsRestart.scheduleDshRestart
          }
        } catch {}

        if (restartFn) {
          const result = restartFn()
          return sendJson(res, 202, { ok: true, ...(result || {}) })
        }

        // Direct spawn fallback
        const { spawn } = await import('node:child_process')
        const nodeExe = process.argv0 || process.execPath
        const entry = process.argv[1]
        const args = process.argv.slice(2)
        const helper = spawn(nodeExe, [entry, ...args], {
          detached: true,
          stdio: 'ignore',
          env: process.env,
          cwd: process.cwd(),
        })
        helper.unref()
        setTimeout(() => process.exit(0), 500)
        return sendJson(res, 202, { ok: true })
      } catch (e) {
        return sendJson(res, 500, { error: e.message })
      }
    }

    if (method === 'DELETE' && path.startsWith('/plugins/local/')) {
      requireSameOrigin(req)
      let rawName = path.slice('/plugins/local/'.length)
      try {
        rawName = decodeURIComponent(rawName)
      } catch {
        const err = new Error('invalid plugin name encoding')
        err.status = 400
        throw err
      }
      const pluginName = safeSegment(rawName, 'plugin name')
      const result = await deleteLocalPlugin(pluginName, {
        hasActiveStagedUploads: () => {
          sweepStagedUploads()
          return STAGED_UPLOADS.size > 0
        },
        cleanupStagedUploads: cleanupAllStagedUploads,
      })
      return sendJson(res, 200, result)
    }

    if (method === 'DELETE' && path.startsWith('/plugins/')) {
      requireSameOrigin(req)
      const pluginName = safeSegment(path.slice('/plugins/'.length), 'plugin name')
      const result = await uninstallPlugin(pluginName)
      invalidateMarketplaceCache()
      invalidateLocalIconCache()
      invalidateAtPluginsCache()
      return sendJson(res, 200, scheduledIfOk(result, applyProfile))
    }

    return sendJson(res, 404, { error: 'not found' })
  } catch (error) {
    const status = (error && typeof error === 'object' && error.status) ? error.status : 500
    if (status === 413 && res) {
      try { res.setHeader?.('Connection', 'close') } catch {}
    }
    sendJson(res, status, { error: error instanceof Error ? error.message : String(error) })
  }
}

function requireSameOrigin(req) {
  if (!sameOrigin(req)) {
    const error = new Error('cross-origin request rejected')
    error.status = 403
    throw error
  }
}

function ensureMarketCheckout(sourceId, url) {
  return ensureSourceCloned(sourceId, url, {
    onCloned() {
      invalidateMarketplaceCache(sourceId)
      invalidateLocalIconCache(sourceId)
      invalidateAtPluginsCache()
    },
  })
}

function sourceUrlOf(sourceId) {
  const state = readState()
  const source = state.sources.find((s) => s.id === sourceId)
  if (!source) throw new Error(`unknown source: ${sourceId}`)
  return source.url
}

/** True when a plugin's skills dir is currently registered (used by UI). */
export function pluginScanState(pluginName) {
  return isScanDirRegistered(join(installedDir(pluginName), 'skills'))
}
