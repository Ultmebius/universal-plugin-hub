/**
 * DSH-native Cordis hook runtime for Claude Code & Codex plugin hooks.
 *
 * Replaces the external `@deepseek-ai/dsh-hooks-claude-code` `cordis.patch.yml` bridge:
 * executes hooks directly inside `universal-plugin-hub` on DSH's canonical Cordis seams
 * with hot-reload cache invalidation, unconfined `ctx.shell` / Git Bash / exec-form `args`,
 * and full Claude Code v2.1+ event/field fidelity.
 */
import { resolveOptionalService } from './host/services.js'
import { spawn as nodeSpawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync, lstatSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { compiledHooksPath, dshHome, installedDir, pluginDataDir, readState, statePath, stateRevision } from './store.js'
import { canonicalizeHookEventName, compileResolvedHooks, readPluginManifest } from './parser.js'
import { findDshMainNodeModules } from './host/lsp.js'

export const DEFAULT_HOOK_TIMEOUT_MS = 600_000
export const USER_PROMPT_SUBMIT_TIMEOUT_MS = 30_000
export const SESSION_END_TIMEOUT_MS = 10_000
export const DEFAULT_STDERR_SUMMARY_MAX_CHARS = 500
export const DEFAULT_MAX_STOP_CONTINUATIONS = 10

const CONTEXT_SOURCE = Object.freeze({ kind: 'hooks-claude-code' })
const CLAUDE_LITERAL_MATCHER_RE = /^[A-Za-z0-9_|]+$/
const SENSITIVE_ENV_KEY_RE = /KEY|PASSWORD|SECRET|TOKEN/i
const ENV_PLACEHOLDER_RE = /\$\{([A-Za-z_][A-Za-z0-9_]*)\}|\$([A-Za-z_][A-Za-z0-9_]*)\b/g
const PROJECT_DIR_TOKEN_RE = /(?<![A-Za-z0-9_.])(?:\$\{CLAUDE_PROJECT_DIR\}|\$CLAUDE_PROJECT_DIR\b)/g
const PLAIN_STDOUT_CONTEXT_EVENTS = new Set(['SessionStart', 'UserPromptSubmit', 'SubagentStart', 'Setup'])
const MISSING_SCRIPT_GUARDED_EVENTS = new Set(['Stop', 'SubagentStop', 'UserPromptSubmit', 'TaskCompleted', 'TeammateIdle'])
const BLOCKED_SESSION_ENV_KEYS = new Set([
  'PATH', 'PATHEXT', 'COMSPEC',
  'NODE_OPTIONS', 'NODE_PATH',
  'LD_PRELOAD', 'LD_LIBRARY_PATH',
  'DYLD_INSERT_LIBRARIES', 'DYLD_LIBRARY_PATH',
  'ELECTRON_RUN_AS_NODE',
  'BASH_ENV', 'ENV', 'PROMPT_COMMAND', 'IFS',
  'CLAUDE_PLUGIN_ROOT', 'CLAUDE_PLUGIN_DATA', 'CLAUDE_PROJECT_DIR', 'CLAUDE_SESSION_ID', 'CLAUDE_ENV_FILE',
  'PLUGIN_ROOT', 'PLUGIN_DATA',
])

const DSH_TO_CLAUDE_TOOL_ALIASES = new Map([
  ['bash', ['bash', 'Bash']],
  ['pwsh', ['pwsh', 'Bash']],
  ['bash_persistent', ['bash_persistent', 'Bash']],
  ['pwsh_persistent', ['pwsh_persistent', 'Bash']],
  ['edit', ['edit', 'Edit']],
  ['apply_patch', ['apply_patch', 'Edit', 'Write']],
  ['read', ['read', 'Read']],
  ['write', ['write', 'Write']],
  ['grep', ['grep', 'Grep']],
  ['glob', ['glob', 'Glob']],
  ['web_fetch', ['web_fetch', 'WebFetch']],
  ['web_search', ['web_search', 'WebSearch']],
  ['skill', ['skill', 'Skill']],
  ['todo_write', ['todo_write', 'TodoWrite']],
  ['ask_user_question', ['ask_user_question', 'AskUserQuestion']],
])

let hooksCacheEpoch = 0
let cachedHooksRegistry = null // { home, stamp, plugins }
let cachedCreateUserMessage = null
let cachedGitBashKey = null
let cachedGitBashPath = null

export function invalidateHooksCache() {
  hooksCacheEpoch += 1
  cachedHooksRegistry = null
}

/** Return canonical DSH + Claude Code tool-name aliases for matcher / `if` checks. */
export function claudeToolAliases(toolName) {
  if (typeof toolName !== 'string' || !toolName) return []
  const mapped = DSH_TO_CLAUDE_TOOL_ALIASES.get(toolName)
  return mapped ? [...mapped] : [toolName]
}

function isMatchAllMatcher(matcher) {
  return matcher === undefined || matcher === '' || matcher === '*'
}

function compileMatcherRegex(pattern) {
  try {
    return new RegExp(pattern)
  } catch {
    return undefined
  }
}

function matcherDiagnostic(matcher, mode = 'claude-code') {
  if (isMatchAllMatcher(matcher)) return undefined
  if (typeof matcher !== 'string') return `invalid matcher ${JSON.stringify(matcher)}`
  if (mode === 'claude-code' && CLAUDE_LITERAL_MATCHER_RE.test(matcher)) return undefined
  return compileMatcherRegex(matcher) ? undefined : `invalid ${mode} regex matcher ${JSON.stringify(matcher)}`
}

/** Test whether `matcher` matches any candidate string in `subjects` under Claude/Codex rules. */
export function matchesHookMatcher(matcher, subjects, mode = 'claude-code') {
  if (isMatchAllMatcher(matcher)) return true
  if (typeof matcher !== 'string') return false
  const list = Array.isArray(subjects)
    ? subjects.filter((s) => s !== undefined && s !== null).map(String)
    : (subjects === undefined || subjects === null ? [] : [String(subjects)])
  if (list.length === 0) return false
  if (mode === 'claude-code' && CLAUDE_LITERAL_MATCHER_RE.test(matcher)) {
    const alts = matcher.split('|')
    return list.some((s) => alts.includes(s))
  }
  const re = compileMatcherRegex(matcher)
  return re ? list.some((s) => re.test(s)) : false
}

function wildcardToRegex(pattern) {
  const escaped = pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.')
  return new RegExp(`^${escaped}$`, 's')
}

function extractToolInputCandidates(toolInput) {
  const out = []
  if (typeof toolInput === 'string') {
    out.push(toolInput, toolInput.replace(/\\/g, '/'))
    return out
  }
  if (!toolInput || typeof toolInput !== 'object') return out
  for (const key of ['command', 'cmd', 'file_path', 'path', 'filePath', 'pattern', 'url', 'query', 'skill']) {
    const val = toolInput[key]
    if (typeof val === 'string' && val.length > 0) {
      out.push(val)
      const norm = val.replace(/\\/g, '/')
      if (norm !== val) out.push(norm)
      if (key === 'file_path' || key === 'path' || key === 'filePath') {
        const base = basename(norm)
        if (base) out.push(base)
      }
    }
  }
  return out
}

/** Evaluate Claude Code hook permission-rule `if` filter (e.g. `Bash(git *)`, `Edit(*.ts)`). */
export function matchesHookIfCondition(condition, toolName, toolInput) {
  if (typeof condition !== 'string' || !condition.trim()) return true
  const trimmed = condition.trim()
  const match = trimmed.match(/^([^(]+?)(?:\(([\s\S]*)\))?$/)
  if (!match) return false
  const toolPat = match[1].trim()
  const argPat = match[2]
  const toolRe = wildcardToRegex(toolPat)
  const aliases = claudeToolAliases(toolName)
  if (!aliases.some((alias) => toolRe.test(alias))) return false
  if (argPat === undefined || argPat.trim() === '' || argPat.trim() === '*') return true

  const normalizedArgPat = argPat.trim().replace(/:\*$/, ' *')
  const argRe = wildcardToRegex(normalizedArgPat)
  const colonPrefix = argPat.trim().endsWith(':*') ? argPat.trim().slice(0, -2) : null
  const candidates = extractToolInputCandidates(toolInput)
  return candidates.some((c) => {
    if (argRe.test(c)) return true
    if (colonPrefix !== null && (c === colonPrefix || c.startsWith(`${colonPrefix} `))) return true
    return false
  })
}

function asPlainObject(value) {
  return value && typeof value === 'object' && !Array.isArray(value) ? value : undefined
}

function topLevelDecisionOf(val) {
  return val === 'approve' || val === 'block' ? val : undefined
}

function permissionDecisionOf(val) {
  return val === 'allow' || val === 'deny' || val === 'ask' ? val : undefined
}

/** Decode hook process/HTTP outcome under Claude Code exit-code + JSON/stdout protocol. */
export function parseHookOutput(exitCode, stdout, stderr, opts = {}) {
  const {
    expectedEventName,
    allowPlainStdout = PLAIN_STDOUT_CONTEXT_EVENTS.has(expectedEventName),
    onFailure,
    isMissingScriptGuarded = MISSING_SCRIPT_GUARDED_EVENTS.has(expectedEventName),
  } = opts

  const trimmedErr = String(stderr ?? '').trim()
  const trimmedOut = String(stdout ?? '').replace(/^\uFEFF/, '').trim()
  const output = { exitCode, stderr: trimmedErr, stdout: trimmedOut }

  if (exitCode === 2 && isMissingScriptGuarded && !trimmedOut && /no such file|can't open/i.test(trimmedErr)) {
    return output
  }

  if (exitCode === 2) {
    output.decision = 'block'
    if (trimmedErr.length > 0) output.reason = trimmedErr
  }

  let parsed
  let jsonMalformed = false
  if (trimmedOut.startsWith('{') && trimmedOut.endsWith('}')) {
    try {
      parsed = asPlainObject(JSON.parse(trimmedOut))
      if (!parsed) jsonMalformed = true
    } catch {
      jsonMalformed = true
    }
  }

  if (parsed && (exitCode === 0 || exitCode === 2 || typeof exitCode === 'number')) {
    if (typeof parsed.continue === 'boolean') output.continue = parsed.continue
    if (typeof parsed.stopReason === 'string') output.stopReason = parsed.stopReason
    if (typeof parsed.systemMessage === 'string') output.systemMessage = parsed.systemMessage
    if (typeof parsed.reason === 'string') output.reason = parsed.reason

    const topDecision = topLevelDecisionOf(typeof parsed.decision === 'string' ? parsed.decision : undefined)
    if (topDecision !== undefined) {
      if (!(exitCode === 2 && topDecision === 'approve')) {
        output.decision = topDecision
      }
    }

    // On Stop/SubagentStop, explicit `continue: false` takes precedence over exit code 2.
    if (output.continue === false && (expectedEventName === 'Stop' || expectedEventName === 'SubagentStop') && exitCode === 2 && !topDecision) {
      delete output.decision
    }

    const hso = asPlainObject(parsed.hookSpecificOutput)
    if (hso) {
      const eventName = typeof hso.hookEventName === 'string' ? hso.hookEventName : undefined
      if (eventName !== undefined) output.hookEventName = eventName
      if (expectedEventName === undefined || eventName === expectedEventName) {
        const permDecision = permissionDecisionOf(typeof hso.permissionDecision === 'string' ? hso.permissionDecision : undefined)
        if (permDecision !== undefined) {
          if (!(exitCode === 2 && permDecision === 'allow')) {
            output.decision = permDecision
          }
        }
        if (typeof hso.permissionDecisionReason === 'string') {
          output.reason = hso.permissionDecisionReason
        }
        const reqDecision = asPlainObject(hso.decision)
        if (reqDecision && (reqDecision.behavior === 'allow' || reqDecision.behavior === 'deny')) {
          output.decision = reqDecision.behavior
          if (typeof reqDecision.message === 'string') output.reason = reqDecision.message
        }
        if (typeof hso.additionalContext === 'string' && hso.additionalContext.length > 0) {
          output.additionalContext = hso.additionalContext
        }
        const updatedInput = asPlainObject(hso.updatedInput)
        if (updatedInput !== undefined) output.updatedInput = updatedInput
        if (hso.updatedMCPToolOutput !== undefined) {
          output.updatedToolOutput = hso.updatedMCPToolOutput
        } else if (hso.updatedToolOutput !== undefined) {
          output.updatedToolOutput = hso.updatedToolOutput
        }
      }
    }
  } else if (exitCode === 0 && allowPlainStdout && trimmedOut.length > 0 && !jsonMalformed && !(trimmedOut.startsWith('{') && trimmedOut.endsWith('}'))) {
    output.additionalContext = trimmedOut
  }

  if (onFailure === 'block' && exitCode !== 0 && exitCode !== 2) {
    output.decision = 'deny'
    output.reason = output.reason || trimmedErr || `hook execution failed (${exitCode ?? 'error'})`
  }

  return output
}

function decisionRank(decision) {
  switch (decision) {
    case 'deny':
    case 'block':
      return 3
    case 'ask':
      return 2
    case 'approve':
    case 'allow':
      return 1
    default:
      return 0
  }
}

function decisionForRank(rank) {
  switch (rank) {
    case 3: return 'deny'
    case 2: return 'ask'
    case 1: return 'allow'
    default: return 'none'
  }
}

/** Merge multiple matched hook outputs using most-restrictive precedence (`deny > ask > allow`). */
export function mergeHookOutputs(outputs) {
  let maxRank = 0
  const reasonsByRank = new Map()
  let stop = false
  let stopReason
  const additionalContext = []
  const systemMessages = []
  let updatedToolOutput
  let updatedInput

  for (const out of outputs || []) {
    if (!out) continue
    const rank = decisionRank(out.decision)
    if (rank > maxRank) maxRank = rank
    if ((rank === 3 || rank === 2) && typeof out.reason === 'string' && out.reason.length > 0) {
      const list = reasonsByRank.get(rank) || []
      list.push(out.reason)
      reasonsByRank.set(rank, list)
    }
    if (out.continue === false && !stop) {
      stop = true
      if (out.stopReason !== undefined) stopReason = out.stopReason
    }
    if (typeof out.additionalContext === 'string' && out.additionalContext.length > 0) {
      additionalContext.push(out.additionalContext)
    }
    if (typeof out.systemMessage === 'string' && out.systemMessage.length > 0) {
      systemMessages.push(out.systemMessage)
    }
    if (out.updatedToolOutput !== undefined) updatedToolOutput = out.updatedToolOutput
    if (out.updatedInput !== undefined) updatedInput = out.updatedInput
  }

  const winningReasons = reasonsByRank.get(maxRank) || []
  return {
    decision: decisionForRank(maxRank),
    ...(winningReasons.length > 0 ? { reason: winningReasons.join('\n\n') } : {}),
    stop,
    ...(stopReason !== undefined ? { stopReason } : {}),
    additionalContext,
    systemMessages,
    ...(updatedToolOutput !== undefined ? { updatedToolOutput } : {}),
    ...(updatedInput !== undefined ? { updatedInput } : {}),
  }
}

/** Map DSH/LLM error object or message to Claude Code `StopFailure.error_type`. */
export function mapStopFailureErrorType(error) {
  const code = String(error?.code || '').toLowerCase()
  const status = Number(error?.status ?? error?.statusCode)
  const msg = String(error?.message || error || '').toLowerCase()
  const combined = `${code} ${msg}`

  if (status === 429 || /\brate_limit\b|rate[- ]limit|too many requests|throttle/.test(combined)) return 'rate_limit'
  if (status === 401 || /authentication_failed|unauthorized|invalid[_ ]api[_ ]key|\bauth(?:entication)?\b/.test(combined)) return 'authentication_failed'
  if (/oauth_org_not_allowed|org_not_allowed/.test(combined)) return 'oauth_org_not_allowed'
  if (/account_on_hold|account[_ ]suspended/.test(combined)) return 'account_on_hold'
  if (status === 402 || /billing_error|billing|insufficient|credit|quota|balance/.test(combined)) return 'billing_error'
  if (status === 404 || /model_not_found|model not found/.test(combined)) return 'model_not_found'
  if (/max_output_tokens|max_tokens/.test(combined)) return 'max_output_tokens'
  if (/cloud_credential/.test(combined)) return 'cloud_credential_error'
  if (status === 400 || status === 422 || /invalid_request|bad request/.test(combined)) return 'invalid_request'
  if (status >= 500 && status <= 599 || /server_error|internal server error|overloaded/.test(combined)) return 'server_error'
  return 'unknown'
}

/** Parse shell-style `export KEY=VALUE` / `KEY="VALUE"` assignments written to `$CLAUDE_ENV_FILE`. */
export function parseEnvFileUpdates(text) {
  const updates = {}
  if (typeof text !== 'string' || !text) return updates
  for (const rawLine of text.split(/\r?\n/)) {
    const trimmed = rawLine.trim()
    if (!trimmed || trimmed.startsWith('#')) continue
    const line = trimmed.startsWith('export ') ? trimmed.slice(7).trim() : trimmed
    const match = line.match(/^([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/)
    if (!match) continue
    const key = match[1]
    let val = match[2].trim()
    if ((val.startsWith('"') && val.endsWith('"') && val.length >= 2) || (val.startsWith("'") && val.endsWith("'") && val.length >= 2)) {
      val = val.slice(1, -1)
    }
    updates[key] = val
  }
  return updates
}

function isExecutableCandidate(filePath) {
  try {
    const st = lstatSync(filePath)
    return st.isFile() || st.isSymbolicLink()
  } catch {
    return false
  }
}

/** Locate Git Bash (`bash.exe`) on Windows, skipping WSL shims (`System32\bash.exe`, `WindowsApps`). */
export function resolveWindowsGitBash(env = process.env, platform = process.platform) {
  if (platform !== 'win32') return null
  const explicit = env.CLAUDE_CODE_GIT_BASH_PATH || ''
  const pathVal = env.PATH || env.Path || ''
  const cacheKey = `${platform}\0${explicit}\0${pathVal}`
  if (cachedGitBashKey === cacheKey) return cachedGitBashPath

  const candidates = []
  if (explicit.trim()) candidates.push(explicit.trim())
  const pf = env.ProgramFiles || 'C:\\Program Files'
  const pf86 = env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)'
  const localAppData = env.LocalAppData || env.LOCALAPPDATA
  candidates.push(
    join(pf, 'Git', 'bin', 'bash.exe'),
    join(pf, 'Git', 'usr', 'bin', 'bash.exe'),
    join(pf86, 'Git', 'bin', 'bash.exe'),
  )
  if (localAppData) {
    candidates.push(
      join(localAppData, 'Programs', 'Git', 'bin', 'bash.exe'),
      join(localAppData, 'Programs', 'Git', 'usr', 'bin', 'bash.exe'),
    )
  }
  const sysRoot = (env.SystemRoot || 'C:\\Windows').toLowerCase()
  for (const dirEntry of pathVal.split(';')) {
    const cleanDir = dirEntry.trim().replace(/^"|"$/g, '')
    if (!cleanDir) continue
    const lowerDir = cleanDir.toLowerCase().replace(/[\\/]+$/, '')
    if (lowerDir === `${sysRoot}\\system32` || lowerDir.endsWith('\\microsoft\\windowsapps')) continue
    candidates.push(join(cleanDir, 'bash.exe'))
  }

  let found = null
  for (const cand of candidates) {
    if (isExecutableCandidate(cand)) {
      found = cand
      break
    }
  }
  cachedGitBashKey = cacheKey
  cachedGitBashPath = found
  return found
}

function isBlockedSessionEnvKey(key) {
  const upper = String(key || '').toUpperCase()
  return BLOCKED_SESSION_ENV_KEYS.has(upper) || upper.startsWith('DSH_')
}

/** Construct hook child environment preserving Claude/Codex host parity. */
export function buildHookEnv(plugin, context = {}) {
  const env = {}
  const pluginRoot = plugin?.pluginRoot ? resolve(plugin.pluginRoot) : ''
  const pluginData = plugin?.pluginData ? resolve(plugin.pluginData) : ''
  const projectDir = context.projectDir ? resolve(context.projectDir) : ''

  if (context.sessionEnv && typeof context.sessionEnv === 'object') {
    for (const [k, v] of Object.entries(context.sessionEnv)) {
      if (typeof v === 'string' && !isBlockedSessionEnvKey(k)) env[k] = v
    }
  }

  if (pluginRoot) env.CLAUDE_PLUGIN_ROOT = pluginRoot
  if (pluginData) env.CLAUDE_PLUGIN_DATA = pluginData
  if (projectDir) env.CLAUDE_PROJECT_DIR = projectDir
  if (context.sessionId) env.CLAUDE_SESSION_ID = String(context.sessionId)
  if (context.envFile) env.CLAUDE_ENV_FILE = String(context.envFile)

  if (plugin?.dialect === 'codex' || plugin?.usesCodexEnvVars === true) {
    if (pluginRoot) env.PLUGIN_ROOT = pluginRoot
    if (pluginData) env.PLUGIN_DATA = pluginData
  }

  if (context.hookEnv && typeof context.hookEnv === 'object') {
    for (const [k, v] of Object.entries(context.hookEnv)) {
      if (v !== undefined) env[k] = substituteRuntimeProjectDir(String(v), projectDir, false)
    }
  }
  return env
}

function substituteRuntimeProjectDir(str, projectDir, forwardSlashes = false) {
  if (typeof str !== 'string' || !projectDir) return str
  const replacement = forwardSlashes ? projectDir.replace(/\\/g, '/') : projectDir
  return str.replace(PROJECT_DIR_TOKEN_RE, () => replacement)
}

function statSignature(filePath) {
  try {
    const st = statSync(filePath)
    return `${st.mtimeMs}:${st.size}`
  } catch {
    return 'missing'
  }
}

function computeHooksStamp(state) {
  const plugins = Array.isArray(state?.plugins) ? state.plugins : []
  const parts = [String(hooksCacheEpoch), String(stateRevision()), statSignature(statePath())]
  for (const rec of plugins) {
    if (!rec?.name || rec.name === 'user-mcp' || rec.enabled === false) continue
    const compiledFile = compiledHooksPath(rec.name)
    const compiledSignature = statSignature(compiledFile)
    parts.push(`${rec.name}=${compiledSignature}`)
    if (compiledSignature === 'missing') {
      const target = installedDir(rec.name)
      parts.push(statSignature(join(target, 'hooks', 'hooks.json')))
      parts.push(statSignature(join(target, '.claude-plugin', 'plugin.json')))
      parts.push(statSignature(join(target, '.codex-plugin', 'plugin.json')))
    }
  }
  return parts.join('|')
}

function compileAndCachePluginHooks(pluginName, logger) {
  const target = installedDir(pluginName)
  if (!existsSync(target)) return null
  const dataDir = pluginDataDir(pluginName)
  const compiled = compileResolvedHooks(target, readPluginManifest(target), dataDir)
  if (!compiled) return null
  try {
    const outFile = compiledHooksPath(pluginName)
    mkdirSync(dirname(outFile), { recursive: true })
    mkdirSync(dataDir, { recursive: true })
    writeFileSync(outFile, JSON.stringify(compiled, null, 2), 'utf8')
  } catch (err) {
    logger?.warn?.(`[universal-plugin-hub] hook "${pluginName}" failed to cache compiled hooks: ${err?.message || err}`)
  }
  return compiled
}

function validateCompiledPlugin(pluginName, raw, logger) {
  const events = {}
  const mode = raw.dialect === 'codex' ? 'codex' : 'claude-code'
  const rawHooks = asPlainObject(raw.hooks) || {}
  for (const [rawEvent, rawGroups] of Object.entries(rawHooks)) {
    const event = canonicalizeHookEventName(rawEvent)
    if (!event || !Array.isArray(rawGroups)) continue
    const validGroups = []
    for (const group of rawGroups) {
      if (!group || typeof group !== 'object' || !Array.isArray(group.hooks) || group.hooks.length === 0) continue
      const diag = (event === 'UserPromptSubmit' || event === 'Stop')
        ? undefined
        : matcherDiagnostic(group.matcher, mode)
      if (diag) {
        logger?.warn?.(`[universal-plugin-hub] hook "${pluginName}" skipping group: ${diag}`)
        continue
      }
      validGroups.push({
        ...(group.matcher !== undefined && event !== 'UserPromptSubmit' && event !== 'Stop' ? { matcher: group.matcher } : {}),
        ...(typeof group.if === 'string' ? { if: group.if } : {}),
        hooks: group.hooks,
      })
    }
    if (validGroups.length > 0) events[event] = validGroups
  }
  return {
    name: pluginName,
    pluginRoot: raw.pluginRoot || installedDir(pluginName),
    pluginData: raw.pluginData || pluginDataDir(pluginName),
    dialect: mode,
    usesCodexEnvVars: raw.usesCodexEnvVars === true || mode === 'codex',
    events,
  }
}

/** Load active enabled plugin hook definitions from `compiled-hooks/` (lazy-compiling if needed). */
export function loadActivePluginHooks(logger) {
  const home = dshHome()
  const state = readState()
  const stamp = computeHooksStamp(state)
  if (cachedHooksRegistry && cachedHooksRegistry.home === home && cachedHooksRegistry.stamp === stamp) {
    return cachedHooksRegistry.plugins
  }

  const plugins = []
  const rows = Array.isArray(state?.plugins) ? state.plugins : []
  for (const rec of rows) {
    if (!rec?.name || rec.name === 'user-mcp' || rec.enabled === false) continue
    const compiledFile = compiledHooksPath(rec.name)
    let raw = null
    if (existsSync(compiledFile)) {
      try {
        const parsed = JSON.parse(readFileSync(compiledFile, 'utf8'))
        if (parsed && typeof parsed === 'object' && parsed.pluginRoot && parsed.dialect) {
          raw = parsed
        }
      } catch {}
    }
    if (!raw) {
      raw = compileAndCachePluginHooks(rec.name, logger)
    }
    if (!raw || !raw.hooks || Object.keys(raw.hooks).length === 0) continue
    plugins.push(validateCompiledPlugin(rec.name, raw, logger))
  }

  cachedHooksRegistry = { home, stamp, plugins }
  return plugins
}

function getUserMessageCreator(resolveDshModules = findDshMainNodeModules) {
  if (cachedCreateUserMessage) return cachedCreateUserMessage
  try {
    const main = resolveDshModules?.()
    if (main) {
      const req = createRequire(join(main, '.universal-plugin-hub-resolve.cjs'))
      const llm = req('@deepseek-ai/dsh-llm')
      if (typeof llm?.createUserMessage === 'function') {
        cachedCreateUserMessage = llm.createUserMessage
        return cachedCreateUserMessage
      }
    }
  } catch {}
  const deepFreeze = (value) => {
    if (!value || typeof value !== 'object' || Object.isFrozen(value)) return value
    Object.freeze(value)
    for (const v of Object.values(value)) deepFreeze(v)
    return value
  }
  return (input) => {
    const payload = { role: 'user', ...input, id: randomUUID() }
    const cloned = typeof structuredClone === 'function'
      ? structuredClone(payload)
      : JSON.parse(JSON.stringify(payload))
    return deepFreeze(cloned)
  }
}

function extractTextContent(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .filter((b) => b && b.type === 'text' && typeof b.text === 'string')
    .map((b) => b.text)
    .join('')
}

function readLastAssistantText(session) {
  if (typeof session?.snapshotEvents !== 'function') return undefined
  const events = session.snapshotEvents()
  for (let i = events.length - 1; i >= 0; i--) {
    const ev = events[i]
    if (ev?.type === 'assistant/message') {
      const text = extractTextContent(ev.data?.message?.content)
      if (text) return text
    }
  }
  return undefined
}

function summarizeStderr(stderr, maxChars = DEFAULT_STDERR_SUMMARY_MAX_CHARS) {
  const t = String(stderr || '').trim()
  if (!t) return undefined
  return t.length > maxChars ? `${t.slice(0, maxChars)}…` : t
}

function createDetachedRuns() {
  const active = new Set()
  const controller = new AbortController()
  return {
    get signal() { return controller.signal },
    track(promise) {
      const p = Promise.resolve(promise).catch(() => {})
      active.add(p)
      p.finally(() => active.delete(p))
      return p
    },
    async drain() {
      controller.abort()
      await Promise.allSettled([...active])
    },
  }
}

function defaultTimeoutForPoint(point, override) {
  if (typeof override === 'number' && Number.isFinite(override) && override > 0) return override
  if (point === 'UserPromptSubmit') return USER_PROMPT_SUBMIT_TIMEOUT_MS
  if (point === 'SessionEnd') return SESSION_END_TIMEOUT_MS
  return DEFAULT_HOOK_TIMEOUT_MS
}

function interpolateAllowedEnvVars(template, allowedEnvVars) {
  if (typeof template !== 'string') return ''
  const allowSet = new Set(Array.isArray(allowedEnvVars) ? allowedEnvVars : [])
  return template.replace(ENV_PLACEHOLDER_RE, (_, v1, v2) => {
    const varName = v1 || v2
    if (!allowSet.has(varName)) return ''
    return process.env[varName] ?? ''
  })
}

function scrubbedFallbackEnv(extra) {
  const out = {}
  for (const [k, v] of Object.entries(process.env)) {
    if (v !== undefined && !SENSITIVE_ENV_KEY_RE.test(k) && !k.toUpperCase().startsWith('DSH_')) {
      out[k] = v
    }
  }
  if (process.platform === 'win32' && extra) {
    let entries = Object.entries(out)
    for (const [k, v] of Object.entries(extra)) {
      const upper = k.toUpperCase()
      entries = entries.filter(([ek]) => ek.toUpperCase() !== upper)
      if (v !== undefined) entries.push([k, v])
    }
    return Object.fromEntries(entries)
  }
  return { ...out, ...extra }
}

async function runSubprocessCommand(subprocess, argv, { cwd, stdin, env, timeoutMs, signal }) {
  let resolvedExe = argv[0]
  if (typeof subprocess?.resolveExecutable === 'function') {
    try {
      resolvedExe = await subprocess.resolveExecutable(argv[0], env, signal)
    } catch {
      resolvedExe = argv[0]
    }
  }
  const finalArgv = [resolvedExe, ...argv.slice(1)]
  const deadlineAc = new AbortController()
  let timedOut = false
  let timer
  const forwardAbort = () => deadlineAc.abort(signal?.reason)
  if (signal) {
    if (signal.aborted) deadlineAc.abort(signal.reason)
    else signal.addEventListener('abort', forwardAbort, { once: true })
  }
  if (typeof timeoutMs === 'number' && timeoutMs > 0 && Number.isFinite(timeoutMs)) {
    timer = setTimeout(() => {
      timedOut = true
      deadlineAc.abort(new Error('hook timed out'))
    }, timeoutMs)
    timer.unref?.()
  }

  try {
    if (typeof subprocess?.spawn === 'function') {
      const handle = subprocess.spawn({
        argv: finalArgv,
        cwd,
        stdio: {
          stdin: { data: stdin },
          stdout: { maxBytes: 1024 * 1024 },
          stderr: { maxBytes: 256 * 1024 },
        },
        graceMs: 3_000,
        signal: deadlineAc.signal,
        env,
      })
      const outcome = await handle.done
      const outText = handle.collected?.stdout?.readFrom?.(0)?.text ?? ''
      const errText = handle.collected?.stderr?.readFrom?.(0)?.text ?? ''
      return {
        exitCode: outcome?.exitCode ?? handle.exitCode ?? undefined,
        stdout: outText,
        stderr: timedOut && !errText ? 'hook timed out' : errText,
      }
    }

    // Fallback when mock/test context omits ctx.subprocess
    return await new Promise((resolveRun) => {
      let stdout = ''
      let stderr = ''
      const child = nodeSpawn(finalArgv[0], finalArgv.slice(1), {
        cwd,
        env: scrubbedFallbackEnv(env),
        shell: false,
        windowsHide: true,
        stdio: ['pipe', 'pipe', 'pipe'],
      })
      const onDeadline = () => { try { child.kill() } catch {} }
      deadlineAc.signal.addEventListener('abort', onDeadline, { once: true })
      child.stdout.setEncoding('utf8')
      child.stderr.setEncoding('utf8')
      child.stdout.on('data', (c) => { stdout += c })
      child.stderr.on('data', (c) => { stderr += c })
      child.stdin.end(stdin)
      child.once('error', (err) => {
        deadlineAc.signal.removeEventListener('abort', onDeadline)
        resolveRun({ exitCode: undefined, stdout, stderr: err.message })
      })
      child.once('close', (code) => {
        deadlineAc.signal.removeEventListener('abort', onDeadline)
        resolveRun({ exitCode: code ?? undefined, stdout, stderr: timedOut && !stderr ? 'hook timed out' : stderr })
      })
    })
  } catch (err) {
    return {
      exitCode: undefined,
      stdout: '',
      stderr: timedOut ? 'hook timed out' : (err instanceof Error ? err.message : String(err)),
    }
  } finally {
    clearTimeout(timer)
    signal?.removeEventListener('abort', forwardAbort)
  }
}

async function runHttpHook(hook, payload, timeoutMs, signal, expectedEventName) {
  const ac = new AbortController()
  let timedOut = false
  let timer
  const onAbort = () => ac.abort(signal?.reason)
  if (signal) {
    if (signal.aborted) ac.abort(signal.reason)
    else signal.addEventListener('abort', onAbort, { once: true })
  }
  if (typeof timeoutMs === 'number' && timeoutMs > 0 && Number.isFinite(timeoutMs)) {
    timer = setTimeout(() => {
      timedOut = true
      ac.abort(new Error('HTTP hook timed out'))
    }, timeoutMs)
    timer.unref?.()
  }

  try {
    const headers = { 'Content-Type': 'application/json' }
    if (hook.headers && typeof hook.headers === 'object') {
      for (const [k, v] of Object.entries(hook.headers)) {
        headers[k] = interpolateAllowedEnvVars(String(v), hook.allowedEnvVars)
      }
    }
    const resp = await fetch(hook.url, {
      method: 'POST',
      headers,
      body: JSON.stringify(payload),
      signal: ac.signal,
    })
    const bodyText = await resp.text()
    if (!resp.ok) {
      return parseHookOutput(1, '', bodyText || `HTTP ${resp.status}`, {
        expectedEventName,
        allowPlainStdout: false,
        onFailure: hook.onFailure,
      })
    }
    if (!bodyText.trim()) {
      return parseHookOutput(0, '', '', { expectedEventName, allowPlainStdout: false, onFailure: hook.onFailure })
    }
    try {
      const parsed = asPlainObject(JSON.parse(bodyText))
      if (!parsed) {
        return parseHookOutput(1, '', 'HTTP hook returned non-object JSON', {
          expectedEventName,
          allowPlainStdout: false,
          onFailure: hook.onFailure,
        })
      }
      return parseHookOutput(0, bodyText, '', { expectedEventName, allowPlainStdout: false, onFailure: hook.onFailure })
    } catch (err) {
      return parseHookOutput(1, '', err instanceof Error ? err.message : String(err), {
        expectedEventName,
        allowPlainStdout: false,
        onFailure: hook.onFailure,
      })
    }
  } catch (err) {
    const message = timedOut ? 'HTTP hook timed out' : (err instanceof Error ? err.message : String(err))
    return parseHookOutput(undefined, '', message, {
      expectedEventName,
      allowPlainStdout: false,
      onFailure: hook.onFailure,
    })
  } finally {
    clearTimeout(timer)
    signal?.removeEventListener('abort', onAbort)
  }
}

/**
 * Attach DSH-native plugin hook listeners to `hostCtx`.
 * Returns an async disposer that unhooks every listener, aborts & drains detached runs,
 * and deletes per-session temporary `CLAUDE_ENV_FILE` files.
 */
export function attachPluginHooksRuntime(hostCtx, options = {}) {
  if (!hostCtx || typeof hostCtx.on !== 'function') return async () => {}

  const createUserMessageFn = options.createUserMessage || getUserMessageCreator(options.findDshMainNodeModules)
  const maxStopContinuations = Number.isInteger(options.maxStopContinuations) && options.maxStopContinuations >= 0
    ? options.maxStopContinuations
    : DEFAULT_MAX_STOP_CONTINUATIONS
  const stderrSummaryMaxChars = Number.isInteger(options.stderrSummaryMaxChars) && options.stderrSummaryMaxChars > 0
    ? options.stderrSummaryMaxChars
    : DEFAULT_STDERR_SUMMARY_MAX_CHARS

  const MAX_PENDING_SESSIONS = 256
  const MAX_PENDING_SESSION_CONTEXTS = 64
  const detached = createDetachedRuns()
  const agentsBySessionId = new Map()
  const subagentChildren = new Map()
  const sessionEnvFiles = new Map()
  const sessionEnvVars = new Map()
  const onceExecuted = new Map()
  const stopContinuations = new Map()
  const stopFailureNotified = new Set()
  const lastWorkdirBySession = new Map()
  const compactionState = new Map()
  const pendingPreToolContexts = new Map()
  const pendingSessionContexts = new Map()
  const pendingStartHooks = new Map()
  const disposedAgents = new WeakSet()
  const unsupportedWarnings = new Set()
  let handlerSeq = 0

  function nextHandlerId(dialect, pluginName, point) {
    const d = dialect === 'codex' ? 'codex' : 'claude-code'
    return `${d}:${pluginName}:${point}:${++handlerSeq}`
  }

  function contextMessageFrom(texts) {
    if (!Array.isArray(texts) || texts.length === 0) return undefined
    const content = texts.map((text) => ({ type: 'text', text }))
    return createUserMessageFn({ content, source: CONTEXT_SOURCE })
  }

  function sessionKeyFor(agent, session = agent?.session) {
    return session?.header?.id || session?.id || agent?.id || ''
  }

  function queueSessionContext(sessionKey, msg, agent) {
    if (!sessionKey || !msg || !agent || disposedAgents.has(agent)) return
    let queue = pendingSessionContexts.get(sessionKey)
    if (!queue) {
      while (pendingSessionContexts.size >= MAX_PENDING_SESSIONS) {
        const oldestKey = pendingSessionContexts.keys().next().value
        if (oldestKey === undefined) break
        pendingSessionContexts.delete(oldestKey)
      }
      queue = []
      pendingSessionContexts.set(sessionKey, queue)
    }
    while (queue.length >= MAX_PENDING_SESSION_CONTEXTS) queue.shift()
    queue.push(msg)
  }

  function takePendingSessionContexts(sessionKey) {
    if (!sessionKey) return []
    const queue = pendingSessionContexts.get(sessionKey)
    if (!queue || queue.length === 0) return []
    pendingSessionContexts.delete(sessionKey)
    return queue
  }

  function trackStartHook(sessionKey, promise) {
    if (!sessionKey || !promise) return
    let set = pendingStartHooks.get(sessionKey)
    if (!set) {
      set = new Set()
      pendingStartHooks.set(sessionKey, set)
    }
    let settled = false
    let tracked
    const cleanup = () => {
      settled = true
      const current = pendingStartHooks.get(sessionKey)
      if (!current) return
      current.delete(tracked)
      if (current.size === 0) pendingStartHooks.delete(sessionKey)
    }
    tracked = Promise.resolve(promise).then(cleanup, cleanup)
    if (!settled) set.add(tracked)
  }

  async function waitForPendingStartHooks(sessionKey, signal) {
    if (!sessionKey || signal?.aborted) return
    while (!signal?.aborted) {
      const set = pendingStartHooks.get(sessionKey)
      if (!set || set.size === 0) return
      const snapshot = [...set]
      let onAbort
      let abortPromise
      if (signal) {
        abortPromise = new Promise((resolve) => {
          onAbort = () => resolve()
          signal.addEventListener('abort', onAbort, { once: true })
        })
      }
      try {
        await (abortPromise
          ? Promise.race([Promise.all(snapshot), abortPromise])
          : Promise.all(snapshot))
      } finally {
        if (signal && onAbort) {
          signal.removeEventListener('abort', onAbort)
        }
      }
    }
  }

  function ensureEnvFile(sessionId) {
    if (!sessionId) return undefined
    let file = sessionEnvFiles.get(sessionId)
    if (!file) {
      const safeId = String(sessionId).replace(/[^A-Za-z0-9._-]/g, '_')
      file = join(tmpdir(), `uph-claude-env-${safeId}-${randomUUID().slice(0, 8)}.env`)
      sessionEnvFiles.set(sessionId, file)
      try { writeFileSync(file, '', 'utf8') } catch {}
    }
    return file
  }

  function syncEnvFileUpdates(sessionId, envFile) {
    if (!sessionId || !envFile || !existsSync(envFile)) return
    try {
      const parsed = parseEnvFileUpdates(readFileSync(envFile, 'utf8'))
      if (Object.keys(parsed).length > 0) {
        const current = sessionEnvVars.get(sessionId) || {}
        sessionEnvVars.set(sessionId, { ...current, ...parsed })
      }
    } catch {}
  }

  async function resolveWorkdir(agent, session, directoryMode, signal) {
    const wdService = resolveOptionalService(hostCtx, 'workingDirectory')
    let candidate
    try {
      if (directoryMode !== 'committed' && agent && typeof wdService?.ensure === 'function') {
        candidate = await wdService.ensure(agent, signal)
      } else if (session && typeof wdService?.get === 'function') {
        candidate = wdService.get(session)
      }
    } catch {}
    if (typeof candidate === 'string' && candidate && existsSync(candidate)) return candidate
    const headerCwd = session?.header?.cwd
    if (typeof headerCwd === 'string' && headerCwd && existsSync(headerCwd)) return headerCwd
    return process.cwd()
  }

  function collectMatchingHandlers(point, subjects, { toolName, toolInput, sessionId } = {}) {
    const activePlugins = loadActivePluginHooks(hostCtx.logger)
    const matched = []
    for (const plugin of activePlugins) {
      const groups = plugin.events[point]
      if (!Array.isArray(groups) || groups.length === 0) continue
      for (const group of groups) {
        if (point !== 'UserPromptSubmit' && point !== 'Stop' && !matchesHookMatcher(group.matcher, subjects, plugin.dialect)) {
          continue
        }
        if (group.if && !matchesHookIfCondition(group.if, toolName, toolInput)) continue
        for (let hi = 0; hi < group.hooks.length; hi++) {
          const hook = group.hooks[hi]
          if (hook.if && !matchesHookIfCondition(hook.if, toolName, toolInput)) continue
          if (hook.once && sessionId) {
            const seen = onceExecuted.get(sessionId) || new Set()
            const onceKey = `${plugin.name}:${point}:${group.matcher || '*'}:${hi}:${hook.command || hook.url || ''}`
            if (seen.has(onceKey)) continue
            matched.push({ plugin, group, hook, onceKey })
          } else {
            matched.push({ plugin, group, hook, onceKey: null })
          }
        }
      }
    }
    return matched
  }

  async function executeSingleHandler(entry, point, payload, { workdir, sessionId, signal, envFile }) {
    const { plugin, hook, onceKey } = entry
    if (onceKey && sessionId) {
      let seen = onceExecuted.get(sessionId)
      if (!seen) {
        seen = new Set()
        onceExecuted.set(sessionId, seen)
      }
      seen.add(onceKey)
    }

    const hookType = hook.type || 'command'
    const timeoutMs = defaultTimeoutForPoint(
      point,
      typeof hook.timeout === 'number' && Number.isFinite(hook.timeout) && hook.timeout > 0 ? hook.timeout * 1000 : undefined,
    )
    const fullPayload = { ...payload, cwd: workdir }

    if (hookType === 'http') {
      const output = await runHttpHook(hook, fullPayload, timeoutMs, signal, point)
      return output
    }
    if (hookType !== 'command') {
      const warnKey = `${plugin.name}:${point}:${hookType}`
      if (!unsupportedWarnings.has(warnKey)) {
        unsupportedWarnings.add(warnKey)
        hostCtx.logger?.warn?.(`[universal-plugin-hub] hook "${plugin.name}" skipping unsupported "${hookType}" hook on ${point}`)
      }
      return parseHookOutput(0, '', '', { expectedEventName: point })
    }

    const env = buildHookEnv(plugin, {
      projectDir: workdir,
      sessionId,
      envFile,
      sessionEnv: sessionId ? sessionEnvVars.get(sessionId) : undefined,
      hookEnv: hook.env,
    })
    const stdin = `${JSON.stringify(fullPayload)}\n`

    if (Array.isArray(hook.args)) {
      const exe = substituteRuntimeProjectDir(hook.command, workdir, false)
      const args = hook.args.map((a) => substituteRuntimeProjectDir(String(a), workdir, false))
      const raw = await runSubprocessCommand(resolveOptionalService(hostCtx, 'subprocess'), [exe, ...args], {
        cwd: workdir, stdin, env, timeoutMs, signal,
      })
      return parseHookOutput(raw.exitCode, raw.stdout, raw.stderr, {
        expectedEventName: point,
        onFailure: hook.onFailure,
      })
    }

    const shellExecutor = resolveOptionalService(hostCtx, 'shell')
    const subprocess = resolveOptionalService(hostCtx, 'subprocess')
    const isWin = process.platform === 'win32'
    const explicitPwsh = hook.shell === 'powershell'
    const gitBash = isWin && !explicitPwsh ? resolveWindowsGitBash() : null

    let raw
    if (isWin && !explicitPwsh && gitBash && subprocess && typeof subprocess.spawn === 'function') {
      const bashCmd = substituteRuntimeProjectDir(hook.command, workdir, true)
      raw = await runSubprocessCommand(subprocess, [gitBash, '-c', bashCmd], {
        cwd: workdir, stdin, env, timeoutMs, signal,
      })
    } else if (shellExecutor && typeof shellExecutor.execute === 'function' && typeof shellExecutor.resolve === 'function') {
      const cmdStr = substituteRuntimeProjectDir(hook.command, workdir, !isWin || !explicitPwsh)
      const clampedTimeout = Math.min(timeoutMs, DEFAULT_HOOK_TIMEOUT_MS)
      try {
        const spec = shellExecutor.resolve({
          command: cmdStr,
          workdir,
          timeoutMs: clampedTimeout,
          stdin,
          env,
          signal,
          sandboxPolicy: { mode: 'danger-full-access', workspaceRoot: workdir },
        })
        const res = await (await shellExecutor.execute(spec)).result()
        raw = {
          exitCode: res?.exitCode ?? undefined,
          stdout: res?.stdout?.text ?? '',
          stderr: res?.stderr?.text ?? '',
        }
      } catch (err) {
        raw = { exitCode: undefined, stdout: '', stderr: err instanceof Error ? err.message : String(err) }
      }
    } else if (gitBash) {
      const bashCmd = substituteRuntimeProjectDir(hook.command, workdir, true)
      raw = await runSubprocessCommand(null, [gitBash, '-c', bashCmd], {
        cwd: workdir, stdin, env, timeoutMs, signal,
      })
    } else {
      const cmdStr = substituteRuntimeProjectDir(hook.command, workdir, true)
      const fallbackShell = isWin ? ['cmd.exe', '/d', '/s', '/c', cmdStr] : ['sh', '-c', cmdStr]
      raw = await runSubprocessCommand(subprocess, fallbackShell, {
        cwd: workdir, stdin, env, timeoutMs, signal,
      })
    }

    return parseHookOutput(raw.exitCode, raw.stdout, raw.stderr, {
      expectedEventName: point,
      onFailure: hook.onFailure,
    })
  }

  async function runPoint(point, matchSubjects, payload, opts = {}) {
    const agent = opts.agent
    const session = opts.session || agent?.session
    const sessionId = session?.header?.id || session?.id || ''
    const matched = collectMatchingHandlers(point, matchSubjects, {
      toolName: opts.toolName,
      toolInput: opts.toolInput,
      sessionId,
    })
    if (matched.length === 0) return mergeHookOutputs([])

    const workdir = await resolveWorkdir(agent, session, opts.directory, opts.signal)
    const envFile = opts.enableEnvFile && sessionId ? ensureEnvFile(sessionId) : sessionEnvFiles.get(sessionId)
    const agentsService = resolveOptionalService(hostCtx, 'agents')
    const boundary = session ? agentsService?.turnBoundaryOf?.(session) : undefined
    const effectiveTurn = opts.turn ?? boundary?.lastTurn
    const canLogTurn = Boolean(
      opts.logTurn === true
      && session
      && typeof session.append === 'function'
      && Number.isSafeInteger(effectiveTurn)
      && effectiveTurn >= 0
      && (boundary === undefined || boundary.openTurnStartSeq !== null),
    )

    const outputs = []
    for (const entry of matched) {
      const { plugin, group, hook } = entry
      const handlerId = nextHandlerId(plugin.dialect, plugin.name, point)
      const isAsync = Boolean(hook.async || hook.asyncRewake)

      if (isAsync) {
        const sessionKey = sessionKeyFor(agent, session)
        const bgRun = (async () => {
          const out = await executeSingleHandler(entry, point, payload, {
            workdir, sessionId, signal: detached.signal, envFile,
          })
          if (detached.signal.aborted || !agent || disposedAgents.has(agent)) return
          if (opts.enableEnvFile) syncEnvFileUpdates(sessionId, envFile)
          if (hook.asyncRewake && out.exitCode === 2 && typeof agent.steer === 'function') {
            const msgText = out.stderr || out.stdout || `Background ${point} hook failed (exit 2)`
            agent.steer(createUserMessageFn({ content: [{ type: 'text', text: msgText }], source: CONTEXT_SOURCE }))
          } else if (out.additionalContext && sessionKey) {
            const msg = contextMessageFrom([out.additionalContext])
            if (msg) queueSessionContext(sessionKey, msg, agent)
          }
        })().catch((err) => {
          hostCtx.logger?.warn?.(`[universal-plugin-hub] async hook "${plugin.name}" ${point} failed: ${err?.message || err}`)
        })
        detached.track(bgRun)
        continue
      }

      if (canLogTurn) {
        try {
          session.append('hook/invoked', {
            turn: effectiveTurn,
            point,
            dialect: plugin.dialect === 'codex' ? 'codex' : 'claude-code',
            ...(group.matcher !== undefined ? { matcher: group.matcher } : {}),
            handlerId,
          })
        } catch {}
      }

      const started = performance.now()
      const output = await executeSingleHandler(entry, point, payload, {
        workdir, sessionId, signal: opts.signal, envFile,
      })
      const durationMs = Math.max(0, performance.now() - started)
      if (opts.enableEnvFile) syncEnvFileUpdates(sessionId, envFile)
      outputs.push(output)

      if (output.updatedInput !== undefined) {
        hostCtx.logger?.warn?.(`[universal-plugin-hub] hook "${plugin.name}" ${point} requested updatedInput, which is not yet honored (ignored)`)
      }
      if (output.systemMessage !== undefined) {
        hostCtx.logger?.info?.(`[universal-plugin-hub] hook "${plugin.name}" ${point}: ${output.systemMessage}`)
      }
      if (canLogTurn) {
        try {
          const stderrSummary = summarizeStderr(output.stderr, stderrSummaryMaxChars)
          session.append('hook/result', {
            turn: effectiveTurn,
            point,
            handlerId,
            decision: output.decision ?? (output.continue === false ? 'stop' : 'pass'),
            ...(Number.isSafeInteger(output.exitCode) ? { exitCode: output.exitCode } : {}),
            ...(stderrSummary !== undefined ? { stderrSummary } : {}),
            durationMs,
          })
        } catch {}
      }
    }

    return mergeHookOutputs(outputs)
  }

  function basePayload(session, eventName) {
    let transcriptPath = ''
    if (session?.header) {
      try {
        const loc = resolveOptionalService(hostCtx, 'sessionPersistence')?.locate?.(session.header)
        if (typeof loc?.path === 'string') transcriptPath = loc.path
      } catch {}
    }
    return {
      session_id: session?.header?.id || session?.id || '',
      transcript_path: transcriptPath,
      hook_event_name: eventName,
    }
  }

  const offs = []
  const on = (evt, fn) => {
    const off = hostCtx.on(evt, fn)
    if (typeof off === 'function') offs.push(off)
  }

  // 1. agent/created -> SessionStart
  on('agent/created', async ({ agent, source, signal } = {}) => {
    if (!agent?.session) return
    const sessionId = sessionKeyFor(agent, agent.session)
    if (sessionId) {
      const prevAgent = agentsBySessionId.get(sessionId)
      if (prevAgent && prevAgent !== agent) {
        sessionEnvFiles.delete(sessionId)
        sessionEnvVars.delete(sessionId)
      }
      agentsBySessionId.set(sessionId, agent)
      lastWorkdirBySession.set(sessionId, agent.session.header?.cwd || '')
    }
    const ownerSignal = signal === undefined
      ? detached.signal
      : (typeof AbortSignal.any === 'function' ? AbortSignal.any([signal, detached.signal]) : signal)
    const startSource = typeof source === 'string' && source ? source : 'startup'
    const run = runPoint('SessionStart', startSource, { ...basePayload(agent.session, 'SessionStart'), source: startSource }, {
      agent, signal: ownerSignal, logTurn: false, enableEnvFile: true,
    }).then((merged) => {
      if (!ownerSignal.aborted) {
        const msg = contextMessageFrom(merged.additionalContext)
        if (msg) queueSessionContext(sessionId, msg, agent)
      }
    }).catch((err) => {
      hostCtx.logger?.warn?.(`[universal-plugin-hub] SessionStart hook failed: ${err?.message || err}`)
    })
    detached.track(run)
    trackStartHook(sessionId, run)
    await run
  })

  // 2. agent/disposed -> SessionEnd + session state cleanup
  on('agent/disposed', ({ agent } = {}) => {
    const session = agent?.session
    const sessionId = sessionKeyFor(agent, session)
    const envFile = sessionId ? sessionEnvFiles.get(sessionId) : undefined
    const hasEndHooks = collectMatchingHandlers('SessionEnd', 'other', { sessionId }).length > 0

    if (agent) disposedAgents.add(agent)
    const isSupersededNow = Boolean(
      sessionId && agent && agentsBySessionId.has(sessionId) && agentsBySessionId.get(sessionId) !== agent,
    )
    if (sessionId && !isSupersededNow) {
      pendingSessionContexts.delete(sessionId)
      pendingStartHooks.delete(sessionId)
      // Detach captured envFile immediately so a recreated agent allocates its own file.
      if (!envFile || sessionEnvFiles.get(sessionId) === envFile) {
        sessionEnvFiles.delete(sessionId)
      }
    }

    const cleanup = () => {
      const superseded = Boolean(
        sessionId && agent && agentsBySessionId.has(sessionId) && agentsBySessionId.get(sessionId) !== agent,
      )
      if (sessionId && !superseded) {
        agentsBySessionId.delete(sessionId)
        if (!envFile || sessionEnvFiles.get(sessionId) === envFile) {
          sessionEnvFiles.delete(sessionId)
        }
        sessionEnvVars.delete(sessionId)
        onceExecuted.delete(sessionId)
        lastWorkdirBySession.delete(sessionId)
        for (const key of [...stopContinuations.keys()]) {
          if (key.startsWith(`${sessionId}:`)) stopContinuations.delete(key)
        }
        for (const key of [...stopFailureNotified]) {
          if (key.startsWith(`${sessionId}:`)) stopFailureNotified.delete(key)
        }
        for (const [callId, entry] of pendingPreToolContexts) {
          if (entry?.sessionId === sessionId) pendingPreToolContexts.delete(callId)
        }
        for (const [key, entry] of compactionState) {
          if (key === sessionId || entry?.sessionId === sessionId) compactionState.delete(key)
        }
      }
      if (envFile) {
        try { rmSync(envFile, { force: true }) } catch {}
      }
    }

    if (!session || !hasEndHooks) {
      cleanup()
      return
    }
    detached.track(
      runPoint('SessionEnd', 'other', { ...basePayload(session, 'SessionEnd'), reason: 'other' }, {
        agent, session, directory: 'committed', signal: detached.signal, logTurn: false,
      }).catch((err) => {
        hostCtx.logger?.warn?.(`[universal-plugin-hub] SessionEnd hook failed: ${err?.message || err}`)
      }).finally(cleanup),
    )
  })

  // 3. agent/pre-step -> flush buffered SessionStart/SubagentStart/async contexts + UserPromptSubmit
  on('agent/pre-step', async ({ agent, messages, turn, step, signal } = {}, next) => {
    const session = agent?.session
    const sessionKey = sessionKeyFor(agent, session)
    const list = Array.isArray(messages) ? messages : []
    const userMessages = list.filter((m) => m?.source?.kind === 'user')

    if (sessionKey && pendingStartHooks.has(sessionKey)) {
      await waitForPendingStartHooks(sessionKey, signal)
    }
    if (signal?.aborted) return next()

    let promptContextMsg
    if (userMessages.length > 0) {
      const promptText = extractTextContent(userMessages.flatMap((m) => m.content || []))
      const merged = await runPoint('UserPromptSubmit', '', {
        ...basePayload(session, 'UserPromptSubmit'),
        prompt: promptText,
      }, { agent, turn, signal, logTurn: true })

      if (merged.decision === 'deny' || merged.stop) {
        return { kind: 'reject' }
      }
      promptContextMsg = contextMessageFrom(merged.additionalContext)
    }

    const downstream = await next()
    if (signal?.aborted || downstream?.kind !== 'enter') return downstream

    const downstreamMessages = Array.isArray(downstream.messages) ? downstream.messages : []
    // Preserve DSH agent-loop's empty-initial-step short-circuit (step === 1 with zero admitted messages)
    // while still flushing on any real step (non-empty downstream messages, or step > 1 after tool calls).
    // DSH always supplies 1-based `step`; missing `step` with empty downstreamMessages conservatively skips flushing.
    const canFlushBuffered = downstreamMessages.length > 0 || (Number.isSafeInteger(step) && step > 1)
    const buffered = canFlushBuffered && sessionKey ? takePendingSessionContexts(sessionKey) : []

    if (buffered.length === 0 && !promptContextMsg) return downstream
    return {
      ...downstream,
      messages: [
        ...buffered,
        ...downstreamMessages,
        ...(promptContextMsg ? [promptContextMsg] : []),
      ],
    }
  })

  // 4. tools/pre-execute -> PreToolUse
  on('tools/pre-execute', async (exec, next) => {
    const session = exec?.agent?.session
    const aliases = claudeToolAliases(exec?.name)
    const merged = await runPoint('PreToolUse', aliases, {
      ...basePayload(session, 'PreToolUse'),
      tool_name: exec?.name || '',
      tool_input: exec?.arguments,
      tool_use_id: exec?.callId || '',
    }, {
      agent: exec?.agent,
      session,
      toolName: exec?.name,
      toolInput: exec?.arguments,
      signal: exec?.signal,
      logTurn: true,
    })

    if (merged.stop) {
      try {
        exec?.agent?.cancel?.({ kind: 'hook', reason: merged.stopReason || 'stopped by PreToolUse hook' })
      } catch {}
      return { kind: 'cancel' }
    }
    if (merged.decision === 'deny') {
      return {
        kind: 'deny',
        reason: merged.reason ?? 'blocked by PreToolUse hook',
        info: { name: 'HookError', code: 'HOOK_DENIED' },
      }
    }
    if (exec?.callId && merged.additionalContext.length > 0) {
      while (pendingPreToolContexts.size >= 256) {
        const oldestKey = pendingPreToolContexts.keys().next().value
        if (oldestKey === undefined) break
        pendingPreToolContexts.delete(oldestKey)
      }
      pendingPreToolContexts.set(exec.callId, {
        sessionId: session?.header?.id || session?.id || '',
        texts: merged.additionalContext,
      })
    }
    if (merged.decision === 'ask') {
      return { kind: 'ask', ...(merged.reason !== undefined ? { reason: merged.reason } : {}) }
    }
    return next()
  })

  // 5. tools/post-execute -> PostToolUse OR PostToolUseFailure
  on('tools/post-execute', async (exec, result, next) => {
    const preEntry = exec?.callId ? pendingPreToolContexts.get(exec.callId) : undefined
    const preTexts = Array.isArray(preEntry?.texts) ? preEntry.texts : []
    if (exec?.callId) pendingPreToolContexts.delete(exec.callId)

    const session = exec?.agent?.session
    const aliases = claudeToolAliases(exec?.name)
    const isErr = Boolean(result?.isError)

    if (isErr) {
      const errCode = result?.error?.info?.code
      const merged = await runPoint('PostToolUseFailure', aliases, {
        ...basePayload(session, 'PostToolUseFailure'),
        tool_name: exec?.name || '',
        tool_input: exec?.arguments,
        tool_use_id: exec?.callId || '',
        error: result?.error?.message || extractTextContent(result?.content) || 'tool failed',
        is_interrupt: errCode === 'ABORTED' || errCode === 'ABORTED_BEFORE_DISPATCH',
      }, {
        agent: exec?.agent,
        session,
        toolName: exec?.name,
        toolInput: exec?.arguments,
        signal: exec?.signal,
        logTurn: true,
      })

      const downstream = await next()
      const allTexts = [...preTexts, ...merged.additionalContext]
      const msg = contextMessageFrom(allTexts)
      if (!msg) return downstream
      return {
        ...downstream,
        additionalContexts: [msg, ...(downstream?.additionalContexts || [])],
      }
    }

    const merged = await runPoint('PostToolUse', aliases, {
      ...basePayload(session, 'PostToolUse'),
      tool_name: exec?.name || '',
      tool_input: exec?.arguments,
      tool_use_id: exec?.callId || '',
      tool_response: extractTextContent(result?.content),
    }, {
      agent: exec?.agent,
      session,
      toolName: exec?.name,
      toolInput: exec?.arguments,
      signal: exec?.signal,
      logTurn: true,
    })

    const allTexts = [...preTexts, ...merged.additionalContext]
    const msg = contextMessageFrom(allTexts)

    if (merged.decision === 'deny') {
      return {
        kind: 'block',
        feedback: [{ type: 'text', text: merged.reason ?? 'blocked by PostToolUse hook' }],
        info: { name: 'HookError', code: 'HOOK_BLOCKED' },
        ...(msg ? { additionalContexts: [msg] } : {}),
      }
    }

    const downstream = await next()
    const contentOverride = merged.updatedToolOutput !== undefined && downstream?.kind === 'accept' && downstream.content === undefined && downstream.value === undefined
      ? (Array.isArray(merged.updatedToolOutput)
          ? merged.updatedToolOutput
          : [{ type: 'text', text: typeof merged.updatedToolOutput === 'string' ? merged.updatedToolOutput : JSON.stringify(merged.updatedToolOutput) }])
      : undefined

    if (!msg && !contentOverride) return downstream
    return {
      ...downstream,
      ...(contentOverride ? { content: contentOverride } : {}),
      ...(msg ? { additionalContexts: [msg, ...(downstream?.additionalContexts || [])] } : {}),
    }
  })

  // 6. agent/turn-stopping -> Stop
  on('agent/turn-stopping', async ({ agent, turn, signal } = {}) => {
    if (!agent?.session) return
    const sessionId = agent.session.header?.id || agent.session.id || ''
    const hasValidTurn = Number.isSafeInteger(turn)
    const stopKey = hasValidTurn ? `${sessionId}:${turn}` : null
    const count = stopKey !== null ? (stopContinuations.get(stopKey) ?? 0) : 0
    if (stopKey !== null && count >= maxStopContinuations) {
      hostCtx.logger?.warn?.(`[universal-plugin-hub] Stop hook loop guard reached (${maxStopContinuations}); stopping turn ${turn}`)
      return
    }
    const stopHookActive = count > 0
    const lastAssistantMessage = readLastAssistantText(agent.session)

    const merged = await runPoint('Stop', '', {
      ...basePayload(agent.session, 'Stop'),
      stop_hook_active: stopHookActive,
      ...(lastAssistantMessage !== undefined ? { last_assistant_message: lastAssistantMessage } : {}),
    }, { agent, turn, signal, logTurn: true })

    if (merged.stop) return
    if (merged.decision === 'deny') {
      if (stopKey !== null) stopContinuations.set(stopKey, count + 1)
      const text = merged.reason ?? 'continue: blocked by Stop hook'
      agent.steer(createUserMessageFn({ content: [{ type: 'text', text }], source: CONTEXT_SOURCE }))
    }
  })

  function emitStopFailure(agent, session, turn, error) {
    const sessionId = session?.header?.id || session?.id || ''
    const errorType = mapStopFailureErrorType(error)
    if (collectMatchingHandlers('StopFailure', errorType, { sessionId }).length === 0) return

    const dedupeKey = Number.isSafeInteger(turn) ? `${sessionId}:${turn}` : null
    if (dedupeKey !== null) {
      if (stopFailureNotified.has(dedupeKey)) return
      stopFailureNotified.add(dedupeKey)
    }

    const lastAssistantMessage = readLastAssistantText(session)
    detached.track(
      runPoint('StopFailure', errorType, {
        ...basePayload(session, 'StopFailure'),
        error_type: errorType,
        ...(error?.message ? { error: String(error.message) } : {}),
        ...(lastAssistantMessage !== undefined ? { last_assistant_message: lastAssistantMessage } : {}),
      }, { agent, session, directory: 'committed', signal: detached.signal, logTurn: false }).catch((err) => {
        hostCtx.logger?.warn?.(`[universal-plugin-hub] StopFailure hook failed: ${err?.message || err}`)
      }),
    )
  }

  // 7. agent/error -> StopFailure (deduplicated against turn/end)
  on('agent/error', ({ agent, turn, error } = {}) => {
    if (!agent?.session) return
    emitStopFailure(agent, agent.session, turn, error)
  })

  // 8. subagent/start & subagent/end -> SubagentStart / SubagentStop
  on('subagent/start', (info = {}) => {
    const child = resolveOptionalService(hostCtx, 'agents')?.get?.(info.id)
    if (child !== undefined) subagentChildren.set(info.runId, child)
    const childKey = child ? sessionKeyFor(child, child.session) : ''
    const rawType = info.agentType || info.provider || child?.session?.header?.agentPreset
    const agentType = rawType || 'general-purpose'
    const subjects = rawType && rawType !== 'general-purpose' ? [rawType, 'general-purpose'] : ['general-purpose']
    const run = runPoint('SubagentStart', subjects, {
      ...basePayload(child?.session, 'SubagentStart'),
      agent_id: info.id,
      agent_type: agentType,
    }, { agent: child, session: child?.session, signal: detached.signal, logTurn: false }).then((merged) => {
      if (!detached.signal.aborted && child && childKey) {
        const msg = contextMessageFrom(merged.additionalContext)
        if (msg) queueSessionContext(childKey, msg, child)
      }
    }).catch((err) => {
      hostCtx.logger?.warn?.(`[universal-plugin-hub] SubagentStart hook failed: ${err?.message || err}`)
    })
    detached.track(run)
    // Abort on agent/pre-step only unblocks the waiter without cancelling the detached hook run.
    if (child && childKey) trackStartHook(childKey, run)
  })

  on('subagent/end', (info = {}) => {
    const child = subagentChildren.get(info.runId) ?? resolveOptionalService(hostCtx, 'agents')?.get?.(info.id)
    subagentChildren.delete(info.runId)
    const rawType = info.agentType || info.provider || child?.session?.header?.agentPreset
    const agentType = rawType || 'general-purpose'
    const subjects = rawType && rawType !== 'general-purpose' ? [rawType, 'general-purpose'] : ['general-purpose']
    const lastAssistantMessage = readLastAssistantText(child?.session)
    detached.track(
      runPoint('SubagentStop', subjects, {
        ...basePayload(child?.session, 'SubagentStop'),
        agent_id: info.id,
        agent_type: agentType,
        stop_hook_active: false,
        ...(lastAssistantMessage !== undefined ? { last_assistant_message: lastAssistantMessage } : {}),
      }, { agent: child, session: child?.session, directory: 'committed', signal: detached.signal, logTurn: false }).catch((err) => {
        hostCtx.logger?.warn?.(`[universal-plugin-hub] SubagentStop hook failed: ${err?.message || err}`)
      }),
    )
  })

  // 9. approval/request -> PermissionRequest
  on('approval/request', async (req = {}, next) => {
    const aliases = claudeToolAliases(req.toolName)
    const session = req.agent?.session
    const sessionId = session?.header?.id || session?.id || ''
    if (collectMatchingHandlers('PermissionRequest', aliases, { sessionId }).length === 0) {
      return next()
    }
    const merged = await runPoint('PermissionRequest', aliases, {
      ...basePayload(session, 'PermissionRequest'),
      tool_name: req.toolName || '',
      ...(req.callId ? { tool_use_id: req.callId } : {}),
      ...(req.reason ? { message: req.reason } : {}),
    }, { agent: req.agent, session, toolName: req.toolName, signal: req.signal, logTurn: true })

    if (merged.decision === 'allow') return 'allowed-once'
    if (merged.decision === 'deny') return 'rejected'
    return next()
  })

  // 10. session/event -> compaction, CwdChanged, turn/end error, Notification
  on('session/event', (session, event) => {
    if (!session || !event || typeof event !== 'object') return
    const sessionId = session.header?.id || session.id || ''
    const agent = agentsBySessionId.get(sessionId)

    if (event.type === 'compaction/start') {
      const trigger = event.data?.sourceCommandId ? 'manual' : 'auto'
      const key = event.data?.compactionId || sessionId
      compactionState.set(key, { sessionId, trigger, summary: '' })
      detached.track(
        runPoint('PreCompact', trigger, {
          ...basePayload(session, 'PreCompact'),
          trigger,
          custom_instructions: '',
        }, { agent, session, directory: 'committed', signal: detached.signal, logTurn: false }).catch((err) => {
          hostCtx.logger?.warn?.(`[universal-plugin-hub] PreCompact hook failed: ${err?.message || err}`)
        }),
      )
      return
    }

    if (event.type === 'compaction/summary') {
      const key = event.data?.compactionId || sessionId
      const entry = compactionState.get(key) || { sessionId, trigger: 'auto', summary: '' }
      entry.summary = extractTextContent(event.data?.summary)
      compactionState.set(key, entry)
      return
    }

    if (event.type === 'compaction/end') {
      const key = event.data?.compactionId || sessionId
      const stateEntry = compactionState.get(key) || { trigger: 'auto', summary: '' }
      compactionState.delete(key)
      if (event.data?.error) return
      detached.track(
        runPoint('PostCompact', stateEntry.trigger, {
          ...basePayload(session, 'PostCompact'),
          trigger: stateEntry.trigger,
          compact_summary: stateEntry.summary,
        }, { agent, session, directory: 'committed', signal: detached.signal, logTurn: false }).catch((err) => {
          hostCtx.logger?.warn?.(`[universal-plugin-hub] PostCompact hook failed: ${err?.message || err}`)
        }),
      )
      return
    }

    if (event.type === 'workspace-root/change' || event.type === 'working-directory/change') {
      const nextCwd = event.data?.cwd
      if (typeof nextCwd !== 'string' || !nextCwd) return
      const prevCwd = lastWorkdirBySession.get(sessionId) ?? session.header?.cwd ?? ''
      if (nextCwd === prevCwd) return
      lastWorkdirBySession.set(sessionId, nextCwd)
      detached.track(
        runPoint('CwdChanged', '', {
          ...basePayload(session, 'CwdChanged'),
          old_cwd: prevCwd,
          new_cwd: nextCwd,
        }, { agent, session, directory: 'committed', signal: detached.signal, logTurn: false, enableEnvFile: true }).catch((err) => {
          hostCtx.logger?.warn?.(`[universal-plugin-hub] CwdChanged hook failed: ${err?.message || err}`)
        }),
      )
      return
    }

    if (event.type === 'turn/end') {
      const turn = event.data?.turn
      if (Number.isSafeInteger(turn)) {
        stopContinuations.delete(`${sessionId}:${turn}`)
      }
      const reason = event.data?.reason
      if (reason?.kind === 'error') {
        emitStopFailure(agent, session, turn, reason.error)
      } else if (reason?.kind === 'max-tokens') {
        emitStopFailure(agent, session, turn, { code: 'max_output_tokens', message: 'max output tokens reached' })
      }
      return
    }

    if (event.type === 'approval/asked') {
      const msg = event.data?.reason || `Permission requested for ${event.data?.toolName || 'tool'}`
      detached.track(
        runPoint('Notification', 'permission_prompt', {
          ...basePayload(session, 'Notification'),
          notification_type: 'permission_prompt',
          message: msg,
          title: event.data?.toolName || 'Permission',
        }, { agent, session, directory: 'committed', signal: detached.signal, logTurn: false }).catch((err) => {
          hostCtx.logger?.warn?.(`[universal-plugin-hub] Notification hook failed: ${err?.message || err}`)
        }),
      )
    }
  })

  return async () => {
    for (const off of offs) {
      try { off() } catch {}
    }
    await detached.drain()
    for (const envFile of sessionEnvFiles.values()) {
      try { rmSync(envFile, { force: true }) } catch {}
    }
    sessionEnvFiles.clear()
    sessionEnvVars.clear()
    agentsBySessionId.clear()
    subagentChildren.clear()
    onceExecuted.clear()
    stopContinuations.clear()
    stopFailureNotified.clear()
    lastWorkdirBySession.clear()
    compactionState.clear()
    pendingPreToolContexts.clear()
    pendingSessionContexts.clear()
    pendingStartHooks.clear()
  }
}
