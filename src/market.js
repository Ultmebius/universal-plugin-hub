/**
 * git operations for market sources and remote plugins.
 *
 * Every command runs through execFile (no shell), and every path argument
 * is derived from a slug validated with `safeSegment`. Errors carry a
 * user-facing message; network/git failures are retryable at the UI level.
 */
import { createHash, randomUUID } from 'node:crypto'
import { execFile } from 'node:child_process'
import { setTimeout as delay } from 'node:timers/promises'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve, relative, isAbsolute } from 'node:path'
import { sourceCacheDir, removeManagedDir, safeRmDir, readState, normalizeGitRepoUrl } from './store.js'

const SEGMENT_RE = /^[a-z0-9][a-z0-9._-]*$/i

/** In-flight git operations per cache key, so concurrent requests share one clone. */
const GIT_LOCKS = new Map()

async function withGitLock(key, fn) {
  const prev = GIT_LOCKS.get(key) || Promise.resolve()
  const next = prev.catch(() => {}).then(fn)
  GIT_LOCKS.set(key, next)
  try {
    return await next
  } finally {
    if (GIT_LOCKS.get(key) === next) GIT_LOCKS.delete(key)
  }
}

export function safeSegment(value, label) {
  if (typeof value !== 'string' || !SEGMENT_RE.test(value)) {
    throw new Error(`invalid ${label}: ${JSON.stringify(value)}`)
  }
  return value
}

/** Resolve a marketplace-relative path while keeping it inside its repository. */
export function pluginPath(root, path) {
  if (typeof path !== 'string' || !path || isAbsolute(path) || /^[a-z]:|^\\/i.test(path)) throw new Error(`unsafe plugin path: ${path}`)
  const dir = resolve(root, path)
  const rel = relative(resolve(root), dir)
  if (rel === '..' || rel.startsWith(`..${process.platform === 'win32' ? '\\' : '/'}`) || isAbsolute(rel)) throw new Error(`unsafe plugin path: ${path}`)
  return dir
}

const SHORTHAND_REPO_RE = /^[a-z0-9][a-z0-9._-]*\/[a-z0-9][a-z0-9._-]*(?:\.git)?$/i

/** Normalize remote plugin source objects (Claude `github` / `git-subdir` / `url`). */
export function normalizeRemotePluginSource(source) {
  if (typeof source === 'string' && /^(https?:\/\/|git@)/i.test(source)) {
    return { source: 'url', url: normalizeGitRepoUrl(source) }
  }
  if (!source || typeof source !== 'object' || Array.isArray(source)) return source
  if (source.source === 'github') {
    const repo = typeof source.repo === 'string' ? source.repo.trim().replace(/^\/+|\.git$/gi, '') : ''
    let url = ''
    if (typeof source.url === 'string' && source.url.trim()) url = source.url.trim()
    else if (SHORTHAND_REPO_RE.test(repo)) url = `https://github.com/${repo}.git`
    return { ...source, ...(url ? { url } : {}) }
  }
  if (source.source === 'git-subdir' && typeof source.url === 'string') {
    const rawUrl = source.url.trim()
    if (SHORTHAND_REPO_RE.test(rawUrl)) {
      return { ...source, url: `https://github.com/${rawUrl.replace(/\.git$/i, '')}.git` }
    }
  }
  return source
}

function readCheckoutOrigin(dir) {
  try {
    const config = readFileSync(join(dir, '.git', 'config'), 'utf8')
    return config.match(/(?:^|\r?\n)\[remote "origin"\][^\n]*\r?\n([\s\S]*?)(?=\r?\n\[|$)/)?.[1]
      .match(/^\s*url\s*=\s*(.+)$/m)?.[1].trim()
  } catch (error) {
    if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') throw error
    return undefined
  }
}

/** A marketplace can point back to its own checkout (including a subdirectory). */
export function sourceRepositoryDir(cache, source, knownOrigin) {
  const resolved = normalizeRemotePluginSource(source)
  if (!resolved || !['url', 'git-subdir', 'github'].includes(resolved.source) || typeof resolved.url !== 'string') return null
  const repoKey = (value) => {
    try {
      const url = new URL(value)
      const path = url.pathname.replace(/\/+$/, '').replace(/\.git$/i, '')
      return url.origin + (url.hostname === 'github.com' ? path.toLowerCase() : path)
    } catch { return null }
  }
  try {
    const origin = knownOrigin === undefined ? readCheckoutOrigin(cache) : knownOrigin
    if (!origin || !repoKey(resolved.url) || repoKey(origin) !== repoKey(resolved.url)) return null
    const head = readFileSync(join(cache, '.git', 'HEAD'), 'utf8').trim()
    // Reuse only the requested revision; another branch is a different plugin snapshot.
    if (!resolved.ref && !resolved.sha && !head.startsWith('ref: ')) return null
    if (resolved.ref && head !== `ref: refs/heads/${resolved.ref}` && head !== resolved.ref) return null
    if (resolved.sha) {
      const commit = head.startsWith('ref: ') ? readFileSync(join(cache, '.git', head.slice(5)), 'utf8').trim() : head
      if (!/^[0-9a-f]{7,64}$/i.test(resolved.sha) || !commit.startsWith(String(resolved.sha).toLowerCase())) return null
    }
    const dir = resolved.path ? pluginPath(cache, resolved.path) : cache
    return existsSync(dir) ? dir : null
  } catch { return null }
}

/** Reuse the checkout origin while resolving a full catalog. */
export function snapshotSourceRepository(cache) {
  let origin = null
  try { origin = readCheckoutOrigin(cache) ?? null } catch {}
  return (source) => sourceRepositoryDir(cache, source, origin)
}

function formatGitError(stderr, errorMsg) {
  const output = String(stderr || errorMsg || '').trim()
  const text = output.toLowerCase()
  if (/(?:file ?name|path(?: ?name)?) too long|enametoolong/.test(text)) {
    return '文件路径过长，Git 无法写入仓库文件'
  }
  if (text.includes('repository not found') || text.includes('not found')) {
    return 'Git 仓库未找到，请检查名称是否拼写正确或为私有仓库'
  }
  if (text.includes('could not resolve host') || text.includes('unable to access')) {
    return '网络连接失败，无法访问 Git 远程仓库'
  }
  if (text.includes('could not read username') || text.includes('authentication failed')) {
    return '无访问权限，请确认仓库是否为公开仓库'
  }
  // Git appends recovery commands after the actual checkout error.
  const cause = output.match(/^(?:error|fatal):[ \t]*(.+)$/im)?.[1] || ''
  if (/unable to checkout working tree|clone succeeded, but checkout failed|and retry with 'git restore/i.test(cause || output)) {
    return '仓库已下载，但 Git 无法检出文件'
  }
  // Keep the OS error visible even when the path alone exceeds the toast limit.
  const fileError = cause.match(/^unable to create file .+: (.+)$/i)?.[1]
  if (fileError?.toLowerCase() === 'invalid argument') return '文件名或路径无效，请检查名称和长度'
  const detail = fileError
    ? `Git 无法创建文件（${fileError}）`
    : cause || output.split(/[\r\n]+/).pop() || 'Git 操作失败'
  const message = detail.replace(/https?:\/\/[^\s'"]+/gi, '<仓库地址>')
  return message.length > 50 ? message.slice(0, 48) + '…' : message
}

function runGit(args, cwd, timeout) {
  return new Promise((resolve, reject) => {
    // Apply to every checkout (including pulls into old caches) without changing Git config.
    const gitArgs = process.platform === 'win32' ? ['-c', 'core.longpaths=true', ...args] : args
    execFile('git', gitArgs, { cwd, timeout, maxBuffer: 64 * 1024 * 1024, windowsHide: true }, (error, stdout, stderr) => {
      if (error) {
        const detail = error.killed && timeout ? 'Git 操作超时，请检查网络后重试' : formatGitError(stderr, error.message)
        reject(new Error(detail))
        return
      }
      resolve(String(stdout))
    })
  })
}

function hasSourceCheckout(dir) {
  const git = join(dir, '.git')
  // Legacy clones wrote their first index after checking out the worktree.
  return existsSync(join(git, 'uph-clone-complete')) || existsSync(join(git, 'index'))
}

function safeSparsePath(root, pathValue) {
  if (typeof pathValue !== 'string' || !pathValue) return ''
  const resolved = pluginPath(root, pathValue)
  const rel = relative(resolve(root), resolved).replace(/\\/g, '/').replace(/^\/+|\/+$/g, '')
  return rel === '.' ? '' : rel
}

async function checkoutCommit(dir, sha, timeoutMs) {
  const git = (...args) => runGit(args, dir, timeoutMs)
  try {
    const head = (await git('rev-parse', 'HEAD')).trim()
    if (head.startsWith(sha)) return
    if (sha.length === 40 || sha.length === 64) {
      await git('fetch', '--depth', '1', 'origin', sha)
    } else {
      // A server cannot resolve an abbreviated object ID. Resolve it locally
      // against the selected branch, without requesting historical file blobs.
      await git('fetch', '--unshallow', '--filter=blob:none', 'origin')
    }
    const revision = (await git('rev-parse', '--verify', sha + '^{commit}')).trim()
    if (!revision.startsWith(sha)) throw new Error('提交不匹配')
    await git('checkout', '--detach', revision)
  } catch (cause) {
    throw new Error(`无法检出指定提交 ${sha.slice(0, 12)}（${cause.message}）`, { cause })
  }
}

// A default-branch cache can be detached by an older Hub install. Preview
// and installation must agree on whether it represents the requested source.
export function matchesRemoteCheckout(dir, url, branch) {
  if (readCheckoutOrigin(dir) !== url) return false
  const head = join(dir, '.git', 'HEAD')
  const marker = join(dir, '.git', 'uph-clone-complete')
  // Preserve completed legacy previews with no ref metadata. They cannot
  // establish an explicit branch, tag or SHA.
  if (!existsSync(head)) return !branch && existsSync(marker)
  const revision = readFileSync(head, 'utf8').trim()
  if (revision.startsWith('ref: ')) return !branch || revision === `ref: refs/heads/${branch}`
  // A clone of a tag is legitimately detached. Do not trust a stale pin
  // simply because the caller also supplied a ref.
  if (!branch || !/^[0-9a-f]{40,64}$/i.test(revision)) return false
  if (existsSync(marker) && readFileSync(marker, 'utf8') === JSON.stringify([branch, revision])) return true
  const packed = join(dir, '.git', 'packed-refs')
  if (!existsSync(packed)) return false
  const refs = readFileSync(packed, 'utf8').split(/\r?\n/)
  const index = refs.findIndex(line => line.endsWith(` refs/tags/${branch}`))
  return index >= 0 && (refs[index].startsWith(revision + ' ') || refs[index + 1] === '^' + revision)
}

async function cloneRepoToCache(dir, url, { branch, sha, timeoutMs, sparsePath } = {}) {
  const hadCheckout = hasSourceCheckout(dir)
  if (hadCheckout && (sha
    ? readCheckoutOrigin(dir) === url && sourceRepositoryDir(dir, { source: 'url', url, sha }, url)
    : matchesRemoteCheckout(dir, url, branch))) return false

  if (!hadCheckout) removeManagedDir(dir, { allowTrash: true })
  const parent = dirname(dir)
  mkdirSync(parent, { recursive: true })
  const staging = mkdtempSync(join(parent, '.clone-'))
  try {
    const normalizedSparse = safeSparsePath(staging, sparsePath)
    const args = ['clone', '--depth', '1', '--single-branch']
    if (branch) args.push('--branch', String(branch))
    args.push(url, staging)

    let cloned = false
    if (normalizedSparse && /^https?:\/\//i.test(String(url))) {
      try {
        const sparseArgs = ['clone', '--depth', '1', '--single-branch', '--filter=blob:none', '--no-checkout']
        if (branch) sparseArgs.push('--branch', String(branch))
        sparseArgs.push(url, staging)
        await runGit(sparseArgs, undefined, timeoutMs)
        await runGit(['sparse-checkout', 'set', '--cone', '--', normalizedSparse], staging, timeoutMs)
        await runGit(['checkout'], staging, timeoutMs)
        cloned = true
      } catch {
        safeRmDir(staging)
        mkdirSync(staging, { recursive: true })
      }
    }
    if (!cloned) {
      await runGit(args, undefined, timeoutMs)
    }
    if (sha) await checkoutCommit(staging, sha, timeoutMs)
    // Empty repositories can be cloned successfully without an index.
    const head = branch && !sha ? readFileSync(join(staging, '.git', 'HEAD'), 'utf8').trim() : ''
    const tag = head && !head.startsWith('ref: ') ? JSON.stringify([branch, head]) : ''
    writeFileSync(join(staging, '.git', 'uph-clone-complete'), tag)
    // The slug can collide with an abandoned preview from another repository.
    // Keep that checkout until the requested clone has completed successfully.
    const previous = hadCheckout && join(parent, '.previous-' + randomUUID())
    if (hadCheckout) renameSync(dir, previous)
    try {
      renameSync(staging, dir)
    } catch (error) {
      if (hadCheckout) {
        const retries = [40, 120, 300]
        for (let attempt = 0; ; attempt++) {
          try {
            renameSync(previous, dir)
            break
          } catch (restoreError) {
            if (attempt >= retries.length || !['EACCES', 'EPERM', 'EBUSY'].includes(restoreError.code)) {
              throw new AggregateError([error, restoreError], `市场缓存恢复失败，原副本保留在 ${previous}`)
            }
            await delay(retries[attempt])
          }
        }
      }
      throw error
    }
    if (hadCheckout) {
      try { removeManagedDir(previous, { deferCleanup: true }) } catch { safeRmDir(previous) }
    }
    return true
  } finally {
    safeRmDir(staging)
  }
}

/** Derive a collision-free cache key for a remote plugin repository checkout. */
export function remoteCheckoutKey(url, ref = '', sha = '') {
  const branch = ref ? `${url}\0${ref}` : String(url)
  const identity = sha ? `${branch}\0sha:${String(sha).toLowerCase()}` : branch
  const digest = createHash('sha256').update(identity).digest('hex').slice(0, 8)
  const slug = slugFromUrl(url)
  return `${slug.length + 1 + digest.length > 255 ? slug.slice(0, 100) : slug}-${digest}`
}

/** Resolve the cache directory for a materialized remote plugin repository. */
export function remoteCheckoutDir(url, ref = '', sha = '') {
  return join(sourceCacheDir('remote'), remoteCheckoutKey(url, ref, sha))
}

/** Clone a source repository into its cache dir (idempotent, concurrency-safe). */
export async function ensureSourceCloned(sourceId, url, { onCloned } = {}) {
  safeSegment(sourceId, 'source id')
  const dir = sourceCacheDir(sourceId)
  if (sourceId === 'local' || /^local-(?:upload|market):\/\//i.test(String(url || ''))) {
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true })
    return dir
  }
  return withGitLock(`src:${sourceId}`, async () => {
    // An abandoned preview may be replaced, but an existing source owns
    // its checkout. Recheck after waiting on another clone of the same ID.
    const owner = readState().sources.find(source => source.id === sourceId)
    if (owner?.url && owner.url !== url && normalizeGitRepoUrl(owner.url) !== normalizeGitRepoUrl(url)) {
      throw new Error('插件源地址与已添加的市场不一致，请刷新市场后重试。')
    }
    if (await cloneRepoToCache(dir, url, { timeoutMs: 120_000 })) onCloned?.()
    return dir
  })
}

/** git pull in a source cache dir (waits for any in-flight clone of the same source). */
export async function pullSource(sourceId) {
  safeSegment(sourceId, 'source id')
  if (sourceId === 'local' || /^local-(?:upload|market):\/\//i.test(String(readState().sources.find(source => source.id === sourceId)?.url || ''))) return
  const dir = sourceCacheDir(sourceId)
  const inFlight = GIT_LOCKS.get(`src:${sourceId}`)
  if (inFlight) {
    try { await inFlight } catch { /* clone failure surfaces on the pull's own git call */ }
  }
  if (!existsSync(join(dir, '.git'))) throw new Error('插件源尚未克隆')
  await runGit(['pull', '--ff-only'], dir)
}

/**
 * Materialize a plugin directory for installation.
 *
 * The official marketplace lists three source shapes:
 *   "./plugins/x" | "./external_plugins/x"  → already inside the cache clone
 *   { source: "url", url }                  → clone the repo, use its root
 *   { source: "git-subdir", url, path }     → clone the repo, use a subdir
 *
 * Preview callers get { dir }. Installers consume the files while the shared
 * remote checkout is still locked, before any other market can reset it.
 */
export async function materializePlugin(sourceId, pluginName, source, {
  refresh = false, sourcePulled = false, allowStaleFallback = false, consume = dir => ({ dir }),
} = {}) {
  safeSegment(sourceId, 'source id')
  safeSegment(pluginName, 'plugin name')

  if (sourceId === 'local') {
    const dir = join(sourceCacheDir('local'), pluginName)
    if (!existsSync(dir)) throw new Error(`本地插件 ${pluginName} 不存在`)
    return consume(dir)
  }

  if (typeof source === 'string' && (source === './' || source === '.' || source === '' || source.startsWith('./'))) {
    const cache = sourceCacheDir(sourceId)
    const rel = source.replace(/^\.\/?/, '')
    const dir = pluginPath(cache, source)
    if (!existsSync(dir)) throw new Error(`plugin ${pluginName} not found in cache (${rel || 'root'})`)
    return consume(dir)
  }

  const normalized = normalizeRemotePluginSource(source)
  if (normalized && typeof normalized === 'object') {
    if (['url', 'git-subdir', 'github'].includes(normalized.source)) {
      if (typeof normalized.url !== 'string' || !/^https?:\/\//.test(normalized.url)) {
        throw new Error(`plugin ${pluginName}: unsupported remote url`)
      }
      const sha = String(normalized.sha ?? '').toLowerCase()
      if (sha && !/^[0-9a-f]{7,64}$/.test(sha)) throw new Error('插件指定的 Git 提交 SHA 格式无效')
      const sourceCache = sourceCacheDir(sourceId)
      const ownDir = sourceRepositoryDir(sourceCache, normalized)
      if (ownDir) {
        if (refresh && !sourcePulled && existsSync(join(sourceCache, '.git'))) {
          try {
            await pullSource(sourceId)
          } catch (err) {
            if (!allowStaleFallback) throw err
          }
          const refreshedDir = sourceRepositoryDir(sourceCache, normalized)
          if (refreshedDir) return consume(refreshedDir)
        } else {
          return consume(ownDir)
        }
      }
      const remoteKey = remoteCheckoutKey(normalized.url, normalized.ref, sha)
      const checkout = join(sourceCacheDir('remote'), remoteKey)
      return withGitLock(`remote:${remoteKey}`, async () => {
        const sparsePath = normalized.source === 'git-subdir' ? normalized.path : undefined
        const cloned = await cloneRepoToCache(checkout, normalized.url, { branch: normalized.ref, sha, sparsePath })
        if (!cloned && refresh && !sha) {
          // The cached checkout is otherwise reused forever, so updates would
          // reinstall the first clone's commit. Re-fetch the tracked ref.
          try {
            const args = ['fetch', '--depth', '1', 'origin']
            if (normalized.ref) args.push(String(normalized.ref))
            await runGit(args, checkout)
            await runGit(['reset', '--hard', 'FETCH_HEAD'], checkout)
          } catch (err) {
            if (!allowStaleFallback) throw err
          }
        }
        const sparseFile = join(checkout, '.git', 'info', 'sparse-checkout')
        if (!cloned && existsSync(sparseFile)) {
          const posixPath = safeSparsePath(checkout, normalized.path)
          if (posixPath) {
            // A sparse ancestor can exist with only one child checked out.
            const patterns = readFileSync(sparseFile, 'utf8').split(/\r?\n/)
            if (!patterns.includes('/' + posixPath + '/') || patterns.includes('!/' + posixPath + '/*/')) {
              await runGit(['sparse-checkout', 'add', '--', posixPath], checkout)
            }
          } else {
            await runGit(['sparse-checkout', 'disable'], checkout)
          }
        }
        const dir = normalized.path ? pluginPath(checkout, normalized.path) : checkout
        if (!existsSync(dir)) throw new Error(`plugin ${pluginName}: path ${normalized.path} not found in remote repo`)
        return consume(dir)
      })
    }
  }

  throw new Error(`plugin ${pluginName}: unsupported source shape`)
}

function slugFromUrl(url) {
  const clean = String(url).replace(/^https?:\/\//, '').replace(/\.git$/, '')
  const slug = clean.replace(/[^a-z0-9]+/gi, '-').replace(/^-+|-+$/g, '').toLowerCase()
  return slug || 'repo'
}
