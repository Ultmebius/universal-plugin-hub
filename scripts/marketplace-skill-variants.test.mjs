import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { join, dirname } from 'node:path'
import { tmpdir } from 'node:os'

const home = fs.mkdtempSync(join(tmpdir(), 'uph-variants-'))
Object.assign(process.env, {
  DSH_HOME: home, DSH_AGENTS_HOME: join(home, 'agents'), DSH_PROFILE: 'desktop',
  UPH_OAUTH_STORE_DIR: join(home, 'oauth'), GIT_ALLOW_PROTOCOL: 'file'
})
after(() => fs.rmSync(home, { recursive: true, force: true, maxRetries: 5 }))
const { readMarketplace, pluginDetail, listConnectors, invalidateMarketplaceCache } = await import('../src/parser.js')
const { sourceCacheDir, installedDir, dshSkillsDir, readState, writeState, compiledHooksPath } = await import('../src/store.js')
const { installPlugin, installedPluginDetail, installedPluginIconIdentity, togglePlugin, uninstallPlugin, syncAllInstalledSkillsToDsh } = await import('../src/install.js')
const { collectPluginCapabilities, listAtPlugins } = await import('../src/at-plugins.js')
const id = 'test-bundles'
const root = sourceCacheDir(id)
writeState({...readState(),sources:[{id,name:'Test',url:'offline'}]})
const six = ['hyperframes', 'hyperframes-cli', 'hyperframes-registry', 'media-use', 'reverse-any-video', 'style-sampling']
const nine = [...six, 'figma', 'remotion-to-hyperframes', 'slideshow']
const paths = six.map(name => './skills/' + name)
const write = (file, data) => {
  fs.mkdirSync(dirname(file), { recursive: true })
  fs.writeFileSync(file, typeof data === 'string' ? data : JSON.stringify(data))
}
function catalog(skills = paths) {
  write(join(root, '.claude-plugin/marketplace.json'), {name:'bundles',plugins:[
    {name:'hyperframes',source:'./',description:'Recommended: all published skills'},
    {name:'core-skills',source:'./',description:'Legacy core-only installation.',strict:true,skills},
    {name:'different',source:'./other',skills:['./skills/a']},
  ]})
  invalidateMarketplaceCache(id)
}
const manifest = {name:'hyperframes',version:'0.10.40',description:'Shared root'}
write(join(root, '.claude-plugin/plugin.json'), manifest)
write(join(root, '.codex-plugin/plugin.json'), {...manifest,skills:'./skills/',interface:{displayName:'HyperFrames by HeyGen',shortDescription:'Write HTML, render video'}})
for (const name of nine) write(join(root,'skills', name,'SKILL.md'), '---\nname: '+name+'\ndescription: Test\n---\nContent')
write(join(root, 'other/.claude-plugin/plugin.json'), {name:'different'})
for (const name of ['a','b']) write(join(root,'other/skills',name,'SKILL.md'), 'Test')
const rowFor = name => readMarketplace(id,new Set([name]))[0]
const detail = name => {
  const row = rowFor(name)
  return pluginDetail(id,name,row.source,row)
}
const names = plugin => plugin.skills.map(s=>s.name).sort()

for (const [sourceId, name, brand, source] of [
  ['moved-skills', 'hyperframes', 'HyperFrames by HeyGen', './skills'],
  ['another-market', 'example-kit', 'ExampleKIT Pro', './bundles/creative/modules'],
]) {
  test('nested shared plugin keeps its own brand and independent entries: ' + sourceId, () => {
    const cache = sourceCacheDir(sourceId)
    const parent = sourceId === 'moved-skills' ? cache : join(cache, 'bundles/creative')
    const dir = join(cache, source)
    write(join(cache, '.claude-plugin/marketplace.json'), { plugins: [
      { name, source, description: 'Full', skills: ['./one', './two'] },
      { name: 'core-skills', source, description: 'Core', skills: ['./one'] },
      { name: 'named', source, meta: { title: 'Special edition' } },
      { name: 'elsewhere', source: './unrelated' },
      { name: 'another', source: './unrelated' },
    ] })
    write(join(parent, '.claude-plugin/plugin.json'), { name })
    write(join(parent, '.codex-plugin/plugin.json'), {
      name, interface: { displayName: brand }, description: 'Never inherited',
      skills: ['./outside'], mcpServers: { outside: { command: 'ignored' } },
    })
    write(join(dir, '.claude-plugin/plugin.json'), { name })
    write(join(cache, 'unrelated/.claude-plugin/plugin.json'), { name: 'other' })
    for (const skill of ['one', 'two']) write(join(dir, skill, 'SKILL.md'), 'Test')
    const [core] = readMarketplace(sourceId, new Set(['core-skills']))
    assert.equal(core.displayName, brand)
    const detail = pluginDetail(sourceId, core.name, source, core, { preferInstalled: false })
    assert.equal(detail.displayName, brand)
    assert.equal(detail.description, 'Core')
    assert.deepEqual(names(detail), ['one'])
    assert.equal(detail.connectors.length, 0)
    assert.equal(installedPluginIconIdentity({ name: core.name, sourceId, displayName: 'Core skills' }, undefined, null, core).displayName, brand)
    const rows = readMarketplace(sourceId, undefined, { compactCatalog: true })
    assert.deepEqual(rows.map(row => row.displayName), [brand, brand, 'Special edition', 'Elsewhere', 'Another'])
    assert.deepEqual(rows.slice(0, 2).map(row => row.name), [name, 'core-skills'])
    write(join(dir, '.claude-plugin/plugin.json'), { name, displayName: 'Local Brand' })
    invalidateMarketplaceCache(sourceId)
    assert.equal(readMarketplace(sourceId)[0].displayName, 'Local Brand')
  })
}

for (const conflict of ['parent', 'child']) {
  test('nested titles reject conflicting plugin identities in the ' + conflict, () => {
    const sourceId = 'conflicting-' + conflict
    const cache = sourceCacheDir(sourceId)
    const name = 'studio-kit'
    const source = './modules'
    write(join(cache, '.claude-plugin/marketplace.json'), { plugins: [{ name, source }] })
    write(join(cache, '.claude-plugin/plugin.json'), { name })
    write(join(cache, '.codex-plugin/plugin.json'), {
      name: conflict === 'parent' ? 'unrelated' : name, interface: { displayName: 'StudioKit Pro' },
    })
    write(join(cache, source, '.claude-plugin/plugin.json'), { name })
    if (conflict === 'child') write(join(cache, source, '.codex-plugin/plugin.json'), { name: 'unrelated' })
    const [row] = readMarketplace(sourceId)
    assert.equal(row.displayName, 'Studio kit')
    assert.equal(installedPluginIconIdentity({ name, sourceId, displayName: 'Installed' }, undefined, null, row).displayName, 'Installed')
  })
}

test('nested titles read the parent plugin.json without borrowing a marketplace sibling title', () => {
  const sourceId = 'nested-root-json'
  const cache = sourceCacheDir(sourceId)
  const name = 'studio-kit'
  write(join(cache, '.claude-plugin/marketplace.json'), { plugins: [
    { name, source: './other', displayName: 'Different edition' },
    { name: 'starter', source: './modules' },
    { name: 'complete', source: './modules' },
  ] })
  write(join(cache, 'plugin.json'), { name, displayName: 'StudioKit Pro' })
  write(join(cache, 'modules/.claude-plugin/plugin.json'), { name })
  assert.deepEqual(readMarketplace(sourceId).map(row => row.displayName), ['Different edition', 'StudioKit Pro', 'StudioKit Pro'])
})

test('nested titles preserve portable manifest precedence over the Codex sidecar', () => {
  const sourceId = 'nested-portable'
  const cache = sourceCacheDir(sourceId)
  const name = 'studio-kit'
  write(join(cache, '.claude-plugin/marketplace.json'), { plugins: [{ name, source: './modules' }] })
  write(join(cache, 'modules/.claude-plugin/plugin.json'), { name })
  write(join(cache, '.codex-plugin/plugin.json'), { name, interface: { displayName: 'Sidecar' } })
  write(join(cache, 'plugin.json'), {
    name, extensions: { 'com.openai': { interface: { displayName: 'Portable' } } },
  })
  assert.equal(readMarketplace(sourceId)[0].displayName, 'Portable')
})

test('a child manifest meta.title takes precedence over the enclosing plugin title', () => {
  const sourceId = 'nested-child-title'
  const cache = sourceCacheDir(sourceId)
  const name = 'studio-kit'
  const source = './modules'
  const market = join(cache, '.claude-plugin/marketplace.json')
  write(join(cache, '.claude-plugin/plugin.json'), { name, displayName: 'Parent Brand' })
  write(join(cache, source, '.claude-plugin/plugin.json'), { name, meta: { title: 'Local Edition' } })
  write(market, { plugins: [{ name, source }] })
  const [row] = readMarketplace(sourceId)
  assert.equal(row.displayName, 'Local Edition')
  assert.equal(pluginDetail(sourceId, name, source, row).displayName, 'Local Edition')

  write(market, { plugins: [{ name, source, meta: { description: 'Local tools' } }] })
  invalidateMarketplaceCache(sourceId)
  assert.equal(readMarketplace(sourceId)[0].displayName, 'Local Edition')

  write(market, { plugins: [{ name, source }, { name: 'starter', source, meta: { title: 'Starter' } }] })
  invalidateMarketplaceCache(sourceId)
  const rows = readMarketplace(sourceId, undefined, { compactCatalog: true })
  assert.deepEqual(rows.map(r => r.displayName), ['Local Edition', 'Starter'])
})

test('nested titles match mixed-case IDs before and after an alias is added', () => {
  const sourceId = 'nested-case'
  const cache = sourceCacheDir(sourceId)
  const name = 'StudioKit'
  const source = './modules'
  write(join(cache, '.codex-plugin/plugin.json'), { name, interface: { displayName: 'StudioKit Pro' } })
  write(join(cache, source, '.claude-plugin/plugin.json'), { name })
  const plugins = [{ name, source }]
  const market = join(cache, '.claude-plugin/marketplace.json')
  write(market, { plugins })
  assert.equal(readMarketplace(sourceId)[0].displayName, 'StudioKit Pro')
  plugins.push({ name: 'starter', source })
  write(market, { plugins })
  invalidateMarketplaceCache(sourceId)
  assert.deepEqual(readMarketplace(sourceId).map(row => row.displayName), ['StudioKit Pro', 'StudioKit Pro'])
})

test('one nested plugin has the same brand before a second entry is added', () => {
  const sourceId = 'single-nested'
  const cache = sourceCacheDir(sourceId)
  const name = 'studio-tools'
  const source = './modules'
  write(join(cache, '.claude-plugin/marketplace.json'), { plugins: [{ name, source }] })
  write(join(cache, '.codex-plugin/plugin.json'), { name, interface: { displayName: 'StudioTools' } })
  write(join(cache, source, '.claude-plugin/plugin.json'), { name })
  const [row] = readMarketplace(sourceId)
  assert.equal(row.displayName, 'StudioTools')
  assert.equal(pluginDetail(sourceId, name, source, row).displayName, 'StudioTools')
  assert.equal(installedPluginIconIdentity({name, sourceId, displayName:'Studio tools'}, undefined, null, row).displayName, 'StudioTools')
  assert.ok(!row.skillVariant)
})

test('same directory, distinct descriptions and skill sets even on a single-name read',()=>{
  for(const first of ['core-skills','hyperframes']) {
    catalog()
    const a=detail(first)
    const full=detail('hyperframes'), core=detail('core-skills')
    assert.deepEqual([full.skills.length,core.skills.length],[9,6])
    assert.equal(full.displayName, 'HyperFrames by HeyGen')
    assert.equal(core.displayName, 'HyperFrames by HeyGen')
    assert.deepEqual(names(a),names(first==='core-skills'?core:full))
    assert.deepEqual(names(core),six)
    assert.match(core.description,/Legacy core-only/)
    assert.equal(rowFor('core-skills').shortDescription,'Write HTML, render video')
    assert.equal(rowFor('hyperframes').shortDescription,'Write HTML, render video')
    assert.equal(rowFor('core-skills').skillVariant,true)
    assert.equal(rowFor('different').skillVariant,undefined)
    assert.match(full.description,/Recommended/)
    assert.deepEqual(names(detail('different')),['a','b'])
    const cards = readMarketplace(id,undefined,{compactCatalog:true})
    assert.deepEqual(cards.map(r=>r.name),['hyperframes','core-skills','different'])
    assert.deepEqual(cards.slice(0, 2).map(r=>r.displayName), ['HyperFrames by HeyGen', 'HyperFrames by HeyGen'])
  }
})
test('already distinct default names keep the same spelling when a market adds another alias', () => {
  const folder = join(root, 'plain-package')
  write(join(folder, '.claude-plugin/plugin.json'), { name: 'plain' })
  const normal = { name: 'data-engineering', source: './plain-package' }
  const labels = plugins => {
    write(join(root, '.claude-plugin/marketplace.json'), { plugins })
    invalidateMarketplaceCache(id)
    return readMarketplace(id).map(r => r.displayName)
  }
  assert.deepEqual(labels([normal]), ['Data engineering'])
  assert.deepEqual(labels([normal, { ...normal, name: 'other-name' }]), ['Data engineering', 'Other name'])
})
for (const kind of ['package', 'marketplace']) {
  test('generated ' + kind + ' titles cannot replace an installed brand on shared entries', () => {
    const sourceId = 'fallback-' + kind
    const cache = sourceCacheDir(sourceId)
    const source = kind === 'package' ? './exa' : './'
    write(join(cache, '.claude-plugin/marketplace.json'), { plugins: [
      { name: 'exa-plugin', source },
      { name: 'exa-alias', source },
      { name: 'custom', source, displayName: 'Custom search' },
    ] })
    if (kind === 'package') write(join(cache, 'exa/package.json'), { name: 'exa-plugin' })
    const rows = readMarketplace(sourceId)
    const titles = rows.map(row => installedPluginIconIdentity(
      { name: row.name, sourceId, displayName: 'Exa' }, undefined, null, row,
    ).displayName)
    assert.deepEqual(titles, ['Exa', 'Exa', 'Custom search'])
  })
}
test('a sibling keeps its own title and short description, without changing standalone metadata', () => {
  write(join(root, '.claude-plugin/marketplace.json'), { plugins: [
    { name: 'hyperframes', source: './' },
    { name: 'starter', source: './', interface: { displayName: 'Quick Start', shortDescription: 'Start here' }, skills: paths },
    { name: 'effects', source: './', meta: { title: 'Video Effects', description: 'Apply effects' }, skills: paths },
    { name: 'standalone', source: './other' },
  ] })
  invalidateMarketplaceCache(id)
  assert.equal(rowFor('starter').shortDescription, 'Start here')
  assert.equal(detail('starter').displayName, 'Quick Start')
  assert.equal(rowFor('effects').displayName, 'Video Effects')
  assert.equal(rowFor('effects').shortDescription, 'Apply effects')
  assert.equal(detail('effects').description, 'Apply effects')
  assert.equal(rowFor('standalone').displayName, 'Standalone')
})
test('explicit scope never falls back to all siblings on missing, empty or escaping paths',()=>{
  write(join(dirname(root),'outside','SKILL.md'),'outside')
  for(const invalid of [[],['./missing'],['../outside'],['./skills/../missing']]){
    catalog(invalid)
    assert.deepEqual(names(detail('core-skills')),[])
  }
  catalog([paths[0], paths[0], './missing','../outside'])
  assert.deepEqual(names(detail('core-skills')),['hyperframes'])
})

test('unavailable variant root keeps siblings visible without widening the requested scope', t => {
  catalog()
  const native = fs.realpathSync.native
  const fault = t.mock.method(fs.realpathSync, 'native', (path, ...args) => {
    if (path === root) throw Object.assign(new Error('checkout moved'), { code: 'ENOENT' })
    return native(path, ...args)
  })
  try {
    const rows = readMarketplace(id)
    assert.deepEqual(rows.map(row => row.name), ['hyperframes', 'core-skills', 'different'])
    assert.match(rows[1].description, /6 个技能路径无效/)
    assert.deepEqual(names(detail('core-skills')), [])
  } finally {
    fault.mock.restore()
    invalidateMarketplaceCache(id)
  }
})

const install = (pluginName, refresh=false) => installPlugin({sourceId:id,pluginName,refresh})
test('selecting a nested skill keeps its assets without exposing the ancestor as a skill', async () => {
  const parent = join(root, 'skills', 'parent')
  write(join(parent, 'SKILL.md'), 'unselected parent')
  write(join(parent, 'child/SKILL.md'), 'selected child')
  write(join(parent, 'child/assets/value.txt'), 'asset')
  catalog(['./skills/parent/child'])
  try {
    assert.deepEqual(names(detail('core-skills')), ['child'])
    await install('core-skills')
    assert.deepEqual(names(installedPluginDetail('core-skills')), ['child'])
    assert.equal(fs.readFileSync(join(dshSkillsDir(), 'child/assets/value.txt'), 'utf8'), 'asset')
    assert.equal(fs.existsSync(join(dshSkillsDir(), 'parent/SKILL.md')), false)
  } finally {
    if (readState().plugins.some(p => p.name === 'core-skills')) await uninstallPlugin('core-skills')
    fs.rmSync(parent, { recursive: true, force: true })
    catalog()
  }
})
test('a short alias inherits its shared brand even when a previous install cached its ID as the title', async () => {
  const dir = join(root, 'revenuecat')
  write(join(dir, '.claude-plugin/plugin.json'), { name: 'revenuecat', displayName: 'RevenueCat' })
  write(join(root, '.claude-plugin/marketplace.json'), { plugins: [
    { name: 'revenuecat', source: './revenuecat' },
    { name: 'rc', source: './revenuecat', description: 'Manage subscriptions' },
    { name: 'custom', source: './revenuecat', displayName: 'Subscription Tools' },
  ] })
  invalidateMarketplaceCache(id)
  try {
    assert.equal(detail('custom').displayName, 'Subscription Tools')
    assert.equal(rowFor('rc').displayName, 'RevenueCat')
    const result = await install('rc')
    assert.equal(result.plugin.displayName, 'RevenueCat')
    const state = readState()
    state.plugins.find(p => p.name === 'rc').displayName = 'Rc'
    writeState(state)
    const manifestPath = join(installedDir('rc'), '.claude-plugin/plugin.json')
    const installed = JSON.parse(fs.readFileSync(manifestPath, 'utf8'))
    assert.equal(installed.displayName, 'RevenueCat')
    write(manifestPath, { ...installed, displayName: 'Rc' })
    invalidateMarketplaceCache(id)
    assert.equal(detail('rc').displayName, 'RevenueCat')
    assert.equal(installedPluginDetail('rc').displayName, 'RevenueCat')
    assert.equal(listAtPlugins().find(p => p.name === 'rc').displayName, 'RevenueCat')
    assert.equal(installedPluginDetail('rc').description, 'Manage subscriptions')
  } finally {
    if (readState().plugins.some(p => p.name === 'rc')) await uninstallPlugin('rc')
    fs.rmSync(dir, { recursive: true, force: true })
    catalog()
  }
})
test('installation, reinstallation and restart use only the selected skills and protect shared providers',async()=>{
  catalog()
  const core='core-skills', full='hyperframes'
  const mirrored=name=>join(dshSkillsDir(),name,'SKILL.md')
  const result=await install(core)
  assert.equal(result.skills.length,6)
  assert.equal(result.plugin.displayName, 'HyperFrames by HeyGen')
  const oldState=readState()
  oldState.plugins.find(p=>p.name===core).displayName='Core Skills'
  oldState.plugins.find(p=>p.name===core).shortDescription='旧版核心包 · 6 个技能'
  writeState(oldState)
  assert.equal(detail(core).displayName,'HyperFrames by HeyGen')
  assert.equal(installedPluginDetail(core).displayName,'HyperFrames by HeyGen')
  assert.equal(listAtPlugins().find(p=>p.name===core).displayName,'HyperFrames by HeyGen')
  assert.equal(installedPluginDetail(core).shortDescription,'Write HTML, render video')
  assert.equal(listAtPlugins().find(p=>p.name===core).shortDescription,'Write HTML, render video')
  assert.equal(installedPluginDetail(core).skills.length,6)
  assert.deepEqual(names(collectPluginCapabilities(core)),six)
  assert.equal(fs.existsSync(mirrored('figma')),false)
  assert.equal(fs.existsSync(join(root,'skills/figma/SKILL.md')),true)
  await togglePlugin(core,false)
  assert.equal(fs.existsSync(mirrored('media-use')),false)
  await togglePlugin(core,true)
  await syncAllInstalledSkillsToDsh()
  assert.equal(fs.existsSync(mirrored('figma')),false)
  assert.equal(fs.existsSync(mirrored('media-use')),true)
  catalog(['../absent'])
  await assert.rejects(install(core,true),/技能/)
  assert.deepEqual(names(installedPluginDetail(core)),six)
  catalog()
  assert.equal((await install(core,true)).skills.length,6)
  assert.equal((await install(full)).skills.length,9)
  await uninstallPlugin(full)
  assert.equal(fs.existsSync(mirrored('media-use')),true)
  assert.equal(fs.existsSync(mirrored('figma')),false)
  const s=readState()
  s.uploadedSkills=[{name:'media-use',target:dirname(mirrored('media-use'))}]
  writeState(s)
  write(mirrored('media-use'),'personal')
  await install(full)
  await uninstallPlugin(core)
  assert.equal(fs.existsSync(mirrored('figma')),true)
  assert.equal(fs.existsSync(mirrored('hyperframes-cli')),true)
  await uninstallPlugin(full)
  assert.equal(fs.readFileSync(mirrored('media-use'),'utf8'),'personal')
})

test('shared skill keeps its active provider across updates, rollback, restart and fallback', async () => {
  catalog()
  const source = join(root, 'skills', 'hyperframes', 'references', 'guide.md')
  const mirror = join(dshSkillsDir(), 'hyperframes', 'references', 'guide.md')
  const current = () => fs.readFileSync(mirror, 'utf8')
  const core = 'core-skills', full = 'hyperframes'
  const blocker = compiledHooksPath(core)
  try {
    write(source, 'core v1')
    await install(core)
    write(source, 'full v1')
    await install(full)
    assert.equal(current(), 'core v1')
    write(source, 'full v2')
    await install(full, true)
    assert.equal(current(), 'core v1')
    write(source, 'core v2')
    await install(core, true)
    assert.equal(current(), 'core v2')
    await syncAllInstalledSkillsToDsh()
    assert.equal(current(), 'core v2')
    write(source, 'broken update')
    fs.mkdirSync(blocker, { recursive: true })
    await assert.rejects(install(core, true), { code: 'EISDIR' })
    fs.rmdirSync(blocker)
    assert.equal(current(), 'core v2')
    await togglePlugin(core, false)
    assert.equal(current(), 'full v2')
    await togglePlugin(core, true)
    await syncAllInstalledSkillsToDsh()
    assert.equal(current(), 'full v2')
    fs.rmSync(mirror)
    await syncAllInstalledSkillsToDsh()
    assert.equal(current(), 'full v2')
    await uninstallPlugin(full)
    assert.equal(current(), 'core v2')
    await uninstallPlugin(core)
    assert.equal(fs.existsSync(mirror), false)
  } finally {
    if (fs.existsSync(blocker)) fs.rmSync(blocker, { recursive: true })
    for (const name of [core, full]) {
      if (readState().plugins.some(p=>p.name===name)) await uninstallPlugin(name)
    }
    fs.rmSync(source, { force: true })
  }
})

async function withSkillProviders(skills, run) {
  const names = Object.keys(skills)
  const plugins = names.map(name => ({ name, source: './' + name }))
  write(join(root, '.claude-plugin/marketplace.json'), { plugins })
  invalidateMarketplaceCache(id)
  try {
    for (const name of names) {
      write(join(root, name, '.claude-plugin/plugin.json'), { name })
      for (const skill of skills[name]) {
        write(join(root, name, 'skills', skill, 'SKILL.md'), '---\nname: ' + skill + '\ndescription: test\n---\n' + name)
      }
      await install(name)
    }
    await run()
  } finally {
    for (const name of names) {
      if (readState().plugins.some(p => p.name === name)) await uninstallPlugin(name)
      fs.rmSync(join(root, name), { recursive: true, force: true })
    }
    catalog()
  }
}

test('concurrent disables and uninstalls remove the last shared mirror even after startup repair', async () => {
  await withSkillProviders({ first: ['shared'], second: ['shared'] }, async () => {
    const shared = join(dshSkillsDir(), 'shared', 'SKILL.md')
    assert.match(fs.readFileSync(shared, 'utf8'), /first$/)
    await Promise.all([togglePlugin('first', false), togglePlugin('second', false)])
    await syncAllInstalledSkillsToDsh()
    assert.equal(fs.existsSync(shared), false)
    await Promise.all([togglePlugin('first', true), togglePlugin('second', true)])
    assert.match(fs.readFileSync(shared, 'utf8'), /first$/)
    await Promise.all([uninstallPlugin('second'), uninstallPlugin('first')])
    assert.equal(fs.existsSync(shared), false)
  })
})

test('an unrelated plugin can still toggle while a shared skill directory is busy', async () => {
  const { withSkillMirrorLock } = await import('../src/host/skill-mirror.js')
  const { setTimeout: delay } = await import('node:timers/promises')
  await withSkillProviders({ first: ['shared'], second: ['shared'], third: ['other'] }, async () => {
    let release
    const hold = new Promise(resolve => { release = resolve })
    const busy = withSkillMirrorLock('first', () => hold)
    const shared = togglePlugin('second', false)
    try {
      const other = await Promise.race([togglePlugin('third', false), delay(2000, null, { ref: false })])
      assert.equal(other?.enabled, false)
      assert.equal(readState().plugins.find(p => p.name === 'second').enabled, true)
      assert.equal(fs.existsSync(join(dshSkillsDir(), 'other')), false)
    } finally {
      release()
      await Promise.all([busy, shared])
    }
    assert.equal(readState().plugins.find(p => p.name === 'second').enabled, false)
  })
})

test('concurrent installs from separate markets reserve generated and custom skill names before either mirror is written', async () => {
  const sources = ['project-a', 'project-b']
  const before = readState()
  writeState({ ...before, sources: [...before.sources, ...sources.map(id => ({ id, name: id, url: 'offline' }))] })
  const shared = ['shared-command', 'shared-custom', 'shared-top']
  try {
    for (const name of sources) {
      const checkout = sourceCacheDir(name)
      write(join(checkout, '.claude-plugin/marketplace.json'), { plugins: [{ name, source: './' }] })
      write(join(checkout, '.claude-plugin/plugin.json'), { name, skills: ['./custom'] })
      write(join(checkout, 'commands/shared-command.md'), name)
      write(join(checkout, 'custom/shared-custom/SKILL.md'), name)
      write(join(checkout, 'shared-top/SKILL.md'), name)
    }
    const results = await Promise.allSettled(sources.map(name => installPlugin({ sourceId: name, pluginName: name })))
    for (const result of results) assert.equal(result.status, 'fulfilled', result.reason?.message)
    const state = readState()
    const [first, second] = state.plugins.filter(p => sources.includes(p.name)).map(p => p.name)
    const provider = skill => fs.readFileSync(join(dshSkillsDir(), skill, 'SKILL.md'), 'utf8').trim().split('\n').at(-1)
    for (const skill of shared) {
      assert.equal(state.sharedSkillOwners?.[skill], first, skill)
      assert.equal(provider(skill), first)
    }
    await uninstallPlugin(first)
    for (const skill of shared) assert.equal(provider(skill), second)
  } finally {
    for (const name of sources) if (readState().plugins.some(p => p.name === name)) await uninstallPlugin(name)
    writeState(before)
  }
})

test('legacy agent cleanup never removes a different provider and deduplicates a real hub folder', async () => {
  for (const owned of [[], ['first-agents']]) {
    await withSkillProviders({ first: owned, second: ['first-agents'] }, async () => {
      const hub = join(dshSkillsDir(), 'first-agents', 'SKILL.md')
      await togglePlugin('first', false)
      assert.equal(fs.existsSync(hub), true)
      assert.match(fs.readFileSync(hub, 'utf8'), /second$/)
      await uninstallPlugin('first')
      assert.match(fs.readFileSync(hub, 'utf8'), /second$/)
    })
  }
})

const registry = {
  $schema:'https://static.modelcontextprotocol.io/schemas/2025-12-11/server.schema.json',
  name:'com.heygen/hyperframes',repository:{url:'https://github.com/heygen-com/hyperframes',source:'github'},
  remotes:[{type:'streamable-http',url:'https://mcp.heygen.com/mcp/hyperframes/'}]
}
test('registry metadata is not a connector and explicit services win, including a real repository',()=>{
  const dir=join(home,'registry')
  write(join(dir,'server.json'),registry)
  const hf=listConnectors(dir,{})
  assert.equal(hf.length,1)
  assert.equal(hf[0].url,registry.remotes[0].url)
  assert.equal(hf[0].name,'hyperframes')
  assert.equal(hf[0].registryOnly,true)
  const explicit={mcpServers:{repository:{command:'local-tool'},preferred:{url:registry.remotes[0].url}}}
  assert.deepEqual(listConnectors(dir,explicit).map(c=>c.name),['repository','preferred'])
  write(join(dir,'server.json'),{...registry,remotes:[...registry.remotes,...registry.remotes,
    {type:'sse',url:'https://example.org/sse'}, {type:'http',url:'file:///tmp/bad'}]})
  assert.equal(new Set(listConnectors(dir,{}).map(c=>c.name)).size,2)
  write(join(dir,'server.json'),{...registry,remotes:undefined,packages:[{identifier:'unused'}]})
  const packagesOnly = listConnectors(dir, {})
  assert.equal(packagesOnly.length, 0)
  assert.match(packagesOnly.notice, /MCP/)
  assert.equal(packagesOnly.warning, undefined)
  assert.equal(listConnectors(dir, explicit).notice, undefined)
  write(join(dir,'server.json'),{repository:{url:'https://example.org/mcp'}})
  assert.equal(listConnectors(dir,{})[0].name,'repository')
})

test('registry-only connections stay off on install and re-enable',async t=>{
  const { MCP_ACTIVATIONS } = await import('../src/mcp/tools-state.js')
  const probes = t.mock.method(MCP_ACTIVATIONS, 'set')
  const {createServer}=await import('node:http')
  let hits=0
  const server=createServer((req,res)=>{hits++;res.writeHead(404).end()})
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve))
  try {
    catalog()
    write(join(root,'server.json'),{...registry,repository:{url:'http://127.0.0.1:'+server.address().port+'/repo'},
      remotes:[{type:'streamable-http',url:'http://127.0.0.1:'+server.address().port+'/mcp'}]})
    await install('hyperframes')
    assert.equal(installedPluginDetail('hyperframes').connectors[0].enabled, false)
    await togglePlugin('hyperframes',false)
    const result=await togglePlugin('hyperframes',true)
    assert.equal(result.ok, true)
    assert.equal(result.pendingConnectors, undefined)
    assert.equal(probes.mock.callCount(), 0)
    assert.equal(installedPluginDetail('hyperframes').connectors[0].enabled, false)
    assert.equal(hits,0)
    await uninstallPlugin('hyperframes')
  } finally {server.close()}
})

test('a whole skills directory remains a full bundle in object and array catalogs',()=>{
  const rows=[
    {name:'hyperframes',source:'./',skills:'./skills/'},
    {name:'starter',source:'./',skills:[paths[0],'./not-here']},
  ]
  for(const content of [{plugins:rows},rows]){
    write(join(root,'.claude-plugin/marketplace.json'),content)
    invalidateMarketplaceCache(id)
    assert.equal(detail('hyperframes').skills.length,9)
    assert.equal(detail('starter').skills.length,1)
    assert.equal(rowFor('starter').shortDescription,'Write HTML, render video')
    assert.match(detail('starter').description,/1 .*路径/)
  }
})
test('installed variant keeps the selected scope across a catalog change until update',async()=>{
  catalog()
  await install('core-skills')
  try{
    catalog([paths[0]])
    assert.deepEqual(names(detail('core-skills')),six)
    assert.equal(detail('core-skills').shortDescription,undefined)
    await install('core-skills',true)
    assert.deepEqual(names(detail('core-skills')),['hyperframes'])
  }finally{await uninstallPlugin('core-skills')}
})

test('cold remote siblings resolve the declared paths on first direct installation and after pulling',async()=>{
  const {execFileSync}=await import('node:child_process')
  const {pathToFileURL}=await import('node:url')
  const repo=join(home,'offline-origin')
  const url='https://example.invalid/shared-variants.git'
  process.env.GIT_CONFIG_GLOBAL=join(home,'test.gitconfig')
  process.env.GIT_TERMINAL_PROMPT='0'
  const git=(...args)=>execFileSync('git',args,{cwd:repo,windowsHide:true,stdio:'pipe'})
  write(join(repo,'.claude-plugin/plugin.json'),{name:'all'})
  write(join(repo,'.codex-plugin/plugin.json'),{skills:'./skills/'})
  for(const skill of ['one','two'])write(join(repo,'skills',skill,'SKILL.md'),'---\nname: '+skill+'\ndescription: test\n---')
  git('init','-b','main')
  git('config','--file',process.env.GIT_CONFIG_GLOBAL,'url.'+pathToFileURL(repo).href+'.insteadOf',url)
  const commit=()=>{git('add','.');git('-c','user.name=Test','-c','user.email=test@example.invalid','commit','-m','fixture')}
  commit()
  const source={source:'url',url}
  write(join(root,'.claude-plugin/marketplace.json'),{plugins:[
    {name:'all',source},{name:'part',source,strict:true,skills:['./skills/one','./skills/new']}
  ]})
  invalidateMarketplaceCache(id)
  await install('part')
  try{
    assert.deepEqual(names(installedPluginDetail('part')),['one'])
    write(join(repo,'skills/new/SKILL.md'),'---\nname: new\ndescription: test\n---')
    commit()
    await install('part',true)
    assert.deepEqual(names(installedPluginDetail('part')),['new','one'])
  }finally{await uninstallPlugin('part')}
})

test('a selected root SKILL.md is mirrored under the entry name without including sibling skills',async()=>{
  write(join(root,'SKILL.md'),'---\nname: root-only\ndescription: test\n---\nRoot skill')
  write(join(root,'.claude-plugin/marketplace.json'),{plugins:[
    {name:'all',source:'./'},{name:'root-only',source:'./',skills:['./SKILL.md']}
  ]})
  invalidateMarketplaceCache(id)
  const preview=names(detail('root-only'))
  await install('root-only')
  try{
    assert.deepEqual(names(collectPluginCapabilities('root-only')),['root-only'])
    assert.deepEqual(names(installedPluginDetail('root-only')),preview)
  }finally{await uninstallPlugin('root-only')}
})

test('a shared bundle can explicitly choose a directory of skills',async()=>{
  for (const [name,md] of [['one','SKILL.md'],['two','skill.md']]){
    write(join(root,'workflows',name,md),'---\nname: '+name+'\ndescription: example\n---\nExample')
  }
  catalog('./workflows/')
  assert.deepEqual(names(detail('core-skills')),['one','two'])
  await install('core-skills')
  try{assert.deepEqual(names(collectPluginCapabilities('core-skills')),['one','two'])}
  finally{await uninstallPlugin('core-skills')}
})
test('Windows selection compares the actual casing of the installed skill file',{skip:process.platform!=='win32'},async()=>{
  catalog(['./skills/hyperframes-cli/skill.md'])
  await install('core-skills')
  try{assert.deepEqual(names(collectPluginCapabilities('core-skills')),['hyperframes-cli'])}
  finally{await uninstallPlugin('core-skills')}
})
