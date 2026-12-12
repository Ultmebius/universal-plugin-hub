import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import vm from 'node:vm'
import semver from 'semver'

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
  for (const version of ['4.1.0','4.2.0-alpha.4','4.2.0']) assert.ok(semver.satisfies(version, manifest.peerDependencies['@deepseek-ai/cordis']), version)
  assert.ok(!semver.satisfies('5.0.0', manifest.peerDependencies['@deepseek-ai/cordis']))
  assert.ok(!manifest.dsh.client.inject.includes('@deepseek-ai/dsh-client-runtime'))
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
test('one server group, stable identities, no redundant labels, one search over both sources', () => {
  const { groupMcpRows } = bridge()
  const hub = [{name:'docs',transport:'stdio'}]
  const host = [{name:'docs',key:'dsh-custom:one',source:'dsh-custom'}, {name:'GitHub',key:'dsh-custom:two',source:'dsh-custom'}, {name:'飞书',key:'dsh-official:fs',source:'dsh-official'}]
  const view = groupMcpRows(host,hub,[], '')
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
  const streams={}, events={}, calls=[], states=[]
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
    if (dep.startsWith('remote.')) assert.ok(rest.includes('remote'), 'Cordis requires injection of the parent remote namespace')
    const host={remote,pluginNavigation:{openBundle:(...args)=>calls.push(['open',...args])},effect:fn=>{clean[dep]=fn()}}
    cb(host)
    return {dispose(){clean[dep]?.()}}
  }}
  const live=connectDsh(ctx,rows=>states.push(rows),async()=>fallback,async(...args)=>{calls.push(['fallback',...args]);return {ok:true,value:{application:'applied'}}})
  return {live,streams,events,calls,clean,remote,states,setFallback:v=>{fallback=v},last:()=>states.at(-1)}
}
const settle=()=>new Promise(resolve=>setImmediate(resolve))
const demo={available:true,revision:'rev-1',servers:[{id:'row',name:'docs',state:'off',raw:{transport:'stdio',command:'node'}}]}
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
  f.clean['remote.connectors']()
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
  assert.ok(mixed.indexOf('官方连接器')<mixed.indexOf('服务器') && mixed.indexOf('服务器')<mixed.indexOf('来自插件'))
  assert.match(view([],[],[],true),/没有找到/)
})
