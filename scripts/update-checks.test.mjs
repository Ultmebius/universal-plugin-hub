import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import vm from 'node:vm'
import { createUpdateChecks, mountUpdateChecks } from '../src/update-checks.js'

const tick = () => new Promise(resolve => setImmediate(resolve))
const versions = readFileSync(new URL('../client/src/market/version.js', import.meta.url), 'utf8')
const available = vm.runInNewContext(versions + '\ngetAvailablePluginUpdates')
test('prefetch and open detail both publish discovered versions after the scan settles', async () => {
  const raw = readFileSync(new URL('../client/src/market/browse-view.js', import.meta.url), 'utf8')
  const prefetch = raw.slice(raw.indexOf('const prefetchDetail ='),raw.indexOf('const updateGridMask ='))
  const start = raw.lastIndexOf('useEffect(() =>',raw.indexOf('if (!view || view.type !== "detail"'))
  const detail = raw.slice(start,raw.indexOf('useDialogEscape(!!(installFor',start))
  for (const code of [prefetch+'\nprefetchDetail("market","example")',detail]) {
    const accepted = []
    const view = {type:'detail',sourceId:'market',plugin:{name:'example'}}
    const context = {
      view,detailCacheRef:{current:{}},detailEpochRef:{current:{}},setDetail(){},
      useCallback:f=>f,useEffect:fn=>fn(),acceptChecks:s=>accepted.push(s.revision),
      api:async()=>({plugin:view.plugin,updateChecks:{revision:3}}),
    }
    vm.runInNewContext(code,context)
    await tick()
    assert.deepEqual(accepted,[3])
  }
})
test('malformed marketplace containers cannot confirm removal of an installed variant', async t => {
  const fs = await import('node:fs')
  const {join}=await import('node:path')
  const {tmpdir}=await import('node:os')
  const home=fs.mkdtempSync(join(tmpdir(),'check-catalog-'))
  const before = process.env.DSH_HOME
  process.env.DSH_HOME=home
  t.after(() => {
    if (before == null) delete process.env.DSH_HOME
    else process.env.DSH_HOME=before
    fs.rmSync(home,{recursive:true,force:true})
  })
  const {sourceCacheDir}=await import('../src/store.js')
  const {completeMarketplaceListing}=await import('../src/parser.js')
  const dir=sourceCacheDir('example')
  fs.mkdirSync(dir,{recursive:true})
  fs.writeFileSync(join(dir,'marketplace.json'),'{"plugins":{}}')
  assert.equal(completeMarketplaceListing('example',[{name:'standalone'}]),false)
})
test('mount, visibility, focus and online never start update checks, even before boot finishes', async () => {
  const raw = readFileSync(new URL('../client/src/app/market-app.js', import.meta.url), 'utf8')
  const snippet = raw.slice(raw.indexOf('function newerChecks'), raw.indexOf('const refreshedCatalogs'))
  for (const bootPending of [true, false]) {
    const calls = [], timers = [], listeners = new Map()
    const events = { addEventListener:(name, fn) => listeners.set(name, fn) }
    vm.runInNewContext(snippet, {
      state:{sources:[],plugins:[],updateChecks:{bootPending, entries:[]}},
      mountedRef:{current:true}, document:events, window:events,
      setState(){}, useCallback:fn=>fn, useEffect:fn=>fn(),
      setTimeout(fn){ timers.push(fn) },
      async api(path,opts){ calls.push([path,opts?.method || 'GET']); return {entries:[]} },
    })
    for (const name of ['visibilitychange','focus','online']) listeners.get(name)?.()
    for (const fn of timers) await fn()
    assert.ok(calls.every(([path, method])=>path==='/updates' && method==='GET'))
    assert.equal(timers.length, Number(bootPending))
  }
})

test('a temporary local read failure cannot strand the panel on the boot snapshot', async () => {
  const raw = readFileSync(new URL('../client/src/app/market-app.js', import.meta.url), 'utf8')
  const snippet = raw.slice(raw.indexOf('function newerChecks'), raw.indexOf('const refreshedCatalogs'))
  let state = {updateChecks:{instance:1, revision:0, bootPending:true, entries:[]}}
  const calls = [], timers = []
  const render = () => vm.runInNewContext(snippet, {
    state, mountedRef:{current:true}, setState(fn){state=fn(state)}, useCallback:fn=>fn, useEffect:fn=>fn(),
    setTimeout(fn,ms){timers.push({fn,ms})},
    async api(path,opts) {
      calls.push([path,opts?.method || 'GET'])
      if (calls.length === 1) throw Error('local service restarting')
      return {instance:1,revision:2,entries:[]}
    },
  })
  render()
  await timers.shift().fn()
  render()
  assert.equal(timers.length,1)
  assert.ok(timers[0].ms > 1200)
  await timers.shift().fn()
  render()
  assert.equal(timers.length,0)
  assert.equal(state.updateChecks.revision,2)
  assert.deepEqual(calls,[['/updates','GET'],['/updates','GET']])
})

test('a later manual refresh can resume polling after the opening check is done', async () => {
  const raw = readFileSync(new URL('../client/src/app/market-app.js', import.meta.url), 'utf8')
  const snippet = raw.slice(raw.indexOf('function newerChecks'), raw.indexOf('const refreshedCatalogs'))
  let state = { sources:[], plugins:[], updateChecks:{ instance:1, revision:1, entries:[] } }
  const timers = new Map()
  const calls = []
  const events = { addEventListener(){}, removeEventListener(){} }
  const render = () => vm.runInNewContext(snippet + '\nacceptChecks', {
    state, mountedRef:{current:true}, document:events, window:events,
    setState(fn){state=fn(state)}, useCallback:fn=>fn, useEffect(fn){fn()},
    setTimeout(fn,ms){timers.set(fn,ms);return fn}, clearTimeout(fn){timers.delete(fn)},
    async api(path,opts){calls.push(opts?.method || 'GET');return {instance:1,revision:2,entries:[]}},
  })
  const accept = render()
  await tick()
  assert.equal(timers.size,0)
  accept({instance:1,revision:3,checking:['b'],entries:[]})
  render()
  assert.equal(timers.size,1)
  const [[fn,delay]]=timers
  assert.equal(delay,1200)
  await fn()
  assert.equal(calls.at(-1),'GET')
  assert.equal(state.updateChecks.revision,3)
})
function fixture() {
  let time = 0
  const sources = [{id:'a',url:'a'}, {id:'b',url:'b'}, {id:'local'}, {id:'unused'}, {id:'skills',virtual:true}]
  const plugins = ['a','b','local','skills'].map(id => ({name:id+'-p',sourceId:id,version:'0.10.45',enabled:false}))
  const state = {sources, plugins}
  const row = (id, version='0.10.46') => ({name:id+'-p', sourceId:id, version})
  const calls = []
  const timers = new Map()
  const handlers = {}
  const disk = {}
  const checks = createUpdateChecks({
    readState: () => state,
    catalog: id => disk[id] ?? [row(id)],
    refresh: async id => { calls.push(id); return handlers[id] ? handlers[id]() : [row(id)] },
    now: () => time,
    later(fn, ms) { timers.set(fn, ms); return fn },
    cancel: fn => timers.delete(fn),
  })
  return {checks, state, calls, handlers, row, timers, disk, advance(ms) { time += ms }}
}

test('repeated checks can read disk but never pull again even hours later', async () => {
  const {checks, disk, row, calls, handlers, advance} = fixture()
  checks.check()
  await tick()
  disk.a = [row('a','0.10.47')]
  advance(3600000)
  let snap = checks.check()
  await tick()
  assert.equal(snap.entries.find(p=>p.sourceId==='a').version,'0.10.47')
  assert.equal(calls.length,2)
  handlers.local = () => [row('local','0.10.48')]
  await checks.pull('local')
  snap = checks.snapshot()
  assert.equal(snap.entries.find(p=>p.sourceId==='local').version,'0.10.48')
  checks.dispose()
})
test('a later successful detail read survives an old in-flight catalog result', async () => {
  const {checks, row, handlers} = fixture()
  let resolve
  handlers.a = () => new Promise(r=>{resolve=r})
  checks.check()
  await tick()
  checks.observe('a',[row('a','0.10.48')])
  resolve([row('a','0.10.47')])
  await tick()
  assert.equal(checks.snapshot().entries.find(p=>p.sourceId==='a').version,'0.10.48')
  checks.dispose()
})

test('no version to compare skips background pulls and drops stale update hints', async () => {
  const {checks,state,calls,handlers,row}=fixture()
  state.plugins[0].version = null
  handlers.b = () => [{name:'b-p',sourceId:'b'}]
  checks.check()
  await tick()
  assert.deepEqual(calls,['b'])
  const snap=checks.snapshot()
  assert.equal(available(state.sources,state.plugins,{b:[row('b')]},snap).has('b-p'),false)
  checks.dispose()
})

test('cold update filter includes disabled and local installations before any tab or detail loads', async () => {
  const {checks,state,calls} = fixture()
  const snap = checks.check()
  const updates = available(state.sources,state.plugins,{},snap)
  assert.equal(updates.get('a-p').version,'0.10.46')
  assert.equal(updates.size,3)
  checks.check()
  await tick()
  assert.deepEqual(calls.sort(),['a','b'])
  checks.check()
  await tick()
  assert.equal(calls.length,2)
  state.plugins[0].version = '0.10.46'
  assert.equal(available(state.sources,state.plugins,{},snap).size,2)
  checks.dispose()
})

test('failed sources keep known versions, retry twice, allow manual recovery and stop on dispose', async () => {
  const {checks,handlers,timers,calls,advance} = fixture()
  handlers.a = () => { throw Error('offline') }
  checks.check()
  await tick()
  assert.deepEqual(checks.snapshot().failed,['a'])
  assert.equal(checks.snapshot().entries.find(p=>p.sourceId==='a').version,'0.10.46')
  for (const delay of [15000,60000]) {
    const [[callback,ms]] = timers
    assert.equal(ms,delay)
    checks.check({reconnect:true})
    await tick()
    assert.equal(timers.get(callback),delay)
    advance(ms)
    timers.delete(callback)
    callback()
    await tick()
  }
  assert.equal(timers.size,0)
  advance(300001)
  checks.check({reconnect:true})
  await tick()
  assert.equal(calls.filter(x=>x==='a').length,3)
  assert.equal(calls.filter(x=>x==='b').length,1)
  delete handlers.a
  await checks.pull('a')
  assert.deepEqual(checks.snapshot().failed,[])
  advance(300001)
  handlers.a = () => { throw Error('offline') }
  await assert.rejects(checks.pull('a'), /offline/)
  assert.equal(timers.size,1)
  checks.dispose()
  assert.equal(timers.size,0)
})

test('overlapping Hub mounts share one boot and never use the detached reader', async () => {
  for (const remove of [0,1]) {
    const calls = [], timers = new Set()
    const services = [0,1].map(id=>mountUpdateChecks('overlap-'+remove, {
      readState:()=>({sources:[{id:'a'}],plugins:[{sourceId:'a',name:'p',version:'1'}]}),
      catalog:()=>[], refresh:()=>{calls.push(id);return [{sourceId:'a',name:'p',version:'2'}]},
      later(fn){timers.add(fn);return fn},cancel(fn){timers.delete(fn)},
    }))
    try {
      services[remove].release()
      assert.equal(timers.size,1)
      const [run] = timers
      run()
      await tick()
      assert.deepEqual(calls,[1-remove])
    } finally { services.forEach(service=>service.release()) }
  }
})

test('remount keeps the retry deadline but uses the newly mounted market reader', async () => {
  let now = 0
  const timers = new Map()
  const calls = []
  const key = 'test-retry-remount'
  const attach = refresh => mountUpdateChecks(key, {
    readState:()=>({sources:[{id:'a'}],plugins:[{sourceId:'a',name:'p',version:'1'}]}),
    catalog:()=>[], refresh, now:()=>now,
    later(fn,ms){timers.set(fn,ms);return fn}, cancel(fn){timers.delete(fn)},
  })
  const run = async ms => {
    const [[fn,delay]] = timers
    assert.equal(delay,ms)
    timers.delete(fn)
    now += ms
    fn()
    await tick()
  }
  const first = attach(() => { calls.push('first'); throw Error('offline') })
  await run(1500)
  first.release()
  assert.equal(timers.size,0)
  now += 4000
  const second = attach(() => { calls.push('second'); return [{sourceId:'a',name:'p',version:'2'}] })
  try {
    await run(11000)
    assert.deepEqual(calls,['first','second'])
    assert.equal(timers.size,0)
    assert.equal(second.checks.snapshot().entries[0].version,'2')
  } finally { second.release() }
})

test('old responses cannot revive removed sources, partial reads never clear a known update', async () => {
  const {checks,handlers,state,row} = fixture()
  let resolve
  handlers.a = () => new Promise(r=>{resolve=r})
  checks.check()
  await tick()
  checks.observe('b', [row('other')])
  checks.observe('b', [row('b','0.10.47')])
  state.sources.shift()
  resolve([row('a','1.0.0')])
  await tick()
  const snap=checks.snapshot()
  assert.ok(!snap.entries.some(e=>e.sourceId==='a'))
  assert.equal(snap.entries.find(e=>e.sourceId==='b').version,'0.10.47')
  handlers.b = () => [{sourceId:'b', name:'unrelated',version:'1.0.0'}]
  await checks.pull('b')
  assert.equal(available(state.sources,state.plugins,{b:[row('b')]},checks.snapshot()).has('b-p'),false)
  checks.dispose()
})
