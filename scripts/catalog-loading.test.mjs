import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import vm from 'node:vm'

const client = readFileSync(new URL('../client/client.js', import.meta.url), 'utf8')
const start = client.indexOf('const marketRefreshesRef = useRef')
const end = client.indexOf('const onInstalled = useCallback', start)

test('fresh cached catalogs load before a slow Git update finishes', async () => {
  let effect, effectKey
  let rows = { modern: [{ name: 'old', icons: {} }] }
  const requests = []
  const state = { sources: [{ id: 'slow-git' }, { id: 'modern' }, { id: 'local' }, { id: 'just-added' }] }
  const context = {
    state,
    SESSION_STORE: { get rows() { return rows } },
    useRef: (initial) => ({ current: typeof initial.get === 'function' ? initial : new Set(['just-added']) }),
    useCallback: (fn) => fn,
    useEffect(callback, deps) { effect = callback; effectKey = deps[0] },
    setRows(update) { rows = update(rows) },
    api: async (path, options) => {
      requests.push({ path, method: options?.method || 'GET' })
      if (options?.method === 'POST') return new Promise(() => {})
      return { plugins: [{ name: path.includes('modern') ? 'modern' : 'cached', icons: { light: ['fresh-icon'] } }] }
    },
  }
  const refreshMarket = vm.runInNewContext(client.slice(start, end) + '\nrefreshMarketSource', context)
  const cleanup = effect()
  await new Promise(setImmediate)
  assert.equal(rows.modern[0].icons.light[0], 'fresh-icon')
  assert.equal(requests.filter((r) => r.method === 'GET').length, 3)
  void refreshMarket('slow-git')
  assert.equal(requests.filter((r) => r.method === 'POST').length, 1)
  assert.equal(effectKey, 'local,modern,slow-git')
  cleanup()
})

test('catalog effects ignore responses arriving after the view is disposed', async () => {
  let effect
  let resolveRequest
  let writes = 0
  vm.runInNewContext(client.slice(start, end), {
    state: { sources: [{ id: 'local' }] },
    SESSION_STORE: { rows: {} },
    useRef: (current) => ({ current }),
    useCallback: (fn) => fn,
    useEffect(callback) { effect = callback },
    setRows() { writes++ },
    api: () => new Promise((resolve) => { resolveRequest = resolve }),
  })
  const cleanup = effect()
  cleanup()
  resolveRequest({ plugins: [{ name: 'late' }] })
  await new Promise(setImmediate)
  assert.equal(writes, 0)
})

test('a manual artwork refresh still runs when a background refresh is already pending', async () => {
  const requests = []
  const refresh = vm.runInNewContext(client.slice(start, end) + '\nrefreshMarketSource', {
    state: { sources: [] }, useRef: (current) => ({ current }), useCallback: (fn) => fn, useEffect() {},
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
