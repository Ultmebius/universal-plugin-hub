import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync, rmSync, existsSync } from 'node:fs'
import { delimiter, join } from 'node:path'
import { tmpdir } from 'node:os'
import { gzipSync } from 'node:zlib'
import { EventEmitter } from 'node:events'
import { Readable } from 'node:stream'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const TEST_HOME = mkdtempSync(join(tmpdir(), 'uph-host-pkg-'))
const TEST_HOST_MODULES = join(TEST_HOME, 'profiles', 'node_modules')
process.env.DSH_HOME = TEST_HOME
process.env.DSH_PROFILE = 'desktop'

const store = await import('../src/store.js')
const parser = await import('../src/parser.js')
const install = await import('../src/install.js')
const { apply } = await import('../src/index.js')
const { mountRoutes } = await import('../src/routes.js')

test('the Hub package can be upgraded without pnpm build approval', () => {
  const { scripts } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
  for (const hook of ['preinstall', 'install', 'postinstall']) {
    assert.equal(scripts?.[hook], undefined, `${hook} would require pnpm build approval`)
  }
})

test('the manual LSP repair command returns a failure status when provisioning fails', () => {
  resetHome()
  const preload = `globalThis.fetch = async () => ({ok: true, json: async () => ({versions: {}})})`
  const script = fileURLToPath(new URL('./postinstall.js', import.meta.url))
  const result = spawnSync(process.execPath, ['--import', `data:text/javascript,${encodeURIComponent(preload)}`, script], {
    encoding: 'utf8',
  })
  assert.ifError(result.error)
  assert.match(result.stderr, /host package provisioning skipped/)
  assert.equal(result.status, 1)

  const version = install.findDshVersion(TEST_HOST_MODULES)
  for (const name of install.LSP_HOST_PACKAGES) {
    const pkgDir = join(TEST_HOST_MODULES, name)
    mkdirSync(pkgDir, { recursive: true })
    writeFileSync(join(pkgDir, 'package.json'), JSON.stringify({ name, version }))
  }
  const ready = spawnSync(process.execPath, [script], { encoding: 'utf8' })
  assert.ifError(ready.error)
  assert.equal(ready.status, 0, ready.stderr)
  assert.match(ready.stdout, /host packages already present/)
})

test.after(() => {
  try { rmSync(TEST_HOME, { recursive: true, force: true }) } catch {}
})

function resetHome(diskDshVersion = '0.2.2-rc.5') {
  try { rmSync(TEST_HOME, { recursive: true, force: true }) } catch {}
  mkdirSync(join(TEST_HOME, 'profiles', 'desktop'), { recursive: true })
  writeFileSync(join(TEST_HOME, 'profiles', 'desktop', 'cordis.patch.yml'), '[]\n', 'utf8')
  // Keep host discovery within the fixture regardless of installed DSH copies.
  const bootDir = join(TEST_HOST_MODULES, '@deepseek-ai', 'dsh-app-boot')
  mkdirSync(bootDir, { recursive: true })
  writeFileSync(join(bootDir, 'package.json'), JSON.stringify({ name: '@deepseek-ai/dsh-app-boot', version: diskDshVersion }))
  assert.equal(install.findDshMainNodeModules(), TEST_HOST_MODULES)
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

test('the installer and standalone host adapter share the same live profile and LSP API', async () => {
  resetHome()
  const host = await import('../src/host/lsp.js')
  for (const key of [
    'cordisPatchPath', 'resolveActiveProfileName', 'findDshMainNodeModules', 'findDshVersion',
    'resolveHostPackageRoot', 'hasHostPackagesInstalled', 'evaluateHostPackageCompatibility',
    'selectMatchingVersion', 'matchingPublishedVersion', 'installProfilePackages',
    'LSP_CORE_ID', 'LSP_TOOL_ID', 'LSP_HOST_PACKAGES',
  ]) {
    assert.ok(Object.hasOwn(host, key), key)
    assert.equal(install[key], host[key], key)
  }
  // Profile injection may happen after imports. Never snapshot paths when the
  // module loads, even if a Desktop profile is present on disk.
  const original = process.env.DSH_PROFILE
  try {
    assert.equal(host.resolveActiveProfileName(), 'desktop')
    process.env.DSH_PROFILE = 'preview-web'
    assert.equal(host.cordisPatchPath(), join(TEST_HOME, 'profiles', 'preview-web', 'cordis.patch.yml'))
    writeFileSync(join(TEST_HOME, 'cordis.patch.yml'), '[]\n')
    assert.equal(host.cordisPatchPath(), join(TEST_HOME, 'cordis.patch.yml'))
    mkdirSync(join(TEST_HOME, 'profiles', 'preview-web'), { recursive: true })
    writeFileSync(join(TEST_HOME, 'profiles', 'preview-web', 'cordis.patch.yml'), '[]\n')
    assert.equal(install.cordisPatchPath(), join(TEST_HOME, 'profiles', 'preview-web', 'cordis.patch.yml'))
  } finally {
    process.env.DSH_PROFILE = original
  }
})

test('Desktop uses the running Electron bundle over stale profiles and other installations', () => {
  resetHome()
  const resources = join(TEST_HOME, 'preview', 'Resources')
  const bundled = join(resources, 'app.asar', 'dsh', 'node_modules')
  const boot = join(bundled, '@deepseek-ai', 'dsh-app-boot')
  mkdirSync(boot, { recursive: true })
  writeFileSync(join(boot, 'package.json'), JSON.stringify({ version: '0.3.0-alpha.1' }))
  const electron = Object.getOwnPropertyDescriptor(process.versions, 'electron')
  const original = process.resourcesPath
  try {
    Object.defineProperty(process.versions, 'electron', { configurable: true, value: '44.11.5' })
    process.resourcesPath = resources
    assert.equal(install.findDshMainNodeModules(), bundled)
    assert.equal(install.findDshVersion(), '0.3.0-alpha.1')
    assert.equal(install.resolveHostPackageRoot(bundled), TEST_HOST_MODULES)
    // Electron without a DSH loader must still support profile-scoped hosts.
    process.resourcesPath = join(TEST_HOME, 'other-app', 'resources')
    assert.equal(install.findDshMainNodeModules(), TEST_HOST_MODULES)
  } finally {
    if (electron) Object.defineProperty(process.versions, 'electron', electron)
    else delete process.versions.electron
    if (original === undefined) delete process.resourcesPath
    else process.resourcesPath = original
  }
})

test('Node Web uses NODE_PATH with native delimiters before unrelated Desktop installations', () => {
  resetHome()
  rmSync(TEST_HOST_MODULES, { recursive: true })
  const resources = join(TEST_HOME, 'Programs', 'DeepSeek Harness', 'resources')
  const desktop = join(resources, 'app.asar.unpacked', 'dsh', 'node_modules')
  const web = join(TEST_HOME, process.platform === 'win32' ? 'web cache' : 'web;cache', 'node_modules')
  for (const nm of [desktop, web]) mkdirSync(join(nm, '@deepseek-ai', 'dsh-app-boot'), { recursive: true })
  const old = { LOCALAPPDATA: process.env.LOCALAPPDATA, NODE_PATH: process.env.NODE_PATH }
  const original = process.resourcesPath
  try {
    process.resourcesPath = resources
    process.env.LOCALAPPDATA = TEST_HOME
    process.env.NODE_PATH = [join(TEST_HOME, 'missing'), web].join(delimiter)
    assert.equal(install.findDshMainNodeModules(), web)
  } finally {
    if (original === undefined) delete process.resourcesPath
    else process.resourcesPath = original
    for (const [key, value] of Object.entries(old)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  }
})

test('resolveHostPackageRoot falls back from .asar and desktop bundle paths to profiles/node_modules', () => {
  resetHome()
  const expected = join(TEST_HOME, 'profiles', 'node_modules')
  assert.equal(install.resolveHostPackageRoot('D:\\Apps\\DeepSeek Harness\\resources\\app.asar\\dsh\\node_modules'), expected)
  assert.equal(install.resolveHostPackageRoot('/Applications/DeepSeek Harness.app/Contents/Resources/app.asar/dsh/node_modules'), expected)
  assert.equal(install.resolveHostPackageRoot(null), expected)

  const writableCustom = mkdtempSync(join(tmpdir(), 'uph-writable-nm-'))
  try {
    assert.equal(install.resolveHostPackageRoot(writableCustom), writableCustom)
    const portable = join(writableCustom, 'resources', 'app.asar.unpacked', 'dsh', 'node_modules')
    mkdirSync(portable, { recursive: true })
    assert.equal(install.resolveHostPackageRoot(portable), expected, 'portable app files must never be provisioned in place')
  } finally {
    rmSync(writableCustom, { recursive: true, force: true })
  }
})

test('selectMatchingVersion prioritizes exact lockstep version over newer alpha on same minor line', () => {
  assert.equal(install.selectMatchingVersion(['0.3.0-alpha.1', '0.3.0-rc.1', '0.3.0'], '0.3.0-rc.1'), '0.3.0-rc.1')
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
  const tarballs = new Map(install.LSP_HOST_PACKAGES.map((pkg) => [
    pkg,
    makeTarGz({
      'package/package.json': JSON.stringify({ name: pkg, version: '0.2.2-rc.5' }),
      'package/index.js': `export const name = ${JSON.stringify(pkg)};\n`,
    }),
  ]))

  let fetchCalls = 0
  const prevFetch = globalThis.fetch
  globalThis.fetch = async (url) => {
    fetchCalls += 1
    const s = String(url)
    if (s.endsWith('.tgz')) {
      const pkg = decodeURIComponent(s.split('/').slice(-1)[0].replace(/\.tgz$/, ''))
      return { ok: true, status: 200, arrayBuffer: async () => tarballs.get(pkg) }
    }
    const pkg = decodeURIComponent(s.split('/').pop() || '')
    return {
      ok: true,
      status: 200,
      json: async () => ({
        versions: {
          '0.2.2-rc.5': { dist: { tarball: `https://example.test/${encodeURIComponent(pkg)}.tgz` } },
          '0.2.3-alpha.2': { dist: { tarball: `https://example.test/${encodeURIComponent(pkg)}-alpha.tgz` } },
        },
      }),
    }
  }

  try {
    const res = await install.installProfilePackages(install.LSP_HOST_PACKAGES, {
      runtimeModules: asarNm,
      dshVersion: '0.2.2-rc.5',
    })
    assert.equal(res.ok, true)
    assert.deepEqual(res.installed, install.LSP_HOST_PACKAGES)
    assert.equal(install.hasHostPackagesInstalled(install.LSP_HOST_PACKAGES, asarNm, '0.2.2-rc.5'), true)

    const lspPkg = JSON.parse(readFileSync(join(TEST_HOME, 'profiles', 'node_modules', '@deepseek-ai', 'dsh-lsp', 'package.json'), 'utf8'))
    assert.equal(lspPkg.version, '0.2.2-rc.5')

    // Second run with matching version makes zero network calls.
    fetchCalls = 0
    const res2 = await install.installProfilePackages(install.LSP_HOST_PACKAGES, {
      runtimeModules: asarNm,
      dshVersion: '0.2.2-rc.5',
    })
    assert.equal(res2.ok, true)
    assert.deepEqual(res2.installed, [])
    assert.equal(fetchCalls, 0)

    // Stale 0.2.3-alpha.2 is repaired back to 0.2.2-rc.5.
    writeFileSync(
      join(TEST_HOME, 'profiles', 'node_modules', '@deepseek-ai', 'dsh-lsp', 'package.json'),
      JSON.stringify({ name: '@deepseek-ai/dsh-lsp', version: '0.2.3-alpha.2' }),
      'utf8',
    )
    const res3 = await install.installProfilePackages(install.LSP_HOST_PACKAGES, {
      runtimeModules: asarNm,
      dshVersion: '0.2.2-rc.5',
    })
    assert.equal(res3.ok, true)
    assert.deepEqual(res3.installed, ['@deepseek-ai/dsh-lsp'])
    const repairedPkg = JSON.parse(readFileSync(join(TEST_HOME, 'profiles', 'node_modules', '@deepseek-ai', 'dsh-lsp', 'package.json'), 'utf8'))
    assert.equal(repairedPkg.version, '0.2.2-rc.5')
  } finally {
    globalThis.fetch = prevFetch
  }
})

test('LSP provisioning verifies both registry and staged manifests before replacing a host package', async (t) => {
  const [name] = install.LSP_HOST_PACKAGES
  const dest = join(TEST_HOST_MODULES, name)
  const tarball = 'https://example.test/guard.tgz'
  let published, packed, downloads
  const original = globalThis.fetch
  t.after(() => { globalThis.fetch = original })
  globalThis.fetch = async url => {
    if (url === tarball) {
      downloads++
      return { ok: true, arrayBuffer: async () => makeTarGz({
        'package/package.json': JSON.stringify({ name, ...packed }),
      }) }
    }
    return { ok: true, json: async () => ({ versions: {
      [published.version]: { name, ...published, dist: { tarball } },
    } }) }
  }
  async function provision(dshVersion, metadata, manifest = metadata) {
    published = metadata
    packed = manifest
    downloads = 0
    return install.installProfilePackages([name], { runtimeModules: null, dshVersion })
  }

  resetHome()
  const wrongLine = await provision('0.3.0-alpha.1', {
    version: '0.2.2', peerDependencies: { '@deepseek-ai/dsh-agent': '0.2.2' },
  })
  assert.equal(wrongLine.ok, false, 'selecting the closest release does not prove compatibility')
  assert.deepEqual(wrongLine.installed, [])
  assert.equal(downloads, 0, 'do not download an explicitly incompatible release')
  assert.equal(existsSync(dest), false)

  const stale = { name, version: '0.2.2-rc.3' }
  mkdirSync(dest, { recursive: true })
  writeFileSync(join(dest, 'package.json'), JSON.stringify(stale))
  const wrongTarball = await provision('0.2.2', { version: '0.2.2' }, {
    version: '0.2.2', engines: { dsh: '>=0.3.0-0' },
  })
  assert.equal(wrongTarball.ok, false)
  assert.deepEqual(wrongTarball.installed, [])
  assert.equal(downloads, 1)
  assert.deepEqual(JSON.parse(readFileSync(join(dest, 'package.json'), 'utf8')), stale)
  assert.deepEqual(readdirSync(join(TEST_HOST_MODULES, '@deepseek-ai')).filter(s => s.includes('.staging-')), [])

  resetHome()
  const compatible = await provision('0.3.0-alpha.1', { version: '0.2.3', engines: { dsh: '>=0.2.2 <0.4.0' } })
  assert.deepEqual(compatible, { ok: true, installed: [name] }, 'contracts can explicitly bridge version lines')

  resetHome()
  const legacy = await provision('0.2.1', { version: '0.2.0' })
  assert.deepEqual(legacy, { ok: true, installed: [name] }, 'preserve pre-0.2.2 release-line fallback')
})

test('installProfilePackages skips packages already present in native runtimeModules', async () => {
  resetHome()
  const nativeNm = mkdtempSync(join(tmpdir(), 'uph-native-nm-'))
  try {
    for (const pkg of install.LSP_HOST_PACKAGES) {
      mkdirSync(join(nativeNm, pkg), { recursive: true })
      writeFileSync(join(nativeNm, pkg, 'package.json'), JSON.stringify({ name: pkg, version: '0.2.2-rc.5' }))
    }

    let fetchCalled = false
    const prevFetch = globalThis.fetch
    globalThis.fetch = async () => {
      fetchCalled = true
      return { ok: false, status: 500 }
    }
    try {
      const res = await install.installProfilePackages(install.LSP_HOST_PACKAGES, {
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

  const hookedDir = join(store.sourceCacheDir('local'), 'hooked-plugin')
  mkdirSync(join(hookedDir, '.claude-plugin'), { recursive: true })
  mkdirSync(join(hookedDir, 'hooks'), { recursive: true })
  writeFileSync(join(hookedDir, '.claude-plugin', 'plugin.json'), JSON.stringify({ name: 'hooked-plugin', version: '1.0.0' }))
  writeFileSync(join(hookedDir, 'hooks', 'hooks.json'), JSON.stringify({ hooks: { Stop: [{ matcher: '', hooks: [{ type: 'command', command: 'echo ok' }] }] } }))

  const lspDir = join(store.sourceCacheDir('local'), 'lsp-plugin')
  mkdirSync(join(lspDir, '.claude-plugin'), { recursive: true })
  writeFileSync(join(lspDir, '.claude-plugin', 'plugin.json'), JSON.stringify({
    name: 'lsp-plugin',
    version: '1.0.0',
    lspServers: { py: { command: process.execPath, extensionToLanguage: { '.py': 'python' } } },
  }))
  store.writeState({
    sources: [{ id: 'local', name: 'Local Plugins', url: 'local://', addedAt: Date.now() }],
    plugins: [],
  })

  const fake = createFakeCtx()
  const [missingPackage] = install.LSP_HOST_PACKAGES
  const version = install.findDshVersion(TEST_HOST_MODULES)
  const tarball = 'https://example.test/host-package.tgz'
  const requested = []
  const prevFetch = globalThis.fetch
  globalThis.fetch = async (url) => {
    requested.push(String(url))
    if (url === tarball) return { ok: false, status: 503 }
    return { ok: true, json: async () => ({ versions: { [version]: { version, dist: { tarball } } } }) }
  }
  try {
    apply(fake.ctx)
    const onProfile = fake.listeners.get('profileContext')
    assert.ok(onProfile, 'profileContext listener must register')
    await onProfile({ profileContext: { name: 'desktop' } })
    const result = await apply.provisioned()
    assert.equal(result.ok, false)
    assert.match(result.error, /HTTP 503/)
    assert.deepEqual(requested, [`https://registry.npmjs.org/${encodeURIComponent(missingPackage)}`, tarball])
    assert.equal(
      fake.warnings.some((w) => w.includes('host package provisioning skipped')),
      true,
      `expected warning log, got: ${JSON.stringify(fake.warnings)}`,
    )
  } finally {
    globalThis.fetch = prevFetch
  }

  // Verify mountRoutes calls ensureHostPackages BEFORE applyProfile for LSP plugins and skips for hook-only plugins
  const events = []
  let provisioningError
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
      if (provisioningError) return { ok: false, error: provisioningError, installed: [] }
      return { ok: true, installed: pkgs }
    },
  )

  const hookInstallRes = await dispatch(mountedHandler, {
    method: 'POST',
    path: '/plugins/install',
    body: { sourceId: 'local', pluginName: 'hooked-plugin' },
  })
  assert.equal(hookInstallRes.status, 200)
  assert.deepEqual(install.requiredHostPackagesForPlugin('hooked-plugin'), [])
  assert.deepEqual(events, ['applyProfile'])

  events.length = 0
  const installRes = await dispatch(mountedHandler, {
    method: 'POST',
    path: '/plugins/install',
    body: { sourceId: 'local', pluginName: 'lsp-plugin' },
  })
  assert.equal(installRes.status, 200)
  assert.equal(installRes.body.ok, true)
  assert.deepEqual(events, [
    `ensureHostPackages:${install.LSP_HOST_PACKAGES.join(',')}`,
    'applyProfile',
  ])

  events.length = 0
  const toggleOff = await dispatch(mountedHandler, {
    method: 'POST',
    path: '/plugins/lsp-plugin/toggle',
    body: { enabled: false },
  })
  assert.equal(toggleOff.status, 200)
  assert.deepEqual(events, ['applyProfile'])

  events.length = 0
  const toggleOn = await dispatch(mountedHandler, {
    method: 'POST',
    path: '/plugins/lsp-plugin/toggle',
    body: { enabled: true },
  })
  assert.equal(toggleOn.status, 200)
  assert.deepEqual(events, [
    `ensureHostPackages:${install.LSP_HOST_PACKAGES.join(',')}`,
    'applyProfile',
  ])

  provisioningError = 'package download failed (HTTP 503)'
  const refreshedDir = join(TEST_HOME, 'lsp-refresh')
  mkdirSync(join(refreshedDir, '.claude-plugin'), { recursive: true })
  writeFileSync(join(refreshedDir, '.claude-plugin', 'plugin.json'), readFileSync(join(lspDir, '.claude-plugin', 'plugin.json')))
  for (const call of [
    { path: '/plugins/install', body: { sourceId: 'local', pluginName: 'lsp-plugin' } },
    { path: '/plugins/lsp-plugin/toggle', body: { enabled: true } },
    { path: '/plugins/lsp-plugin/update' },
    { path: '/plugins/local/import', body: { path: refreshedDir, overwrite: true } },
  ]) {
    events.length = 0
    const response = await dispatch(mountedHandler, { method: 'POST', ...call })
    assert.equal(response.body.ok, true, `${call.path} must keep the saved plugin`)
    assert.equal(response.body.application, 'failed', `${call.path} must report unavailable LSP`)
    assert.match(response.body.applicationError, /LSP.*HTTP 503/)
    assert.deepEqual(events, [`ensureHostPackages:${install.LSP_HOST_PACKAGES.join(',')}`, 'applyProfile'])
  }
  provisioningError = undefined
  const retry = await dispatch(mountedHandler, { method: 'POST', path: '/plugins/lsp-plugin/update' })
  assert.equal(retry.body.ok, true)
  assert.equal(retry.body.application, 'scheduled')
})

test('startup provisioning joins the same queue as concurrent LSP installs', async () => {
  resetHome()

  for (const name of ['lsp-concurrent-1', 'lsp-concurrent-2']) {
    const dir = join(store.sourceCacheDir('local'), name)
    mkdirSync(join(dir, '.claude-plugin'), { recursive: true })
    writeFileSync(join(dir, '.claude-plugin', 'plugin.json'), JSON.stringify({
      name,
      version: '1.0.0',
      lspServers: {
        ts: { command: process.execPath, extensionToLanguage: { '.ts': 'typescript' } },
      },
    }))
  }

  store.writeState({
    sources: [{ id: 'local', name: 'Local Plugins', url: 'local://', addedAt: Date.now() }],
    plugins: [],
  })

  const allHostPkgs = [...install.LSP_HOST_PACKAGES]
  const tarballs = new Map(allHostPkgs.map((pkg) => [
    pkg,
    makeTarGz({
      'package/package.json': JSON.stringify({ name: pkg, version: '0.2.2-rc.5' }),
      'package/index.js': `export const pkg = ${JSON.stringify(pkg)};\n`,
    }),
  ]))

  let holdFetch = true
  let releaseFetch = null
  let notifyFetchStarted = null
  const fetchStarted = new Promise((resolve) => { notifyFetchStarted = resolve })
  const fetchGate = new Promise((resolve) => { releaseFetch = resolve })
  let packumentFetchCount = 0

  const fake = createFakeCtx()
  const prevFetch = globalThis.fetch
  globalThis.fetch = async (url) => {
    const s = String(url)
    if (s.endsWith('.tgz')) {
      const pkg = decodeURIComponent(s.split('/').slice(-1)[0].replace(/\.tgz$/, ''))
      const body = tarballs.get(pkg)
      if (!body) return { ok: false, status: 404 }
      return { ok: true, status: 200, arrayBuffer: async () => body }
    }
    packumentFetchCount += 1
    const pkg = decodeURIComponent(s.split('/').pop() || '')
    if (holdFetch && pkg === '@deepseek-ai/dsh-lsp') {
      holdFetch = false
      notifyFetchStarted()
      await fetchGate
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

    const onWebServer = fake.listeners.get('webServer')
    assert.ok(onWebServer, 'webServer listener must register')
    onWebServer({
      webServer: fake.webServer,
      effect: fake.ctx.effect,
      on: fake.ctx.on,
      root: fake.ctx,
    })

    const pFirst = dispatch(fake.getHandler(), {
      method: 'POST',
      path: '/plugins/install',
      body: { sourceId: 'local', pluginName: 'lsp-concurrent-1' },
    })
    await Promise.race([
      fetchStarted,
      pFirst.then((r) => {
        throw new Error('pFirst finished before fetchStarted: ' + JSON.stringify(r))
      }),
    ])
    const pSecond = dispatch(fake.getHandler(), {
      method: 'POST',
      path: '/plugins/install',
      body: { sourceId: 'local', pluginName: 'lsp-concurrent-2' },
    })
    await fake.listeners.get('profileContext')({ profileContext: { name: 'desktop' } })
    releaseFetch()

    const [resFirst, resSecond] = await Promise.all([pFirst, pSecond])
    assert.equal(resFirst.status, 200)
    assert.equal(resFirst.body.ok, true)
    assert.equal(resSecond.status, 200)
    assert.equal(resSecond.body.ok, true)
    assert.equal((await apply.provisioned()).ok, true)

    assert.equal(install.hasHostPackagesInstalled(install.LSP_HOST_PACKAGES), true, 'LSP_HOST_PACKAGES must be installed')
    assert.equal(packumentFetchCount, install.LSP_HOST_PACKAGES.length, 'serialized installs must fetch each packument once')
  } finally {
    releaseFetch?.()
    globalThis.fetch = prevFetch
  }
})

test('evaluateHostPackageCompatibility mirrors dsh-app-boot engines.dsh, peerDependencies, workspace tokens, and fallback', () => {
  assert.deepEqual(
    install.evaluateHostPackageCompatibility(
      {
        name: '@deepseek-ai/dsh-lsp',
        version: '0.2.2-rc.3',
        peerDependencies: { '@deepseek-ai/dsh-agent': '0.2.2-rc.3', '@deepseek-ai/cordis': '~4.1.0' },
      },
      '0.2.2-rc.5',
    ),
    { compatible: false, explicit: true },
  )

  assert.deepEqual(
    install.evaluateHostPackageCompatibility(
      {
        name: '@deepseek-ai/dsh-lsp',
        version: '0.2.2-rc.5',
        peerDependencies: { '@deepseek-ai/dsh-agent': '0.2.2-rc.5', '@deepseek-ai/cordis': '~4.1.0' },
      },
      '0.2.2-rc.5',
    ),
    { compatible: true, explicit: true },
  )

  assert.deepEqual(
    install.evaluateHostPackageCompatibility(
      {
        name: '@deepseek-ai/dsh-lsp',
        version: '0.2.2-rc.5',
        peerDependencies: { '@deepseek-ai/dsh-agent': '0.2.2-rc.5' },
      },
      '0.2.2',
    ),
    { compatible: false, explicit: true },
  )

  assert.deepEqual(
    install.evaluateHostPackageCompatibility(
      {
        name: '@deepseek-ai/dsh-lsp',
        version: '0.3.0',
        peerDependencies: { '@deepseek-ai/dsh-agent': '^0.3.0' },
      },
      '0.3.2',
    ),
    { compatible: true, explicit: true },
  )

  assert.deepEqual(
    install.evaluateHostPackageCompatibility(
      {
        name: '@deepseek-ai/dsh-lsp',
        version: '1.0.0',
        engines: { dsh: '>=0.4.0' },
        peerDependencies: { '@deepseek-ai/dsh-agent': '0.1.0' },
      },
      '0.4.5',
    ),
    { compatible: true, explicit: true },
  )
  assert.deepEqual(
    install.evaluateHostPackageCompatibility(
      {
        name: '@deepseek-ai/dsh-lsp',
        version: '1.0.0',
        engines: { dsh: '>=0.5.0' },
      },
      '0.4.5',
    ),
    { compatible: false, explicit: true },
  )
  assert.deepEqual(
    install.evaluateHostPackageCompatibility(
      {
        name: '@deepseek-ai/dsh-lsp',
        version: '1.0.0',
        engines: { dsh: 'not-a-valid-range' },
      },
      '0.4.5',
    ),
    { compatible: false, explicit: true },
  )

  for (const token of ['workspace:^', 'workspace:~', 'workspace:*']) {
    assert.deepEqual(
      install.evaluateHostPackageCompatibility(
        {
          name: '@deepseek-ai/dsh-lsp',
          version: '0.3.0',
          peerDependencies: { '@deepseek-ai/dsh-agent': token },
        },
        '0.3.0-rc.1',
      ),
      { compatible: true, explicit: true },
    )
  }
  assert.deepEqual(
    install.evaluateHostPackageCompatibility(
      {
        name: '@deepseek-ai/dsh-lsp',
        version: '0.3.0',
        engines: { dsh: 'workspace:*' },
      },
      '0.3.0-rc.1',
    ),
    { compatible: false, explicit: true },
  )

  assert.deepEqual(
    install.evaluateHostPackageCompatibility(
      { name: '@deepseek-ai/dsh-lsp', version: '0.2.2-rc.3' },
      '0.2.2-rc.5',
    ),
    { compatible: false, explicit: false },
  )
  assert.deepEqual(
    install.evaluateHostPackageCompatibility(
      { name: '@deepseek-ai/dsh-lsp', version: '0.2.2-rc.3' },
      '0.2.2-rc.3',
    ),
    { compatible: true, explicit: false },
  )
})

test('selectMatchingVersion supports contract-compatible packument maps and SemVer 2.0 prerelease order', () => {
  assert.equal(
    install.selectMatchingVersion(
      {
        '0.2.2-rc.3': { peerDependencies: { '@deepseek-ai/dsh-agent': '0.2.2-rc.3' } },
        '0.2.2-rc.5': { peerDependencies: { '@deepseek-ai/dsh-agent': '0.2.2-rc.5' } },
        '0.2.3-alpha.2': { peerDependencies: { '@deepseek-ai/dsh-agent': '0.2.3-alpha.2' } },
      },
      '0.2.2-rc.5',
    ),
    '0.2.2-rc.5',
  )

  assert.equal(
    install.selectMatchingVersion(
      {
        '1.0.0': { engines: { dsh: '^0.3.0' } },
        '2.1.0': { engines: { dsh: '>=0.4.0 <0.5.0' } },
        '3.0.0': { engines: { dsh: '>=0.5.0' } },
      },
      '0.4.5',
    ),
    '2.1.0',
  )

  assert.equal(
    install.selectMatchingVersion(
      {
        '0.3.0': { peerDependencies: { '@deepseek-ai/dsh-agent': '^0.3.0' } },
        '0.3.1': { peerDependencies: { '@deepseek-ai/dsh-agent': '^0.3.0' } },
        '0.4.0-alpha.1': { peerDependencies: { '@deepseek-ai/dsh-agent': '0.4.0-alpha.1' } },
      },
      '0.3.2',
    ),
    '0.3.1',
  )

  assert.equal(
    install.selectMatchingVersion(['0.2.2-rc.9', '0.2.2-rc.10'], '0.2.2-rc.11'),
    '0.2.2-rc.10',
  )
})

test('installProfilePackages upgrades same-patch rc.3 -> rc.5 and rc.5 -> stable, respects range contracts, and avoids loops', async () => {
  resetHome()
  const asarNm = 'D:\\Programs\\DeepSeek Harness\\resources\\app.asar\\dsh\\node_modules'
  const pkgRoot = join(TEST_HOME, 'profiles', 'node_modules', '@deepseek-ai', 'dsh-lsp')
  mkdirSync(pkgRoot, { recursive: true })
  writeFileSync(
    join(pkgRoot, 'package.json'),
    JSON.stringify({
      name: '@deepseek-ai/dsh-lsp',
      version: '0.2.2-rc.3',
      peerDependencies: { '@deepseek-ai/dsh-agent': '0.2.2-rc.3' },
    }),
    'utf8',
  )

  const makeLspTgz = (manifest) => makeTarGz({
    'package/package.json': JSON.stringify(manifest),
    'package/index.js': `export const version = ${JSON.stringify(manifest.version)};\n`,
  })

  const stableEntry = {
    version: '0.2.2',
    peerDependencies: { '@deepseek-ai/dsh-agent': '0.2.2' },
    dist: { tarball: 'https://example.test/lsp-0.2.2.tgz' },
  }
  const packument = {
    '0.2.2-rc.3': {
      version: '0.2.2-rc.3',
      peerDependencies: { '@deepseek-ai/dsh-agent': '0.2.2-rc.3' },
      dist: { tarball: 'https://example.test/lsp-0.2.2-rc.3.tgz' },
    },
    '0.2.2-rc.5': {
      version: '0.2.2-rc.5',
      peerDependencies: { '@deepseek-ai/dsh-agent': '0.2.2-rc.5' },
      dist: { tarball: 'https://example.test/lsp-0.2.2-rc.5.tgz' },
    },
    '0.2.3-alpha.2': {
      version: '0.2.3-alpha.2',
      peerDependencies: { '@deepseek-ai/dsh-agent': '0.2.3-alpha.2' },
      dist: { tarball: 'https://example.test/lsp-0.2.3-alpha.2.tgz' },
    },
    '0.3.0': {
      version: '0.3.0',
      engines: { dsh: '^0.3.0' },
      dist: { tarball: 'https://example.test/lsp-0.3.0.tgz' },
    },
  }

  let includeStable = false
  let metadataFetches = 0
  let totalFetches = 0
  const prevFetch = globalThis.fetch
  globalThis.fetch = async (url) => {
    totalFetches += 1
    const s = String(url)
    const activePackument = includeStable ? { ...packument, '0.2.2': stableEntry } : packument
    for (const [, manifest] of Object.entries(activePackument)) {
      if (s === manifest.dist.tarball) {
        return { ok: true, status: 200, arrayBuffer: async () => makeLspTgz({ name: '@deepseek-ai/dsh-lsp', ...manifest }) }
      }
    }
    metadataFetches += 1
    return {
      ok: true,
      status: 200,
      json: async () => ({ versions: activePackument }),
    }
  }

  try {
    // 1. Issue #4 core repro: 0.2.2-rc.3 -> 0.2.2-rc.5 with a single packument fetch
    const r1 = await install.installProfilePackages(['@deepseek-ai/dsh-lsp'], {
      runtimeModules: asarNm,
      dshVersion: '0.2.2-rc.5',
    })
    assert.equal(r1.ok, true)
    assert.deepEqual(r1.installed, ['@deepseek-ai/dsh-lsp'])
    assert.equal(metadataFetches, 1, 'should fetch packument only once per package')
    assert.equal(JSON.parse(readFileSync(join(pkgRoot, 'package.json'), 'utf8')).version, '0.2.2-rc.5')

    // Idempotent second run: zero fetches
    totalFetches = 0
    const r1Again = await install.installProfilePackages(['@deepseek-ai/dsh-lsp'], {
      runtimeModules: asarNm,
      dshVersion: '0.2.2-rc.5',
    })
    assert.deepEqual(r1Again, { ok: true, installed: [] })
    assert.equal(totalFetches, 0)

    // 2. Unpublished canary 0.2.2-rc.9 when 0.2.2-rc.5 is installed and best match is 0.2.2-rc.5: no reinstall loop
    const rCanary = await install.installProfilePackages(['@deepseek-ai/dsh-lsp'], {
      runtimeModules: asarNm,
      dshVersion: '0.2.2-rc.9',
    })
    assert.deepEqual(rCanary, { ok: true, installed: [] })
    assert.equal(JSON.parse(readFileSync(join(pkgRoot, 'package.json'), 'utf8')).version, '0.2.2-rc.5')

    // 3. Prerelease 0.2.2-rc.5 -> stable 0.2.2 upgrades properly once 0.2.2 is published
    includeStable = true
    metadataFetches = 0
    const rStable = await install.installProfilePackages(['@deepseek-ai/dsh-lsp'], {
      runtimeModules: asarNm,
      dshVersion: '0.2.2',
    })
    assert.equal(rStable.ok, true)
    assert.deepEqual(rStable.installed, ['@deepseek-ai/dsh-lsp'])
    assert.equal(metadataFetches, 1)
    assert.equal(JSON.parse(readFileSync(join(pkgRoot, 'package.json'), 'utf8')).version, '0.2.2')

    // 4. Range-compatible 0.3.0 against 0.3.2 stays untouched with zero network calls
    writeFileSync(
      join(pkgRoot, 'package.json'),
      JSON.stringify({ name: '@deepseek-ai/dsh-lsp', version: '0.3.0', engines: { dsh: '^0.3.0' } }),
      'utf8',
    )
    totalFetches = 0
    const rRange = await install.installProfilePackages(['@deepseek-ai/dsh-lsp'], {
      runtimeModules: asarNm,
      dshVersion: '0.3.2',
    })
    assert.deepEqual(rRange, { ok: true, installed: [] })
    assert.equal(totalFetches, 0)
  } finally {
    globalThis.fetch = prevFetch
  }
})

test('hasHostPackagesInstalled and ensureHostPackages reject stale host packages and repair before applyProfile', async () => {
  resetHome()
  const sharedNm = TEST_HOST_MODULES
  for (const pkg of install.LSP_HOST_PACKAGES) {
    mkdirSync(join(sharedNm, pkg), { recursive: true })
    writeFileSync(
      join(sharedNm, pkg, 'package.json'),
      JSON.stringify({ name: pkg, version: '0.2.2-rc.3', peerDependencies: { '@deepseek-ai/dsh-agent': '0.2.2-rc.3' } }),
      'utf8',
    )
  }

  assert.equal(install.hasHostPackagesInstalled(install.LSP_HOST_PACKAGES, sharedNm, '0.2.2-rc.5'), false)

  const lspDir = join(store.sourceCacheDir('local'), 'lsp-repair')
  mkdirSync(join(lspDir, '.claude-plugin'), { recursive: true })
  writeFileSync(join(lspDir, '.claude-plugin', 'plugin.json'), JSON.stringify({
    name: 'lsp-repair',
    version: '1.0.0',
    lspServers: { py: { command: process.execPath, extensionToLanguage: { '.py': 'python' } } },
  }))
  store.writeState({
    sources: [{ id: 'local', name: 'Local Plugins', url: 'local://', addedAt: Date.now() }],
    plugins: [],
  })

  const tarballs = new Map(install.LSP_HOST_PACKAGES.map((pkg) => [
    pkg,
    makeTarGz({
      'package/package.json': JSON.stringify({ name: pkg, version: '0.2.2-rc.5', peerDependencies: { '@deepseek-ai/dsh-agent': '0.2.2-rc.5' } }),
      'package/index.js': 'export default {};\n',
    }),
  ]))

  let startupPhase = true
  const fake = createFakeCtx()
  let versionSeenByReconcile = null
  const origGet = fake.ctx.get.bind(fake.ctx)
  fake.ctx.get = (name) => {
    if (name === 'hmr') {
      return {
        async reconcileProfile() {
          versionSeenByReconcile = JSON.parse(
            readFileSync(join(sharedNm, '@deepseek-ai', 'dsh-lsp', 'package.json'), 'utf8'),
          ).version
          return { ok: true }
        },
      }
    }
    return origGet(name)
  }

  const prevFetch = globalThis.fetch
  globalThis.fetch = async (url) => {
    if (startupPhase) return { ok: false, status: 503 }
    const s = String(url)
    if (s.endsWith('.tgz')) {
      const pkg = decodeURIComponent(s.split('/').slice(-1)[0].replace(/\.tgz$/, ''))
      return { ok: true, status: 200, arrayBuffer: async () => tarballs.get(pkg) }
    }
    const pkg = decodeURIComponent(s.split('/').pop() || '')
    return {
      ok: true,
      status: 200,
      json: async () => ({
        versions: {
          '0.2.2-rc.5': {
            version: '0.2.2-rc.5',
            peerDependencies: { '@deepseek-ai/dsh-agent': '0.2.2-rc.5' },
            dist: { tarball: `https://example.test/${encodeURIComponent(pkg)}.tgz` },
          },
        },
      }),
    }
  }

  try {
    apply(fake.ctx)
    await fake.listeners.get('profileContext')({ profileContext: { name: 'desktop' } })
    await apply.provisioned()
    startupPhase = false

    fake.listeners.get('webServer')({
      webServer: fake.webServer,
      effect: fake.ctx.effect,
      on: fake.ctx.on,
      root: fake.ctx,
    })

    const res = await dispatch(fake.getHandler(), {
      method: 'POST',
      path: '/plugins/install',
      body: { sourceId: 'local', pluginName: 'lsp-repair' },
    })
    assert.equal(res.status, 200)
    assert.equal(res.body.ok, true)
    await new Promise((r) => setTimeout(r, 30))

    assert.equal(versionSeenByReconcile, '0.2.2-rc.5')
    assert.equal(install.hasHostPackagesInstalled(install.LSP_HOST_PACKAGES, sharedNm, '0.2.2-rc.5'), true)
  } finally {
    globalThis.fetch = prevFetch
  }
})

test('installProfilePackages removes stale profiles/node_modules shadow when native runtimeModules has compatible copy', async () => {
  resetHome()
  const nativeNm = mkdtempSync(join(tmpdir(), 'uph-native-compat-'))
  const sharedNm = join(TEST_HOME, 'profiles', 'node_modules')
  const pkg = '@deepseek-ai/dsh-lsp'
  mkdirSync(join(nativeNm, pkg), { recursive: true })
  writeFileSync(
    join(nativeNm, pkg, 'package.json'),
    JSON.stringify({ name: pkg, version: '0.3.0', peerDependencies: { '@deepseek-ai/dsh-agent': '0.3.0' } }),
    'utf8',
  )
  mkdirSync(join(sharedNm, pkg), { recursive: true })
  writeFileSync(
    join(sharedNm, pkg, 'package.json'),
    JSON.stringify({ name: pkg, version: '0.2.2-rc.3', peerDependencies: { '@deepseek-ai/dsh-agent': '0.2.2-rc.3' } }),
    'utf8',
  )

  let fetchCalled = false
  const prevFetch = globalThis.fetch
  globalThis.fetch = async () => {
    fetchCalled = true
    return { ok: false, status: 500 }
  }

  try {
    assert.equal(install.hasHostPackagesInstalled([pkg], nativeNm, '0.3.0'), false)
    const res = await install.installProfilePackages([pkg], { runtimeModules: nativeNm, dshVersion: '0.3.0' })
    assert.deepEqual(res, { ok: true, installed: [] })
    assert.equal(fetchCalled, false)
    assert.equal(existsSync(join(sharedNm, pkg)), false)
    assert.equal(install.hasHostPackagesInstalled([pkg], nativeNm, '0.3.0'), true)
  } finally {
    globalThis.fetch = prevFetch
    rmSync(nativeNm, { recursive: true, force: true })
  }
})

test('startup repairs LSP packages for the live DSH and reloads saved LSP entries with fresh manifests', async () => {
  resetHome('0.2.2-rc.3')
  const sharedNm = TEST_HOST_MODULES
  for (const pkg of install.LSP_HOST_PACKAGES) {
    mkdirSync(join(sharedNm, pkg), { recursive: true })
    writeFileSync(
      join(sharedNm, pkg, 'package.json'),
      JSON.stringify({ name: pkg, version: '0.2.2-rc.3', peerDependencies: { '@deepseek-ai/dsh-agent': '0.2.2-rc.3' } }),
      'utf8',
    )
  }

  const allHostPkgs = [...install.LSP_HOST_PACKAGES]
  const lspIds = ['lsp-core', 'lsp-existing-demo', 'lsp-tool']
  install.writeCordisPatch([{ insert: [
    ...allHostPkgs.map((name, index) => ({ id: lspIds[index], name })),
    { id: 'unrelated', name: 'other-package' },
    { id: 'disabled-lsp', name: '@deepseek-ai/dsh-lsp-stdio', disabled: true },
  ] }])
  const tarballs = new Map(allHostPkgs.map((pkg) => [
    pkg,
    makeTarGz({
      'package/package.json': JSON.stringify({ name: pkg, version: '0.2.2-rc.5', peerDependencies: { '@deepseek-ai/dsh-agent': '0.2.2-rc.5' } }),
      'package/index.js': 'export default {};\n',
    }),
  ]))

  const fake = createFakeCtx()
  const hmr = fake.ctx.get('hmr')
  const invalidated = []
  let finishBoot
  let applying = false
  hmr.manifests = {
    invalidate(path) {
      assert.equal(applying, true, 'manifest invalidation belongs inside the DSH reload transaction')
      invalidated.push(path)
    },
  }
  hmr.runExclusive = async (reconcile) => {
    applying = true
    try { return await reconcile() } finally { applying = false }
  }
  const reconcileProfile = hmr.reconcileProfile.bind(hmr)
  hmr.reconcileProfile = (ids) => {
    assert.deepEqual(invalidated, allHostPkgs.map((pkg) => join(sharedNm, pkg, 'package.json')))
    return reconcileProfile(ids)
  }
  const queried = []
  const pluginPackages = {
    packageOf(specifier, parentURL) {
      queried.push({ specifier, parentURL })
      if (specifier === '@deepseek-ai/dsh-app-boot') return { version: '0.2.2-rc.5' }
      return undefined
    },
  }
  const origGet = fake.ctx.get.bind(fake.ctx)
  const appReady = {
    onReady(listener) {
      finishBoot = listener
      return () => { finishBoot = undefined }
    },
  }
  fake.ctx.get = (name) => {
    if (name === 'pluginPackages') return pluginPackages
    if (name === 'appReady') return appReady
    return origGet(name)
  }

  const prevFetch = globalThis.fetch
  globalThis.fetch = async (url) => {
    const s = String(url)
    if (s.endsWith('.tgz')) {
      const pkg = decodeURIComponent(s.split('/').slice(-1)[0].replace(/\.tgz$/, ''))
      return { ok: true, status: 200, arrayBuffer: async () => tarballs.get(pkg) }
    }
    const pkg = decodeURIComponent(s.split('/').pop() || '')
    return {
      ok: true,
      status: 200,
      json: async () => ({
        versions: {
          '0.2.2-rc.5': {
            version: '0.2.2-rc.5',
            peerDependencies: { '@deepseek-ai/dsh-agent': '0.2.2-rc.5' },
            dist: { tarball: `https://example.test/${encodeURIComponent(pkg)}.tgz` },
          },
        },
      }),
    }
  }

  try {
    apply(fake.ctx)
    const installAnchor = join(TEST_HOME, 'profiles', 'desktop', 'package.json')
    await fake.listeners.get('profileContext')({
      profileContext: { name: 'desktop', installAnchor },
      get: fake.ctx.get,
    })
    const res = await apply.provisioned()
    assert.equal(res.ok, true)
    assert.equal(res.installed.length, allHostPkgs.length)
    assert.equal(queried.some((q) => q.specifier === '@deepseek-ai/dsh-app-boot'), true)
    await new Promise((resolve) => setImmediate(resolve))
    assert.deepEqual(fake.hmrCalls, [], 'reconciliation must wait for the host to finish booting')
    assert.equal(typeof finishBoot, 'function')
    finishBoot()
    await new Promise((resolve) => setImmediate(resolve))
    assert.deepEqual(fake.hmrCalls, [lspIds])
    for (const pkg of allHostPkgs) {
      const m = JSON.parse(readFileSync(join(sharedNm, pkg, 'package.json'), 'utf8'))
      assert.equal(m.version, '0.2.2-rc.5')
    }

    await fake.listeners.get('profileContext')({ profileContext: { name: 'desktop', installAnchor }, get: fake.ctx.get })
    assert.deepEqual(await apply.provisioned(), { ok: true, installed: [] })
    assert.deepEqual(fake.hmrCalls, [lspIds], 'an already healthy startup must not reload the profile')
  } finally {
    globalThis.fetch = prevFetch
  }
})
