import { accessSync, constants as fsConstants, statSync } from 'node:fs'
import { delimiter, extname, isAbsolute, resolve } from 'node:path'
import { isDotRelativePath } from '../parser.js'

/**
 * Replicate @deepseek-ai/dsh-subprocess-local's `resolveExecutable` check to
 * test whether a bare command name would be resolvable at DSH load time.
 *
 * Returns the resolved absolute path, or null when no PATH entry satisfies
 * `stat.isFile()` + `X_OK` — the same probe DSH runs when wiring up a
 * stdio LSP provider. Without this pre-flight, registering a server whose
 * binary is missing poisons `cordis.patch.yml`: the loader resolves the
 * package fine, then `lsp-stdio.apply()` rejects the command at load time
 * and the entire DSH plugin tree fails to come up.
 */
function findExecutable(basePath, exts) {
  for (const ext of exts) {
    const candidate = basePath + ext
    try {
      if (!statSync(candidate).isFile()) continue
      accessSync(candidate, fsConstants.X_OK)
      return candidate
    } catch {
      // try next extension candidate
    }
  }
  return null
}

export function resolveCommandPath(command, env = process.env, { cwd } = {}) {
  if (typeof command !== 'string') return null
  const trimmed = command.trim()
  if (!trimmed) return null
  const exts = process.platform === 'win32' && !extname(trimmed)
    ? String(env?.PATHEXT || '.COM;.EXE;.BAT;.CMD').split(';').filter(Boolean)
    : ['']
  if (isAbsolute(trimmed)) return findExecutable(trimmed, exts)
  if (cwd && isDotRelativePath(trimmed)) return findExecutable(resolve(cwd, trimmed), exts)
  if (trimmed.includes('/') || (process.platform === 'win32' && trimmed.includes('\\'))) {
    return null
  }
  const pathEnv = (env && (env.PATH || env.Path)) || ''
  if (!pathEnv) return null
  for (const dir of pathEnv.split(delimiter).filter(Boolean)) {
    const hit = findExecutable(resolve(dir, trimmed), exts)
    if (hit) return hit
  }
  return null
}
