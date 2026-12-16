import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { once } from 'node:events'
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import { setTimeout as delay } from 'node:timers/promises'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import vm from 'node:vm'

const root = fs.mkdtempSync(join(tmpdir(), 'uph-recovery-'))
// Use real shallow clones. Rewrite only our test URLs, with network access disabled.
const env = {
  DSH_HOME: join(root, 'dsh'), DSH_AGENTS_HOME: join(root, 'agents'), DSH_PROFILE: 'desktop',
  UPH_OAUTH_STORE_DIR: join(root, 'oauth'), GIT_CONFIG_GLOBAL: join(root, 'gitconfig'),
  GIT_ALLOW_PROTOCOL: 'file', GIT_TERMINAL_PROMPT: '0',
}
const before = new Map(Object.keys(env).map(key => [key, process.env[key]]))
Object.assign(process.env, env)
after(() => {
  for (const [key, value] of before) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 10 })
})

const store = await import('../src/store.js')
const market = await import('../src/market.js')
const parser = await import('../src/parser.js')
const { installPlugin, updatePlugin, togglePlugin } = await import('../src/install.js')
git(root, 'config', '--file', env.GIT_CONFIG_GLOBAL, 'core.autocrlf', 'false')

function write(file, data) {
  fs.mkdirSync(dirname(file), { recursive: true })
  fs.writeFileSync(file, typeof data === 'string' ? data : JSON.stringify(data))
}
function git(cwd, ...args) {
  return execFileSync('git', args, { cwd, windowsHide: true, encoding: 'utf8' }).trim()
}
function repo(name, url = 'https://example.invalid/org/' + name + '.git') {
  const dir = join(root, name)
  fs.mkdirSync(dir)
  git(dir, 'init', '-b', 'main')
  git(dir, 'config', 'user.name', 'Test')
  git(dir, 'config', 'user.email', 'test@example.invalid')
  git(dir, 'config', '--file', env.GIT_CONFIG_GLOBAL, 'url.' + pathToFileURL(dir).href + '.insteadOf', url)
  const commit = () => {
    git(dir, 'add', '.')
    git(dir, 'commit', '-m', 'fixture')
    return git(dir, 'rev-parse', 'HEAD')
  }
  return { dir, url, commit }
}
function catalog(id, rows, url = 'local-market://' + id) {
  const cache = store.sourceCacheDir(id)
  write(join(cache, '.claude-plugin', 'marketplace.json'), { name: id, plugins: rows })
  const state = store.readState()
  if (!state.sources.some(s => s.id === id)) {
    state.sources.push({ id, name: id, url })
    store.writeState(state)
  }
  parser.invalidateMarketplaceCache(id)
  return cache
}
function plugin(dir, name, version) {
  write(join(dir, '.claude-plugin', 'plugin.json'), { name, version })
  write(join(dir, 'skills', name, 'SKILL.md'), '---\nname: ' + name + '\ndescription: Release\n---\n' + version)
}
function version(dir) {
  return JSON.parse(fs.readFileSync(join(dir, '.claude-plugin', 'plugin.json'))).version
}

test('host boot finds an update via real Git before any panel or detail request and keeps it across partial catalogs', async () => {
  const { mountRoutes } = await import('../src/routes.js')
  const upstream = repo('boot-discovery')
  const id = 'boot-discovery'
  const initial = store.readState()
  const file = join(upstream.dir, '.claude-plugin/marketplace.json')
  const publish = entries => {
    write(file, { name: id, plugins: entries })
    upstream.commit()
  }
  const entry = version => ({ name:'cold-plugin', source:'./unit', version })
  plugin(join(upstream.dir, 'unit'), 'cold-plugin', '0.10.45')
  publish([entry('0.10.45')])
  store.writeState({ ...initial, sources:[{id, name:id, url:upstream.url}],
    plugins:[{name:'cold-plugin', sourceId:id, version:'0.10.45', enabled:false}] })
  await market.ensureSourceCloned(id, upstream.url)
  publish([entry('0.10.46')])
  let handler
  const mount = () => mountRoutes({ register(route) { handler = route.handler } }, null, null, null, {})
  let stop = mount()
  const status = async () => {
    let value
    await handler({method:'GET',url:'/universal-plugin-hub/api/updates',headers:{}},
      {writeHead(code) { assert.equal(code,200) },end(body) { value=JSON.parse(body) }})
    return value
  }
  try {
    assert.equal((await status()).bootPending,true)
    await delay(1600)
    let current = await status()
    for (let i=0; current.checking.length && i<100; i++) { await delay(100); current=await status() }
    assert.equal(current.entries[0].version,'0.10.46')
    assert.equal(store.readState().plugins[0].version,'0.10.45')
    stop()
    publish([entry('0.10.47')])
    stop = mount()
    assert.equal((await status()).instance,current.instance)
    await delay(1700)
    assert.deepEqual((await status()).checking,[])
    assert.equal((await status()).entries[0].version,'0.10.46')
    const child = spawn(process.execPath, ['--input-type=module','-e', `
      import {mountRoutes} from './src/routes.js'
      import {setTimeout as wait} from 'node:timers/promises'
      let handler
      const stop = mountRoutes({ register(route){ handler=route.handler } },null,null,null,{})
      for (let i=0; i<150; i++) {
        await wait(100)
        let data
        await handler({method:'GET',url:'/universal-plugin-hub/api/updates',headers:{}},
          {writeHead(){}, end(body){data=JSON.parse(body)}})
        if (data.entries[0]?.version==='0.10.47') { stop(); process.exit(0) }
      }
      process.exit(1)
    `], { windowsHide:true, stdio:'inherit', cwd:new URL('../',import.meta.url) })
    assert.equal((await once(child,'exit'))[0],0,'fresh process checks the updated Git repository')
    publish([{name:'another',source:'./unit'}, {name:'cold-plugin',source:'../bad'}])
    const { Readable } = await import('node:stream')
    const req = Object.assign(Readable.from([Buffer.from(JSON.stringify({sourceId:id}))]), {
      method:'POST',url:'/universal-plugin-hub/api/market/refresh',
      headers:{host:'localhost',origin:'http://localhost','content-type':'application/json'},
    })
    await handler(req, {writeHead(){},end(){}})
    const after = await status()
    assert.equal(after.entries[0].version,'0.10.46')
    assert.deepEqual(after.failed,[id])
  } finally { stop(); store.writeState(initial) }
})

test('update checks resolve a versionless pinned reference at that SHA without installing its newer HEAD', async () => {
  const { mountRoutes } = await import('../src/routes.js')
  const marketRepo = repo('pinned-market')
  const external = repo('pinned-candidate')
  const id = 'pinned-market'
  const initial = store.readState()
  plugin(external.dir, 'pinned-item', '2.0.0')
  const sha = external.commit()
  plugin(external.dir, 'pinned-item', '3.0.0')
  external.commit()
  write(join(marketRepo.dir, '.claude-plugin/marketplace.json'), { plugins: [
    { name:'pinned-item', source:{source:'url', url:external.url, sha} },
    { name:'no-version', source:'./unversioned' },
  ] })
  marketRepo.commit()
  store.writeState({ ...initial, sources:[{id, name:id, url:marketRepo.url}],
    plugins:[{name:'pinned-item', sourceId:id, version:'1.0.0'}, {name:'no-version',sourceId:id}] })
  let handler
  const stop = mountRoutes({ register(route) { handler = route.handler } })
  async function call(method) {
    const {Readable}=await import('node:stream')
    let data
    const req = Object.assign(Readable.from([Buffer.from('{}')]), {
      method,url:'/universal-plugin-hub/api/updates',
      headers:{host:'localhost',origin:'http://localhost','content-type':'application/json'},
    })
    await handler(req, {writeHead(status){ assert.equal(status,200) },end(body){data=JSON.parse(body)}})
    return data
  }
  try {
    let current = await call('POST')
    for (let i=0; current.checking.length && i<120; i++) { await delay(100); current=await call('GET') }
    assert.deepEqual(current.failed,[])
    assert.equal(current.entries.find(r=>r.name==='pinned-item')?.version,'2.0.0')
    assert.ok(current.unknown.some(r=>r.name==='no-version'))
    assert.equal(fs.existsSync(store.installedDir('pinned-item')),false)
  } finally { stop(); store.writeState(initial) }
})

test('one malformed catalog entry does not hide valid siblings during preview or install', async () => {
  const id = 'mixed-market'
  const cache = catalog(id, [null, { name: 'bad/name', source: { source: 'url', url: 'https://example.invalid/bad' } },
    { name: 'kept', source: './bundle' }])
  plugin(join(cache, 'bundle'), 'kept', '1.0.0')
  assert.deepEqual(parser.readMarketplace(id, undefined, { compactCatalog: true }).map(p => p.name), ['kept'])
  assert.equal(parser.resolveMarketplacePluginDir(id, 'kept'), join(cache, 'bundle'))
  assert.equal((await installPlugin({ sourceId: id, pluginName: 'kept' })).plugin.version, '1.0.0')
})

test('a failed final rename while replacing a preview keeps the previous valid checkout', async t => {
  const a = repo('preview-first'), b = repo('preview-second')
  plugin(a.dir, 'original', '1.0.0')
  plugin(b.dir, 'replacement', '2.0.0')
  a.commit()
  b.commit()
  const id = 'preview-collision'
  const cache = await market.ensureSourceCloned(id, a.url)
  const rename = fs.renameSync
  let failedPublish = false
  let restoreAttempts = 0
  const fault = t.mock.method(fs, 'renameSync', (from, to) => {
    if (basename(from).startsWith('.clone-') && to === cache) {
      failedPublish = true
      throw new Error('publish failed')
    }
    if (failedPublish && to === cache && ++restoreAttempts === 1) {
      throw Object.assign(new Error('restore busy'), { code: 'EBUSY' })
    }
    return rename(from, to)
  })
  syncBuiltinESMExports()
  try {
    await assert.rejects(market.ensureSourceCloned(id, b.url), /publish failed/)
    assert.equal(restoreAttempts, 2)
    assert.equal(version(cache), '1.0.0')
    assert.equal(git(cache, 'config', 'remote.origin.url'), a.url)
  } finally {
    fault.mock.restore()
    syncBuiltinESMExports()
  }
  assert.equal(version(await market.ensureSourceCloned(id, b.url)), '2.0.0')
})

test('a different port on the same host is not the marketplace repository', async () => {
  const a = repo('port-a', 'http://localhost:31001/org/market.git')
  const b = repo('port-b', 'http://localhost:31002/org/market.git')
  plugin(a.dir, 'port-a', '1.0.0')
  plugin(b.dir, 'port-b', '2.0.0')
  a.commit()
  b.commit()
  await market.ensureSourceCloned('ports', a.url)
  const remote = await market.materializePlugin('ports', 'port-b', { source: 'url', url: b.url })
  assert.equal(version(remote.dir), '2.0.0')
})

test('deep Git namespaces fit a single cache filename without merging different repositories', async () => {
  const prefix = 'https://example.invalid/' + 'nested-team/'.repeat(25)
  const a = repo('deep-a', prefix + 'one.git')
  const b = repo('deep-b', prefix + 'two.git')
  plugin(a.dir, 'deep-a', '1.0.0')
  plugin(b.dir, 'deep-b', '2.0.0')
  a.commit()
  b.commit()
  const id = store.sourceIdFromGitUrl(a.url)
  assert.notEqual(id, store.sourceIdFromGitUrl(b.url))
  assert.equal(version(await market.ensureSourceCloned(id, a.url)), '1.0.0')
  const { dir } = await market.materializePlugin(id, 'deep-b', { source: 'url', url: b.url })
  assert.equal(version(dir), '2.0.0')
  assert.notEqual(dir, market.remoteCheckoutDir(a.url))
})

test('direct Git URLs work for catalog preview, install and update', async () => {
  const ext = repo('direct')
  const name = 'direct-url'
  plugin(ext.dir, name, '1.0.0')
  write(join(ext.dir, '.claude-plugin/plugin.json'), { name, version: '1.0.0', icon: './mark.svg' })
  write(join(ext.dir, 'mark.svg'), '<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16"><circle cx="8" cy="8" r="8"/></svg>')
  ext.commit()
  const id = 'direct-market'
  catalog(id, [{ name, source: ext.url }])
  const [row] = parser.readMarketplace(id)
  assert.equal(row.source.url, ext.url)
  assert.equal((await installPlugin({ sourceId: id, pluginName: name })).plugin.version, '1.0.0')
  const { installedPluginDetail } = await import('../src/install.js')
  const { listAtPlugins } = await import('../src/at-plugins.js')
  const icons = installedPluginDetail(name).icons
  assert.ok(icons.light.some(icon => icon.includes('mark.svg') || icon.startsWith('data:image/')))
  assert.deepEqual(listAtPlugins().find(p => p.name === name).icons, icons)
  assert.equal(version(parser.resolveMarketplacePluginDir(id, name)), '1.0.0')
  plugin(ext.dir, name, '2.0.0')
  ext.commit()
  assert.equal((await updatePlugin(name)).plugin.version, '2.0.0')
})

test('a string Git URL pointing back at the marketplace reuses its own checkout', async () => {
  const ext = repo('self-direct')
  const name = 'self-direct'
  plugin(ext.dir, name, '1.0.0')
  write(join(ext.dir, '.claude-plugin/marketplace.json'), { plugins: [{ name, source: ext.url }] })
  ext.commit()
  const id = 'self-direct-market'
  const cache = await market.ensureSourceCloned(id, ext.url)
  const [row] = parser.readMarketplace(id)
  assert.equal(row.version, '1.0.0')
  assert.equal(parser.resolveMarketplacePluginDir(id, name), cache)
  assert.equal((await market.materializePlugin(id, name, row.source)).dir, cache)
  assert.equal(fs.existsSync(market.remoteCheckoutDir(ext.url)), false)
})

test('a legacy detached pin cannot supply an unpinned preview or install', async () => {
  const ext = repo('old-detached')
  const name = 'old-detached'
  plugin(ext.dir, name, '1.0.0')
  const old = ext.commit()
  plugin(ext.dir, name, '2.0.0')
  ext.commit()
  const cache = market.remoteCheckoutDir(ext.url)
  git(root, 'clone', '--quiet', ext.url, cache)
  git(cache, 'checkout', '--quiet', '--detach', old)
  const source = { source: 'url', url: ext.url }
  assert.equal(parser.pluginDetail('detached', name, source), null)
  assert.equal(parser.pluginDetail('detached', name, { ...source, sha: old }).version, '1.0.0')
  const { dir } = await market.materializePlugin('detached', name, source)
  assert.equal(version(dir), '2.0.0')
  assert.equal(parser.pluginDetail('detached', name, source).version, '2.0.0')
})

test('an explicit branch rejects a legacy pin but a genuine tag remains reusable offline', async () => {
  const ext = repo('tag-or-branch')
  plugin(ext.dir, 'example', '1.0.0')
  const old = ext.commit()
  git(ext.dir, 'tag', '-a', 'v1', '-m', 'release')
  plugin(ext.dir, 'example', '2.0.0')
  ext.commit()
  const branch = { source: 'url', url: ext.url, ref: 'main' }
  const tag = { ...branch, ref: 'v1' }
  const cache = market.remoteCheckoutDir(ext.url, branch.ref)
  git(root, 'clone', '--quiet', ext.url, cache)
  git(cache, 'checkout', '--quiet', '--detach', old)
  assert.equal(parser.pluginContentDir('by-ref', 'example', branch, false), null)
  assert.equal(version((await market.materializePlugin('by-ref', 'example', branch)).dir), '2.0.0')
  const { dir } = await market.materializePlugin('by-ref', 'example', tag)
  assert.equal(version(dir), '1.0.0')
  fs.renameSync(ext.dir, ext.dir + '-offline')
  assert.equal(parser.pluginContentDir('by-ref', 'example', tag, false), dir)
  assert.equal((await market.materializePlugin('by-ref', 'example', tag)).dir, dir)
})

test('an update cannot pull a different market left at the same cache path', async () => {
  const id = 'origin-check'
  const name = 'origin-checked'
  const a = repo('origin-a'), b = repo('origin-b')
  for (const src of [a, b]) {
    plugin(src.dir, name, src === a ? '1.0.0' : '9.0.0')
    src.commit()
  }
  const state = store.readState()
  state.sources.push({ id, name: id, url: a.url })
  store.writeState(state)
  await market.ensureSourceCloned(id, a.url)
  await installPlugin({ sourceId: id, pluginName: name })
  await assert.rejects(market.ensureSourceCloned(id, b.url), /地址/)
  assert.equal(version(store.sourceCacheDir(id)), '1.0.0')
  // Simulate a wrong checkout left by a previous release, outside the Hub API.
  fs.renameSync(store.sourceCacheDir(id), join(root, 'original-cache'))
  git(root, 'clone', '--quiet', b.url, store.sourceCacheDir(id))
  assert.equal(version(store.sourceCacheDir(id)), '9.0.0')
  assert.equal((await updatePlugin(name)).plugin.version, '1.0.0')
  assert.equal(git(store.sourceCacheDir(id), 'config', 'remote.origin.url'), a.url)
  assert.equal(version(store.sourceCacheDir(id)), '1.0.0')
  assert.equal(version(store.installedDir(name)), '1.0.0')
})

test('pinned versions, unpinned installs and detail previews do not replace one another', async () => {
  const ext = repo('versions')
  plugin(ext.dir, 'history', '1.0.0')
  const sha = ext.commit()
  plugin(ext.dir, 'history', '2.0.0')
  ext.commit()
  const latest = { source: 'url', url: ext.url }
  const pinned = { ...latest, sha }
  const a = await market.materializePlugin('versions', 'one', pinned)
  const b = await market.materializePlugin('versions', 'two', latest)
  assert.equal(version(b.dir), '2.0.0')
  assert.equal(version(a.dir), '1.0.0')
  assert.equal(version(parser.pluginContentDir('versions', 'one', pinned, false)), '1.0.0')
  const short = await market.materializePlugin('versions', 'short', { ...latest, sha: sha.slice(0, 9) })
  assert.equal(version(short.dir), '1.0.0')
})

test('an unavailable commit cannot silently install HEAD or replace a working version', async () => {
  const ext = repo('unavailable')
  const name = 'protected-pin'
  plugin(ext.dir, name, '1.0.0')
  const sha = ext.commit()
  const source = { source: 'url', url: ext.url, sha }
  const id = 'pinned-market'
  catalog(id, [{ name, source }])
  await installPlugin({ sourceId: id, pluginName: name })
  plugin(ext.dir, name, '2.0.0')
  ext.commit()
  catalog(id, [{ name, source: { ...source, sha: '0'.repeat(40) } }])
  await assert.rejects(updatePlugin(name), /提交|版本|SHA/)
  assert.equal(version(store.installedDir(name)), '1.0.0')
  await assert.rejects(market.materializePlugin(id, name, { ...source, sha: 'mistyped' }), /提交|版本|SHA/)
})

test('installing a parent after a sparse child includes its other subdirectories', async () => {
  const ext = repo('sparse-parent')
  git(ext.dir, 'config', 'uploadpack.allowFilter', 'true')
  write(join(ext.dir, 'bundle', 'first', 'data.txt'), 'one')
  write(join(ext.dir, 'bundle', 'second', 'data.txt'), 'two')
  ext.commit()
  const source = { source: 'git-subdir', url: ext.url }
  await market.materializePlugin('sparse', 'first', { ...source, path: 'bundle/first' })
  const all = await market.materializePlugin('sparse', 'all', { ...source, path: 'bundle' })
  assert.equal(fs.readFileSync(join(all.dir, 'second', 'data.txt'), 'utf8'), 'two')
})

test('another market cannot change a shared checkout halfway through an install', async t => {
  const ext = repo('shared')
  const source = { source: 'url', url: ext.url }
  const id = 'consumer-a', name = 'shared-plugin'
  plugin(ext.dir, name, '1.0.0')
  write(join(ext.dir, 'payload.txt'), '1.0.0')
  ext.commit()
  catalog(id, [{ name, source }])
  const { dir } = await market.materializePlugin(id, name, source)
  plugin(ext.dir, name, '2.0.0')
  write(join(ext.dir, 'payload.txt'), '2.0.0')
  ext.commit()

  // Pause one file while a second market refreshes the same remote.
  let refresh
  const copy = fsp.copyFile
  const gate = t.mock.method(fsp, 'copyFile', async (from, to, flags) => {
    if (from === join(dir, 'payload.txt')) {
      refresh = market.materializePlugin('consumer-b', name, source, { refresh: true })
      await Promise.race([refresh, delay(1500)])
    }
    return copy(from, to, flags)
  })
  syncBuiltinESMExports()
  try {
    await installPlugin({ sourceId: id, pluginName: name })
    assert.ok(refresh)
    await refresh
    assert.equal(version(dir), '2.0.0')
    const installed = store.installedDir(name)
    assert.equal(version(installed), '1.0.0')
    assert.equal(fs.readFileSync(join(installed, 'payload.txt'), 'utf8'), '1.0.0')
  } finally {
    gate.mock.restore()
    syncBuiltinESMExports()
  }
})

test('losing the marketplace cache does not strand an installed plugin on its old version', async () => {
  const src = repo('refill')
  const name = 'refill-plugin'
  const id = 'refill'
  const rows = [{ name, source: './bundle' }]
  write(join(src.dir, '.claude-plugin', 'marketplace.json'), { plugins: rows })
  plugin(join(src.dir, 'bundle'), name, '1.0.0')
  src.commit()
  await market.ensureSourceCloned(id, src.url)
  catalog(id, rows, src.url)
  await installPlugin({ sourceId: id, pluginName: name })
  await togglePlugin(name, false)
  fs.renameSync(store.sourceCacheDir(id), join(root, 'removed-cache'))
  plugin(join(src.dir, 'bundle'), name, '2.0.0')
  src.commit()
  const update = await updatePlugin(name)
  assert.equal(update.plugin.version, '2.0.0')
  assert.equal(update.plugin.enabled, false)
  assert.equal(fs.existsSync(join(store.dshSkillsDir(), name)), false)
})

test('rollback leaves an unrelated replacement intact after successful publication', async () => {
  const {stagePluginUpdate} = await import('../src/install/files.js')
  const base = join(root,'replacement')
  const target = join(base,'installed')
  const source = join(base,'source')
  plugin(target,'replacement','1.0.0')
  plugin(source,'replacement','2.0.0')
  const stage = await stagePluginUpdate(source,target)
  await stage.publish()
  fs.renameSync(target, join(base,'moved'))
  write(join(target,'unrelated'),'keep')
  const backup = join(base,fs.readdirSync(base).find(p=>p.startsWith('.update-')),'previous')
  await assert.rejects(stage.restore(), err=>err.message.includes(backup))
  assert.equal(fs.readFileSync(join(target,'unrelated'),'utf8'),'keep')
  assert.equal(version(backup),'1.0.0')
})

test('Windows staged update retries a temporarily inaccessible destination check', {skip:process.platform!=='win32'}, async t => {
  const {stagePluginUpdate} = await import('../src/install/files.js')
  const target = join(root,'temporarily-locked')
  const source = join(root,'new-version')
  plugin(target,'locked','1.0.0')
  plugin(source,'locked','2.0.0')
  const stage = await stagePluginUpdate(source,target)
  const lstat = fs.lstatSync
  let blocked = false
  const fault = t.mock.method(fs,'lstatSync',(file,options)=>{
    if (file===target && !fs.existsSync(target) && !blocked) {
      blocked = true
      throw Object.assign(Error('busy'),{path:target,syscall:'lstat',code:'EPERM'})
    }
    return lstat(file,options)
  })
  syncBuiltinESMExports()
  t.after(()=>{fault.mock.restore();syncBuiltinESMExports()})
  await stage.publish()
  assert.ok(blocked)
  assert.equal(version(target),'2.0.0')
  stage.discard()
})

for (const scenario of ['temporary', 'persistent', 'backup-locked', 'unexpected-target']) {
  test('Windows staged update: ' + scenario, { skip: process.platform !== 'win32' }, async t => {
    const name = 'rename-' + scenario
    const dir = join(catalog(name, [{ name, source: './bundle' }]), 'bundle')
    plugin(dir, name, '1.0.0')
    await installPlugin({ sourceId: name, pluginName: name })
    const target = store.installedDir(name)
    const skill = join(store.dshSkillsDir(), name, 'SKILL.md')
    plugin(dir, name, '2.0.0')
    const rename = fs.renameSync
    let attempts = 0, restores = 0, backup
    const fault = t.mock.method(fs, 'renameSync', (from, to) => {
      if (from === target && basename(to) === 'previous') backup = to
      if (to === target && ['next', 'previous'].includes(basename(from))) {
        const publish = basename(from) === 'next'
        if (publish) attempts++
        else restores++
        if (publish && scenario === 'unexpected-target') write(join(target, 'other'), 'unrelated')
        if (publish ? scenario !== 'temporary' || attempts === 1
                    : scenario === 'backup-locked' || (scenario === 'persistent' && restores === 1)) {
          throw Object.assign(new Error('locked'), { code:'EPERM', syscall:'rename', path:from, dest:to })
        }
      }
      return rename(from, to)
    })
    syncBuiltinESMExports()
    t.after(() => { fault.mock.restore(); syncBuiltinESMExports() })
    if (scenario === 'temporary') {
      assert.equal((await updatePlugin(name)).plugin.version, '2.0.0')
      assert.equal(attempts, 2)
      assert.match(fs.readFileSync(skill, 'utf8'), /2\.0\.0/)
    } else if (scenario === 'persistent') {
      await assert.rejects(updatePlugin(name), /已恢复旧版/)
      assert.equal(attempts, 6)
      assert.equal(restores, 2)
      assert.equal(version(target), '1.0.0')
      assert.match(fs.readFileSync(skill, 'utf8'), /1\.0\.0/)
      assert.equal(store.readState().plugins.find(p=>p.name===name).version,'1.0.0')
    } else {
      await assert.rejects(updatePlugin(name), err => err.message.includes(backup))
      assert.equal(version(backup), '1.0.0')
      if (scenario === 'unexpected-target') assert.equal(fs.readFileSync(join(target, 'other'), 'utf8'), 'unrelated')
    }
  })
}

test('a failed projection restores installed files and native skills, and allows a retry', async () => {
  const name = 'recovery-skill'
  const id = 'recovery'
  const dir = join(catalog(id, [{ name, source: './bundle' }]), 'bundle')
  plugin(dir, name, '1.0.0')
  await installPlugin({ sourceId: id, pluginName: name })
  const previous = store.readState().plugins.find(p => p.name === name)
  const skill = join(store.dshSkillsDir(), name, 'SKILL.md')
  const content = fs.readFileSync(skill, 'utf8')
  fs.renameSync(join(dir, 'skills'), join(root, 'original-skills'))
  write(join(dir, 'skills'), 'not a directory')
  write(join(dir, '.claude-plugin', 'plugin.json'), { name, version: '2.0.0' })
  await assert.rejects(updatePlugin(name))
  assert.equal(version(store.installedDir(name)), '1.0.0')
  assert.equal(fs.readFileSync(skill, 'utf8'), content)
  assert.deepEqual(store.readState().plugins.find(p => p.name === name), previous)
  fs.unlinkSync(join(dir, 'skills'))
  plugin(dir, name, '2.0.0')
  assert.equal((await updatePlugin(name)).plugin.version, '2.0.0')
  assert.match(fs.readFileSync(skill, 'utf8'), /2\.0\.0/)
})

test('failed state publication restores the previous hooks and removes only new skills', async t => {
  const id = 'state-failure'
  const name = 'old-release'
  const dir = join(catalog(id, [{ name, source: './bundle' }]), 'bundle')
  plugin(dir, name, '1.0.0')
  const hooks = join(dir, 'hooks', 'hooks.json')
  write(hooks, { hooks: { SessionStart: [{ matcher: 'startup', hooks: [{ type: 'command', command: 'echo old' }] }] } })
  await installPlugin({ sourceId: id, pluginName: name })
  const previous = fs.readFileSync(store.compiledHooksPath(name), 'utf8')
  fs.unlinkSync(hooks)
  plugin(dir, name, '2.0.0')
  write(join(dir, 'skills', 'new-only', 'SKILL.md'), '# extra')
  const rename = fs.renameSync
  const fault = t.mock.method(fs, 'renameSync', (from, to) => {
    if (to === store.statePath()) throw new Error('state is locked')
    return rename(from, to)
  })
  syncBuiltinESMExports()
  try {
    await assert.rejects(updatePlugin(name), /state is locked/)
    assert.equal(fs.readFileSync(store.compiledHooksPath(name), 'utf8'), previous)
    assert.equal(fs.existsSync(join(store.dshSkillsDir(), 'new-only')), false)
    assert.equal(version(store.installedDir(name)), '1.0.0')
    assert.match(fs.readFileSync(join(store.dshSkillsDir(), name, 'SKILL.md'), 'utf8'), /1\.0\.0/)
    assert.deepEqual(fs.readdirSync(store.marketRoot()).filter(f => f.startsWith('.state.')), [])
  } finally {
    fault.mock.restore()
    syncBuiltinESMExports()
  }
})

test('repair after losing the installation directory rolls back a failed update without losing native copies', async t => {
  const name = 'missing-target'
  const id = 'missing-target-market'
  const dir = join(catalog(id, [{ name, source: './bundle' }]), 'bundle')
  plugin(dir, name, '1.0.0')
  await installPlugin({ sourceId: id, pluginName: name })
  const original = store.readState().plugins.find(p => p.name === name)
  fs.renameSync(store.installedDir(name), join(root, 'removed-installation'))
  plugin(dir, name, '2.0.0')
  write(join(dir, 'skills', 'repair-extra', 'SKILL.md'), '# extra')
  const rename = fs.renameSync
  const fault = t.mock.method(fs, 'renameSync', (from, to) => {
    if (to === store.statePath()) throw new Error('repair publish failed')
    return rename(from, to)
  })
  syncBuiltinESMExports()
  try {
    await assert.rejects(updatePlugin(name), /repair publish failed/)
    assert.equal(fs.existsSync(store.installedDir(name)), false)
    assert.equal(fs.existsSync(join(store.dshSkillsDir(), 'repair-extra')), false)
    assert.match(fs.readFileSync(join(store.dshSkillsDir(), name, 'SKILL.md'), 'utf8'), /1\.0\.0/)
    assert.deepEqual(store.readState().plugins.find(p => p.name === name), original)
  } finally {
    fault.mock.restore()
    syncBuiltinESMExports()
  }
  assert.equal((await updatePlugin(name)).plugin.version, '2.0.0')
})

test('the update notification does not say disabled skills are running', async () => {
  const code = fs.readFileSync(new URL('../client/src/ui/application-toast.js', import.meta.url), 'utf8')
  const update = vm.runInNewContext(code + '\nperformPluginUpdate', {
    api: async () => ({ ok: true, application: 'applied', plugin: { name: 'off', enabled: false }, skills: ['one'] }),
    clearMcpToolsCache() {},
  })
  const notices = []
  await update('off', async () => {}, (title, body) => notices.push({ title, body }))
  assert.equal(notices.length, 1)
  assert.match(notices[0].body, /未启用|已停用|已禁用|关闭/)
  assert.doesNotMatch(notices[0].body, /已.*生效/)
})

test('update and rollback work while the plugin directory is another process cwd', async () => {
  const name = 'busy-directory'
  const id = 'in-place'
  const dir = join(catalog(id, [{ name, source: './plugin' }]), 'plugin')
  plugin(dir, name, '1.0.0')
  await installPlugin({ sourceId: id, pluginName: name })
  const holder = spawn(process.execPath, ['-e', "process.stdin.resume(); console.log('ready')"], {
    cwd: store.installedDir(name), windowsHide: true, stdio: ['pipe', 'pipe', 'inherit'],
  })
  const closed = once(holder, 'close')
  try {
    await Promise.race([once(holder.stdout, 'data'), closed.then(() => assert.fail('cwd holder exited early'))])
    plugin(dir, name, '2.0.0')
    await updatePlugin(name)
    assert.equal(version(store.installedDir(name)), '2.0.0')
    fs.renameSync(join(dir, 'skills'), join(root, 'busy-old-skills'))
    write(join(dir, 'skills'), 'not a directory')
    write(join(dir, '.claude-plugin', 'plugin.json'), { name, version: '3.0.0' })
    await assert.rejects(updatePlugin(name))
    assert.equal(version(store.installedDir(name)), '2.0.0')
    assert.equal(store.readState().plugins.find(p => p.name === name).version, '2.0.0')
    assert.match(fs.readFileSync(join(store.dshSkillsDir(), name, 'SKILL.md'), 'utf8'), /2\.0\.0/)
  } finally {
    holder.stdin.end()
    await closed
  }
})
