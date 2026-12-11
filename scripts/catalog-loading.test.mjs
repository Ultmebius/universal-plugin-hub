import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import vm from 'node:vm'

const client = readFileSync(new URL('../client/client.js', import.meta.url), 'utf8')
const start = client.indexOf('const marketRefreshesRef = useRef')
const end = client.indexOf('const onInstalled = useCallback', start)
const read = client.slice(client.indexOf('function readCompactCatalog('), client.indexOf('async function prepareInitialMarket('))

test('the selected catalog returns before Git refreshes run, and unrelated sources stay cold', async () => {
  let effect, tick
  let rows = { modern: [{ name: 'old' }] }
  const requests = []
  const state = { sources: [{ id: 'slow-git' }, { id: 'modern' }, { id: 'unrelated' }, { id: 'local' }, { id: 'just-added' }],
    plugins: [{ sourceId: 'slow-git' }, { sourceId: 'just-added' }] }
  const context = {
    state, activeSourceId: 'modern', view: { type: 'browse' }, document: {},
    SESSION_STORE: { get rows() { return rows } },
    useRef: (initial) => ({ current: typeof initial.get === 'function' ? initial : new Set(['just-added']) }),
    useCallback: (fn) => fn,
    useEffect(callback) { effect = callback },
    setTimeout(callback, delay) { assert.ok(delay >= 1000); tick = callback },
    clearTimeout() {},
    setRows(update) { rows = update(rows) },
    api: async (path, options) => {
      requests.push(options?.body ? JSON.parse(options.body).sourceId : path)
      return { plugins: [{ name: 'fresh' }] }
    },
  }
  const loadMarket = vm.runInNewContext(read + client.slice(start, end) + '\nloadMarketSource', context)
  const cleanup = effect()
  const first = loadMarket('modern')
  assert.equal(loadMarket('modern'), first)
  assert.equal((await first).plugins[0].name, 'fresh')
  assert.deepEqual(requests, ['/market?sourceId=modern'])
  await tick()
  assert.deepEqual(requests, ['/market?sourceId=modern', 'modern', 'slow-git'])
  assert.equal(rows.modern[0].name, 'fresh')
  await tick()
  assert.equal(requests.length, 3, 'reopening within the cooldown does not pull Git again')
  cleanup()
})

test('catalog effects ignore responses arriving after the view is disposed', async () => {
  let effect
  let tick
  let resolveRequest
  let writes = 0
  vm.runInNewContext(client.slice(start, end), {
    state: { sources: [{ id: 'fixture' }], plugins: [] }, activeSourceId: 'fixture', view: { type: 'browse' }, document: {},
    SESSION_STORE: { rows: {} },
    useRef: (current) => ({ current }),
    useCallback: (fn) => fn,
    useEffect(callback) { effect = callback },
    setTimeout(callback) { tick = callback },
    clearTimeout() {},
    setRows() { writes++ },
    api: () => new Promise((resolve) => { resolveRequest = resolve }),
  })
  const cleanup = effect()
  const working = tick()
  cleanup()
  resolveRequest({ plugins: [{ name: 'late' }] })
  await working
  assert.equal(writes, 0)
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
