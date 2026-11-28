import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { gzipSync } from 'node:zlib'
import { EventEmitter } from 'node:events'
import { Readable } from 'node:stream'

const TEST_HOME = mkdtempSync(join(tmpdir(), 'uph-host-pkg-'))
process.env.DSH_HOME = TEST_HOME
process.env.DSH_PROFILE = 'desktop'

const store = await import('../src/store.js')
const parser = await import('../src/parser.js')
const install = await import('../src/install.js')
const { apply } = await import('../src/index.js')
const { mountRoutes } = await import('../src/routes.js')

test.after(() => {
  try { rmSync(TEST_HOME, { recursive: true, force: true }) } catch {}
})

function resetHome() {
  try { rmSync(TEST_HOME, { recursive: true, force: true }) } catch {}
  mkdirSync(join(TEST_HOME, 'profiles', 'desktop'), { recursive: true })
  writeFileSync(join(TEST_HOME, 'profiles', 'desktop', 'cordis.patch.yml'), '[]\n', 'utf8')
  store.writeState({ sources: [], plugins: [] })
  parser.invalidateMarketplaceCache()
  parser.invalidateParserCaches()
}

function makeTarGz(files) {
  const blocks = []
  for (const [name, content] of Object.entries(files)) {
    const body = Buffer.from(content, 'utf8')
    const header = Buffer.alloc(512, 0)
    header.write(name, 0, 100, 'utf8')
    header.write('0000644\0', 100, 8, 'utf8')
    header.write('0000000\0', 108, 8, 'utf8')
    header.write('0000000\0', 116, 8, 'utf8')
    header.write(body.length.toString(8).padStart(11, '0') + '\0', 124, 12, 'utf8')
    header.write('00000000000\0', 136, 12, 'utf8')
    header.fill(0x20, 148, 156)
    header[156] = 0x30
    header.write('ustar\0', 257, 6, 'utf8')
    header.write('00', 263, 2, 'utf8')
    let sum = 0
    for (let i = 0; i < 512; i++) sum += header[i]
    header.write(sum.toString(8).padStart(6, '0') + '\0 ', 148, 8, 'utf8')
    blocks.push(header)
    if (body.length > 0) {
      const pad = Math.ceil(body.length / 512) * 512
      const padded = Buffer.alloc(pad, 0)
      body.copy(padded)
      blocks.push(padded)
    }
  }
  blocks.push(Buffer.alloc(1024, 0))
  return gzipSync(Buffer.concat(blocks))
}

function createFakeCtx() {
  const listeners = new Map()
  const warnings = []
  let mountedHandler = null
  const webServer = {
    register(opts) {
      mountedHandler = opts.handler
      return () => {}
    },
  }
  const hmrCalls = []
  const hmr = {
    async reconcileProfile(ids) {
      hmrCalls.push(ids)
      return { ok: true }
    },
  }
  const ctx = {
    root: null,
    logger: {
      info() {},
      warn(msg) { warnings.push(msg) },
    },
    inject(deps, fn) {
      listeners.set(deps.join(','), fn)
    },
    effect(fn) {
      const dispose = fn()
      return () => { if (typeof dispose === 'function') dispose() }
    },
    on() { return () => {} },
    get(name) {
      if (name === 'hmr') return hmr
      return undefined
    },
  }
  ctx.root = ctx
  return { ctx, listeners, warnings, hmrCalls, getHandler: () => mountedHandler, webServer }
}

async function dispatch(handler, { method = 'GET', path = '/', body = null }) {
  const req = Readable.from(body == null ? [] : [Buffer.from(JSON.stringify(body), 'utf8')])
  req.method = method
  req.url = `/universal-plugin-hub/api${path}`
  req.headers = { host: '127.0.0.1:3000', origin: 'http://127.0.0.1:3000', 'content-type': 'application/json' }
  const res = new EventEmitter()
  let statusCode = 200
  const chunks = []
  res.writeHead = (code) => { statusCode = code }
  res.setHeader = () => {}
  res.end = (chunk) => {
    if (chunk) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)))
    res.emit('finish')
  }
  const finished = new Promise((resolve) => res.once('finish', resolve))
  await handler(req, res)
  await finished
  return { status: statusCode, body: JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') }
}

test('resolveHostPackageRoot falls back from .asar and desktop bundle paths to profiles/node_modules', () => {
  resetHome()
  const expected = join(TEST_HOME, 'profiles', 'node_modules')
  assert.equal(install.resolveHostPackageRoot('D:\\Apps\\DeepSeek Harness\\resources\\app.asar\\dsh\\node_modules'), expected)
  assert.equal(install.resolveHostPackageRoot('/Applications/DeepSeek Harness.app/Contents/Resources/app.asar/dsh/node_modules'), expected)
  assert.equal(install.resolveHostPackageRoot(null), expected)

  const writableCustom = mkdtempSync(join(tmpdir(), 'uph-writable-nm-'))
  try {
    assert.equal(install.resolveHostPackageRoot(writableCustom), writableCustom)
  } finally {
    rmSync(writableCustom, { recursive: true, force: true })
  }
})

test('selectMatchingVersion prioritizes exact lockstep version over newer alpha on same minor line', () => {
  const versions = ['0.1.1-rc.2', '0.2.2-rc.4', '0.2.2-rc.5', '0.2.3-alpha.1', '0.2.3-alpha.2']
  assert.equal(install.selectMatchingVersion(versions, '0.2.2-rc.5'), '0.2.2-rc.5')
  assert.equal(install.selectMatchingVersion(['0.2.2-rc.4', '0.2.2-rc.6', '0.2.3-alpha.2'], '0.2.2-rc.5'), '0.2.2-rc.6')
  assert.equal(install.selectMatchingVersion(['0.2.1-rc.1', '0.2.1-rc.3', '0.3.0-alpha.1'], '0.2.2-rc.5'), '0.2.1-rc.3')
  assert.equal(install.selectMatchingVersion(['0.1.0', '0.3.0-rc.1'], '0.2.2-rc.5'), '0.3.0-rc.1')
  assert.equal(install.selectMatchingVersion([], '0.2.2-rc.5'), '')
})

test('installProfilePackages extracts into profiles/node_modules when runtime is app.asar and repairs stale alpha versions', async () => {
  resetHome()
  const asarNm = 'D:\\Programs\\DeepSeek Harness\\resources\\app.asar\\dsh\\node_modules'
  const tgzHooks = makeTarGz({
    'package/package.json': JSON.stringify({ name: '@deepseek-ai/dsh-hooks-claude-code', version: '0.2.2-rc.5' }),
    'package/index.js': 'export const name = "hooks-claude-code";\n',
  })
  const tgzProto = makeTarGz({
    'package/package.json': JSON.stringify({ name: '@deepseek-ai/dsh-hook-protocol', version: '0.2.2-rc.5' }),
    'package/index.js': 'export const name = "hook-protocol";\n',
  })

  let fetchCalls = 0
  const prevFetch = globalThis.fetch
  globalThis.fetch = async (url) => {
    fetchCalls += 1
    const s = String(url)
    if (s.includes('dsh-hooks-claude-code.tgz')) {
      return { ok: true, status: 200, arrayBuffer: async () => tgzHooks }
    }
    if (s.includes('dsh-hook-protocol.tgz')) {
      return { ok: true, status: 200, arrayBuffer: async () => tgzProto }
    }
    const pkg = s.includes('dsh-hooks-claude-code') ? 'dsh-hooks-claude-code' : 'dsh-hook-protocol'
    return {
      ok: true,
      status: 200,
      json: async () => ({
        versions: {
          '0.2.2-rc.5': { dist: { tarball: `https://example.test/${pkg}.tgz` } },
          '0.2.3-alpha.2': { dist: { tarball: `https://example.test/${pkg}-alpha.tgz` } },
        },
      }),
    }
  }

  try {
    const res = await install.installProfilePackages(install.HOOK_HOST_PACKAGES, {
      runtimeModules: asarNm,
      dshVersion: '0.2.2-rc.5',
    })
    assert.equal(res.ok, true)
    assert.deepEqual(res.installed, install.HOOK_HOST_PACKAGES)
    assert.equal(install.hasHostPackagesInstalled(install.HOOK_HOST_PACKAGES, asarNm), true)

    const hooksPkg = JSON.parse(readFileSync(join(TEST_HOME, 'profiles', 'node_modules', '@deepseek-ai', 'dsh-hooks-claude-code', 'package.json'), 'utf8'))
    assert.equal(hooksPkg.version, '0.2.2-rc.5')

    // Second run with matching version makes zero network calls.
    fetchCalls = 0
    const res2 = await install.installProfilePackages(install.HOOK_HOST_PACKAGES, {
      runtimeModules: asarNm,
      dshVersion: '0.2.2-rc.5',
    })
    assert.equal(res2.ok, true)
    assert.deepEqual(res2.installed, [])
    assert.equal(fetchCalls, 0)

    // Stale 0.2.3-alpha.2 is repaired back to 0.2.2-rc.5.
    writeFileSync(
      join(TEST_HOME, 'profiles', 'node_modules', '@deepseek-ai', 'dsh-hooks-claude-code', 'package.json'),
      JSON.stringify({ name: '@deepseek-ai/dsh-hooks-claude-code', version: '0.2.3-alpha.2' }),
      'utf8',
    )
    const res3 = await install.installProfilePackages(install.HOOK_HOST_PACKAGES, {
      runtimeModules: asarNm,
      dshVersion: '0.2.2-rc.5',
    })
    assert.equal(res3.ok, true)
    assert.deepEqual(res3.installed, ['@deepseek-ai/dsh-hooks-claude-code'])
    const repairedPkg = JSON.parse(readFileSync(join(TEST_HOME, 'profiles', 'node_modules', '@deepseek-ai', 'dsh-hooks-claude-code', 'package.json'), 'utf8'))
    assert.equal(repairedPkg.version, '0.2.2-rc.5')
  } finally {
    globalThis.fetch = prevFetch
  }
})

test('installProfilePackages skips packages already present in native runtimeModules', async () => {
  resetHome()
  const nativeNm = mkdtempSync(join(tmpdir(), 'uph-native-nm-'))
  try {
    mkdirSync(join(nativeNm, '@deepseek-ai', 'dsh-hooks-claude-code'), { recursive: true })
    writeFileSync(join(nativeNm, '@deepseek-ai', 'dsh-hooks-claude-code', 'package.json'), JSON.stringify({ name: '@deepseek-ai/dsh-hooks-claude-code', version: '0.2.2-rc.5' }))
    mkdirSync(join(nativeNm, '@deepseek-ai', 'dsh-hook-protocol'), { recursive: true })
    writeFileSync(join(nativeNm, '@deepseek-ai', 'dsh-hook-protocol', 'package.json'), JSON.stringify({ name: '@deepseek-ai/dsh-hook-protocol', version: '0.2.2-rc.5' }))

    let fetchCalled = false
    const prevFetch = globalThis.fetch
    globalThis.fetch = async () => {
      fetchCalled = true
      return { ok: false, status: 500 }
    }
    try {
      const res = await install.installProfilePackages(install.HOOK_HOST_PACKAGES, {
        runtimeModules: nativeNm,
        dshVersion: '0.2.2-rc.5',
      })
      assert.equal(res.ok, true)
      assert.deepEqual(res.installed, [])
      assert.equal(fetchCalled, false)
    } finally {
      globalThis.fetch = prevFetch
    }
  } finally {
    rmSync(nativeNm, { recursive: true, force: true })
  }
})

test('apply() logs warning when startup provisioning returns ok:false and routes await ensureHostPackages before reconcileProfile', async () => {
  resetHome()

  const pluginDir = join(store.sourceCacheDir('local'), 'hooked-plugin')
  mkdirSync(join(pluginDir, '.claude-plugin'), { recursive: true })
  mkdirSync(join(pluginDir, 'hooks'), { recursive: true })
  writeFileSync(join(pluginDir, '.claude-plugin', 'plugin.json'), JSON.stringify({ name: 'hooked-plugin', version: '1.0.0' }))
  writeFileSync(join(pluginDir, 'hooks', 'hooks.json'), JSON.stringify({ hooks: { Stop: [{ matcher: '', hooks: [{ type: 'command', command: 'echo ok' }] }] } }))
  store.writeState({
    sources: [{ id: 'local', name: 'Local Plugins', url: 'local://', addedAt: Date.now() }],
    plugins: [],
  })

  const fake = createFakeCtx()
  const prevFetch = globalThis.fetch
  globalThis.fetch = async () => ({ ok: false, status: 503 })
  try {
    apply(fake.ctx)
    const onProfile = fake.listeners.get('profileContext')
    assert.ok(onProfile, 'profileContext listener must register')
    await onProfile({ profileContext: { name: 'desktop' } })
    await apply.provisioned()
    assert.equal(
      fake.warnings.some((w) => w.includes('host package provisioning skipped')),
      true,
      `expected warning log, got: ${JSON.stringify(fake.warnings)}`,
    )
  } finally {
    globalThis.fetch = prevFetch
  }

  // Verify mountRoutes calls ensureHostPackages BEFORE applyProfile when installing a hooked plugin
  const events = []
  let mountedHandler = null
  const webServer = {
    register(opts) {
      mountedHandler = opts.handler
      return () => {}
    },
  }
  mountRoutes(
    webServer,
    null,
    () => {
      events.push('applyProfile')
      return { token: 1 }
    },
    async (pkgs) => {
      events.push(`ensureHostPackages:${pkgs.join(',')}`)
      return { ok: true, installed: pkgs }
    },
  )

  const installRes = await dispatch(mountedHandler, {
    method: 'POST',
    path: '/plugins/install',
    body: { sourceId: 'local', pluginName: 'hooked-plugin' },
  })
  assert.equal(installRes.status, 200)
  assert.equal(installRes.body.ok, true)
  assert.deepEqual(events, [
    `ensureHostPackages:${install.HOOK_HOST_PACKAGES.join(',')}`,
    'applyProfile',
  ])

  events.length = 0
  const toggleOff = await dispatch(mountedHandler, {
    method: 'POST',
    path: '/plugins/hooked-plugin/toggle',
    body: { enabled: false },
  })
  assert.equal(toggleOff.status, 200)
  assert.deepEqual(events, ['applyProfile'])

  events.length = 0
  const toggleOn = await dispatch(mountedHandler, {
    method: 'POST',
    path: '/plugins/hooked-plugin/toggle',
    body: { enabled: true },
  })
  assert.equal(toggleOn.status, 200)
  assert.deepEqual(events, [
    `ensureHostPackages:${install.HOOK_HOST_PACKAGES.join(',')}`,
    'applyProfile',
  ])
})

test('concurrent ensureHostPackages calls serialize and install distinct missing package sets', async () => {
  resetHome()
  // Isolate findDshMainNodeModules() inside TEST_HOME/profiles/node_modules
  const sharedNm = join(TEST_HOME, 'profiles', 'node_modules')
  mkdirSync(join(sharedNm, '@deepseek-ai', 'dsh-app-boot'), { recursive: true })
  writeFileSync(
    join(sharedNm, '@deepseek-ai', 'dsh-app-boot', 'package.json'),
    JSON.stringify({ name: '@deepseek-ai/dsh-app-boot', version: '0.2.2-rc.5' }),
    'utf8',
  )

  const hookedDir = join(store.sourceCacheDir('local'), 'hooked-concurrent')
  mkdirSync(join(hookedDir, '.claude-plugin'), { recursive: true })
  mkdirSync(join(hookedDir, 'hooks'), { recursive: true })
  writeFileSync(join(hookedDir, '.claude-plugin', 'plugin.json'), JSON.stringify({ name: 'hooked-concurrent', version: '1.0.0' }))
  writeFileSync(join(hookedDir, 'hooks', 'hooks.json'), JSON.stringify({ hooks: { Stop: [{ matcher: '', hooks: [{ type: 'command', command: 'echo ok' }] }] } }))

  const lspDir = join(store.sourceCacheDir('local'), 'lsp-concurrent')
  mkdirSync(join(lspDir, '.claude-plugin'), { recursive: true })
  writeFileSync(join(lspDir, '.claude-plugin', 'plugin.json'), JSON.stringify({
    name: 'lsp-concurrent',
    version: '1.0.0',
    lspServers: {
      ts: { command: process.execPath, extensionToLanguage: { '.ts': 'typescript' } },
    },
  }))

  store.writeState({
    sources: [{ id: 'local', name: 'Local Plugins', url: 'local://', addedAt: Date.now() }],
    plugins: [],
  })

  const allHostPkgs = [...install.HOOK_HOST_PACKAGES, ...install.LSP_HOST_PACKAGES]
  const tarballs = new Map(allHostPkgs.map((pkg) => [
    pkg,
    makeTarGz({
      'package/package.json': JSON.stringify({ name: pkg, version: '0.2.2-rc.5' }),
      'package/index.js': `export const pkg = ${JSON.stringify(pkg)};\n`,
    }),
  ]))

  let holdHookFetch = true
  let releaseHookFetch = null
  let notifyHookFetchStarted = null
  const hookFetchStarted = new Promise((resolve) => { notifyHookFetchStarted = resolve })
  const hookFetchGate = new Promise((resolve) => { releaseHookFetch = resolve })
  let startupMode = true

  const fake = createFakeCtx()
  const prevFetch = globalThis.fetch
  globalThis.fetch = async (url) => {
    if (startupMode) return { ok: true, status: 200, json: async () => ({ versions: {} }) }
    const s = String(url)
    if (s.endsWith('.tgz')) {
      const pkg = decodeURIComponent(s.split('/').slice(-1)[0].replace(/\.tgz$/, ''))
      const body = tarballs.get(pkg)
      if (!body) return { ok: false, status: 404 }
      return { ok: true, status: 200, arrayBuffer: async () => body }
    }
    const pkg = decodeURIComponent(s.split('/').pop() || '')
    if (holdHookFetch && install.HOOK_HOST_PACKAGES.includes(pkg)) {
      holdHookFetch = false
      notifyHookFetchStarted()
      await hookFetchGate
    }
    return {
      ok: true,
      status: 200,
      json: async () => ({
        versions: {
          '0.2.2-rc.5': { dist: { tarball: `https://example.test/${encodeURIComponent(pkg)}.tgz` } },
        },
      }),
    }
  }

  try {
    apply(fake.ctx)
    await fake.listeners.get('profileContext')({ profileContext: { name: 'desktop' } })
    await apply.provisioned()
    startupMode = false

    const onWebServer = fake.listeners.get('webServer')
    assert.ok(onWebServer, 'webServer listener must register')
    onWebServer({
      webServer: fake.webServer,
      effect: fake.ctx.effect,
      on: fake.ctx.on,
      root: fake.ctx,
    })

    const pHooks = dispatch(fake.getHandler(), {
      method: 'POST',
      path: '/plugins/install',
      body: { sourceId: 'local', pluginName: 'hooked-concurrent' },
    })
    await Promise.race([
      hookFetchStarted,
      pHooks.then((r) => {
        throw new Error('pHooks finished before hookFetchStarted: ' + JSON.stringify(r))
      }),
    ])
    const pLsp = dispatch(fake.getHandler(), {
      method: 'POST',
      path: '/plugins/install',
      body: { sourceId: 'local', pluginName: 'lsp-concurrent' },
    })
    await new Promise((r) => setTimeout(r, 25))
    releaseHookFetch()

    const [resHooks, resLsp] = await Promise.all([pHooks, pLsp])
    assert.equal(resHooks.status, 200)
    assert.equal(resHooks.body.ok, true)
    assert.equal(resLsp.status, 200)
    assert.equal(resLsp.body.ok, true)

    assert.equal(install.hasHostPackagesInstalled(install.HOOK_HOST_PACKAGES), true, 'HOOK_HOST_PACKAGES must be installed')
    assert.equal(install.hasHostPackagesInstalled(install.LSP_HOST_PACKAGES), true, 'LSP_HOST_PACKAGES must not be skipped when overlapping HOOK_HOST_PACKAGES')
  } finally {
    releaseHookFetch?.()
    globalThis.fetch = prevFetch
  }
})
