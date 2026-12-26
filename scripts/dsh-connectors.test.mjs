import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import vm from 'node:vm'
import semver from 'semver'
import { Context } from '@deepseek-ai/cordis'

const read = file => readFileSync(new URL('../' + file, import.meta.url), 'utf8')
const manifest = JSON.parse(read('package.json'))
const js = read('client/client.js')
function bridge() {
  const sandbox = { AbortController, setTimeout, clearTimeout, URL }
  const start = js.indexOf('// DSH connector adapter')
  const end = js.indexOf('// End DSH connector adapter', start)
  assert.ok(start !== -1 && end > start, 'ship the typed adapter in the browser bundle')
  vm.runInNewContext(js.slice(start, end), sandbox)
  return sandbox
}
test('both DSH release lines share the installed Cordis and React runtime', () => {
  for (const version of ['4.1.0','4.2.0-alpha.4','4.2.0','4.3.0']) assert.ok(semver.satisfies(version, manifest.peerDependencies['@deepseek-ai/cordis']), version)
  assert.ok(!semver.satisfies('5.0.0', manifest.peerDependencies['@deepseek-ai/cordis']))
  assert.ok(!manifest.dsh.client.inject.includes('@deepseek-ai/dsh-client-runtime'))
  assert.ok(manifest.dsh.client.inject.includes('@deepseek-ai/dsh-client-input-trigger'))
  assert.ok(manifest.dsh.client.inject.includes('@deepseek-ai/dsh-client-ui-input-trigger'))
  assert.ok(!manifest.dependencies.react && !manifest.scripts.postinstall)
  assert.ok(!js.includes('name: "plugins.tab"'))
})
test('official bundles, managed rows, account and tool state have separate identities', () => {
  const { dshRows } = bridge()
  const name = '@deepseek-ai/dsh-linear'
  const rows = dshRows({
    bundles:[{name,installed:true,enabled:true},{name:'@deepseek-ai/dsh-feishu',installed:false}, {name:'other',installed:true}],
    accounts:[{packageName:name,display:{phase:'disconnected'}, operation:{authorizationUrl:'SECRET'}}],
    servers:[{id:'opaque',name:'docs',state:'on',raw:{transport:'streamable-http',url:'https://user:SECRET@host.io/a?token=SECRET',headers:{key:'SECRET'}}},
      {id:'two',name:'off',state:'off',raw:{transport:'stdio',command:'node',env:{secret:'SECRET'}}},
      {id:'unknown',name:'invalid',state:'failed',error:'SECRET'}],
    statuses:[{name:'docs',configured:true,status:{state:'connected',toolCount:3}},{name:'internal',configured:true,status:{state:'connected'}}],revision:'r1'
  })
  assert.equal(rows.length,4)
  assert.equal(rows[0].name,'Linear')
  assert.equal(rows[0].authState,'disconnected')
  assert.equal(rows[1].key,'dsh-custom:opaque')
  assert.equal(rows[1].toolCount,3)
  assert.equal(rows[1].displayTarget,'https://host.io')
  assert.equal(rows[2].enabled,false)
  assert.equal(rows[3].canToggle,false)
  assert.ok(!JSON.stringify(rows).includes('SECRET'))
})
const stdioCommands = [
  [String.raw`C:\Apps\Example Server.exe`, 'Example Server.exe'],
  ['/opt/Private Folder/本地  MCP 服务', '本地  MCP 服务'],
  ['/opt/Private Folder/Example Server//', 'Example Server'],
  ['C:Example Server.exe', 'Example Server.exe'],
  ['Example Server.exe', 'Example Server.exe'],
  ['node', 'node'],
]
test('native stdio summaries keep the executable name intact for display and search', () => {
  const { dshRows, groupMcpRows } = bridge()
  for (const [command, expected] of stdioCommands) {
    const raw = { transport: 'stdio', command, args: ['SECRET'], env: { token: 'SECRET' } }
    const servers = [{ id: 'app', name: 'sample', state: 'off', raw }]
    const rows = dshRows({ bundles: [], accounts: [], statuses: [], servers, revision: 'r1' })
    assert.equal(rows[0].displayTarget, expected)
    assert.equal(groupMcpRows(rows, [], [], expected).servers.length, 1)
    assert.doesNotMatch(JSON.stringify(rows), /SECRET|Private Folder|Apps/)
  }
})
test('fallback stdio summaries preserve spaces without forwarding paths, arguments or environment', async () => {
  const { fallbackServers } = await import('../src/host/connectors.js')
  for (const [command, expected] of stdioCommands) {
    const config = { serverName: 'sample', transport: 'stdio', command, args: ['SECRET'], env: { token: 'SECRET' } }
    const options = { name: '@deepseek-ai/dsh-mcp-manager/server', id: 'app', config }
    const editor = { configuration: () => [{ entry: { options, disabled: true } }] }
    const snapshot = fallbackServers({ get: key => key === 'configEditor' ? editor : undefined })
    assert.deepEqual(snapshot.servers[0].raw, { transport: 'stdio', command: expected })
    assert.doesNotMatch(JSON.stringify(snapshot), /SECRET|Private Folder|Apps/)
  }
})
test('DSH tool summaries read the matching live registry without running commands or returning configuration', async () => {
  const {fallbackServers}=await import('../src/host/connectors.js')
  const options={name:'@deepseek-ai/dsh-mcp-manager/server', id:'test-native',
    config:{serverName:'sample',transport:'stdio',command:'node',args:['PRIVATE']}}
  const ctx={
    configEditor:{configuration:()=>[{entry:{options,fiber:{state:2}}}]},
    tools:{getAll:()=>[
      {name:'mcp__sample__search',description:'Search',parameters:{properties:{q:{default:'PRIVATE'}}}},
      {name:'mcp__sample__load_tools',guidance:{section:'mcp:sample:tools'}},
      {name:'mcp__other__search',description:'PRIVATE'},
    ]},
  }
  const view=fallbackServers(ctx)
  assert.deepEqual(view.catalog[0].tools.map(t=>t.name),['search'])
  assert.deepEqual(Object.keys(view.catalog[0].tools[0].inputSchema.properties),['q'])
  assert.doesNotMatch(JSON.stringify(view), /PRIVATE/)
  ctx.tools.getAll=()=>{throw Error('unavailable')}
  assert.equal(fallbackServers(ctx).catalog[0].tools.length,0)
})
test('DSH stdio credentials are bound to the executable, each argument and working directory', async () => {
  const ui={}
  vm.runInNewContext(read('client/src/mcp/connection-form.js')+'\n'+read('client/src/mcp/host-rows.js'),ui)
  const writes=[]
  const raw={transport:'stdio',command:'node',args:['a.js','one two'],cwd:'old',env:{API_KEY:'${credential:SAVED_KEY}'}}
  const initial=ui.dshEditorInitial({name:'local'}, raw, draft=>writes.push(draft))
  const form={...initial,bearerToken:''}
  for (const changes of [{args:['b.js','one two']},{args:['a.js','one','two']},{cwd:'new'},{command:'python'}]) {
    await assert.rejects(initial.dsh.save(form,{...raw,...changes}), /目标已变更/)
  }
  assert.equal(writes.length,0)
  await initial.dsh.save(form,{...raw,args:[...raw.args]})
  assert.equal(writes[0].env[0].ref,'SAVED_KEY')
  await initial.dsh.save({...form,envList:[]},{...raw,cwd:'new'})
  assert.equal(writes[1].env.length,0)
  await initial.dsh.save({...form,envList:[{...form.envList[0],value:'replacement'}]},{...raw,args:['b.js']})
  assert.equal(writes[2].env[0].value,'replacement')
  assert.equal(writes[2].env[0].ref,undefined)
})
test('DSH edits keep bearer and header references private and bound to their destination', async () => {
  const ui={}
  vm.runInNewContext(read('client/src/mcp/connection-form.js')+'\n'+read('client/src/mcp/host-rows.js'),ui)
  const writes=[]
  const raw={transport:'streamable-http',url:'https://example.test/mcp',
    headers:{Authorization:'Bearer ${credential:SAVED_TOKEN}',Other:'${credential:SAVED_HEADER}'}}
  const initial=ui.dshEditorInitial({name:'docs'}, raw, draft=>writes.push(draft))
  const form={...initial,bearer:true,bearerToken:'',oauthScope:''}
  const data={transport:'http',url:raw.url,args:[]}
  assert.equal(initial.hasBearer,true)
  assert.equal(initial.headersList[0].value,'')
  await initial.dsh.save(form,data)
  assert.equal(writes[0].tokenRef,'SAVED_TOKEN')
  assert.equal(writes[0].token,'')
  assert.equal(writes[0].headers[0].ref,'SAVED_HEADER')
  await assert.rejects(initial.dsh.save(form,{...data,url:'https://other.test'}),/URL/)
  assert.equal(writes.length,1)
})
test('one server group, stable identities, no redundant labels, one search over both sources', () => {
  const { groupMcpRows } = bridge()
  const hub = [{name:'docs',transport:'stdio'}]
  const host = [{name:'docs',key:'dsh-custom:one',source:'dsh-custom'}, {name:'GitHub',key:'dsh-custom:two',source:'dsh-custom'}, {name:'飞书',key:'dsh-official:fs',source:'dsh-official'}]
  const view = groupMcpRows(host,hub,[], '')
  assert.deepEqual(Array.from(view.order), ['hub:docs','dsh-custom:one','dsh-custom:two'])
  const newer = groupMcpRows(host, [...hub,{name:'last'}], [], 'last', view.order)
  assert.deepEqual(Array.from(newer.order), [...view.order,'hub:last'])
  assert.deepEqual(Array.from(newer.servers, s=>s.row.name), ['last'])
  assert.equal(view.official.length,1)
  assert.equal(view.servers.length,3)
  assert.deepEqual(Array.from(view.servers,r=>r.badge).sort(),['','DSH','Hub'])
  assert.equal(groupMcpRows(host,hub,[],'DOC').servers.length,2)
  assert.equal(groupMcpRows(host,hub,[],'github').servers.length,1)
  assert.equal(groupMcpRows([],hub,[],'').servers[0].badge,'')
  assert.equal(groupMcpRows(host,[],[],'').servers.length,2)
  assert.equal(hub[0].badge,undefined)
})
test('without the optional connectors UI, read only actual DSH server rows without exposing configuration',async()=>{
  const { fallbackServers }=await import('../src/host/connectors.js')
  const row=(name,id,disabled=false)=>({entry:{id,disabled,options:{name,config:{serverName:'git',transport:'stdio',command:'node',env:{key:'SECRET'}}}}})
  const active = row('@deepseek-ai/dsh-mcp-manager/server','internal')
  Object.assign(active.entry.options, {id:'public'})
  active.entry.fiber={state:2}
  const all=[row('@deepseek-ai/dsh-mcp-client','legacy'),row('@deepseek-ai/dsh-mcp-manager/server','native',true),
    active,row('@deepseek-ai/dsh-mcp-manager/server','failed')]
  const ctx={get:k=>k==='configEditor'?{configuration:()=>all}:undefined}
  const snapshot=fallbackServers(ctx)
  assert.equal(snapshot.servers.length,3)
  assert.deepEqual(snapshot.servers.map(r=>[r.id,r.state]),[['native','off'],['public','on'],['failed','failed']])
  assert.equal(JSON.stringify(snapshot).includes('SECRET'),false)
  assert.equal(snapshot.revision,'', 'the fallback exposes no revision capable of authorizing a write')
  assert.deepEqual(fallbackServers({}).servers,[])
})

function fixture() {
  const { connectDsh } = bridge()
  const streams={}, events={}, calls=[], states=[], pending=[]
  const bundle='@deepseek-ai/dsh-notion'
  let fallback={available:true,servers:[],revision:'empty'}
  const pluginManager={
    listBundles:async()=>({ok:true,value:[{name:bundle,installed:true,enabled:false}]}),
    setBundleEnabled:async(...args)=>{ calls.push(['bundle',...args]); return {ok:true,value:{application:'applied'}} },
    setPluginEnabled:async(...args)=>{ calls.push(['entry',...args]); return {ok:true,value:{application:'applied'}} },
  }
  const remote={pluginManager,connectors:{watchServers(){},setServerEnabled:async(...args)=>{calls.push(['server',...args]);return {ok:true}}},
    connectorAccounts:{watch(){}},mcpManager:{watch(){}},
    $on:(ev,cb)=>{events[ev]=cb;return ()=>delete events[ev]},
    $stream({name}){
      let take
      const s={dispose(){s.closed=true;take?.({done:true})},restart(){s.restarted=true},
        [Symbol.asyncIterator](){return this},next(){return new Promise(r=>{take=r})},
        emit(value){take({done:false,value:{value,accept(){}}})}}
      return streams[name]=s
    }}
  const clean={}
  const ctx={remote,on:remote.$on,inject([dep,...rest],cb){
    if (dep.startsWith('remote:') || dep.startsWith('remote.')) {
      assert.ok(dep.startsWith('remote:'), 'default remote service keys use Cordis 4.3+ colon separator')
      assert.ok(rest.includes('remote'), 'Cordis requires injection of the parent remote namespace')
    }
    const host={remote,pluginNavigation:{openBundle:(...args)=>calls.push(['open',...args])},effect:fn=>{clean[dep]=fn()}}
    cb(host)
    return {dispose(){clean[dep]?.()}}
  }}
  const live=connectDsh(ctx,(rows,ready,initialPending)=>{states.push(rows);pending.push(initialPending)},async()=>fallback,async(...args)=>{calls.push(['fallback',...args]);return {ok:true,value:{application:'applied'}}})
  return {live,streams,events,calls,clean,remote,states,pending,setFallback:v=>{fallback=v},last:()=>states.at(-1)}
}
const settle=()=>new Promise(resolve=>setImmediate(resolve))
const demo={available:true,revision:'rev-1',servers:[{id:'row',name:'docs',state:'off',raw:{transport:'stdio',command:'node'}}]}

test('hosts without pluginManager keep the first successful fallback instead of superseding it at startup', async () => {
  const {connectDsh}=bridge()
  let reads=0, published
  const live=connectDsh({on:()=>()=>{},inject(){}},rows=>{published=rows},async()=>{
    if (++reads > 1) throw new Error('redundant read failed')
    return demo
  })
  try {
    await settle()
    assert.equal(published[0]?.name,'docs')
    assert.equal(reads,1)
  } finally { live.dispose() }
})

test('a late bundle service marks the list pending even if the fallback was fast', async () => {
  const {connectDsh}=bridge()
  let attach, finish
  const pending=[]
  const ctx={on:()=>()=>{},inject([dep],cb){if(dep==='remote:pluginManager')attach=cb}}
  const live=connectDsh(ctx,(_rows,_ready,initial)=>pending.push(initial),async()=>demo)
  try {
    await settle()
    assert.equal(pending.at(-1),false)
    attach({effect:fn=>fn(),remote:{$on:()=>()=>{},pluginManager:{listBundles:()=>new Promise(r=>{finish=r})}}})
    assert.equal(pending.at(-1),true)
    finish({ok:true,value:[]})
    await settle()
    assert.equal(pending.at(-1),false)
  } finally { live.dispose() }
})

test('opening DSH rows include the first server watch and bundles, without waiting for live tool status', async () => {
  const f=fixture()
  try {
    await settle()
    assert.equal(f.pending.at(-1),true)
    f.streams.connectors.emit(demo)
    await settle()
    assert.equal(f.pending.at(-1),false)
    assert.deepEqual(Array.from(f.last(),r=>r.source),['dsh-official','dsh-custom'])
    await f.live.refresh()
    assert.equal(f.pending.at(-1),false)
  } finally { f.live.dispose() }
})

test('only a current DSH editor may change its original entry, including delete', async () => {
  const f=fixture()
  try {
    const writes=[]
    f.remote.connectors.saveServer=async(...args)=>{writes.push(args);return {ok:true}}
    f.remote.connectors.removeServer=async(...args)=>{writes.push(args);return {ok:true}}
    f.streams.connectors.emit(demo)
    await settle()
    const editor=f.live.editor(f.last().find(r=>r.entryId))
    await assert.rejects(editor.commit({name:'wrong'}), /变更/)
    await editor.commit()
    assert.deepEqual(writes,[['row','rev-1']])
    f.streams.connectors.emit({...demo,revision:'rev-2'})
    await settle()
    await assert.rejects(editor.commit({name:'docs'}),/变更/)
    assert.equal(writes.length,1)
  } finally { f.live.dispose() }
})
test('expressions, mixed templates, absent serverName and inherited switches are read-only, including a fresh direct request', async () => {
  const {fallbackServers,toggleFallbackServer}=await import('../src/host/connectors.js')
  const base={serverName:'example',transport:'streamable-http',url:'https://example.org/'}
  const variants=[
    {headers:{phase:{__jsExpr:'2 + 2'}}},
    {custom:[null,{nested:[{__jsExpr:'nested'}]}]},
    {headers:{test:'${credential:EXAMPLE}-${unsafe}'}},
    {serverName:undefined},
    {transport:'stdio',command:''},
    {headers:{Authorization:'Bearer ${credential:EXAMPLE}'}},
  ]
  const config=variants.map((extra,i)=>({inserted:true,entry:{id:'entry'+i,disabled:true,
    options:{id:'id'+i,name:'@deepseek-ai/dsh-mcp-manager/server',config:{...base,...extra}}}}))
  const calls=[]
  const ctx={get:k=>({pluginManager:{setPluginEnabled:async(...args)=>{calls.push(args);return {application:'applied'}}},
    configEditor:{configuration:()=>config}})[k]}
  const before=fallbackServers(ctx)
  assert.deepEqual(before.servers.map(r=>!!r.writable),[false,false,false,false,false,true])
  assert.doesNotMatch(JSON.stringify(before),/EXAMPLE|phase|__jsExpr|nested/)
  for(const row of before.servers.slice(0,-1)){
    await assert.rejects(toggleFallbackServer(ctx,{id:row.id,enabled:true,revision:before.revision}),/不支持/)
  }
  assert.equal(calls.length,0)
  const safe=before.servers.at(-1)
  await toggleFallbackServer(ctx,{id:safe.id,enabled:true,revision:before.revision})
  assert.deepEqual(calls,[['entry5',true]])
  config.at(-1).entry.options.config.headers={phase:{__jsExpr:'2 + 2'}}
  await assert.rejects(toggleFallbackServer(ctx,{id:safe.id,enabled:true,revision:before.revision}),/变更/)
  assert.equal(calls.length,1)
})
test('native OAuth accounts use their key, retain only display state and distinguish missing, expired and pending grants', async () => {
  const f=fixture()
  const ui={}
  vm.runInNewContext(read('client/src/mcp/host-rows.js'),ui)
  const server={id:'test',name:'docs',state:'on',raw:{transport:'streamable-http',url:'https://h/a?PRIVATE',oauth:{clientId:'PRIVATE'}}}
  const emit=(row)=>f.streams.connectors.emit({...demo,servers:[row]})
  const status=(reason,phase)=>f.streams.mcpManager.emit([{name:'docs',configured:true,status:{state:'waiting-authorization',reason,lastError:'PRIVATE'},
    authorization:{phase,authorizationUrl:'PRIVATE'}}])
  const account=phase=>f.streams.connectorAccounts.emit({accounts:[{key:'mcp:other',display:{phase:'connected'}},
    {key:'mcp:docs',display:{phase},operation:{authorizationUrl:'PRIVATE'}}]})
  const current=()=>f.last().find(r=>r.entryId==='test')
  try {
    emit(server)
    status('missing','waiting-browser')
    account('connecting')
    await settle()
    assert.equal(current().authState,'connecting')
    assert.equal(ui.dshStatus(current()),'登录中')
    assert.equal(current().authKind,'oauth')
    for (const [reason,text] of [['expired',/过期/],['rejected',/拒绝/],['scope',/权限/],['binding',/重新登录/],['missing',/需要登录/]]) {
      status(reason,'failed')
      account('disconnected')
      await settle()
      assert.match(ui.dshStatus(current()),text)
    }
    account('connected')
    f.streams.mcpManager.emit([{name:'docs',configured:true,status:{state:'connected',toolCount:7}}])
    await settle()
    assert.equal(current().authState,'connected')
    assert.match(ui.dshStatus(current()),/7 个工具/)
    emit({...server,raw:{...server.raw,oauth:undefined,headers:{Authorization:'Bearer PRIVATE'}}})
    await settle()
    assert.equal(current().authKind,'token')
    assert.equal(current().authState,undefined)
    emit({...server,state:'off'})
    await settle()
    assert.equal(current().authState,undefined)
    assert.equal(ui.dshStatus(current()),'已停用')
    assert.doesNotMatch(JSON.stringify(f.states),/PRIVATE/)
  } finally { f.live.dispose() }
})
test('native switch distinguishes saved-for-restart, higher layer override, capability absence and opaque failures',async()=>{
  const f=fixture()
  try {
    f.streams.connectors.emit(demo)
    await settle()
    const row=f.last()[1]
    const reject=message=>{f.remote.connectors.setServerEnabled=async()=>({ok:false,error:{code:'connectors/refused',message}})}
    reject('the switch is saved and takes effect after DSH restarts')
    assert.equal(await f.live.toggle(row,true),'restart-required')
    assert.equal(f.last()[1].enabled,false)
    reject('custom MCP servers need the profile configuration editor, the plugin manager, credentials, and the MCP manager')
    await assert.rejects(f.live.toggle(row,true),/缺少|不可用/)
    reject('PRIVATE')
    await assert.rejects(f.live.toggle(row,true),err=>!err.message.includes('PRIVATE')&&/未能/.test(err.message))
    reject('a home patch or command-line overlay decides whether this server is on')
    await assert.rejects(f.live.toggle(row,true),/全局配置|上层配置/)
    assert.equal(f.last()[1].canToggle,false)
    assert.equal(f.last()[1].readOnly,'overridden')
    f.streams.connectors.emit({...demo,revision:'updated'})
    await settle()
    assert.equal(f.last()[1].canToggle,true)
    f.remote.pluginManager.setBundleEnabled=async()=>({ok:true,value:{application:'overridden'}})
    await assert.rejects(f.live.toggle(f.last()[0],true),/全局配置|上层配置/)
    assert.equal(f.last()[0].canToggle,false)
    f.remote.pluginManager.listBundles=async()=>({ok:true,value:[{name:'@deepseek-ai/dsh-notion',installed:true,enabled:true,readOnlyReason:'unaddressable'}]})
    await f.live.refresh()
    assert.equal(f.last()[0].canToggle,false)
  } finally { f.live.dispose() }
})
test('Hub observes servers imported in DSH without exposing or querying import services', async () => {
  const f = fixture()
  try {
    let reads = 0
    for (const key of ['scanImports', 'importServers']) {
      Object.defineProperty(f.remote.connectors, key, { get() { reads++; return () => assert.fail(key) } })
    }
    f.streams.connectors.emit(demo)
    await settle()
    assert.ok(f.last().some(row => row.entryId === 'row' && row.name === 'docs'))
    assert.equal(reads, 0)
    assert.equal('getImportService' in f.live, false)
  } finally { f.live.dispose() }
})
test('an explicit native probe never runs on refresh or on unconfirmed local commands and aborts with its owner',async()=>{
  const f=fixture()
  const calls=[]
  f.remote.mcpManager.probe=async(name,signal)=>{
    calls.push([name,signal])
    return {ok:true,value:{ok:true,toolNames:['private-tool'],truncated:false,closeConfirmed:true}}
  }
  f.streams.connectors.emit({...demo,servers:[{...demo.servers[0],state:'on'}]})
  f.streams.mcpManager.emit([{name:'docs',configured:true,status:{state:'connected',toolCount:1}}])
  await settle()
  await f.live.refresh()
  const row=f.last().find(r=>r.entryId)
  await assert.rejects(f.live.probe(row),/无法测试/)
  assert.equal(calls.length,0)
  const result=await f.live.probe(row,true)
  assert.equal(result.toolCount,1)
  assert.equal(result.truncated,false)
  assert.doesNotMatch(JSON.stringify(result),/private-tool/)
  assert.equal(calls[0][0],'docs')
  f.remote.mcpManager.probe=(_,signal)=>new Promise(resolve=>{
    signal.addEventListener('abort',()=>resolve({ok:false,error:{message:'PRIVATE'}}),{once:true})
  })
  const pending=f.live.probe(row,true)
  f.live.dispose()
  await assert.rejects(pending,err=>!err.message.includes('PRIVATE')&&/未完成/.test(err.message))
})
test('thrown native timeouts trigger a readback and cannot publish secrets or authorize an older fallback row',async()=>{
  const f=fixture()
  try {
    f.streams.connectors.emit(demo)
    await settle()
    const original=f.last()[1]
    f.remote.connectors.setServerEnabled=async()=>{throw new Error('timeout: PRIVATE')}
    await assert.rejects(f.live.toggle(original,true),err=>/确认/.test(err.message)&&!err.message.includes('PRIVATE'))
    assert.equal(f.streams.connectors.restarted,true)
    f.setFallback({...demo,servers:[{...demo.servers[0],writable:true}]})
    f.streams.connectors.emit({available:false})
    await settle()
    const fallback=f.last()[1]
    assert.equal(fallback.fallbackWritable,true)
    await assert.rejects(f.live.toggle(original,true),/变更/)
    f.streams.connectors.emit(demo)
    await settle()
    await assert.rejects(f.live.toggle(fallback,true),/变更/)
    assert.deepEqual(f.calls,[])
  } finally {f.live.dispose()}
})
test('two queued 0.3 fallback writes use host id and enable bit only; the next writer re-reads newer edits',async()=>{
  const {fallbackServers,toggleFallbackServer}=await import('../src/host/connectors.js')
  const config={serverName:'docs',transport:'streamable-http',url:'https://example.org/old'}
  const entry={id:'opaque',disabled:true,options:{id:'public',name:'@deepseek-ai/dsh-mcp-manager/server',config}}
  const calls=[]
  const services={configEditor:{configuration:()=>[{entry,inserted:true}]},
    pluginManager:{setPluginEnabled:async(...args)=>{
      calls.push(args)
      config.url='https://example.org/new'
      return {application:'restart-required'}
    }}}
  const ctx={get:k=>services[k]}
  const before=fallbackServers(ctx)
  const request={id:'public',enabled:true,revision:before.revision}
  const first=toggleFallbackServer(ctx,request)
  const second=toggleFallbackServer(ctx,request)
  assert.equal((await first).application,'restart-required')
  await assert.rejects(second,/变更/)
  assert.deepEqual(calls,[['opaque',true]])
  assert.equal(config.url,'https://example.org/new')
})
test('native watches follow edits, toggles and deletes, release all scopes',async()=>{
  const f=fixture()
  await settle()
  f.streams.connectors.emit(demo)
  await settle()
  const [notion,row]=f.last()
  assert.equal(row.enabled,false)
  await f.live.toggle(row,true)
  await f.live.toggle(notion,true)
  assert.deepEqual(f.calls,[['server','row',true,'rev-1'],['bundle','@deepseek-ai/dsh-notion',true]])
  f.streams.connectors.emit({...demo,revision:'rev-2',servers:[{...demo.servers[0],name:'renamed',state:'on'}]})
  f.streams.mcpManager.emit([{name:'renamed',configured:true,status:{state:'connected',toolCount:1}}])
  await settle()
  assert.equal(f.last()[1].name,'renamed')
  assert.equal(f.last()[1].toolCount,1)
  await assert.rejects(f.live.toggle(row,true),/变更/)
  f.streams.connectors.emit({...demo,servers:[]})
  await settle()
  assert.equal(f.last().length,1)
  f.live.dispose()
  assert.equal(Object.values(f.streams).every(s=>s.closed),true)
  assert.equal(Object.keys(f.events).length,0)
})
test('when the optional UI is unavailable, fallback rows remain visible but cannot write without a revision-aware API',async()=>{
  const f=fixture()
  f.setFallback(demo)
  f.streams.connectors.emit({available:false,servers:[],revision:''})
  await settle()
  const row=f.last().find(r=>r.entryId)
  assert.ok(row)
  assert.equal(row.canToggle,false)
  await assert.rejects(f.live.toggle(row,true),/变更/)
  assert.equal(f.calls.length,0)
  f.streams.connectors.emit(demo)
  await settle()
  assert.equal(f.last().find(r=>r.entryId).canToggle,true)
  f.clean['remote:connectors']()
  await settle()
  assert.equal(f.last().find(r=>r.entryId).canToggle,false)
  f.live.dispose()
})
test('fallback writes only a known patch-owned DSH row, with a verified revision',async()=>{
  const { fallbackServers, toggleFallbackServer }=await import('../src/host/connectors.js')
  const calls=[]
  const make=(id,inserted)=>{
    const entry={id:'internal-'+id, disabled:true,
      options:{id,name:'@deepseek-ai/dsh-mcp-manager/server',config:{serverName:id,transport:'stdio',command:'node',env:{token:'PRIVATE'}}}}
    return {entry,inserted}
  }
  const rows=[make('custom',true),make('inherited',false)]
  const pluginManager={setPluginEnabled:async(...args)=>{calls.push(args);return {application:'applied'}}}
  const editor={configuration:()=>rows}
  let native
  const ctx={get:k=>({configEditor:editor,pluginManager,connectors:native})[k]}
  const before=fallbackServers(ctx)
  assert.equal(JSON.stringify(before).includes('PRIVATE'),false)
  assert.deepEqual(before.servers.map(r=>!!r.writable),[true,false])
  await assert.rejects(toggleFallbackServer(ctx,{id:'inherited',enabled:true,revision:before.revision}),/不支持/)
  rows[0].entry.options.config.command='changed'
  await assert.rejects(toggleFallbackServer(ctx,{id:'custom',enabled:true,revision:before.revision}),/变更/)
  assert.equal(calls.length,0)
  const fresh=fallbackServers(ctx)
  await toggleFallbackServer(ctx,{id:'custom',enabled:true,revision:fresh.revision})
  assert.deepEqual(calls,[['internal-custom',true]])
  native={setServerEnabled(){}}
  assert.equal(fallbackServers(ctx).servers.some(r=>r.writable),false)
  await assert.rejects(toggleFallbackServer(ctx,{id:'custom',enabled:true,revision:fresh.revision}),/不支持/)
})
test('0.2.2 configured servers use the native Settings revision and update only the enabled field',async()=>{
  const { fallbackServers, toggleFallbackServer }=await import('../src/host/connectors.js')
  const ns='mcp-manager', calls=[]
  const oldEntry={entry:{id:'internal-mcp',options:{id:ns,name:'@deepseek-ai/dsh-mcp-manager'}}}
  let nativeRevision=4, reject=false
  const snapshot={servers:{
    legacy:{enabled:false,transport:'streamable-http',url:'http://127.0.0.1:45678/example?token=PRIVATE',headers:{key:'PRIVATE'}},
    'unsafe/path':{transport:'stdio',command:'node'}
  }}
  const settings={writable:true,describe:(options)=>{
    assert.equal(options.redactSecrets,true)
    return [{ns,revision:nativeRevision,value:snapshot}]
  },mutate:async (...args)=>{
    calls.push(args)
    if (reject) throw Object.assign(new Error('data changed'),{code:'SETTINGS_CONFLICT'})
  }}
  const ctx={get:k=>({settings,configEditor:{configuration:()=>[oldEntry]}})[k]}
  const before=fallbackServers(ctx)
  assert.equal(before.servers.length,1)
  assert.equal(before.servers[0].name,'legacy')
  assert.equal(before.servers[0].state,'off')
  assert.equal(before.servers[0].writable,true)
  assert.doesNotMatch(JSON.stringify(before),/PRIVATE/)
  nativeRevision=5
  await assert.rejects(toggleFallbackServer(ctx,{id:before.servers[0].id,enabled:true,revision:before.revision}),/变更/)
  assert.equal(calls.length,0)
  const fresh=fallbackServers(ctx)
  await toggleFallbackServer(ctx,{id:fresh.servers[0].id,enabled:true,revision:fresh.revision})
  assert.deepEqual(calls,[[ns,[{op:'set',path:['servers','legacy','enabled'],value:true}],5]])
  reject=true
  await assert.rejects(toggleFallbackServer(ctx,{id:fresh.servers[0].id,enabled:true,revision:fresh.revision}),/变更/)
  settings.writable=false
  assert.equal(!!fallbackServers(ctx).servers[0].writable,false)
})
test('native connector rows and retained 0.2.2 map entries coexist with independent revision owners',async()=>{
  const f=fixture()
  f.setFallback({available:true,revision:'legacy-rev',servers:[
    {id:'legacy:mcp-manager:old',name:'old',state:'off',legacy:true,writable:true,raw:{transport:'stdio',command:'node'}},
    {id:'row',name:'docs',state:'off',writable:false,raw:{transport:'stdio',command:'node'}}
  ]})
  f.streams.connectors.emit(demo)
  await f.live.refresh()
  const actual=f.last()
  assert.equal(actual.filter(r=>r.entryId==='row').length,1)
  const legacy=actual.find(r=>r.entryId==='legacy:mcp-manager:old')
  assert.equal(legacy.canToggle,true)
  await f.live.toggle(legacy,true)
  await f.live.toggle(actual.find(r=>r.entryId==='row'),true)
  assert.deepEqual(f.calls,[['fallback','legacy:mcp-manager:old',true,'legacy-rev'],['server','row',true,'rev-1']])
  f.live.dispose()
})
test('native artwork comes from bundle metadata, not remote URLs or unrelated package fields',()=>{
  const {dshRows}=bridge()
  const image='data:image/svg+xml;base64,PHN2Zy8+'
  const iconOf=icon=>dshRows({bundles:[{name:'@deepseek-ai/dsh-notion',installed:true,meta:{icon,error:'private'}}],
    accounts:[],statuses:[],servers:[]})[0]
  assert.equal(iconOf(image).icon,image)
  assert.equal(iconOf('https://example.com/logo.png').icon,undefined)
  assert.equal(iconOf(undefined).icon,undefined)
  assert.ok(!JSON.stringify(iconOf(image)).includes('private'))
})
test('custom MCP navigation uses the current DSH entry ID once and cancels stale requests',()=>{
  let tick, timeout, selected=false, failed=0, clicked=0, view
  let activePanelId='plugins'
  const layout={panelInfo:{getSnapshot:()=>({activePanelId})}}
  const doc={
    body:{},addEventListener(){},removeEventListener(){},
    querySelector(selector) {
      assert.match(selector,/data-plugin-header-part.*-connectors/)
      return {getAttribute:()=>String(selected),click(){clicked++; selected=true}}
    },
  }
  const env={document:doc, MutationObserver:class {constructor(cb){tick=cb} observe(){} disconnect(){}},
    setTimeout:fn=>{timeout=fn},clearTimeout:()=>{timeout=null}}
  vm.runInNewContext(read('client/src/mcp/dsh-navigation.js'),env)
  const router=env.createDshServerNavigation(layout)
  const open=()=>router.open('ctx7',()=>{},()=>failed++)
  open()
  tick()
  assert.equal(clicked,1)
  router.receive(next=>{view={...next}})
  router.receive(()=>assert.fail('opened twice'))
  assert.deepEqual(view,{kind:'server',id:'ctx7'})
  assert.equal(timeout,null)
  open()
  timeout()
  assert.equal(failed,1)
  router.receive(()=>assert.fail('late slot'))
  open()
  router.cancel()
  assert.equal(timeout,null)
  router.receive(()=>assert.fail('cancelled'))
  activePanelId='universal-plugin-hub'
  open()
  timeout()
  assert.equal(failed,2,'host ignored openList, tell the user')
  activePanelId='chat'
  open()
  timeout()
  assert.equal(failed,2,'do not switch the user back from a different panel')
})
test('official settings open the installed bundle without adding a second Hub entry',async()=>{
  const f=fixture()
  await settle()
  const row=f.last()[0]
  assert.equal(row.canOpenSettings,true)
  f.live.openSettings(row)
  assert.deepEqual(f.calls,[['open','@deepseek-ai/dsh-notion']])
  f.clean.pluginNavigation()
  assert.equal(f.last()[0].canOpenSettings,false)
  f.live.openSettings(row)
  assert.equal(f.calls.length,1)
  f.live.dispose()
})
test('official account snapshots distinguish disabled, checking, signed-in and signed-out',async()=>{
  const f=fixture()
  const name='@deepseek-ai/dsh-notion'
  f.remote.pluginManager.listBundles=async()=>({ok:true,value:[{name,installed:true,enabled:true}]})
  await f.live.refresh()
  for (const phase of ['checking','connecting','connected','disconnected','unavailable']) {
    f.streams.connectorAccounts.emit({accounts:[{
      packageName:name,display:{phase},operation:{authorizationUrl:'http://127.0.0.1/PRIVATE'}
    }]})
    await settle()
    assert.equal(f.last()[0].authState,phase)
    assert.equal(f.last()[0].enabled,true)
    assert.doesNotMatch(JSON.stringify(f.last()),/PRIVATE/)
  }
  f.remote.pluginManager.listBundles=async()=>({ok:true,value:[{name,installed:true,enabled:false}]})
  await f.live.refresh()
  assert.equal(f.last()[0].connectionState,'disabled')
  assert.equal(f.last()[0].authState,undefined)
  f.live.dispose()
})
test('official bundles retry the legacy no-argument listing',async()=>{
  const f=fixture()
  const listCalls=[]
  f.remote.pluginManager.listBundles=async(...args)=>{
    listCalls.push(args)
    if (args.length) return {ok:false}
    return {ok:true,value:[{name:'@deepseek-ai/dsh-notion',installed:true,enabled:false}]}
  }
  await f.live.refresh()
  assert.equal(listCalls.length,2)
  assert.equal(listCalls[1].length,0)
  assert.equal(f.last()[0].name,'Notion')
  f.live.dispose()
})
test('a rejected native write does not alter displayed state and refreshes stale streams',async()=>{
  const f=fixture()
  f.streams.connectors.emit(demo)
  await settle()
  f.remote.connectors.setServerEnabled=async()=>({ok:false,error:{code:'connectors/conflict'}})
  await assert.rejects(f.live.toggle(f.last()[1],true),/变更/)
  assert.equal(f.streams.connectors.restarted,true)
  assert.equal(f.last()[1].enabled,false)
  f.live.dispose()
})

test('MCP overview renders official-only, mixed and empty results in existing Hub sections',()=>{
  const h=(tag,props,...children)=>({tag,props,children})
  const cx={h,useRef:()=>({}),useState:v=>[v,()=>{}],useRememberedDetailScroll(){},useSafeLayoutEffect(){}}
  vm.runInNewContext(read('client/src/mcp/overview.js'),cx)
  const view=(officialRows,serverRows=[],pluginRows=[],searching=false)=>JSON.stringify(cx.McpOverview({officialRows,serverRows,pluginRows,searching}))
  assert.match(view(['飞书']),/官方连接器/)
  assert.doesNotMatch(view(['飞书']),/还没有添加/)
  const mixed=view(['飞书'],['Context7','GitHub'],['Exa'])
  assert.equal(mixed.match(/"服务器"/g).length,1)
  assert.match(mixed,/服务器.*来自插件.*官方连接器/)
  assert.match(mixed,/calc\(\(100% - 64px\) \/ 3\)/)
  for (const pair of [view([],['A'],['B']),view(['C'],[],['B']),view(['C'],['A'])]) {
    assert.match(pair,/calc\(\(100% - 32px\) \/ 2\)/)
    assert.equal(pair.match(/"section"/g).length,2)
  }
  assert.doesNotMatch(view(['C']),/calc\(/)
  assert.match(view([],[],[],true),/没有找到/)
})

test('remoteServiceKey resolves remote: on real Cordis 4.3 and falls back to remote. on Cordis 4.1-shaped contexts', async () => {
  const { remoteServiceKey, connectDsh } = bridge()
  assert.equal(remoteServiceKey(undefined, 'pluginManager'), 'remote:pluginManager')
  assert.equal(remoteServiceKey({}, 'pluginManager'), 'remote:pluginManager')
  assert.equal(remoteServiceKey({ reflect: { props: { 'remote.connectors': { type: 'service' } } } }, 'pluginManager'), 'remote.pluginManager')
  assert.equal(remoteServiceKey({ reflect: { props: { 'remote:connectors': { type: 'service' } } } }, 'pluginManager'), 'remote:pluginManager')
  assert.equal(remoteServiceKey({ reflect: { props: {} } }, 'pluginManager'), 'remote.pluginManager')
  assert.equal(remoteServiceKey({ reflect: { props: { std: { type: 'accessor' } } } }, 'pluginManager'), 'remote:pluginManager')
  assert.equal(remoteServiceKey({ reflect: { props: {}, namespace() {} } }, 'pluginManager'), 'remote:pluginManager')

  // Real Cordis 4.3 Context with remote namespace services
  const root = new Context()
  let lastRows = []
  let streamRef
  const pluginManager = {
    listBundles: async () => ({ ok: true, value: [{ name: '@deepseek-ai/dsh-notion', installed: true, enabled: true }] }),
    setBundleEnabled: async () => ({ ok: true, value: { application: 'applied' } }),
  }
  const remote = {
    pluginManager,
    connectors: { watchServers() {}, setServerEnabled: async () => ({ ok: true }) },
    connectorAccounts: { watch() {} },
    mcpManager: { watch() {} },
    $on: () => () => {},
    $stream({ name }) {
      let take
      const s = {
        dispose() { s.closed = true; take?.({ done: true }) },
        restart() {},
        [Symbol.asyncIterator]() { return this },
        next() { return new Promise(r => { take = r }) },
        emit(value) { take({ done: false, value: { value, accept() {} } }) },
      }
      if (name === 'connectors') streamRef = s
      return s
    },
  }
  root.reflect.provide('remote', remote)
  root.reflect.provide('remote:pluginManager', pluginManager)
  root.reflect.provide('remote:connectors', remote.connectors)
  root.reflect.provide('remote:mcpManager', remote.mcpManager)
  root.reflect.provide('remote:connectorAccounts', remote.connectorAccounts)
  assert.equal(remoteServiceKey(root, 'pluginManager'), 'remote:pluginManager')
  const live = connectDsh(root, rows => { lastRows = rows }, async () => ({ available: false, servers: [], revision: '' }))
  try {
    await settle()
    assert.ok(streamRef, 'connectors stream should bind via remote:connectors on real Cordis 4.3')
    streamRef.emit(demo)
    await settle()
    assert.equal(lastRows.find(r => r.source === 'dsh-official')?.name, 'Notion')
    assert.equal(lastRows.find(r => r.source === 'dsh-custom')?.name, 'docs')
  } finally {
    live.dispose()
  }

  // Cordis 4.1-shaped context fallback
  const injectedDeps = []
  const legacyCtx = {
    reflect: { props: { 'remote.pluginManager': { type: 'service' } } },
    on: () => () => {},
    inject(deps) { injectedDeps.push(deps); return { dispose() {} } },
  }
  const legacyLive = connectDsh(legacyCtx, () => {}, async () => ({ available: false, servers: [], revision: '' }))
  legacyLive.dispose()
  assert.deepEqual(
    injectedDeps.filter(d => d.includes('remote')).map(d => d[0]),
    ['remote.pluginManager', 'remote.connectors', 'remote.mcpManager', 'remote.connectorAccounts'],
  )
})

test('custom MCP settings prefer DSH 0.4 pluginNavigation.openSection and fall back to DSH 0.3 openList', async () => {
  const { connectDsh } = bridge()
  for (const mode of ['openSectionOnly', 'both', 'openListOnly']) {
    const calls = []
    let stream
    const remote = {
      connectors: { watchServers() {}, setServerEnabled: async () => ({ ok: true }) },
      $on: () => () => {},
      $stream({ name }) {
        let take
        const s = {
          dispose() { take?.({ done: true }) },
          restart() {},
          [Symbol.asyncIterator]() { return this },
          next() { return new Promise(r => { take = r }) },
          emit(value) { take({ done: false, value: { value, accept() {} } }) },
        }
        if (name === 'connectors') stream = s
        return s
      },
    }
    const pluginNavigation = {
      openBundle: pkg => calls.push(['openBundle', pkg]),
      ...(mode !== 'openListOnly' ? { openSection: (...args) => calls.push(['openSection', ...args]) } : {}),
      ...(mode !== 'openSectionOnly' ? { openList: () => calls.push(['openList']) } : {}),
    }
    let lastRows = []
    const ctx = {
      remote,
      on: () => () => {},
      inject([dep], cb) {
        if (dep === 'remote:connectors') cb({ remote, effect: fn => fn() })
        if (dep === 'pluginNavigation') cb({ pluginNavigation, effect: fn => fn() })
        return { dispose() {} }
      },
    }
    const live = connectDsh(ctx, rows => { lastRows = rows }, async () => ({ available: false, servers: [], revision: '' }))
    try {
      stream.emit(demo)
      await settle()
      const row = lastRows.find(r => r.entryId === 'row')
      assert.equal(row.canOpenSettings, true, mode)
      const ok = live.openSettings(row, (id, openList) => {
        calls.push(['openServer', id])
        openList()
        return true
      })
      assert.equal(ok, true, mode)
      if (mode === 'openListOnly') {
        assert.deepEqual(calls, [['openServer', 'row'], ['openList']], mode)
      } else {
        assert.deepEqual(calls, [['openSection', 'connectors', 'server:row']], mode)
      }
    } finally {
      live.dispose()
    }
  }
})
