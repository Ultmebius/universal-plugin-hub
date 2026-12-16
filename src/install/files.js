// Filesystem layer used by installation, local overwrite and skill repair.
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync } from 'node:fs'
import { copyFile, lstat, readdir, readFile, readlink, stat, symlink, unlink } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { copyDirAsync } from '../parser.js'
import { removeManagedDir, quarantineFileToTrash, isSameOrInsidePath, safeRmDir, writeConfigFileAtomic } from '../store.js'

export async function hasMatchingSkillCopy(source, destination) {
  try {
    // A link must still be repaired, even if its target currently matches.
    if (!(await lstat(destination)).isDirectory()) return false
    const [entries, copies] = await Promise.all([source, destination].map(path => readdir(path, { withFileTypes: true })))
    const existing = new Map(copies.map(entry => [entry.name, entry]))
    if (entries.length !== existing.size) return false
    for (const entry of entries) {
      const other = existing.get(entry.name)
      const from = join(source, entry.name)
      const to = join(destination, entry.name)
      if (entry.isDirectory()) {
        if (!other?.isDirectory() || !(await hasMatchingSkillCopy(from, to))) return false
        continue
      }
      if (!entry.isFile() || !other?.isFile()) return false
      if (process.platform !== 'win32') {
        const [sourceStat, copyStat] = await Promise.all([stat(from), stat(to)])
        if ((sourceStat.mode & 0o777) !== (copyStat.mode & 0o777)) return false
      }
      const [original, copy] = await Promise.all([readFile(from), readFile(to)])
      if (!original.equals(copy)) return false
    }
    return true
  } catch {
    return false
  }
}

export async function retryManagedDirOperation(operation, destination, renameSource) {
  for (let attempt = 0; ; attempt++) {
    try {
      return await operation()
    } catch (err) {
      // Windows can keep a deleted directory name reserved until the last
      // handle closes. Keep retries scoped to directory cleanup and creation.
      const insideDestination = !destination || !err.path || (renameSource
        ? err.path === renameSource || err.path === destination
        : isSameOrInsidePath(err.path, destination))
      if (process.platform !== 'win32' || attempt >= 5 || !insideDestination ||
        ![undefined, 'lstat', 'stat', 'scandir', 'unlink', 'rmdir', 'rm', 'mkdir', 'rename'].includes(err.syscall) ||
        !['EPERM', 'EACCES', 'EBUSY', 'ENOTEMPTY'].includes(err.code)) throw err
      await delay(50 * 2 ** attempt)
    }
  }
}

export async function removeManagedDirAsync(dir, options) {
  return retryManagedDirOperation(() => removeManagedDir(dir, options), dir)
}

/** Only for the synchronous registration step. Never hold shared snapshots across awaits. */
export function withFileRollback(files, commit) {
  const read = file => {
    try { return readFileSync(file) }
    catch (error) { if (error.code !== 'ENOENT') throw error }
  }
  const snapshots = files.map(file => [file, read(file)])
  try {
    return commit()
  } catch (error) {
    const failures = []
    for (const [file, original] of snapshots) {
      try {
        const current = read(file)
        if (!original) {
          if (current) rmSync(file)
        } else if (!current?.equals(original)) {
          writeConfigFileAtomic(file, original)
        }
      } catch (failure) { failures.push(failure) }
    }
    if (failures.length) throw new AggregateError([error, ...failures], '更新失败，部分插件配置未能恢复')
    throw error
  }
}

// A repair can have a saved record and native skills but no installed copy
// to restore from. Detach only the mirrors this operation actually replaces.
export function stageOrphanedMirrors(parent) {
  const snapshots = new Map()
  let workspace
  const discard = () => { if (workspace) safeRmDir(workspace) }
  return {
    discard,
    preserve(path) {
      if (snapshots.has(path)) return
      workspace ??= mkdtempSync(join(parent, '.repair-'))
      const copy = join(workspace, basename(path))
      try {
        renameSync(path, copy)
        snapshots.set(path, copy)
      } catch (error) {
        if (error.code !== 'ENOENT') throw error
        snapshots.set(path, null)
      }
    },
    async restore(keep) {
      for (const [path, copy] of snapshots) {
        await retryManagedDirOperation(() => {
          if (keep(path)) return
          removeManagedDir(path, { deferCleanup: true })
          if (copy) renameSync(copy, path)
        }, path)
      }
      discard()
    },
  }
}

// A rename error's path points to the staged directory, not the destination.
// Never clear a destination that appeared while waiting for a Windows handle.
function moveStagedDirectory(from, target) {
  return retryManagedDirOperation(() => {
    if (lstatSync(target, { throwIfNoEntry: false })) throw new Error('安装目录已被重新创建')
    renameSync(from, target)
  }, target, from)
}

function checkDirectoryIdentity(target, expected) {
  const actual = lstatSync(target, { bigint: true, throwIfNoEntry: false })
  if (actual && (actual.dev !== expected.dev || actual.ino !== expected.ino || !actual.isDirectory())) {
    throw new Error('安装目录已被其他目录替换')
  }
}

/** Keep the old installation recoverable until registration and state publication succeed. */
export async function stagePluginUpdate(from, target) {
  const workspace = mkdtempSync(join(dirname(target), '.update-'))
  const next = join(workspace, 'next')
  const previous = join(workspace, 'previous')
  const discard = () => {
    try { removeManagedDir(workspace, { deferCleanup: true }) } catch { safeRmDir(workspace) }
  }
  try {
    await copyDirAsync(from, next, { excludeNames: new Set(['.git']) })
  } catch (error) {
    discard()
    throw error
  }
  let backedUp = false
  let inPlace = false
  let publishedDirectory
  return {
    discard,
    async publish() {
      try {
        renameSync(target, previous)
      } catch (err) {
        // A running Windows connector may hold the installation as its cwd.
        if (!['EPERM', 'EACCES', 'EBUSY', 'ENOTEMPTY'].includes(err.code)) throw err
        publishedDirectory = lstatSync(target, { bigint: true })
        await copyDirAsync(target, previous)
        inPlace = true
      }
      backedUp = true
      if (inPlace) {
        checkDirectoryIdentity(target, publishedDirectory)
        await syncDirInPlaceAsync(next, target)
      } else {
        const staged = lstatSync(next, { bigint: true })
        await moveStagedDirectory(next, target)
        publishedDirectory = staged
      }
    },
    async restore() {
      if (backedUp) {
        try {
          if (inPlace) {
            checkDirectoryIdentity(target, publishedDirectory)
            await syncDirInPlaceAsync(previous, target)
          } else {
            if (publishedDirectory) await retryManagedDirOperation(() => {
              checkDirectoryIdentity(target, publishedDirectory)
              removeManagedDir(target, { deferCleanup: true })
            }, target)
            await moveStagedDirectory(previous, target)
          }
        } catch (cause) {
          throw new Error(`无法恢复旧版。旧版备份保留在 ${previous}（${cause.message}）`, { cause })
        }
      }
      // Never delete the backup if restoration itself failed.
      discard()
    },
  }
}

async function clearDirContentsBestEffort(dir) {
  let entries
  try { entries = await readdir(dir, { withFileTypes: true }) } catch { return }
  for (const entry of entries) {
    const child = join(dir, entry.name)
    try {
      removeManagedDir(child, { allowTrash: true, deferCleanup: true })
    } catch (err) {
      if (entry.isDirectory() && ['EPERM', 'EACCES', 'EBUSY', 'ENOTEMPTY'].includes(err?.code)) {
        await clearDirContentsBestEffort(child)
      }
    }
  }
}

async function copyFileOverwritingLocked(srcPath, dstPath) {
  try {
    await copyFile(srcPath, dstPath)
  } catch (err) {
    if (process.platform === 'win32' && ['EPERM', 'EACCES', 'EBUSY'].includes(err?.code) && quarantineFileToTrash(dstPath)) {
      await copyFile(srcPath, dstPath)
      return
    }
    throw err
  }
}

/**
 * Mirror `from` onto an existing `to` directory without removing `to` itself.
 * Required on Windows when an active child process (e.g. a stdio MCP server)
 * holds `to` as its working directory and blocks directory rename/rmdir.
 */
async function syncDirInPlaceAsync(from, to, { excludeNames = null } = {}) {
  mkdirSync(to, { recursive: true })
  const srcEntries = await readdir(from, { withFileTypes: true })
  const copiedNames = new Set()

  for (const entry of srcEntries) {
    if (excludeNames?.has(entry.name)) continue
    copiedNames.add(entry.name)
    const srcPath = join(from, entry.name)
    const dstPath = join(to, entry.name)

    let existingStat = null
    try { existingStat = await lstat(dstPath) } catch {}

    if (entry.isDirectory()) {
      if (existingStat && !existingStat.isDirectory()) {
        try { await unlink(dstPath) } catch { removeManagedDir(dstPath, { allowTrash: true, deferCleanup: true }) }
      }
      await syncDirInPlaceAsync(srcPath, dstPath, { excludeNames })
    } else if (entry.isSymbolicLink()) {
      if (existingStat) {
        try { removeManagedDir(dstPath, { allowTrash: true, deferCleanup: true }) } catch {}
      }
      try {
        await symlink(await readlink(srcPath), dstPath)
      } catch {
        let targetStat = null
        try { targetStat = await stat(srcPath) } catch {}
        if (targetStat?.isDirectory()) {
          await syncDirInPlaceAsync(srcPath, dstPath, { excludeNames })
        } else if (targetStat) {
          await copyFileOverwritingLocked(srcPath, dstPath)
        }
      }
    } else {
      if (existingStat?.isDirectory()) {
        removeManagedDir(dstPath, { allowTrash: true, deferCleanup: true })
      }
      await copyFileOverwritingLocked(srcPath, dstPath)
    }
  }

  let dstEntries = []
  try { dstEntries = await readdir(to, { withFileTypes: true }) } catch {}
  for (const entry of dstEntries) {
    if (copiedNames.has(entry.name) || excludeNames?.has(entry.name)) continue
    const dstPath = join(to, entry.name)
    try {
      removeManagedDir(dstPath, { allowTrash: true, deferCleanup: true })
    } catch (err) {
      if (process.platform === 'win32' && ['EPERM', 'EACCES', 'EBUSY', 'ENOTEMPTY'].includes(err?.code)) {
        if (entry.isDirectory()) await clearDirContentsBestEffort(dstPath)
        else quarantineFileToTrash(dstPath)
      } else {
        throw err
      }
    }
  }
}

export async function replaceManagedDirAsync(from, to, keepExisting, repairOnly = false, { allowTrash = false, deferCleanup = false, excludeNames = null, inPlaceFallback = false } = {}) {
  return retryManagedDirOperation(async () => {
    if (keepExisting?.(to)) return false
    if (repairOnly) {
      if (await hasMatchingSkillCopy(from, to)) return true
      if (keepExisting?.(to)) return false
    }
    try {
      removeManagedDir(to, { allowTrash, deferCleanup })
    } catch (err) {
      if (inPlaceFallback && ['EPERM', 'EACCES', 'EBUSY', 'ENOTEMPTY'].includes(err?.code) && existsSync(to)) {
        await syncDirInPlaceAsync(from, to, { excludeNames })
        return true
      }
      throw err
    }
    await copyDirAsync(from, to, { excludeNames })
    return true
  }, to)
}
