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
const { sourceCacheDir, installedDir, dshSkillsDir, readState, writeState } = await import('../src/store.js')
const {installPlugin,installedPluginDetail,togglePlugin,uninstallPlugin,syncAllInstalledSkillsToDsh}=await import('../src/install.js')
const {collectPluginCapabilities,listAtPlugins}=await import('../src/at-plugins.js')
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

test('same directory, distinct descriptions and skill sets even on a single-name read',()=>{
  for(const first of ['core-skills','hyperframes']) {
    catalog()
    const a=detail(first)
    const full=detail('hyperframes'), core=detail('core-skills')
    assert.deepEqual([full.skills.length,core.skills.length],[9,6])
    assert.deepEqual(names(a),names(first==='core-skills'?core:full))
    assert.deepEqual(names(core),six)
    assert.match(core.description,/Legacy core-only/)
    assert.equal(rowFor('core-skills').shortDescription,'Write HTML, render video')
    assert.equal(rowFor('hyperframes').shortDescription,'Write HTML, render video')
    assert.equal(rowFor('core-skills').skillVariant,true)
    assert.equal(rowFor('different').skillVariant,undefined)
    assert.match(full.description,/Recommended/)
    assert.deepEqual(names(detail('different')),['a','b'])
    assert.deepEqual(readMarketplace(id,undefined,{compactCatalog:true}).map(r=>r.name),['hyperframes','core-skills','different'])
  }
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

const install = (pluginName, refresh=false) => installPlugin({sourceId:id,pluginName,refresh})
test('installation, reinstallation and restart use only the selected skills and protect shared providers',async()=>{
  catalog()
  const core='core-skills', full='hyperframes'
  const mirrored=name=>join(dshSkillsDir(),name,'SKILL.md')
  const result=await install(core)
  assert.equal(result.skills.length,6)
  const oldState=readState()
  oldState.plugins.find(p=>p.name===core).shortDescription='旧版核心包 · 6 个技能'
  writeState(oldState)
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
  assert.deepEqual(listConnectors(dir,{}),[])
  write(join(dir,'server.json'),{repository:{url:'https://example.org/mcp'}})
  assert.equal(listConnectors(dir,{})[0].name,'repository')
})

test('registry-only connections stay off on install and re-enable',async()=>{
  const {createServer}=await import('node:http')
  let hits=0
  const server=createServer((req,res)=>{hits++;res.writeHead(404).end()})
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve))
  try {
    catalog()
    write(join(root,'server.json'),{...registry,repository:{url:'http://127.0.0.1:'+server.address().port+'/repo'},
      remotes:[{type:'streamable-http',url:'http://127.0.0.1:'+server.address().port+'/mcp'}]})
    await install('hyperframes')
    await new Promise(resolve=>setTimeout(resolve,100))
    await togglePlugin('hyperframes',false)
    const result=await togglePlugin('hyperframes',true)
    assert.deepEqual(result.pendingConnectors??[],[])
    await new Promise(resolve=>setTimeout(resolve,100))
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
