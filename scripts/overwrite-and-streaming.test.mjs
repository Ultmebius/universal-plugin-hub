import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { execFileSync, spawn } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import vm from 'node:vm'
import React from 'react'
import { create, act } from 'react-test-renderer'

const TEMP_ROOT = mkdtempSync(join(tmpdir(), 'uph-ow-stream-'))
process.env.DSH_HOME = join(TEMP_ROOT, 'dsh')
process.env.DSH_AGENTS_HOME = join(TEMP_ROOT, 'native-agents')
process.env.DSH_PROFILE = 'desktop'

const store = await import('../src/store.js')
const install = await import('../src/install.js')
const local = await import('../src/local.js')
const { mountRoutes } = await import('../src/routes.js')

const clientSource = readFileSync(new URL('../client/client.js', import.meta.url), 'utf8')
globalThis.IS_REACT_ACT_ENVIRONMENT = true

test.after(() => {
  try { rmSync(TEMP_ROOT, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }) } catch {}
})

function write(filePath, content) {
  mkdirSync(dirname(filePath), { recursive: true })
  writeFileSync(filePath, content)
}

function resetHome() {
  try { rmSync(process.env.DSH_HOME, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }) } catch {}
  mkdirSync(join(process.env.DSH_HOME, 'profiles', 'desktop'), { recursive: true })
  writeFileSync(join(process.env.DSH_HOME, 'profiles', 'desktop', 'cordis.patch.yml'), '[]\n', 'utf8')
  store.writeState({ sources: [], plugins: [] })
}

function makePluginPackage(dir, { name, version, extraFiles = {} }) {
  rmSync(dir, { recursive: true, force: true })
  write(join(dir, '.codex-plugin', 'plugin.json'), JSON.stringify({ name, displayName: 'Locked MCP Plugin', version }))
  write(join(dir, 'server', 'index.mjs'), '// server v' + version + '\n')
  for (const [rel, body] of Object.entries(extraFiles)) {
    write(join(dir, rel), body)
  }
}

test('overwrite import succeeds on Windows even while a running child process holds installed/<plugin> as cwd', async () => {
  resetHome()
  const v1Src = join(TEMP_ROOT, 'v1-src')
  const v2Src = join(TEMP_ROOT, 'v2-src')
  makePluginPackage(v1Src, {
    name: 'locked-mcp-plugin',
    version: '0.11.1',
    extraFiles: { 'old-only.txt': 'stale v1 file', 'nested/old-sub.txt': 'stale sub' },
  })
  makePluginPackage(v2Src, {
    name: 'locked-mcp-plugin',
    version: '1.1.0',
    extraFiles: { 'new-only.txt': 'fresh v2 file' },
  })

  await local.importLocalPlugin({ path: v1Src, overwrite: false, sourceName: 'Local Plugins' })
  await install.installPlugin({ sourceId: 'local', pluginName: 'locked-mcp-plugin' })

  const targetDir = store.installedDir('locked-mcp-plugin')
  assert.equal(existsSync(join(targetDir, 'old-only.txt')), true)

  // Hold an OS cwd handle on targetDir (mirrors a running stdio MCP server on Windows)
  const child = spawn(process.execPath, ['-e', 'process.stdin.resume()'], {
    cwd: targetDir,
    stdio: ['pipe', 'ignore', 'ignore'],
    windowsHide: true,
  })
  await new Promise((resolve, reject) => {
    child.once('spawn', resolve)
    child.once('error', reject)
  })
  await new Promise((r) => setTimeout(r, 80))

  try {
    const res = await local.importLocalPlugin({ path: v2Src, overwrite: true })
    assert.equal(res.ok, true)
    assert.deepEqual(res.refreshed, ['locked-mcp-plugin'])

    const manifest = JSON.parse(readFileSync(join(targetDir, '.codex-plugin', 'plugin.json'), 'utf8'))
    assert.equal(manifest.version, '1.1.0')
    assert.equal(existsSync(join(targetDir, 'new-only.txt')), true)
    assert.equal(existsSync(join(targetDir, 'old-only.txt')), false)
    assert.equal(existsSync(join(targetDir, 'nested', 'old-sub.txt')), false)
  } finally {
    try { child.kill() } catch {}
    await new Promise((r) => setTimeout(r, 80))
  }
})

test('inspect and import routes stream real incremental NDJSON progress events when requested', async (t) => {
  resetHome()
  const packSrc = join(TEMP_ROOT, 'stream-pack')
  const extraFiles = {}
  for (let i = 0; i < 30; i++) extraFiles[`assets/item-${i}.txt`] = `payload-${i}\n`
  makePluginPackage(packSrc, { name: 'stream-demo-plugin', version: '1.2.0', extraFiles })
  const zipPath = join(TEMP_ROOT, 'stream-demo-plugin.zip')
  rmSync(zipPath, { force: true })
  execFileSync('tar', ['-a', '-cf', zipPath, '-C', packSrc, '.'])
  const zipBytes = readFileSync(zipPath)

  let handler
  const unmount = mountRoutes({ register(route) { handler = route.handler; return () => {} } })
  const server = http.createServer((req, res) => {
    Promise.resolve(handler(req, res)).catch((err) => {
      if (!res.headersSent) res.writeHead(err.status || 500, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ ok: false, error: err.message }))
    })
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address()
  const origin = `http://127.0.0.1:${port}`
  const base = `${origin}/universal-plugin-hub/api`
  t.after(() => new Promise((resolve) => { unmount?.(); server.close(resolve) }))

  async function readNdjson(res) {
    const reader = res.body.getReader()
    const dec = new TextDecoder()
    let buf = ''
    const events = []
    while (true) {
      const { value, done } = await reader.read()
      if (done) break
      buf += dec.decode(value, { stream: true })
      const lines = buf.split('\n')
      buf = lines.pop() ?? ''
      for (const line of lines) {
        if (line.trim()) events.push(JSON.parse(line))
      }
    }
    if (buf.trim()) events.push(JSON.parse(buf))
    return events
  }

  // 1) Streamed inspect
  const inspectRes = await fetch(`${base}/plugins/local/inspect?filename=stream-demo-plugin.zip`, {
    method: 'POST',
    headers: {
      Origin: origin,
      'Content-Type': 'application/octet-stream',
      Accept: 'application/x-ndjson',
    },
    body: zipBytes,
  })
  assert.equal(inspectRes.status, 200)
  assert.match(inspectRes.headers.get('content-type') || '', /application\/x-ndjson/)
  assert.match(inspectRes.headers.get('cache-control') || '', /no-transform/)

  const inspectEvents = await readNdjson(inspectRes)
  const inspectProgress = inspectEvents.filter((e) => e.type === 'progress')
  const inspectResult = inspectEvents.find((e) => e.type === 'result')
  assert.ok(inspectProgress.length >= 3, `expected >=3 inspect progress events, got ${inspectProgress.length}`)
  assert.ok(inspectProgress.some((e) => e.stage === 'extracting' && e.totalEntries > 10))
  assert.ok(inspectProgress.some((e) => e.stage === 'analyzing'))
  for (let i = 1; i < inspectProgress.length; i++) {
    assert.ok(inspectProgress[i].percent >= inspectProgress[i - 1].percent, 'progress percent must be monotonic')
  }
  assert.equal(inspectResult?.data?.ok, true)
  assert.ok(inspectResult?.data?.uploadId)

  // 2) Streamed import reusing uploadId
  const importRes = await fetch(`${base}/plugins/local/import`, {
    method: 'POST',
    headers: {
      Origin: origin,
      'Content-Type': 'application/json',
      Accept: 'application/x-ndjson',
    },
    body: JSON.stringify({ uploadId: inspectResult.data.uploadId, overwrite: false, sourceName: 'Local Plugins' }),
  })
  assert.equal(importRes.status, 200)
  assert.match(importRes.headers.get('content-type') || '', /application\/x-ndjson/)
  const importEvents = await readNdjson(importRes)
  const importProgress = importEvents.filter((e) => e.type === 'progress')
  const importResult = importEvents.find((e) => e.type === 'result')
  assert.ok(importProgress.length >= 2)
  assert.equal(importResult?.data?.ok, true)
  assert.equal(importResult?.data?.plugin?.name, 'stream-demo-plugin')

  // 3) Plain JSON client remains backwards compatible when Accept is application/json
  const plainRes = await fetch(`${base}/plugins/local/inspect?filename=plain.zip`, {
    method: 'POST',
    headers: { Origin: origin, 'Content-Type': 'application/octet-stream', Accept: 'application/json' },
    body: zipBytes,
  })
  assert.equal(plainRes.status, 200)
  assert.match(plainRes.headers.get('content-type') || '', /application\/json/)
  const plainJson = await plainRes.json()
  assert.equal(plainJson.ok, true)
  assert.equal(plainJson.exists, true)
})

function textContent(node) {
  if (node == null || typeof node === 'boolean') return ''
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(textContent).join('')
  return (node.children || []).map(textContent).join('')
}

test('redesigned local-duplicate dialog removes clutter, nested card cages, and warm amber warning styling', async () => {
  const start = clientSource.indexOf('\tfunction AddSourceDialog(')
  const end = clientSource.indexOf('function AddMcpDialog(', start)
  const apiCalls = []

  class FakeXhr {
    constructor() { this.headers = {}; this.upload = {}; this.status = 200; this.responseText = '' }
    open(m, u) { this.method = m; this.url = u }
    setRequestHeader(k, v) { this.headers[k] = v }
    send() {
      this.responseText = JSON.stringify({
        ok: true,
        uploadId: 'dup-token-1',
        kind: 'plugin',
        exists: true,
        existingVersion: '0.11.1',
        existingUpdatedAt: Date.UTC(2026, 10, 13),
        localTabName: 'Local Plugins',
        plugin: { name: 'codex-controls-claude', displayName: 'Codex Controls Claude', version: '1.1.0' },
        plugins: [{ name: 'codex-controls-claude', displayName: 'Codex Controls Claude', version: '1.1.0' }],
      })
      queueMicrotask(() => this.onload && this.onload())
    }
    abort() {}
  }

  const context = {
    ...React,
    h: React.createElement,
    window: { addEventListener() {}, removeEventListener() {} },
    backdropDismissProps: () => ({}),
    ClearBtn: () => null,
    UploadDropIcon: () => null,
    PluginIcon: () => React.createElement('span', { className: 'test-plugin-icon' }),
    Promise,
    cleanError: (e) => String(e?.message || e || ''),
    XMLHttpRequest: FakeXhr,
    api: (path, options, onProgress) => {
      apiCalls.push({ path, options, hasProgress: typeof onProgress === 'function' })
      onProgress?.({ stage: 'copying', percent: 70, detail: '正在写入本地插件 (1 / 1)' })
      return Promise.resolve({ ok: true, kind: 'plugin', plugin: { name: 'codex-controls-claude', displayName: 'Codex Controls Claude' } })
    },
  }
  vm.runInNewContext(clientSource.slice(start, end) + '\nglobalThis.Dialog = AddSourceDialog;', context)

  let view
  await act(async () => {
    view = create(React.createElement(context.Dialog, {
      onCancel: () => {},
      onAdded: () => {},
      showToast: () => {},
      initialPhase: 'upload',
      isDark: true,
    }))
  })

  try {
    const fileInput = view.root.findByProps({ type: 'file' })
    await act(async () => {
      fileInput.props.onChange({ target: { files: [{ name: 'ccc.zip', size: 2048 }], value: '' } })
      await new Promise((r) => setTimeout(r, 10))
    })

    const fullText = textContent(view.toJSON())
    assert.match(fullText, /存在同名插件 \/ Skills/)
    assert.match(fullText, /目标标签：Local Plugins/)
    assert.match(fullText, /Codex Controls Claude/)
    assert.match(fullText, /当前版本/)
    assert.match(fullText, /v0\.11\.1/)
    assert.match(fullText, /新导入版本/)
    assert.match(fullText, /v1\.1\.0/)
    assert.match(fullText, /准备覆盖/)

    // Clutter removed per design spec
    assert.doesNotMatch(fullText, /已安装版本/)
    assert.doesNotMatch(fullText, /标识：/)
    assert.doesNotMatch(fullText, /将被新版完全覆盖更新/)
    assert.doesNotMatch(fullText, /其余插件保持不变/)

    // No nested card cages and no orange warning styling
    assert.equal(view.root.findAll((n) => String(n.props?.className || '').includes('cpm-local-dup-card')).length, 0)
    assert.equal(view.root.findAll((n) => String(n.props?.className || '').includes('cpm-btn-warning')).length, 0)
    const heading = view.root.findByProps({ id: 'cpm-dialog-title' })
    assert.equal(heading.type, 'h2')
    assert.equal(heading.props.style?.color, undefined)

    assert.ok(view.root.findByProps({ className: 'cpm-dup-identity' }))
    assert.ok(view.root.findByProps({ className: 'cpm-dup-compare' }))

    const cancelBtn = view.root.findAllByType('button').find((b) => textContent(b) === '取消')
    const overwriteBtn = view.root.findAllByType('button').find((b) => textContent(b) === '覆盖更新')
    assert.equal(cancelBtn.props.autoFocus, true)
    assert.equal(overwriteBtn.props.className.includes('cpm-btn-primary'), true)

    await act(async () => {
      overwriteBtn.props.onClick()
      await new Promise((r) => setTimeout(r, 10))
    })
    const imp = apiCalls.find((c) => c.path === '/plugins/local/import')
    assert.ok(imp)
    assert.equal(imp.hasProgress, true)
    assert.equal(JSON.parse(imp.options.body).overwrite, true)
  } finally {
    await act(async () => { view.unmount() })
  }
})

test('replaceManagedDirAsync in-place fallback handles directory junctions when target is locked', async () => {
  resetHome()
  const srcDir = join(TEMP_ROOT, 'junction-src')
  const linkTarget = join(TEMP_ROOT, 'junction-target')
  const dstDir = join(TEMP_ROOT, 'junction-dst')
  rmSync(srcDir, { recursive: true, force: true })
  rmSync(linkTarget, { recursive: true, force: true })
  rmSync(dstDir, { recursive: true, force: true })

  write(join(linkTarget, 'nested.txt'), 'from-linked-dir\n')
  write(join(srcDir, 'root.txt'), 'fresh-root\n')
  symlinkSync(linkTarget, join(srcDir, 'linked-dir'), process.platform === 'win32' ? 'junction' : 'dir')
  write(join(dstDir, 'stale.txt'), 'stale\n')

  const child = spawn(process.execPath, ['-e', 'process.stdin.resume()'], {
    cwd: dstDir,
    stdio: ['pipe', 'ignore', 'ignore'],
    windowsHide: true,
  })
  await new Promise((resolve, reject) => {
    child.once('spawn', resolve)
    child.once('error', reject)
  })
  await new Promise((r) => setTimeout(r, 80))

  try {
    await install.replaceManagedDirAsync(srcDir, dstDir, undefined, false, { deferCleanup: true, inPlaceFallback: true })
    assert.equal(readFileSync(join(dstDir, 'root.txt'), 'utf8'), 'fresh-root\n')
    assert.equal(readFileSync(join(dstDir, 'linked-dir', 'nested.txt'), 'utf8'), 'from-linked-dir\n')
    assert.equal(existsSync(join(dstDir, 'stale.txt')), false)
  } finally {
    try { child.kill() } catch {}
    await new Promise((r) => setTimeout(r, 80))
  }
})

test('client api() rejects cleanly if an application/x-ndjson stream terminates without a result frame', async () => {
  const apiStart = clientSource.indexOf('async function api(')
  const apiEnd = clientSource.indexOf('\t// ────────────────────────────── Smart Fuzzy Search Engine', apiStart)
  assert.ok(apiStart > 0 && apiEnd > apiStart)

  const enc = new TextEncoder()
  const stream = new ReadableStream({
    start(controller) {
      controller.enqueue(enc.encode(JSON.stringify({ type: 'progress', percent: 42, detail: 'halfway' }) + '\n'))
      controller.close()
    },
  })
  const ctx = {
    fetch: async () => ({
      ok: true,
      status: 200,
      headers: { get: (k) => (k.toLowerCase() === 'content-type' ? 'application/x-ndjson; charset=utf-8' : null) },
      body: stream,
    }),
    TextDecoder,
    Error,
    Event: class { constructor(t) { this.type = t } },
  }
  const apiFn = vm.runInNewContext(clientSource.slice(apiStart, apiEnd) + '\napi', ctx)
  const progressEvents = []
  await assert.rejects(
    () => apiFn('/plugins/local/import', { method: 'POST', body: '{}' }, (e) => progressEvents.push(e)),
    (err) => err && err.status === 502 && /连接意外中断/.test(err.message),
  )
  assert.equal(progressEvents.length, 1)
  assert.equal(progressEvents[0].percent, 42)
})
