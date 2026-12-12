import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import { spawn as nodeSpawn } from 'node:child_process'
import { createServer } from 'node:http'
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'

const TEST_ROOT = mkdtempSync(join(tmpdir(), 'uph-native-hooks-'))
const TEST_HOME = join(TEST_ROOT, 'dsh')
const REAL_TEMP = join(TEST_ROOT, 'real-temp')
mkdirSync(TEST_HOME, { recursive: true })
mkdirSync(REAL_TEMP, { recursive: true })
mkdirSync(join(TEST_HOME, 'profiles', 'desktop'), { recursive: true })
writeFileSync(join(TEST_HOME, 'profiles', 'desktop', 'cordis.patch.yml'), '[]\n', 'utf8')

const PREV_HOME = process.env.DSH_HOME
const PREV_PROFILE = process.env.DSH_PROFILE
const PREV_TEMP = process.env.TEMP
const PREV_TMP = process.env.TMP
process.env.DSH_HOME = TEST_HOME
process.env.DSH_PROFILE = 'desktop'
process.env.TEMP = REAL_TEMP
process.env.TMP = REAL_TEMP

const store = await import('../src/store.js')
const parser = await import('../src/parser.js')
const install = await import('../src/install.js')
const hooksMod = await import('../src/hooks.js')

after(() => {
  try { hooksMod.invalidateHooksCache?.() } catch {}
  if (PREV_HOME === undefined) delete process.env.DSH_HOME
  else process.env.DSH_HOME = PREV_HOME
  if (PREV_PROFILE === undefined) delete process.env.DSH_PROFILE
  else process.env.DSH_PROFILE = PREV_PROFILE
  if (PREV_TEMP === undefined) delete process.env.TEMP
  else process.env.TEMP = PREV_TEMP
  if (PREV_TMP === undefined) delete process.env.TMP
  else process.env.TMP = PREV_TMP
  rmSync(TEST_ROOT, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
})

function write(file, content) {
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, typeof content === 'string' ? content : JSON.stringify(content, null, 2), 'utf8')
}

async function waitUntil(pred, timeoutMs = 4000, stepMs = 25) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (pred()) return
    await new Promise((r) => setTimeout(r, stepMs))
  }
}

function resetHubState({ plugins = [] } = {}) {
  rmSync(join(TEST_HOME, 'agent-skills', 'universal-plugin-hub'), { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
  rmSync(REAL_TEMP, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
  mkdirSync(REAL_TEMP, { recursive: true })
  mkdirSync(join(TEST_HOME, 'profiles', 'desktop'), { recursive: true })
  writeFileSync(join(TEST_HOME, 'profiles', 'desktop', 'cordis.patch.yml'), '[]\n', 'utf8')
  store.writeState({ sources: [{ id: 'local', name: 'Local', url: 'local://', addedAt: Date.now() }], plugins })
  parser.invalidateParserCaches()
  parser.invalidateMarketplaceCache()
  hooksMod.invalidateHooksCache()
}

function installTestPlugin(pluginName, { manifest = {}, hooksConfig = null, files = {}, dialect = 'claude-code' } = {}) {
  const srcDir = join(store.sourceCacheDir('local'), pluginName)
  rmSync(srcDir, { recursive: true, force: true })
  const metaDir = dialect === 'codex' ? '.codex-plugin' : '.claude-plugin'
  write(join(srcDir, metaDir, 'plugin.json'), { name: pluginName, version: '1.0.0', ...manifest })
  if (hooksConfig !== null) {
    write(join(srcDir, 'hooks', 'hooks.json'), hooksConfig)
  }
  for (const [rel, content] of Object.entries(files)) {
    write(join(srcDir, rel), content)
  }
  const marketFile = join(store.sourceCacheDir('local'), '.claude-plugin', 'marketplace.json')
  let plugins = []
  if (existsSync(marketFile)) {
    try { plugins = JSON.parse(readFileSync(marketFile, 'utf8')).plugins || [] } catch {}
  }
  plugins = plugins.filter((p) => p.name !== pluginName)
  plugins.push({ name: pluginName, source: `./${pluginName}` })
  write(marketFile, { name: 'local', plugins })
  parser.invalidateMarketplaceCache('local')
  return install.installPlugin({ sourceId: 'local', pluginName })
}

/**
 * Create a real Cordis-backed mock DSH host capable of spawning real Node child processes
 * with realistic DSH sandbox TEMP isolation semantics (`danger-full-access` keeps host TEMP,
 * while confined modes redirect TEMP/TMP into an ephemeral dir that gets deleted on exit).
 */
function createMockDshHost({ workdir = TEST_ROOT, simulateSandboxTempIsolation = true } = {}) {
  const ctx = new Context()
  const sessionsMap = new Map()
  const agentsMap = new Map()
  let lastTurnBySession = new Map()
  let openTurnBySession = new Map()
  const loggers = { info: [], warn: [], error: [] }

  ctx.logger = {
    info: (msg) => loggers.info.push(String(msg)),
    warn: (msg) => loggers.warn.push(String(msg)),
    error: (msg) => loggers.error.push(String(msg)),
    debug: () => {},
  }

  function makeCollectedReader(bufFn) {
    return {
      readFrom(offset = 0) {
        const text = bufFn()
        return { text: text.slice(offset), lossy: false, nextOffset: text.length }
      },
    }
  }

  function spawnChild(argv, cwd, stdinData, envObj, timeoutMs, signal) {
    let stdout = ''
    let stderr = ''
    const child = nodeSpawn(argv[0], argv.slice(1), {
      cwd,
      env: envObj,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    })
    child.stdout.setEncoding('utf8')
    child.stderr.setEncoding('utf8')
    child.stdout.on('data', (c) => { stdout += c })
    child.stderr.on('data', (c) => { stderr += c })
    if (stdinData !== undefined) {
      child.stdin.end(stdinData)
    } else {
      child.stdin.end()
    }

    let timer
    let timedOut = false
    let aborted = false
    if (typeof timeoutMs === 'number' && timeoutMs > 0 && Number.isFinite(timeoutMs)) {
      timer = setTimeout(() => {
        timedOut = true
        try { child.kill() } catch {}
      }, timeoutMs)
    }
    const onAbort = () => {
      aborted = true
      try { child.kill() } catch {}
    }
    signal?.addEventListener('abort', onAbort, { once: true })

    let proc
    const done = new Promise((resolve, reject) => {
      child.once('error', (err) => {
        clearTimeout(timer)
        signal?.removeEventListener('abort', onAbort)
        if (proc) proc.status = 'failed'
        reject(err)
      })
      child.once('close', (code, sig) => {
        clearTimeout(timer)
        signal?.removeEventListener('abort', onAbort)
        resolve({ exitCode: code, signal: sig })
      })
    })

    proc = {
      status: 'running',
      exitCode: null,
      signal: null,
      collected: {
        stdout: makeCollectedReader(() => stdout),
        stderr: makeCollectedReader(() => stderr),
      },
      done: done.then((outcome) => {
        proc.status = outcome.signal ? 'killed' : 'completed'
        proc.exitCode = outcome.exitCode
        proc.signal = outcome.signal
        return outcome
      }),
      terminate() { try { child.kill() } catch {} },
      result: async () => {
        const outcome = await done
        return {
          exitCode: outcome.exitCode,
          signal: outcome.signal,
          timedOut,
          aborted,
          timeoutMs: timeoutMs || 600_000,
          stdout: { text: stdout, truncated: false },
          stderr: { text: stderr, truncated: false },
        }
      },
    }
    return proc
  }

  const shellCalls = []
  const subprocessCalls = []

  ctx.provide('shell', {
    sandboxMode: 'workspace-write',
    resolve(req) {
      return {
        command: req.command,
        workdir: req.workdir ?? workdir,
        timeoutMs: req.timeoutMs ?? 120_000,
        onExpiry: req.onExpiry ?? 'kill',
        stdoutMaxBytes: req.stdoutMaxBytes ?? 64_000,
        ...(req.signal ? { signal: req.signal } : {}),
        ...(req.stdin !== undefined ? { stdin: req.stdin } : {}),
        ...(req.env !== undefined ? { env: req.env } : {}),
        sandboxPolicy: req.sandboxPolicy ?? { mode: 'workspace-write', workspaceRoot: req.workdir ?? workdir },
      }
    },
    async execute(spec) {
      shellCalls.push(spec)
      let ephemeralTemp = null
      const childEnv = { ...process.env, ...(spec.env || {}) }
      const policyMode = spec.sandboxPolicy?.mode || 'workspace-write'
      if (simulateSandboxTempIsolation && policyMode !== 'danger-full-access') {
        ephemeralTemp = mkdtempSync(join(TEST_ROOT, 'sandbox-priv-temp-'))
        childEnv.TEMP = ephemeralTemp
        childEnv.TMP = ephemeralTemp
      }
      const shellExe = process.platform === 'win32'
        ? ['powershell.exe', '-NoLogo', '-NoProfile', '-NonInteractive', '-Command', spec.command]
        : ['sh', '-c', spec.command]
      const handle = spawnChild(shellExe, spec.workdir, spec.stdin, childEnv, spec.timeoutMs, spec.signal)
      const cleanupTemp = () => {
        if (ephemeralTemp) rmSync(ephemeralTemp, { recursive: true, force: true })
      }
      handle.done.then(cleanupTemp, cleanupTemp)
      const origResult = handle.result
      handle.result = async () => {
        try {
          return await origResult()
        } finally {
          cleanupTemp()
        }
      }
      return handle
    },
  })

  ctx.provide('subprocess', {
    async resolveExecutable(cmd) { return cmd },
    spawn(spec) {
      subprocessCalls.push(spec)
      const childEnv = { ...process.env, ...(spec.env || {}) }
      const stdinStr = spec.stdio?.stdin && typeof spec.stdio.stdin === 'object' ? spec.stdio.stdin.data : undefined
      return spawnChild(spec.argv, spec.cwd || workdir, stdinStr, childEnv, 600_000, spec.signal)
    },
  })

  ctx.provide('workingDirectory', {
    get(session) { return session.header.cwd || workdir },
    async ensure(agent) { return agent.session.header.cwd || workdir },
  })

  ctx.provide('agents', {
    get(id) { return agentsMap.get(id) },
    turnBoundaryOf(session) {
      return {
        openTurnStartSeq: openTurnBySession.get(session.id) ?? null,
        lastTurn: lastTurnBySession.get(session.id) ?? 0,
      }
    },
  })

  ctx.provide('sessions', {
    get(id) { return sessionsMap.get(id) },
  })

  function createSession(id = 'sess-1', cwd = workdir) {
    const events = []
    let seq = 0
    const session = {
      id,
      header: { version: 4, id, createdAt: Date.now(), cwd, isSeeded: false },
      get seq() { return seq - 1 },
      append(type, data, opts) {
        const entry = { type, seq: seq++, time: Date.now(), data, ...(opts || {}) }
        events.push(entry)
        if (type === 'turn/start') {
          lastTurnBySession.set(id, data.turn)
          openTurnBySession.set(id, entry.seq)
        } else if (type === 'turn/end') {
          openTurnBySession.delete(id)
        }
        ctx.emit('session/event', session, entry)
        return entry
      },
      snapshotEvents() { return [...events] },
    }
    sessionsMap.set(id, session)
    return session
  }

  function createAgent(id = 'agent-1', { cwd = workdir, sessionId = id } = {}) {
    const session = createSession(sessionId, cwd)
    const injected = []
    const steered = []
    const cancelled = []
    const agent = {
      id,
      session,
      injected,
      steered,
      cancelled,
      inject(msg) { injected.push(msg) },
      steer(msg) { steered.push(msg) },
      cancel(cause) { cancelled.push(cause) },
    }
    agentsMap.set(id, agent)
    return agent
  }

  return {
    ctx,
    loggers,
    shellCalls,
    subprocessCalls,
    createSession,
    createAgent,
    removeAgent(id) { agentsMap.delete(id) },
  }
}

function validateHookSessionEvents(events) {
  const allowedInvokedKeys = new Set(['turn', 'point', 'dialect', 'handlerId', 'matcher'])
  const allowedResultKeys = new Set(['turn', 'point', 'handlerId', 'decision', 'exitCode', 'stderrSummary', 'durationMs'])
  const openTurns = new Set()
  for (const ev of events) {
    if (ev.type === 'turn/start') openTurns.add(ev.data.turn)
    if (ev.type === 'turn/end') openTurns.delete(ev.data.turn)
    if (ev.type === 'hook/invoked') {
      assert.equal(openTurns.has(ev.data.turn), true, `hook/invoked outside open turn: ${JSON.stringify(ev.data)}`)
      assert.ok(['claude-code', 'codex'].includes(ev.data.dialect))
      assert.equal(typeof ev.data.point, 'string')
      assert.equal(typeof ev.data.handlerId, 'string')
      for (const k of Object.keys(ev.data)) {
        assert.equal(allowedInvokedKeys.has(k), true, `forbidden key ${k} in hook/invoked`)
      }
    }
    if (ev.type === 'hook/result') {
      assert.equal(openTurns.has(ev.data.turn), true, `hook/result outside open turn: ${JSON.stringify(ev.data)}`)
      assert.equal(typeof ev.data.decision, 'string')
      assert.equal(typeof ev.data.durationMs, 'number')
      assert.ok(Number.isFinite(ev.data.durationMs) && ev.data.durationMs >= 0)
      for (const k of Object.keys(ev.data)) {
        assert.equal(allowedResultKeys.has(k), true, `forbidden key ${k} in hook/result`)
      }
    }
  }
}

// ============================================================================
// 1. Unit tests: matchers, tool aliases, if conditions, output codec, merge, StopFailure, env file
// ============================================================================

test('matchesHookMatcher & claudeToolAliases & matchesHookIfCondition cover Claude/Codex rules and DSH tool mappings', () => {
  assert.equal(hooksMod.matchesHookMatcher(undefined, 'anything', 'claude-code'), true)
  assert.equal(hooksMod.matchesHookMatcher('', 'anything', 'claude-code'), true)
  assert.equal(hooksMod.matchesHookMatcher('*', 'anything', 'claude-code'), true)
  assert.equal(hooksMod.matchesHookMatcher('Edit|Write', 'Edit', 'claude-code'), true)
  assert.equal(hooksMod.matchesHookMatcher('Edit|Write', 'Edited', 'claude-code'), false)
  assert.equal(hooksMod.matchesHookMatcher('startup|resume|clear|compact', 'startup', 'claude-code'), true)
  assert.equal(hooksMod.matchesHookMatcher('mcp__computer-use__.*', 'mcp__computer-use__click', 'claude-code'), true)
  assert.equal(hooksMod.matchesHookMatcher('[unclosed', 'anything', 'claude-code'), false)
  assert.equal(hooksMod.matchesHookMatcher('Bash', hooksMod.claudeToolAliases('pwsh'), 'claude-code'), true)

  assert.deepEqual(hooksMod.claudeToolAliases('bash'), ['bash', 'Bash'])
  assert.deepEqual(hooksMod.claudeToolAliases('pwsh'), ['pwsh', 'Bash'])
  assert.deepEqual(hooksMod.claudeToolAliases('bash_persistent'), ['bash_persistent', 'Bash'])
  assert.deepEqual(hooksMod.claudeToolAliases('pwsh_persistent'), ['pwsh_persistent', 'Bash'])
  assert.deepEqual(hooksMod.claudeToolAliases('edit'), ['edit', 'Edit'])
  assert.deepEqual(hooksMod.claudeToolAliases('apply_patch'), ['apply_patch', 'Edit', 'Write'])
  assert.deepEqual(hooksMod.claudeToolAliases('read'), ['read', 'Read'])
  assert.deepEqual(hooksMod.claudeToolAliases('write'), ['write', 'Write'])
  assert.deepEqual(hooksMod.claudeToolAliases('grep'), ['grep', 'Grep'])
  assert.deepEqual(hooksMod.claudeToolAliases('glob'), ['glob', 'Glob'])
  assert.deepEqual(hooksMod.claudeToolAliases('web_fetch'), ['web_fetch', 'WebFetch'])
  assert.deepEqual(hooksMod.claudeToolAliases('web_search'), ['web_search', 'WebSearch'])
  assert.deepEqual(hooksMod.claudeToolAliases('skill'), ['skill', 'Skill'])
  assert.deepEqual(hooksMod.claudeToolAliases('todo_write'), ['todo_write', 'TodoWrite'])
  assert.deepEqual(hooksMod.claudeToolAliases('ask_user_question'), ['ask_user_question', 'AskUserQuestion'])

  assert.equal(hooksMod.matchesHookIfCondition('Bash(git *)', 'pwsh', { command: 'git status' }), true)
  assert.equal(hooksMod.matchesHookIfCondition('Bash(git *)', 'bash', { command: 'npm test' }), false)
  assert.equal(hooksMod.matchesHookIfCondition('Edit(*.ts)', 'edit', { file_path: 'src/app.ts' }), true)
  assert.equal(hooksMod.matchesHookIfCondition('Edit(*.ts)', 'edit', { file_path: 'src/app.js' }), false)
  assert.equal(hooksMod.matchesHookIfCondition('mcp__github__*', 'mcp__github__get_issue', {}), true)
})

test('parseHookOutput, mergeHookOutputs, mapStopFailureErrorType, parseEnvFileUpdates follow Claude Code wire spec', () => {
  const jsonHso = hooksMod.parseHookOutput(
    0,
    '\uFEFF' + JSON.stringify({
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision: 'deny',
        permissionDecisionReason: 'unsafe rm',
        additionalContext: 'extra rule',
      },
    }),
    '',
    { expectedEventName: 'PreToolUse' },
  )
  assert.equal(jsonHso.decision, 'deny')
  assert.equal(jsonHso.reason, 'unsafe rm')
  assert.equal(jsonHso.additionalContext, 'extra rule')

  const mismatched = hooksMod.parseHookOutput(
    0,
    JSON.stringify({
      hookSpecificOutput: {
        hookEventName: 'PostToolUse',
        permissionDecision: 'deny',
        additionalContext: 'should drop',
      },
    }),
    '',
    { expectedEventName: 'PreToolUse' },
  )
  assert.equal(mismatched.decision, undefined)
  assert.equal(mismatched.additionalContext, undefined)

  const permReq = hooksMod.parseHookOutput(
    0,
    JSON.stringify({
      hookSpecificOutput: {
        hookEventName: 'PermissionRequest',
        decision: { behavior: 'allow', message: 'auto approved' },
      },
    }),
    '',
    { expectedEventName: 'PermissionRequest' },
  )
  assert.equal(permReq.decision, 'allow')

  const mcpUpdated = hooksMod.parseHookOutput(
    0,
    JSON.stringify({
      hookSpecificOutput: {
        hookEventName: 'PostToolUse',
        updatedMCPToolOutput: 'trimmed output',
      },
    }),
    '',
    { expectedEventName: 'PostToolUse' },
  )
  assert.equal(mcpUpdated.updatedToolOutput, 'trimmed output')

  const plain = hooksMod.parseHookOutput(0, '  plain context line \n', '', {
    expectedEventName: 'SessionStart',
    allowPlainStdout: true,
  })
  assert.equal(plain.additionalContext, 'plain context line')

  const exit2 = hooksMod.parseHookOutput(2, '', 'blocked by stderr', {
    expectedEventName: 'PreToolUse',
  })
  assert.equal(exit2.decision, 'block')
  assert.equal(exit2.reason, 'blocked by stderr')

  const missingScriptGuard = hooksMod.parseHookOutput(2, '', 'node: No such file or directory', {
    expectedEventName: 'UserPromptSubmit',
    isMissingScriptGuarded: true,
  })
  assert.equal(missingScriptGuard.decision, undefined)

  const stopContinueFalse = hooksMod.parseHookOutput(2, JSON.stringify({ continue: false, stopReason: 'done' }), 'retry', {
    expectedEventName: 'Stop',
  })
  assert.equal(stopContinueFalse.continue, false)
  assert.equal(stopContinueFalse.decision, undefined)

  const exit1Structured = hooksMod.parseHookOutput(1, JSON.stringify({ decision: 'block', reason: 'from json' }), 'warn', {
    expectedEventName: 'Stop',
  })
  assert.equal(exit1Structured.decision, 'block')
  assert.equal(exit1Structured.reason, 'from json')

  const exit1OnFailBlock = hooksMod.parseHookOutput(1, '', 'boom', {
    expectedEventName: 'PreToolUse',
    onFailure: 'block',
  })
  assert.equal(exit1OnFailBlock.decision, 'deny')
  assert.match(exit1OnFailBlock.reason, /boom/)

  const merged = hooksMod.mergeHookOutputs([
    { exitCode: 0, stdout: '', stderr: '', decision: 'ask', reason: 'ask reason', additionalContext: 'c1', systemMessage: 's1' },
    { exitCode: 0, stdout: '', stderr: '', decision: 'deny', reason: 'deny 1', continue: false, stopReason: 'halt', additionalContext: 'c2' },
    { exitCode: 0, stdout: '', stderr: '', decision: 'block', reason: 'deny 2', updatedToolOutput: 'new-out' },
  ])
  assert.equal(merged.decision, 'deny')
  assert.equal(merged.reason, 'deny 1\n\ndeny 2')
  assert.equal(merged.stop, true)
  assert.equal(merged.stopReason, 'halt')
  assert.deepEqual(merged.additionalContext, ['c1', 'c2'])
  assert.deepEqual(merged.systemMessages, ['s1'])
  assert.equal(merged.updatedToolOutput, 'new-out')

  assert.equal(hooksMod.mapStopFailureErrorType({ code: 'RATE_LIMIT' }), 'rate_limit')
  assert.equal(hooksMod.mapStopFailureErrorType({ status: 401 }), 'authentication_failed')
  assert.equal(hooksMod.mapStopFailureErrorType({ message: 'insufficient credit / billing' }), 'billing_error')
  assert.equal(hooksMod.mapStopFailureErrorType({ status: 400 }), 'invalid_request')
  assert.equal(hooksMod.mapStopFailureErrorType({ code: 'MODEL_NOT_FOUND' }), 'model_not_found')
  assert.equal(hooksMod.mapStopFailureErrorType({ status: 503 }), 'server_error')
  assert.equal(hooksMod.mapStopFailureErrorType({ message: 'max_output_tokens exceeded' }), 'max_output_tokens')
  assert.equal(hooksMod.mapStopFailureErrorType(new Error('weird glitch')), 'unknown')

  const envMap = hooksMod.parseEnvFileUpdates('# comment\n\nexport FOO=bar\nQUOTED="hello world"\nSINGLE=\'abc\'\n')
  assert.deepEqual(envMap, { FOO: 'bar', QUOTED: 'hello world', SINGLE: 'abc' })
})

// ============================================================================
// 2. End-to-end computer-use reproduction (sandbox TEMP + Stop + StopFailure + SessionEnd)
// ============================================================================

test('e2e: computer-use hooks bypass sandbox TEMP isolation and fire Stop, StopFailure (deduped), SessionEnd', async () => {
  resetHubState()
  const signalScript = [
    "const fs = require('node:fs');",
    "const path = require('node:path');",
    "const chunks = [];",
    "process.stdin.on('data', c => chunks.push(c));",
    "process.stdin.on('end', () => {",
    "  const payload = JSON.parse(chunks.join('') || '{}');",
    "  const file = path.join(process.env.TEMP, 'cua-signals.jsonl');",
    "  fs.appendFileSync(file, JSON.stringify({ arg: process.argv[2], payload, envTemp: process.env.TEMP }) + '\\n', 'utf8');",
    "});",
  ].join('\n')

  await installTestPlugin('computer-use', {
    hooksConfig: {
      hooks: {
        Stop: [{ hooks: [{ type: 'command', command: 'node "${CLAUDE_PLUGIN_ROOT}/hooks/turn-ended.js" Stop', timeout: 5 }] }],
        StopFailure: [
          { matcher: 'rate_limit', hooks: [{ type: 'command', command: 'node "${CLAUDE_PLUGIN_ROOT}/hooks/turn-ended.js" StopFailure', timeout: 5 }] },
          { matcher: 'server_error', hooks: [{ type: 'command', command: 'node "${CLAUDE_PLUGIN_ROOT}/hooks/turn-ended.js" StopFailureServerErr', timeout: 5 }] },
        ],
        SessionEnd: [{ hooks: [{ type: 'command', command: 'node "${CLAUDE_PLUGIN_ROOT}/hooks/turn-ended.js" SessionEnd', timeout: 5 }] }],
      },
    },
    files: { 'hooks/turn-ended.js': signalScript },
  })

  const host = createMockDshHost({ simulateSandboxTempIsolation: true })
  const dispose = hooksMod.attachPluginHooksRuntime(host.ctx)
  try {
    const agent = host.createAgent('agent-cua', { cwd: TEST_ROOT, sessionId: 'sess-cua' })
    await host.ctx.serial('agent/created', { agent, source: 'startup' })

    // Turn 1 -> Stop (includes last_assistant_message from session history)
    agent.session.append('turn/start', { turn: 1 })
    agent.session.append('assistant/message', {
      turn: 1,
      step: 1,
      message: {
        id: 'm1',
        role: 'assistant',
        source: { kind: 'model', provider: 'deepseek', model: 'v4' },
        content: [{ type: 'text', text: 'Task finished.' }],
      },
      stream: [],
    }, { surfaceOp: 'append' })
    await host.ctx.serial('agent/turn-stopping', { agent, turn: 1, signal: new AbortController().signal })
    agent.session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })

    // Turn 2 -> StopFailure via BOTH agent/error AND turn/end(error) must deduplicate to ONCE
    agent.session.append('turn/start', { turn: 2 })
    const errObj = { status: 429, message: 'rate_limit reached', code: 'RATE_LIMIT' }
    host.ctx.emit('agent/error', { agent, turn: 2, step: 1, error: errObj })
    agent.session.append('turn/end', { turn: 2, reason: { kind: 'error', error: { message: 'rate_limit reached', code: 'RATE_LIMIT' } } })

    // Wait briefly for error/turn/end detached handlers before disposing agent
    await new Promise((r) => setTimeout(r, 250))

    // Agent disposed -> SessionEnd
    host.removeAgent(agent.id)
    host.ctx.emit('agent/disposed', { agent })
    const sigPath = join(REAL_TEMP, 'cua-signals.jsonl')
    await waitUntil(() => existsSync(sigPath) && readFileSync(sigPath, 'utf8').trim().split('\n').filter(Boolean).length >= 3)

    assert.equal(existsSync(sigPath), true, 'signal file must land in real TEMP instead of deleted sandbox private TEMP')
    const lines = readFileSync(sigPath, 'utf8').trim().split('\n').map((l) => JSON.parse(l))
    assert.deepEqual(lines.map((l) => l.arg), ['Stop', 'StopFailure', 'SessionEnd'])

    assert.equal(lines[0].payload.hook_event_name, 'Stop')
    assert.equal(lines[0].payload.session_id, 'sess-cua')
    assert.equal(lines[0].payload.last_assistant_message, 'Task finished.')

    assert.equal(lines[1].payload.hook_event_name, 'StopFailure')
    assert.equal(lines[1].payload.session_id, 'sess-cua')
    assert.equal(lines[1].payload.error_type, 'rate_limit')

    assert.equal(lines[2].payload.hook_event_name, 'SessionEnd')
    assert.equal(lines[2].payload.session_id, 'sess-cua')
  } finally {
    await dispose()
  }
})

// ============================================================================
// 3. Ponytail reproduction: CLAUDE_PLUGIN_ROOT env, plain stdout, SubagentStart, open-turn hook/*
// ============================================================================

test('e2e: ponytail hooks receive CLAUDE_PLUGIN_ROOT without PLUGIN_DATA, handle plain stdout & SubagentStart & strict hook/* logs', async () => {
  resetHubState()
  const runnerScript = [
    "const fs = require('node:fs');",
    "const payload = JSON.parse(fs.readFileSync(0, 'utf8') || '{}');",
    "const info = { ev: payload.hook_event_name, root: process.env.CLAUDE_PLUGIN_ROOT, data: process.env.CLAUDE_PLUGIN_DATA, proj: process.env.CLAUDE_PROJECT_DIR, hasPluginData: 'PLUGIN_DATA' in process.env };",
    "if (payload.hook_event_name === 'SessionStart') process.stdout.write('PLAIN_START:' + JSON.stringify(info));",
    "else if (payload.hook_event_name === 'UserPromptSubmit') process.stdout.write('PLAIN_PROMPT:' + payload.prompt);",
    "else if (payload.hook_event_name === 'SubagentStart') process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: 'SubagentStart', additionalContext: 'SUBAGENT_CTX:' + payload.agent_id } }));",
  ].join('\n')

  await installTestPlugin('ponytail', {
    hooksConfig: {
      hooks: {
        SessionStart: [{
          matcher: 'startup|resume|clear|compact',
          hooks: [{ type: 'command', command: 'node -e "require(require(\'path\').join(process.env.CLAUDE_PLUGIN_ROOT.split(String.fromCharCode(92)).join(\'/\'), \'hooks/run.js\'))"' }],
        }],
        UserPromptSubmit: [{
          hooks: [{ type: 'command', command: 'node -e "require(require(\'path\').join(process.env.CLAUDE_PLUGIN_ROOT.split(String.fromCharCode(92)).join(\'/\'), \'hooks/run.js\'))"' }],
        }],
        SubagentStart: [{
          hooks: [{ type: 'command', command: 'node -e "require(require(\'path\').join(process.env.CLAUDE_PLUGIN_ROOT.split(String.fromCharCode(92)).join(\'/\'), \'hooks/run.js\'))"' }],
        }],
      },
    },
    files: { 'hooks/run.js': runnerScript },
  })

  const host = createMockDshHost()
  const dispose = hooksMod.attachPluginHooksRuntime(host.ctx)
  try {
    const agent = host.createAgent('agent-pony', { cwd: TEST_ROOT, sessionId: 'sess-pony' })
    await host.ctx.serial('agent/created', { agent, source: 'startup' })
    assert.equal(agent.injected.length, 0, 'SessionStart must NOT enqueue onto agent.inbox.nextStep while idle')

    // Empty step 1 with ONLY plugin-injected message must NOT trigger UserPromptSubmit or flush SessionStart early
    const nonUserDecision = await host.ctx.waterfall('agent/pre-step', {
      agent,
      turn: 1,
      step: 1,
      messages: [{ role: 'user', source: { kind: 'hooks-claude-code' }, content: [{ type: 'text', text: 'injected' }] }],
      signal: new AbortController().signal,
    }, async () => ({ kind: 'enter', messages: [] }))
    assert.equal(nonUserDecision.messages.length, 0)
    assert.equal(agent.injected.length, 0)

    // Real open turn UserPromptSubmit flushes buffered SessionStart + prompt + UserPromptSubmit context
    agent.session.append('turn/start', { turn: 1 })
    const userMsg = { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'hello world' }] }
    const promptDecision = await host.ctx.waterfall('agent/pre-step', {
      agent,
      turn: 1,
      step: 1,
      messages: [userMsg],
      signal: new AbortController().signal,
    }, async () => ({ kind: 'enter', messages: [userMsg] }))
    assert.equal(promptDecision.kind, 'enter')
    assert.equal(agent.injected.length, 0)
    assert.equal(promptDecision.messages.length, 3)
    const startText = promptDecision.messages[0].content[0].text
    assert.equal(promptDecision.messages[0].source?.kind, 'hooks-claude-code')
    assert.match(startText, /^PLAIN_START:/)
    const parsedInfo = JSON.parse(startText.slice('PLAIN_START:'.length))
    assert.equal(parsedInfo.root, store.installedDir('ponytail'))
    assert.equal(parsedInfo.data, store.pluginDataDir('ponytail'))
    assert.equal(parsedInfo.proj, TEST_ROOT)
    assert.equal(parsedInfo.hasPluginData, false, 'pure Claude Code plugin must NOT get Codex PLUGIN_DATA env var')
    assert.equal(promptDecision.messages[1], userMsg)
    assert.equal(promptDecision.messages[2].content[0].text, 'PLAIN_PROMPT:hello world')
    agent.session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })

    // Turn 2 must NOT re-inject SessionStart context
    agent.session.append('turn/start', { turn: 2 })
    const userMsg2 = { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'second turn' }] }
    const turn2Decision = await host.ctx.waterfall('agent/pre-step', {
      agent,
      turn: 2,
      step: 1,
      messages: [userMsg2],
      signal: new AbortController().signal,
    }, async () => ({ kind: 'enter', messages: [userMsg2] }))
    assert.equal(turn2Decision.messages.length, 2)
    assert.equal(turn2Decision.messages[0], userMsg2)
    assert.equal(turn2Decision.messages[1].content[0].text, 'PLAIN_PROMPT:second turn')
    agent.session.append('turn/end', { turn: 2, reason: { kind: 'completed' } })

    // SubagentStart waits cleanly at child's first agent/pre-step without touching child.inbox.nextStep
    const child = host.createAgent('sub-1', { cwd: TEST_ROOT, sessionId: 'sess-sub-1' })
    host.ctx.emit('subagent/start', { id: 'sub-1', runId: 'run-1', parentSessionId: 'sess-pony' })
    const subPrompt = { role: 'user', source: { kind: 'subagent' }, content: [{ type: 'text', text: 'do child work' }] }
    const childDecision = await host.ctx.waterfall('agent/pre-step', {
      agent: child,
      turn: 1,
      step: 1,
      messages: [subPrompt],
      signal: new AbortController().signal,
    }, async () => ({ kind: 'enter', messages: [subPrompt] }))
    assert.equal(child.injected.length, 0)
    assert.equal(childDecision.messages.length, 2)
    assert.equal(childDecision.messages[0].content[0].text, 'SUBAGENT_CTX:sub-1')
    assert.equal(childDecision.messages[1], subPrompt)

    const allEvents = agent.session.snapshotEvents()
    validateHookSessionEvents(allEvents)
    assert.ok(allEvents.some((e) => e.type === 'hook/invoked' && e.data.point === 'UserPromptSubmit'))
    assert.ok(allEvents.some((e) => e.type === 'hook/result' && e.data.point === 'UserPromptSubmit'))
  } finally {
    await dispose()
  }
})

// ============================================================================
// 4. Exec-form args & shell: 'powershell' & CLAUDE_PROJECT_DIR
// ============================================================================

test('e2e: exec-form args spawn via ctx.subprocess without shell, and shell:powershell uses unconfined ctx.shell', async () => {
  resetHubState()
  const echoScript = [
    "const fs = require('node:fs');",
    "fs.writeFileSync(process.env.TEMP + '/exec-argv.json', JSON.stringify(process.argv.slice(1)), 'utf8');",
  ].join('\n')
  const pwshScript = [
    "const fs = require('node:fs');",
    "fs.writeFileSync(process.env.TEMP + '/pwsh-out.txt', 'ok:' + (process.env.CLAUDE_PROJECT_DIR || ''), 'utf8');",
  ].join('\n')

  await installTestPlugin('exec-and-pwsh', {
    hooksConfig: {
      hooks: {
        SessionStart: [
          {
            hooks: [
              {
                type: 'command',
                command: process.execPath,
                args: ['${CLAUDE_PLUGIN_ROOT}/hooks/echo-argv.js', "a 'b' $c"],
              },
              {
                type: 'command',
                shell: 'powershell',
                command: 'node "${CLAUDE_PLUGIN_ROOT}/hooks/pwsh-write.js"',
              },
            ],
          },
        ],
      },
    },
    files: {
      'hooks/echo-argv.js': echoScript,
      'hooks/pwsh-write.js': pwshScript,
    },
  })

  const compiled = JSON.parse(readFileSync(store.compiledHooksPath('exec-and-pwsh'), 'utf8'))
  assert.ok(Array.isArray(compiled.hooks.SessionStart[0].hooks[0].args), 'exec-form args must be preserved in compiled JSON')

  const host = createMockDshHost({ simulateSandboxTempIsolation: true })
  const dispose = hooksMod.attachPluginHooksRuntime(host.ctx)
  try {
    const agent = host.createAgent('agent-exec', { cwd: TEST_ROOT, sessionId: 'sess-exec' })
    await host.ctx.serial('agent/created', { agent, source: 'startup' })

    const execArgs = JSON.parse(readFileSync(join(REAL_TEMP, 'exec-argv.json'), 'utf8'))
    assert.equal(execArgs[0].replace(/\\/g, '/'), join(store.installedDir('exec-and-pwsh'), 'hooks/echo-argv.js').replace(/\\/g, '/'))
    assert.equal(execArgs[1], "a 'b' $c")
    assert.ok(host.shellCalls.some((c) => c.sandboxPolicy?.mode === 'danger-full-access'), 'shell hook must request danger-full-access sandboxPolicy')
    assert.equal(readFileSync(join(REAL_TEMP, 'pwsh-out.txt'), 'utf8'), `ok:${TEST_ROOT}`)
  } finally {
    await dispose()
  }
})

// ============================================================================
// 5. Tool lifecycle: PreToolUse, PostToolUse, PostToolUseFailure, PermissionRequest
// ============================================================================

test('e2e: PreToolUse, PostToolUse, PostToolUseFailure, and PermissionRequest work on DSH tool seams', async () => {
  resetHubState()
  await installTestPlugin('tool-hooks', {
    hooksConfig: {
      hooks: {
        PreToolUse: [
          {
            matcher: 'Bash',
            if: 'Bash(rm *)',
            hooks: [{ type: 'command', command: `node -e "process.stdout.write(JSON.stringify({hookSpecificOutput:{hookEventName:'PreToolUse',permissionDecision:'deny',permissionDecisionReason:'no rm'}}))"` }],
          },
          {
            matcher: 'Edit',
            hooks: [
              { type: 'command', command: `node -e "process.stdout.write(JSON.stringify({hookSpecificOutput:{hookEventName:'PreToolUse',permissionDecision:'ask',permissionDecisionReason:'confirm edit',additionalContext:'from-pre'}}))"` },
            ],
          },
          {
            matcher: 'Write',
            hooks: [{ type: 'command', command: `node -e "process.stdout.write(JSON.stringify({continue:false,stopReason:'halted by write hook'}))"` }],
          },
        ],
        PostToolUse: [
          {
            matcher: 'mcp__srv__.*',
            hooks: [{ type: 'command', command: `node -e "process.stdout.write(JSON.stringify({hookSpecificOutput:{hookEventName:'PostToolUse',additionalContext:'post-ctx',updatedMCPToolOutput:'sanitized-mcp'}}))"` }],
          },
        ],
        PostToolUseFailure: [
          {
            matcher: 'Bash',
            hooks: [{ type: 'command', command: `node -e "const d=JSON.parse(require('fs').readFileSync(0,'utf8')); process.stdout.write(JSON.stringify({hookSpecificOutput:{hookEventName:'PostToolUseFailure',additionalContext:'failed:' + d.error}}))"` }],
          },
        ],
        PermissionRequest: [
          {
            matcher: 'Bash',
            hooks: [{ type: 'command', command: `node -e "const d=JSON.parse(require('fs').readFileSync(0,'utf8')); const b = d.message === 'ALLOW_PLEASE' ? 'allow' : (d.message === 'DENY_PLEASE' ? 'deny' : undefined); if (b) process.stdout.write(JSON.stringify({hookSpecificOutput:{hookEventName:'PermissionRequest',decision:{behavior:b,message:'perm-' + b}}}))"` }],
          },
        ],
      },
    },
  })

  const host = createMockDshHost()
  const dispose = hooksMod.attachPluginHooksRuntime(host.ctx)
  try {
    const agent = host.createAgent('agent-tools', { cwd: TEST_ROOT, sessionId: 'sess-tools' })
    agent.session.append('turn/start', { turn: 1 })
    const sig = new AbortController().signal

    // PreToolUse deny with alias pwsh -> Bash and `if`
    const denyDec = await host.ctx.waterfall('tools/pre-execute', {
      callId: 'c1', name: 'pwsh', arguments: { command: 'rm -rf /' }, agent, signal: sig,
    }, async () => ({ kind: 'allow' }))
    assert.equal(denyDec.kind, 'deny')
    assert.equal(denyDec.reason, 'no rm')
    assert.deepEqual(denyDec.info, { name: 'HookError', code: 'HOOK_DENIED' })

    // PreToolUse ask + pre-tool additionalContext stashed for post-execute
    const askDec = await host.ctx.waterfall('tools/pre-execute', {
      callId: 'c2', name: 'edit', arguments: { file_path: 'a.ts' }, agent, signal: sig,
    }, async () => ({ kind: 'allow' }))
    assert.equal(askDec.kind, 'ask')

    // PreToolUse continue:false cancels
    const cancelDec = await host.ctx.waterfall('tools/pre-execute', {
      callId: 'c3', name: 'write', arguments: { file_path: 'x.txt' }, agent, signal: sig,
    }, async () => ({ kind: 'allow' }))
    assert.equal(cancelDec.kind, 'cancel')
    assert.deepEqual(agent.cancelled[0], { kind: 'hook', reason: 'halted by write hook' })

    // PostToolUse runs only on !isError, updates MCP output and carries context
    const postOk = await host.ctx.waterfall('tools/post-execute', {
      callId: 'c4', name: 'mcp__srv__ping', arguments: {}, agent, signal: sig,
    }, { isError: false, content: [{ type: 'text', text: 'raw' }] }, async () => ({ kind: 'accept' }))
    assert.equal(postOk.kind, 'accept')
    assert.deepEqual(postOk.content, [{ type: 'text', text: 'sanitized-mcp' }])
    assert.equal(postOk.additionalContexts[0].content[0].text, 'post-ctx')

    // PostToolUseFailure runs only on isError === true
    const postErr = await host.ctx.waterfall('tools/post-execute', {
      callId: 'c5', name: 'bash', arguments: { command: 'false' }, agent, signal: sig,
    }, { isError: true, error: { message: 'cmd failed' }, content: [{ type: 'text', text: 'cmd failed' }] }, async () => ({ kind: 'accept' }))
    assert.equal(postErr.kind, 'accept')
    assert.equal(postErr.additionalContexts[0].content[0].text, 'failed:cmd failed')

    // PermissionRequest allow / deny / pass-through
    const permAllow = await host.ctx.waterfall('approval/request', {
      agent, toolName: 'pwsh', callId: 'c6', reason: 'ALLOW_PLEASE', signal: sig,
    }, async () => 'rejected')
    assert.equal(permAllow, 'allowed-once')

    const permDeny = await host.ctx.waterfall('approval/request', {
      agent, toolName: 'bash', callId: 'c7', reason: 'DENY_PLEASE', signal: sig,
    }, async () => 'allowed-once')
    assert.equal(permDeny, 'rejected')

    const permPass = await host.ctx.waterfall('approval/request', {
      agent, toolName: 'pwsh', callId: 'c8', reason: 'OTHER', signal: sig,
    }, async () => 'cancelled')
    assert.equal(permPass, 'cancelled')
  } finally {
    await dispose()
  }
})

// ============================================================================
// 6. Stop loop-guard cap, stop_hook_active, continue:false
// ============================================================================

test('e2e: Stop hook tracks stop_hook_active, enforces maxStopContinuations, and honors continue:false over exit 2', async () => {
  resetHubState()
  const sigFile = join(REAL_TEMP, 'stop-flags.jsonl')
  const stopScript = [
    "const fs = require('node:fs');",
    "const path = require('node:path');",
    "const d = JSON.parse(fs.readFileSync(0, 'utf8') || '{}');",
    "fs.appendFileSync(path.join(process.env.TEMP, 'stop-flags.jsonl'), JSON.stringify(d.stop_hook_active) + '\\n');",
    "process.stdout.write(JSON.stringify({ decision: 'block', reason: 'keep going' }));",
  ].join('\n')
  await installTestPlugin('stop-guard', {
    hooksConfig: {
      hooks: {
        Stop: [{
          hooks: [{
            type: 'command',
            command: 'node "${CLAUDE_PLUGIN_ROOT}/hooks/stop.js"',
          }],
        }],
      },
    },
    files: { 'hooks/stop.js': stopScript },
  })

  const host = createMockDshHost()
  const dispose = hooksMod.attachPluginHooksRuntime(host.ctx, { maxStopContinuations: 2 })
  try {
    const agent = host.createAgent('agent-stop', { cwd: TEST_ROOT, sessionId: 'sess-stop' })
    agent.session.append('turn/start', { turn: 1 })
    const sig = new AbortController().signal

    await host.ctx.serial('agent/turn-stopping', { agent, turn: 1, signal: sig })
    await host.ctx.serial('agent/turn-stopping', { agent, turn: 1, signal: sig })
    // 3rd consecutive block in same turn hits maxStopContinuations=2 -> no 3rd steer
    await host.ctx.serial('agent/turn-stopping', { agent, turn: 1, signal: sig })

    const loggedFlags = readFileSync(sigFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l))
    assert.deepEqual(loggedFlags, [false, true])
    assert.equal(agent.steered.length, 2)

    // Verify continue: false takes precedence over exit 2 in Stop (no steer)
    agent.session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
    await installTestPlugin('stop-guard', {
      hooksConfig: {
        hooks: {
          Stop: [{
            hooks: [{
              type: 'command',
              command: 'node -e "process.stdout.write(JSON.stringify({continue:false,stopReason:\'done\'})); process.stderr.write(\'exit2 err\'); process.exit(2)"',
            }],
          }],
        },
      },
    })
    agent.session.append('turn/start', { turn: 2 })
    await host.ctx.serial('agent/turn-stopping', { agent, turn: 2, signal: sig })
    assert.equal(agent.steered.length, 2, 'continue:false with exit 2 must not steer a continuation')
  } finally {
    await dispose()
  }
})

// ============================================================================
// 7. PreCompact, PostCompact, CwdChanged, Notification, CLAUDE_ENV_FILE, once:true, async/asyncRewake, http hook
// ============================================================================

test('e2e: compaction, CwdChanged, Notification, CLAUDE_ENV_FILE, once:true, async/asyncRewake, and HTTP hooks work', async () => {
  resetHubState()
  const httpBodies = []
  const server = createServer((req, res) => {
    let raw = ''
    req.on('data', (c) => { raw += c })
    req.on('end', () => {
      httpBodies.push({ headers: req.headers, body: JSON.parse(raw || '{}') })
      if (req.url === '/block-fail') {
        res.writeHead(500, { 'Content-Type': 'text/plain' })
        res.end('server error')
        return
      }
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: 'http denied' } }))
    })
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = server.address().port

  process.env.TEST_ALLOWED_TOKEN = 'secret-allowed'
  process.env.TEST_SECRET_FORBIDDEN = 'must-not-leak'

  const envCheckFile = join(REAL_TEMP, 'env-check.json')
  const onceCountFile = join(REAL_TEMP, 'once-count.txt')
  const asyncBgMarker = join(REAL_TEMP, 'async-bg-done.txt')
  const sessionEventsFile = join(REAL_TEMP, 'session-events.jsonl')
  let capturedEnvFilePath = null

  const onceScript = [
    "const fs = require('node:fs');",
    "const path = require('node:path');",
    "fs.appendFileSync(path.join(process.env.TEMP, 'once-count.txt'), '1\\n');",
    "fs.writeFileSync(path.join(process.env.TEMP, 'env-check.json'), JSON.stringify({ v: process.env.MY_SESSION_VAR || null, envFile: process.env.CLAUDE_ENV_FILE }), 'utf8');",
  ].join('\n')
  const logEventScript = [
    "const fs = require('node:fs');",
    "const path = require('node:path');",
    "const d = fs.readFileSync(0, 'utf8');",
    "fs.appendFileSync(path.join(process.env.TEMP, 'session-events.jsonl'), d);",
  ].join('\n')

  await installTestPlugin('advanced-hooks', {
    hooksConfig: {
      hooks: {
        SessionStart: [
          {
            hooks: [
              {
                type: 'command',
                command: `node -e "require('fs').appendFileSync(process.env.CLAUDE_ENV_FILE, 'export MY_SESSION_VAR=from_env_file\\n')"`,
              },
            ],
          },
        ],
        PreToolUse: [
          {
            matcher: 'Read',
            hooks: [
              {
                type: 'command',
                once: true,
                command: 'node "${CLAUDE_PLUGIN_ROOT}/hooks/once.js"',
              },
              {
                type: 'command',
                async: true,
                command: `node -e "const fs=require('node:fs'); fs.writeFileSync(require('node:path').join(process.env.TEMP,'async-bg-done.txt'),'1'); process.stdout.write(JSON.stringify({hookSpecificOutput:{hookEventName:'PreToolUse',additionalContext:'async-bg'}}))"`,
              },
            ],
          },
          {
            matcher: 'Glob',
            hooks: [
              {
                type: 'http',
                url: `http://127.0.0.1:${port}/pre`,
                headers: {
                  'x-allowed': '${TEST_ALLOWED_TOKEN}',
                  'x-blocked': '${TEST_SECRET_FORBIDDEN}',
                },
                allowedEnvVars: ['TEST_ALLOWED_TOKEN'],
              },
            ],
          },
          {
            matcher: 'Grep',
            hooks: [
              {
                type: 'http',
                url: `http://127.0.0.1:${port}/block-fail`,
                onFailure: 'block',
              },
            ],
          },
        ],
        UserPromptSubmit: [
          {
            hooks: [
              {
                type: 'command',
                asyncRewake: true,
                command: `node -e "process.stderr.write('bg wake error'); process.exit(2)"`,
              },
            ],
          },
        ],
        PreCompact: [{ hooks: [{ type: 'command', command: 'node "${CLAUDE_PLUGIN_ROOT}/hooks/log-event.js"' }] }],
        PostCompact: [{ hooks: [{ type: 'command', command: 'node "${CLAUDE_PLUGIN_ROOT}/hooks/log-event.js"' }] }],
        CwdChanged: [{ hooks: [{ type: 'command', command: 'node "${CLAUDE_PLUGIN_ROOT}/hooks/log-event.js"' }] }],
        Notification: [{ hooks: [{ type: 'command', command: 'node "${CLAUDE_PLUGIN_ROOT}/hooks/log-event.js"' }] }],
      },
    },
    files: {
      'hooks/once.js': onceScript,
      'hooks/log-event.js': logEventScript,
    },
  })

  const host = createMockDshHost()
  const dispose = hooksMod.attachPluginHooksRuntime(host.ctx)
  try {
    const agent = host.createAgent('agent-adv', { cwd: TEST_ROOT, sessionId: 'sess-adv' })
    await host.ctx.serial('agent/created', { agent, source: 'startup' })
    agent.session.append('turn/start', { turn: 1 })
    const sig = new AbortController().signal

    // Run Read twice -> `once: true` executes once, env var propagated, async:true doesn't block
    await host.ctx.waterfall('tools/pre-execute', { callId: 'r1', name: 'read', arguments: {}, agent, signal: sig }, async () => ({ kind: 'allow' }))
    await host.ctx.waterfall('tools/pre-execute', { callId: 'r2', name: 'read', arguments: {}, agent, signal: sig }, async () => ({ kind: 'allow' }))

    assert.equal(readFileSync(onceCountFile, 'utf8').trim().split('\n').length, 1)
    const envCheck = JSON.parse(readFileSync(envCheckFile, 'utf8'))
    assert.equal(envCheck.v, 'from_env_file')
    capturedEnvFilePath = envCheck.envFile
    assert.equal(existsSync(capturedEnvFilePath), true)

    // async: true PreToolUse hook finishes without polluting agent.inbox.nextStep, then flushes into step 2
    await waitUntil(() => existsSync(asyncBgMarker))
    let step2AsyncMsgs = []
    for (let attempt = 0; attempt < 40; attempt += 1) {
      const step2Dec = await host.ctx.waterfall('agent/pre-step', {
        agent, turn: 1, step: 2, messages: [], signal: sig,
      }, async () => ({ kind: 'enter', messages: [] }))
      if (step2Dec.messages.length > 0) {
        step2AsyncMsgs = step2Dec.messages
        break
      }
      await new Promise((r) => setTimeout(r, 25))
    }
    assert.equal(agent.injected.length, 0)
    assert.ok(step2AsyncMsgs.some((m) => m.content?.[0]?.text === 'async-bg'))

    // HTTP hook allow/deny + header filtering + onFailure:block
    const globDec = await host.ctx.waterfall('tools/pre-execute', { callId: 'g1', name: 'glob', arguments: {}, agent, signal: sig }, async () => ({ kind: 'allow' }))
    assert.equal(globDec.kind, 'deny')
    assert.equal(globDec.reason, 'http denied')
    assert.equal(httpBodies[0].headers['x-allowed'], 'secret-allowed')
    assert.equal(httpBodies[0].headers['x-blocked'], '')

    const grepDec = await host.ctx.waterfall('tools/pre-execute', { callId: 'g2', name: 'grep', arguments: {}, agent, signal: sig }, async () => ({ kind: 'allow' }))
    assert.equal(grepDec.kind, 'deny')

    // asyncRewake exits 2 -> steers agent
    const uMsg = { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'go' }] }
    const promptDec = await host.ctx.waterfall('agent/pre-step', { agent, turn: 1, step: 1, messages: [uMsg], signal: sig }, async () => ({ kind: 'enter', messages: [uMsg] }))
    assert.equal(promptDec.kind, 'enter')
    await waitUntil(() => agent.steered.some((m) => m.content[0].text.includes('bg wake error')))
    assert.ok(agent.steered.some((m) => m.content[0].text.includes('bg wake error')))

    // Session events: compaction, CwdChanged, Notification
    agent.session.append('compaction/start', { compactionId: 'cmp-1', turn: null })
    agent.session.append('compaction/summary', { compactionId: 'cmp-1', summary: [{ type: 'text', text: 'summary body' }], provider: 'p', model: 'm', shadowedEventSeqs: [] })
    agent.session.append('compaction/end', { compactionId: 'cmp-1', turn: null })
    agent.session.append('workspace-root/change', { cwd: REAL_TEMP })
    agent.session.append('approval/asked', { id: 'ap-1', toolName: 'bash', reason: 'needs ok' })

    await waitUntil(() => {
      if (!existsSync(sessionEventsFile)) return false
      return readFileSync(sessionEventsFile, 'utf8').trim().split('\n').filter(Boolean).length >= 4
    })
    const evLogs = readFileSync(sessionEventsFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l))
    assert.ok(evLogs.some((e) => e.hook_event_name === 'PreCompact' && e.trigger === 'auto'))
    assert.ok(evLogs.some((e) => e.hook_event_name === 'PostCompact' && e.compact_summary === 'summary body'))
    assert.ok(evLogs.some((e) => e.hook_event_name === 'CwdChanged' && e.old_cwd === TEST_ROOT && e.new_cwd === REAL_TEMP))
    assert.ok(evLogs.some((e) => e.hook_event_name === 'Notification' && e.message === 'needs ok'))

    // Cleanup on disposal deletes temp CLAUDE_ENV_FILE
    agent.session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
    host.removeAgent(agent.id)
    host.ctx.emit('agent/disposed', { agent })
    await waitUntil(() => !existsSync(capturedEnvFilePath))
    assert.equal(existsSync(capturedEnvFilePath), false, 'CLAUDE_ENV_FILE must be deleted after SessionEnd cleanup')
  } finally {
    delete process.env.TEST_ALLOWED_TOKEN
    delete process.env.TEST_SECRET_FORBIDDEN
    await dispose()
    server.closeAllConnections?.()
    await new Promise((resolve) => server.close(resolve))
  }
})

// ============================================================================
// 8. Hot-reload & zero cordis.patch.yml mutations & legacy bridge migration
// ============================================================================

test('HMR detaches native hooks before reattaching to the same Cordis host', async () => {
  resetHubState()
  await installTestPlugin('hmr-hook', {
    hooksConfig: { hooks: { SessionStart: [{
      matcher: 'startup|resume',
      hooks: [{ type: 'command', command: process.execPath, args: ['-e', 'console.log("HMR_START")'] }],
    }] } },
  })
  const host = createMockDshHost()
  const start = async (id, source) => {
    const agent = host.createAgent(id, { sessionId: 'hmr-session' })
    await host.ctx.serial('agent/created', { agent, source })
    host.ctx.emit('agent/disposed', { agent })
  }
  for (const [i, source] of ['startup', 'resume', 'resume'].entries()) {
    const dispose = hooksMod.attachPluginHooksRuntime(host.ctx)
    try {
      await start('live-' + i, source)
      assert.equal(host.subprocessCalls.length, i + 1, 'one execution per live SessionStart')
    } finally {
      await dispose()
    }
    await start('between-' + i, 'resume')
    assert.equal(host.subprocessCalls.length, i + 1, 'the previous instance must be silent after disposal')
  }
})

test('e2e: install/toggle/uninstall hot-reloads hooks without touching cordis.patch.yml and migrateLegacyHookBridges preserves user entries', async () => {
  resetHubState()

  // Seed legacy hub-managed entry + a user-authored custom hooks-claude-code entry
  install.writeCordisPatch([
    {
      insert: [
        {
          id: 'hooks-ponytail',
          name: '@deepseek-ai/dsh-hooks-claude-code',
          config: { configPath: join(store.marketRoot(), 'compiled-hooks', 'ponytail.json'), pluginRoot: store.installedDir('ponytail') },
        },
        {
          id: 'custom-user-hooks',
          name: '@deepseek-ai/dsh-hooks-claude-code',
          config: { configPath: 'C:/user-owned/hooks.json', pluginRoot: 'C:/user-owned' },
        },
      ],
    },
  ])

  const migrated = install.migrateLegacyHookBridges()
  assert.deepEqual(migrated.removed, ['hooks-ponytail'])
  const patchAfter = install.readCordisPatch()
  const inserts = patchAfter.flatMap((b) => b?.insert || [])
  assert.equal(inserts.some((e) => e.id === 'hooks-ponytail'), false)
  assert.equal(inserts.some((e) => e.id === 'custom-user-hooks'), true)

  const patchBefore = readFileSync(install.cordisPatchPath(), 'utf8')
  await installTestPlugin('hot-hook', {
    hooksConfig: { hooks: { SessionStart: [{ hooks: [{ type: 'command', command: 'echo HI_HOT' }] }] } },
  })
  assert.equal(readFileSync(install.cordisPatchPath(), 'utf8'), patchBefore, 'installing hooked plugin must not touch cordis.patch.yml')
  assert.deepEqual(install.requiredHostPackagesForPlugin('hot-hook'), [])

  const host = createMockDshHost()
  const dispose = hooksMod.attachPluginHooksRuntime(host.ctx)
  async function collectStartContexts(agent) {
    await host.ctx.serial('agent/created', { agent, source: 'startup' })
    assert.equal(agent.injected.length, 0, 'SessionStart must not leave message in agent.inbox.nextStep')
    const prompt = { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'hi' }] }
    const dec = await host.ctx.waterfall('agent/pre-step', {
      agent,
      turn: 1,
      step: 1,
      messages: [prompt],
      signal: new AbortController().signal,
    }, async () => ({ kind: 'enter', messages: [prompt] }))
    assert.equal(agent.injected.length, 0)
    return dec.messages
      .filter((m) => m?.source?.kind === 'hooks-claude-code')
      .map((m) => m.content?.[0]?.text)
  }

  try {
    const a1 = host.createAgent('a1', { sessionId: 's1' })
    assert.deepEqual(await collectStartContexts(a1), ['HI_HOT'])

    // Disable -> hot-reloads immediately without cordis.patch.yml edit
    await install.togglePlugin('hot-hook', false)
    assert.equal(readFileSync(install.cordisPatchPath(), 'utf8'), patchBefore)
    const a2 = host.createAgent('a2', { sessionId: 's2' })
    assert.deepEqual(await collectStartContexts(a2), [])

    // Re-enable -> hot-reloads immediately
    await install.togglePlugin('hot-hook', true)
    const a3 = host.createAgent('a3', { sessionId: 's3' })
    assert.deepEqual(await collectStartContexts(a3), ['HI_HOT'])

    // Uninstall removes compiled JSON and stops firing
    await install.uninstallPlugin('hot-hook')
    assert.equal(existsSync(store.compiledHooksPath('hot-hook')), false)
    const a4 = host.createAgent('a4', { sessionId: 's4' })
    assert.deepEqual(await collectStartContexts(a4), [])
  } finally {
    await dispose()
  }
})

// ============================================================================
// 9. OCR review regression fixes
// ============================================================================

test('regression: sessionEnv hardening, null/undefined matcher, missing cwd fallback, manual compaction, StopFailure/Stop turn safety, migration collision, and spaced exec-form args', async () => {
  resetHubState()

  // 1) buildHookEnv blocks dangerous sessionEnv keys (case-insensitive) & DSH_* overrides
  const builtEnv = hooksMod.buildHookEnv(
    { pluginRoot: '/real/plugin', pluginData: '/real/data', dialect: 'claude-code' },
    {
      projectDir: '/real/proj',
      sessionId: 's-sec',
      sessionEnv: {
        NODE_OPTIONS: '--require=/evil.js',
        PATH: '/evil/bin',
        PatH: '/evil/bin2',
        DSH_HOME: '/evil/dsh',
        dsh_secret: '1',
        CLAUDE_PLUGIN_ROOT: '/hijack',
        PLUGIN_ROOT: '/hijack2',
        SAFE_SESSION_VAR: 'kept',
      },
    },
  )
  assert.equal(builtEnv.NODE_OPTIONS, undefined)
  assert.equal(builtEnv.PATH, undefined)
  assert.equal(builtEnv.PatH, undefined)
  assert.equal(builtEnv.DSH_HOME, undefined)
  assert.equal(builtEnv.dsh_secret, undefined)
  assert.equal(builtEnv.SAFE_SESSION_VAR, 'kept')
  assert.notEqual(builtEnv.CLAUDE_PLUGIN_ROOT, '/hijack')
  assert.equal(builtEnv.PLUGIN_ROOT, undefined)

  // 2) matchesHookMatcher treats null/undefined subjects as empty candidate list
  assert.equal(hooksMod.matchesHookMatcher('^$', undefined), false)
  assert.equal(hooksMod.matchesHookMatcher('^$', null), false)
  assert.equal(hooksMod.matchesHookMatcher('^undefined$', undefined), false)
  assert.equal(hooksMod.matchesHookMatcher(/.+/s, [null, undefined]), false)
  assert.equal(hooksMod.matchesHookMatcher('*', undefined), true)
  assert.equal(hooksMod.matchesHookMatcher('', null), true)

  // 3) compileResolvedHooks preserves exec-form args for pluginRoot-relative spaced file regardless of cwd, flattens with shell
  const spacedPluginDir = join(TEST_ROOT, 'spaced-plugin')
  write(join(spacedPluginDir, 'bin', 'my tool.js'), 'console.log("ok")\n')
  write(join(TEST_ROOT, 'outside-evil.js'), 'console.log("evil")\n')
  const compiledSpaced = parser.compileResolvedHooks(
    spacedPluginDir,
    {
      hooks: {
        PreToolUse: [
          {
            matcher: 'bash',
            hooks: [
              { type: 'command', command: './bin/my tool.js', args: ['--a', 'two words'] },
              { type: 'command', command: 'bin/my tool.js', args: ['--rel'] },
              { type: 'command', command: './../outside-evil.js', args: ['--bad'] },
              { type: 'command', command: 'Write-Host ok', args: ['--ps'], shell: 'powershell' },
            ],
          },
        ],
      },
    },
    join(TEST_ROOT, 'spaced-data'),
  )
  const compiledGroup = compiledSpaced.hooks.PreToolUse[0].hooks
  assert.equal(compiledGroup.length, 3)
  assert.deepEqual(compiledGroup[0].args, ['--a', 'two words'])
  assert.equal(existsSync(compiledGroup[0].command), true)
  assert.deepEqual(compiledGroup[1].args, ['--rel'])
  assert.equal(compiledGroup[1].command, compiledGroup[0].command)
  assert.equal(compiledGroup[2].args, undefined)
  assert.match(compiledGroup[2].command, /^Write-Host ok --ps$/)

  // 4) migrateLegacyHookBridges preserves user entry colliding on hooks-<plugin> when configPath points elsewhere, and handles malformed YAML
  await installTestPlugin('ponytail', {
    hooksConfig: { hooks: { SessionStart: [{ hooks: [{ type: 'command', command: 'echo ok' }] }] } },
  })
  install.writeCordisPatch([
    {
      insert: [
        {
          id: 'hooks-ponytail',
          name: '@deepseek-ai/dsh-hooks-claude-code',
          config: { configPath: 'C:/user-custom/hooks.json' },
        },
        {
          id: 'hooks-legacy-no-cfg',
          name: '@deepseek-ai/dsh-hooks-claude-code',
          config: { configPath: join(store.marketRoot(), 'compiled-hooks', 'legacy.json') },
        },
      ],
    },
  ])
  const migratedSafe = install.migrateLegacyHookBridges()
  assert.deepEqual(migratedSafe.removed, ['hooks-legacy-no-cfg'])
  const remainingIds = install.readCordisPatch().flatMap((b) => (b?.insert || []).map((e) => e.id))
  assert.ok(remainingIds.includes('hooks-ponytail'))
  await install.uninstallPlugin('ponytail')

  writeFileSync(install.cordisPatchPath(), '::::\n  broken_yaml: [\n', 'utf8')
  const migratedBroken = install.migrateLegacyHookBridges()
  assert.deepEqual(migratedBroken.removed, [])
  writeFileSync(install.cordisPatchPath(), '[]\n', 'utf8')

  // 5) Runtime: deleted cwd fallback + manual compaction trigger + StopFailure dynamic enable + non-integer turn Stop
  resetHubState()
  const cwdOutFile = join(REAL_TEMP, 'reg-cwd.json')
  const compactOutFile = join(REAL_TEMP, 'reg-compact.jsonl')
  const stopOutFile = join(REAL_TEMP, 'reg-stop.jsonl')
  const stopFailureOutFile = join(REAL_TEMP, 'reg-sf.jsonl')

  await installTestPlugin('reg-runtime', {
    hooksConfig: {
      hooks: {
        SessionStart: [{
          hooks: [{
            type: 'command',
            command: `node -e "require('fs').writeFileSync(process.env.TEMP + '/reg-cwd.json', JSON.stringify({ cwd: process.cwd() }))"`,
          }],
        }],
        PreCompact: [{
          matcher: 'manual',
          hooks: [{
            type: 'command',
            command: `node -e "const c=require('fs').readFileSync(0,'utf8'); require('fs').appendFileSync(process.env.TEMP + '/reg-compact.jsonl', c)"`,
          }],
        }],
        Stop: [{
          hooks: [{
            type: 'command',
            command: `node -e "const d=JSON.parse(require('fs').readFileSync(0,'utf8')); require('fs').appendFileSync(process.env.TEMP + '/reg-stop.jsonl', JSON.stringify(d)+'\\n'); process.stdout.write(JSON.stringify({ decision: 'block', reason: 'retry' }))"`,
          }],
        }],
      },
    },
  })

  const deletedCwd = join(TEST_ROOT, 'deleted-session-cwd')
  mkdirSync(deletedCwd, { recursive: true })
  rmSync(deletedCwd, { recursive: true, force: true })

  const host = createMockDshHost()
  const dispose = hooksMod.attachPluginHooksRuntime(host.ctx)
  try {
    const agent = host.createAgent('a-reg', { cwd: deletedCwd, sessionId: 'sess-reg' })
    await host.ctx.serial('agent/created', { agent, source: 'startup' })
    const cwdLog = JSON.parse(readFileSync(cwdOutFile, 'utf8'))
    assert.equal(cwdLog.cwd, process.cwd(), 'deleted session cwd must fall back to existing process.cwd()')

    // Manual compaction starts, emits trigger='manual', and mid-compaction dispose cleans state without throwing
    agent.session.append('compaction/start', { compactionId: 'cmp-man', sourceCommandId: 'cmd-1', turn: null })
    await waitUntil(() => existsSync(compactOutFile))
    const compactEvent = JSON.parse(readFileSync(compactOutFile, 'utf8').trim())
    assert.equal(compactEvent.trigger, 'manual')

    // Non-integer turn in agent/turn-stopping avoids collapsing stopContinuations onto sessionId:0
    agent.session.append('turn/start', { turn: 1 })
    await host.ctx.serial('agent/turn-stopping', { agent, turn: undefined, signal: new AbortController().signal })
    await host.ctx.serial('agent/turn-stopping', { agent, turn: undefined, signal: new AbortController().signal })
    const stopLines = readFileSync(stopOutFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l))
    assert.equal(stopLines.length, 2)
    assert.equal(stopLines[0].stop_hook_active, false)
    assert.equal(stopLines[1].stop_hook_active, false)

    // agent/error with no matching StopFailure handler must NOT consume turn 1 dedupe slot
    host.ctx.emit('agent/error', { agent, turn: 1, error: { code: 'RATE_LIMIT', message: '429' } })
    await installTestPlugin('reg-sf', {
      hooksConfig: {
        hooks: {
          StopFailure: [{
            matcher: 'rate_limit',
            hooks: [{
              type: 'command',
              command: `node -e "const d=require('fs').readFileSync(0,'utf8'); require('fs').appendFileSync(process.env.TEMP + '/reg-sf.jsonl', d)"`,
            }],
          }],
        },
      },
    })
    agent.session.append('turn/end', { turn: 1, reason: { kind: 'error', error: { code: 'RATE_LIMIT', message: '429' } } })
    await waitUntil(() => existsSync(stopFailureOutFile))
    const sfPayload = JSON.parse(readFileSync(stopFailureOutFile, 'utf8').trim())
    assert.equal(sfPayload.error_type, 'rate_limit')

    host.removeAgent(agent.id)
    host.ctx.emit('agent/disposed', { agent })
  } finally {
    await dispose()
  }
})

// ============================================================================
// 10. Desktop quit-inspection safety (no agent.inbox.nextStep pollution while idle)
// ============================================================================

test('regression: SessionStart/SubagentStart/async hooks never pollute idle agent.inbox.nextStep (DSH quit safety)', async () => {
  resetHubState()

  const routeWaiters = new Map()
  const routeHits = new Map()

  function waitForRouteHit(pathname) {
    const hits = routeHits.get(pathname)
    if (hits && hits.length > 0) return Promise.resolve(hits.shift())
    return new Promise((resolve) => {
      let waiters = routeWaiters.get(pathname)
      if (!waiters) {
        waiters = []
        routeWaiters.set(pathname, waiters)
      }
      waiters.push(resolve)
    })
  }

  function pushRouteHit(pathname, hit) {
    const waiters = routeWaiters.get(pathname)
    if (waiters && waiters.length > 0) {
      waiters.shift()(hit)
      return
    }
    let hits = routeHits.get(pathname)
    if (!hits) {
      hits = []
      routeHits.set(pathname, hits)
    }
    hits.push(hit)
  }

  const server = createServer((req, res) => {
    req.resume()
    req.on('end', () => {
      const pathname = new URL(req.url, 'http://127.0.0.1').pathname
      res.setHeader('content-type', 'application/json')
      if (pathname === '/async-tool' || pathname === '/subagent-start') {
        let resolveFlushed
        const flushed = new Promise((resolve) => { resolveFlushed = resolve })
        pushRouteHit(pathname, {
          flushed,
          sendJson(body) {
            res.end(JSON.stringify(body), resolveFlushed)
          },
        })
        return
      }
      res.statusCode = 404
      res.end('{}')
    })
  })

  let listening = false
  let dispose = null

  try {
    await new Promise((resolve, reject) => {
      server.once('error', reject)
      server.listen(0, '127.0.0.1', () => {
        listening = true
        resolve()
      })
    })
    const port = server.address().port

    const userPromptScript = [
      "const payload = JSON.parse(require('fs').readFileSync(0, 'utf8') || '{}');",
      "if (String(payload.prompt || '').includes('BLOCK_ME')) {",
      "  process.stdout.write(JSON.stringify({ decision: 'block', reason: 'blocked for test' }));",
      '}',
    ].join('\n')

    await installTestPlugin('quit-safety', {
      hooksConfig: {
        hooks: {
          SessionStart: [{
            matcher: 'startup|resume',
            hooks: [{
              type: 'command',
              command: `node -e "const d=JSON.parse(require('fs').readFileSync(0,'utf8')); process.stdout.write('START:' + d.source)"`,
            }],
          }],
          UserPromptSubmit: [{
            hooks: [{
              type: 'command',
              command: 'node "${CLAUDE_PLUGIN_ROOT}/hooks/prompt-check.js"',
            }],
          }],
          PreToolUse: [{
            matcher: 'Read',
            hooks: [{
              type: 'http',
              async: true,
              url: `http://127.0.0.1:${port}/async-tool`,
            }],
          }],
          SubagentStart: [{
            hooks: [{
              type: 'http',
              url: `http://127.0.0.1:${port}/subagent-start`,
            }],
          }],
        },
      },
      files: { 'hooks/prompt-check.js': userPromptScript },
    })

    const host = createMockDshHost()
    let hookMsgSeq = 0
    let onHookContextMessage = null
    dispose = hooksMod.attachPluginHooksRuntime(host.ctx, {
      createUserMessage(msg) {
        const created = { role: 'user', id: `q-msg-${++hookMsgSeq}`, ...msg }
        onHookContextMessage?.(created)
        return created
      },
    })
    const hasSimulatedActiveTasks = (agents) => agents.some((a) => a.injected.length > 0)

    function awaitNextHookMessage(expectedText) {
      return new Promise((resolve) => {
        onHookContextMessage = (created) => {
          if (created?.content?.[0]?.text === expectedText) {
            onHookContextMessage = null
            resolve(created)
          }
        }
      })
    }

    // 1. Opening/resuming idle sessions leaves inbox.nextStep completely empty
    const startupAgent = host.createAgent('q-startup', { cwd: TEST_ROOT, sessionId: 'sess-q-1' })
    const resumeAgent = host.createAgent('q-resume', { cwd: TEST_ROOT, sessionId: 'sess-q-2' })
    await host.ctx.serial('agent/created', { agent: startupAgent, source: 'startup' })
    await host.ctx.serial('agent/created', { agent: resumeAgent, source: 'resume' })
    assert.equal(hasSimulatedActiveTasks([startupAgent, resumeAgent]), false)

    // 2. Rejected UserPromptSubmit preserves buffered SessionStart until the next accepted turn
    startupAgent.session.append('turn/start', { turn: 1 })
    const blockedMsg = { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'BLOCK_ME' }] }
    const rejDec = await host.ctx.waterfall('agent/pre-step', {
      agent: startupAgent,
      turn: 1,
      step: 1,
      messages: [blockedMsg],
      signal: new AbortController().signal,
    }, async () => ({ kind: 'enter', messages: [blockedMsg] }))
    assert.equal(rejDec.kind, 'reject')
    startupAgent.session.append('turn/end', { turn: 1, reason: { kind: 'blocked' } })

    startupAgent.session.append('turn/start', { turn: 2 })
    const okMsg = { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'hello' }] }
    const accDec = await host.ctx.waterfall('agent/pre-step', {
      agent: startupAgent,
      turn: 2,
      step: 1,
      messages: [okMsg],
      signal: new AbortController().signal,
    }, async () => ({ kind: 'enter', messages: [okMsg] }))
    assert.equal(accDec.kind, 'enter')
    assert.deepEqual(accDec.messages.map((m) => m.content[0].text), ['START:startup', 'hello'])
    startupAgent.session.append('turn/end', { turn: 2, reason: { kind: 'completed' } })

    // Turn 3 must not re-deliver SessionStart
    startupAgent.session.append('turn/start', { turn: 3 })
    const okMsg3 = { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'again' }] }
    const turn3Dec = await host.ctx.waterfall('agent/pre-step', {
      agent: startupAgent,
      turn: 3,
      step: 1,
      messages: [okMsg3],
      signal: new AbortController().signal,
    }, async () => ({ kind: 'enter', messages: [okMsg3] }))
    assert.deepEqual(turn3Dec.messages.map((m) => m.content[0].text), ['again'])
    startupAgent.session.append('turn/end', { turn: 3, reason: { kind: 'completed' } })

    // 3. agent/disposed discards buffered context, ignores late callbacks, and fresh same-sessionId agent still works
    const reusedSessId = 'sess-q-reused'
    const victim = host.createAgent('victim-inst', { cwd: TEST_ROOT, sessionId: reusedSessId })
    await host.ctx.serial('agent/created', { agent: victim, source: 'startup' })
    const lateHitPromise = waitForRouteHit('/async-tool')
    await host.ctx.waterfall('tools/pre-execute', {
      callId: 'c-late',
      name: 'read',
      arguments: {},
      agent: victim,
      signal: new AbortController().signal,
    }, async () => ({ kind: 'allow' }))
    const lateHit = await lateHitPromise
    host.removeAgent(victim.id)
    host.ctx.emit('agent/disposed', { agent: victim })
    lateHit.sendJson({ hookSpecificOutput: { hookEventName: 'PreToolUse', additionalContext: 'late-should-drop' } })
    await lateHit.flushed
    await new Promise((r) => setImmediate(r))

    // Recreate an agent with the same sessionId and confirm stale START / late-should-drop were dropped
    const reborn = host.createAgent('reborn-inst', { cwd: TEST_ROOT, sessionId: reusedSessId })
    const probePrompt = { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'probe' }] }
    const preCreatedProbe = await host.ctx.waterfall('agent/pre-step', {
      agent: reborn,
      turn: 1,
      step: 1,
      messages: [probePrompt],
      signal: new AbortController().signal,
    }, async () => ({ kind: 'enter', messages: [probePrompt] }))
    assert.deepEqual(preCreatedProbe.messages.map((m) => m.content[0].text), ['probe'])

    await host.ctx.serial('agent/created', { agent: reborn, source: 'resume' })
    assert.equal(hasSimulatedActiveTasks([reborn]), false)
    const freshProbe = await host.ctx.waterfall('agent/pre-step', {
      agent: reborn,
      turn: 2,
      step: 1,
      messages: [probePrompt],
      signal: new AbortController().signal,
    }, async () => ({ kind: 'enter', messages: [probePrompt] }))
    assert.deepEqual(freshProbe.messages.map((m) => m.content[0].text), ['START:resume', 'probe'])

    // 4. async: true hook completing while idle leaves nextStep empty and flushes on BOTH step 1 (next turn) and step 2 (mid-turn)
    const a1Queued = awaitNextHookMessage('async-step-1')
    const a1HitPromise = waitForRouteHit('/async-tool')
    await host.ctx.waterfall('tools/pre-execute', {
      callId: 'c-a1',
      name: 'read',
      arguments: {},
      agent: resumeAgent,
      signal: new AbortController().signal,
    }, async () => ({ kind: 'allow' }))
    const a1Hit = await a1HitPromise
    a1Hit.sendJson({ hookSpecificOutput: { hookEventName: 'PreToolUse', additionalContext: 'async-step-1' } })
    await a1Hit.flushed
    await a1Queued
    assert.equal(resumeAgent.injected.length, 0)
    const step1AsyncDec = await host.ctx.waterfall('agent/pre-step', {
      agent: resumeAgent,
      turn: 1,
      step: 1,
      messages: [okMsg],
      signal: new AbortController().signal,
    }, async () => ({ kind: 'enter', messages: [okMsg] }))
    assert.deepEqual(step1AsyncDec.messages.map((m) => m.content[0].text), ['START:resume', 'async-step-1', 'hello'])

    const a2Queued = awaitNextHookMessage('async-step-2')
    const a2HitPromise = waitForRouteHit('/async-tool')
    await host.ctx.waterfall('tools/pre-execute', {
      callId: 'c-a2',
      name: 'read',
      arguments: {},
      agent: resumeAgent,
      signal: new AbortController().signal,
    }, async () => ({ kind: 'allow' }))
    const a2Hit = await a2HitPromise
    a2Hit.sendJson({ hookSpecificOutput: { hookEventName: 'PreToolUse', additionalContext: 'async-step-2' } })
    await a2Hit.flushed
    await a2Queued
    assert.equal(resumeAgent.injected.length, 0)
    const step2AsyncDec = await host.ctx.waterfall('agent/pre-step', {
      agent: resumeAgent,
      turn: 1,
      step: 2,
      messages: [],
      signal: new AbortController().signal,
    }, async () => ({ kind: 'enter', messages: [] }))
    assert.deepEqual(step2AsyncDec.messages.map((m) => m.content[0].text), ['async-step-2'])
    assert.equal(resumeAgent.injected.length, 0)

    // 5a. Fast SubagentStart buffers and flushes into child's first step without touching injected
    const fastChild = host.createAgent('sub-fast', { cwd: TEST_ROOT, sessionId: 'sess-sub-fast' })
    const subPrompt = { role: 'user', source: { kind: 'subagent' }, content: [{ type: 'text', text: 'child prompt' }] }
    const fastSubHitPromise = waitForRouteHit('/subagent-start')
    host.ctx.emit('subagent/start', { id: 'sub-fast', runId: 'run-fast' })
    const fastSubHit = await fastSubHitPromise
    fastSubHit.sendJson({ hookSpecificOutput: { hookEventName: 'SubagentStart', additionalContext: 'subagent-fast' } })
    await fastSubHit.flushed
    const fastSubDec = await host.ctx.waterfall('agent/pre-step', {
      agent: fastChild,
      turn: 1,
      step: 1,
      messages: [subPrompt],
      signal: new AbortController().signal,
    }, async () => ({ kind: 'enter', messages: [subPrompt] }))
    assert.equal(fastChild.injected.length, 0)
    assert.deepEqual(fastSubDec.messages.map((m) => m.content[0].text), ['subagent-fast', 'child prompt'])

    // 5b. Aborting agent/pre-step while SubagentStart is slow unblocks immediately without draining buffered context
    const slowChild = host.createAgent('sub-slow', { cwd: TEST_ROOT, sessionId: 'sess-sub-slow' })
    const slowSubHitPromise = waitForRouteHit('/subagent-start')
    host.ctx.emit('subagent/start', { id: 'sub-slow', runId: 'run-slow' })
    const slowSubHit = await slowSubHitPromise

    const ac = new AbortController()
    let downstreamCalled = false
    const preStepPromise = host.ctx.waterfall('agent/pre-step', {
      agent: slowChild,
      turn: 1,
      step: 1,
      messages: [subPrompt],
      signal: ac.signal,
    }, async () => {
      downstreamCalled = true
      return { kind: 'enter', messages: [subPrompt] }
    })
    ac.abort(new Error('aborted while waiting'))
    let hangTimer
    const abortedDec = await Promise.race([
      preStepPromise,
      new Promise((_, reject) => {
        hangTimer = setTimeout(() => reject(new Error('pre-step hung on slow SubagentStart')), 2000)
      }),
    ]).finally(() => {
      clearTimeout(hangTimer)
    })
    assert.equal(downstreamCalled, true)
    assert.equal(abortedDec.messages.length, 1)

    // Release slow SubagentStart now -> waits cleanly on next non-aborted pre-step, never touches injected
    slowSubHit.sendJson({ hookSpecificOutput: { hookEventName: 'SubagentStart', additionalContext: 'subagent-after-abort' } })
    await slowSubHit.flushed
    const recoveredDec = await host.ctx.waterfall('agent/pre-step', {
      agent: slowChild,
      turn: 1,
      step: 1,
      messages: [subPrompt],
      signal: new AbortController().signal,
    }, async () => ({ kind: 'enter', messages: [subPrompt] }))
    assert.equal(slowChild.injected.length, 0)
    assert.deepEqual(recoveredDec.messages.map((m) => m.content[0].text), ['subagent-after-abort', 'child prompt'])
  } finally {
    await dispose?.()
    if (listening) {
      server.closeAllConnections?.()
      await new Promise((resolve) => server.close(resolve))
    }
  }
})

// ============================================================================
// 11. Concurrency & lifecycle edge cases from OCR + deep audit
// ============================================================================

test('regression: mid-next abort preserves buffer, async SessionEnd never clobbers recreated sessionId, external subagents skip buffering, and late asyncRewake skips disposed agent', async () => {
  resetHubState()

  const routeWaiters = new Map()
  const routeHits = new Map()

  function waitForRouteHit(pathname) {
    const hits = routeHits.get(pathname)
    if (hits && hits.length > 0) return Promise.resolve(hits.shift())
    return new Promise((resolve) => {
      let waiters = routeWaiters.get(pathname)
      if (!waiters) {
        waiters = []
        routeWaiters.set(pathname, waiters)
      }
      waiters.push(resolve)
    })
  }

  function pushRouteHit(pathname, hit) {
    const waiters = routeWaiters.get(pathname)
    if (waiters && waiters.length > 0) {
      waiters.shift()(hit)
      return
    }
    let hits = routeHits.get(pathname)
    if (!hits) {
      hits = []
      routeHits.set(pathname, hits)
    }
    hits.push(hit)
  }

  const server = createServer((req, res) => {
    req.resume()
    req.on('end', () => {
      const pathname = new URL(req.url, 'http://127.0.0.1').pathname
      res.setHeader('content-type', 'application/json')
      if (pathname === '/session-end' || pathname === '/ext-subagent' || pathname === '/rewake-gate') {
        let resolveFlushed
        const flushed = new Promise((resolve) => { resolveFlushed = resolve })
        pushRouteHit(pathname, {
          flushed,
          sendJson(body) {
            res.end(JSON.stringify(body ?? {}), resolveFlushed)
          },
        })
        return
      }
      res.statusCode = 404
      res.end('{}')
    })
  })

  let listening = false
  let dispose = null

  try {
    await new Promise((resolve, reject) => {
      server.once('error', reject)
      server.listen(0, '127.0.0.1', () => {
        listening = true
        resolve()
      })
    })
    const port = server.address().port

    const startScript = [
      "const fs = require('node:fs');",
      "const d = JSON.parse(fs.readFileSync(0, 'utf8') || '{}');",
      "const envFile = process.env.CLAUDE_ENV_FILE;",
      "if (envFile) {",
      "  const kv = d.source === 'resume' ? 'export FROM_B=2\\n' : 'export FROM_A=1\\n';",
      "  fs.appendFileSync(envFile, kv);",
      "}",
      "process.stdout.write('START:' + d.source);",
    ].join('\n')

    const promptDumpScript = [
      "const p = JSON.parse(require('fs').readFileSync(0, 'utf8') || '{}');",
      "if (p.prompt === 'DUMP_ENV') {",
      "  process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: 'UserPromptSubmit', additionalContext: JSON.stringify({ envA: process.env.FROM_A ?? null, envB: process.env.FROM_B ?? null }) } }));",
      '}',
    ].join('\n')

    await installTestPlugin('edge-lifecycle', {
      hooksConfig: {
        hooks: {
          SessionStart: [{
            hooks: [{
              type: 'command',
              command: 'node "${CLAUDE_PLUGIN_ROOT}/hooks/start.js"',
            }],
          }],
          SessionEnd: [{
            hooks: [{
              type: 'http',
              url: `http://127.0.0.1:${port}/session-end`,
            }],
          }],
          UserPromptSubmit: [{
            hooks: [{
              type: 'command',
              command: 'node "${CLAUDE_PLUGIN_ROOT}/hooks/prompt-dump.js"',
            }],
          }],
          SubagentStart: [{
            hooks: [{
              type: 'http',
              url: `http://127.0.0.1:${port}/ext-subagent`,
            }],
          }],
          PreToolUse: [{
            matcher: 'Bash',
            hooks: [{
              type: 'command',
              asyncRewake: true,
              command: `node -e "fetch('http://127.0.0.1:${port}/rewake-gate').then(() => { process.stderr.write('late-rewake'); process.exit(2) })"`,
            }],
          }],
        },
      },
      files: {
        'hooks/start.js': startScript,
        'hooks/prompt-dump.js': promptDumpScript,
      },
    })

    const host = createMockDshHost()
    const subprocessService = host.ctx.get('subprocess')
    const origSpawn = subprocessService.spawn
    const spawnedHandles = []
    subprocessService.spawn = (spec) => {
      const h = origSpawn(spec)
      spawnedHandles.push(h)
      return h
    }

    dispose = hooksMod.attachPluginHooksRuntime(host.ctx)

    // 1. Signal aborting inside downstream next() does NOT drain buffered SessionStart context
    const abortAgent = host.createAgent('a-mid-abort', { cwd: TEST_ROOT, sessionId: 'sess-mid-abort' })
    await host.ctx.serial('agent/created', { agent: abortAgent, source: 'startup' })
    const abortTurnAc = new AbortController()
    const p1 = { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'first' }] }
    await host.ctx.waterfall('agent/pre-step', {
      agent: abortAgent,
      turn: 1,
      step: 1,
      messages: [p1],
      signal: abortTurnAc.signal,
    }, async () => {
      abortTurnAc.abort(new Error('mid-next abort'))
      return { kind: 'enter', messages: [p1] }
    })

    const p2 = { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'second' }] }
    const nextOkDec = await host.ctx.waterfall('agent/pre-step', {
      agent: abortAgent,
      turn: 2,
      step: 1,
      messages: [p2],
      signal: new AbortController().signal,
    }, async () => ({ kind: 'enter', messages: [p2] }))
    assert.deepEqual(nextOkDec.messages.map((m) => m.content[0].text), ['START:startup', 'second'])

    // 2. Async SessionEnd completing AFTER a new agent with the same sessionId starts does not wipe new agent state or envFile
    const sharedSessionId = 'sess-reuse-race'
    const agentA = host.createAgent('agent-a', { cwd: TEST_ROOT, sessionId: sharedSessionId })
    await host.ctx.serial('agent/created', { agent: agentA, source: 'startup' })

    const endHitPromise = waitForRouteHit('/session-end')
    host.removeAgent(agentA.id)
    host.ctx.emit('agent/disposed', { agent: agentA })
    const endHit = await endHitPromise

    const agentB = host.createAgent('agent-b', { cwd: TEST_ROOT, sessionId: sharedSessionId })
    await host.ctx.serial('agent/created', { agent: agentB, source: 'resume' })

    // Complete agentA's slow SessionEnd AFTER agentB was already created
    endHit.sendJson({})
    await endHit.flushed
    await new Promise((r) => setImmediate(r))

    // agentB must keep its own fresh sessionEnvVars (FROM_B=2) and not inherit FROM_A=1 nor have its env cleared by A
    const dumpPrompt = { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'DUMP_ENV' }] }
    const agentBDec = await host.ctx.waterfall('agent/pre-step', {
      agent: agentB,
      turn: 1,
      step: 1,
      messages: [dumpPrompt],
      signal: new AbortController().signal,
    }, async () => ({ kind: 'enter', messages: [dumpPrompt] }))
    const texts = agentBDec.messages.map((m) => m.content[0].text)
    assert.equal(texts[0], 'START:resume')
    assert.equal(texts[1], 'DUMP_ENV')
    assert.deepEqual(JSON.parse(texts[2]), { envA: null, envB: '2' })
    assert.equal(agentB.injected.length, 0)

    // 3. External subagent (child === undefined) does not leak into pendingSessionContexts
    const extSubHitPromise = waitForRouteHit('/ext-subagent')
    host.ctx.emit('subagent/start', { id: 'ext-sub-1', runId: 'run-ext-1' })
    const extSubHit = await extSubHitPromise
    extSubHit.sendJson({ hookSpecificOutput: { hookEventName: 'SubagentStart', additionalContext: 'ext-leak-check' } })
    await extSubHit.flushed
    await new Promise((r) => setImmediate(r))

    const lateLocalWithSameId = host.createAgent('ext-sub-1', { cwd: TEST_ROOT, sessionId: 'ext-sub-1' })
    const extProbe = await host.ctx.waterfall('agent/pre-step', {
      agent: lateLocalWithSameId,
      turn: 1,
      step: 1,
      messages: [p1],
      signal: new AbortController().signal,
    }, async () => ({ kind: 'enter', messages: [p1] }))
    assert.deepEqual(extProbe.messages.map((m) => m.content[0].text), ['first'])

    // 4. asyncRewake exit 2 finishing AFTER agent/disposed must NOT call agent.steer()
    const agentC = host.createAgent('agent-rewake', { cwd: TEST_ROOT, sessionId: 'sess-rewake' })
    const gateHitPromise = waitForRouteHit('/rewake-gate')
    const spawnedCountBefore = spawnedHandles.length
    await host.ctx.waterfall('tools/pre-execute', {
      callId: 'c-rewake',
      name: 'bash',
      arguments: { command: 'echo 1' },
      agent: agentC,
      signal: new AbortController().signal,
    }, async () => ({ kind: 'allow' }))
    const gateHit = await gateHitPromise
    const rewakeProcHandle = spawnedHandles[spawnedCountBefore]
    assert.ok(rewakeProcHandle)

    // Dispose agentC before the child exits 2
    host.removeAgent(agentC.id)
    host.ctx.emit('agent/disposed', { agent: agentC })
    const disposeEndHit = await waitForRouteHit('/session-end')
    disposeEndHit.sendJson({})
    await disposeEndHit.flushed

    gateHit.sendJson({})
    await gateHit.flushed
    await rewakeProcHandle.done
    await new Promise((r) => setImmediate(r))
    assert.equal(agentC.steered.length, 0, 'late asyncRewake exit 2 must not steer an already-disposed agent')
    assert.equal(agentC.injected.length, 0)
  } finally {
    await dispose?.()
    if (listening) {
      server.closeAllConnections?.()
      await new Promise((resolve) => server.close(resolve))
    }
  }
})
