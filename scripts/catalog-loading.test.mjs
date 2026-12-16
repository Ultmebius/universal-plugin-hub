import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import vm from 'node:vm'

const client = readFileSync(new URL('../client/client.js', import.meta.url), 'utf8')
const start = client.indexOf('const marketRefreshesRef = useRef')
const end = client.indexOf('const onInstalled = useCallback', start)
const read = client.slice(client.indexOf('function readCompactCatalog('), client.indexOf('async function prepareInitialMarket('))

test('opening a catalog only reads the selected source and never schedules a background refresh', async () => {
  for (const updateChecks of [undefined, {entries:[]}]) {
    const requests = [], timers = []
    const load = vm.runInNewContext(read + client.slice(start,end) + '\nloadMarketSource', {
      state: {sources:[{id:'modern'}, {id:'other'}], plugins:[{sourceId:'other'}], updateChecks},
      activeSourceId:'modern', view:{type:'browse'}, document:{}, SESSION_STORE:{},
      useRef:current=>({current}), useCallback:fn=>fn, useEffect:fn=>fn(),
      setRows(){}, setTimeout(fn){timers.push(fn)},
      api:async path=>{ requests.push(path); return {plugins:[{name:'fresh'}]} },
    })
    const first = load('modern')
    assert.equal(load('modern'), first)
    assert.equal((await first).plugins[0].name,'fresh')
    assert.deepEqual(requests,['/market?sourceId=modern'])
    assert.equal(timers.length,0)
  }
})

test('a manual artwork refresh still runs when a background refresh is already pending', async () => {
  const requests = []
  const refresh = vm.runInNewContext(client.slice(start, end) + '\nrefreshMarketSource', {
    state: { sources: [] }, activeSourceId: '', view: { type: 'browse' }, useRef: (current) => ({ current }), useCallback: (fn) => fn, useEffect() {}, setRows() {},
    api: (_path, options) => new Promise((resolve, reject) => requests.push({ options, resolve, reject })),
  })
  const background = refresh('fixture')
  const manual = refresh('fixture', true)
  assert.equal(refresh('fixture', true), manual)
  assert.equal(requests.length, 1)
  assert.equal(requests[0].options.headers['X-UPH-Refresh-Artwork'], undefined)
  requests[0].reject(new Error('Git refresh did not finish'))
  await assert.rejects(background)
  assert.equal(requests[1].options.headers['X-UPH-Refresh-Artwork'], '1')
  requests[1].resolve({ plugins: [] })
  assert.deepEqual(await manual, { plugins: [] })
})
