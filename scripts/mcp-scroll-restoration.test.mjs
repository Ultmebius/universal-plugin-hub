import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import vm from 'node:vm'
import { parse } from 'acorn'

const source = readFileSync(new URL('../client/client.js', import.meta.url), 'utf8')
const ast = parse(source, { ecmaVersion: 'latest' })
let mcpClick
function walk(node) {
  if (!node || typeof node !== 'object') return
  if (node.type === 'ObjectExpression' && node.properties.some(p => p.key?.name === 'key' && p.value?.value === '__mcps')) {
    mcpClick = node.properties.find(p => p.key?.name === 'onClick').value
  }
  for (const value of Object.values(node)) for (const child of Array.isArray(value) ? value : [value]) walk(child)
}
walk(ast)

test('MCP preserves plugin and Skill detail views when returning to the same or another source', () => {
  const start = source.indexOf('const setView = useCallback(')
  const end = source.indexOf('const setQuery = useCallback(', start)
  for (const type of ['detail', 'skill-detail']) {
    const saved = { type, sourceId: 'a', plugin: { name: 'example' }, skill: { id: 'skill' } }
    const store = { activeSourceId: 'a', view: saved, sourceViews: { a: saved }, mcpView: { type: 'mcp' } }
    const context = { SESSION_STORE: store, activeSourceId: 'a', isSourceBrowse: false,
      gridRef: { current: null }, isMcpTab: false, stopScrollTopAnim() {}, refreshMcps() {},
      useCallback: callback => callback, setActiveSourceIdRaw() {}, setViewRaw() {},
    }
    vm.runInNewContext(source.slice(start, end), context)
    vm.runInNewContext('(' + source.slice(mcpClick.start, mcpClick.end) + ')()', context)
    assert.equal(store.view, store.mcpView)
    assert.equal(store.sourceViews.a, saved)
    vm.runInNewContext('setActiveSourceId("b"); setActiveSourceId("a");', context)
    assert.equal(store.view, saved, 'switching via another source must preserve the original detail page')
  }
})

test('MCP displays its own list while the saved plugin detail remains hidden', () => {
  const start = source.indexOf('const isBrowse = ')
  const end = source.indexOf(';', start)
  const expression = source.slice(start + 'const isBrowse = '.length, end)
  const pluginGate = source.split('\n').find(line => line.includes('&& h(DetailView, {')).split('&& h(DetailView, {')[0].trim()
  const skillGate = source.split('\n').find(line => line.includes('view.type === "skill-detail" && (() => {')).split('&& (() => {')[0].trim()
  for (const type of ['detail', 'skill-detail']) {
    for (const mcpsOpen of [true, false]) {
      const context = { mcpsOpen, view: { type }, currentDetailPlugin: {}, manageRecord: null }
      assert.equal(vm.runInNewContext(expression, context), mcpsOpen)
      assert.equal(!!vm.runInNewContext(pluginGate, context), !mcpsOpen && type === 'detail')
      assert.equal(!!vm.runInNewContext(skillGate, context), !mcpsOpen && type === 'skill-detail')
    }
  }
})

test('opening MCP saves the source position before replacing its scroll container', () => {
  const store = { mcpView: { type: 'mcp' } }, gridRef = { current: { scrollTop: 560 } }
  let opened = false, stopped = false
  const context = { SESSION_STORE: store, gridRef, activeSourceId: 'a', isSourceBrowse: true, isMcpTab: false,
    stopScrollTopAnim() { stopped = true }, refreshMcps() {}, setView(value) { opened = value === store.mcpView } }
  vm.runInNewContext('(' + source.slice(mcpClick.start, mcpClick.end) + ')()', context)
  assert.equal(store.scrollTops.a, 560)
  assert.equal(opened && stopped, true)
  context.isSourceBrowse = false
  gridRef.current.scrollTop = 30
  vm.runInNewContext('(' + source.slice(mcpClick.start, mcpClick.end) + ')()', context)
  assert.equal(store.scrollTops.a, 560, 're-clicking MCP must not save its position as the source position')
})

function clickSource(isMcpTab, target) {
  const start = source.indexOf('const selectSourceTab = useCallback(')
  const end = source.indexOf('const handleTabPointerUp', start)
  assert.ok(start > 0 && end > start)
  const store = { scrollTops: { a: 560, b: 920 } }
  let reset = false, selected
  vm.runInNewContext(source.slice(start, end) + '\nselectSourceTab(target);', {
    isMcpTab, target, activeSourceId: 'a', view: { type: isMcpTab ? 'mcp' : 'browse' },
    useCallback: callback => callback, SESSION_STORE: store,
    tabSelection: { current: null }, showingUpdates: false, installedFilterSources: new Set(),
    loadMarketSource() {}, setRows() {}, prepareMarketTab() {}, showToast() {},
    gridRef: { current: { scrollTop: 30 } }, setActiveSourceId(id) { selected = id },
    scrollActiveTabIntoView() {}, scrollContentToTop() { reset = true },
  })
  return { store, reset, selected }
}

test('returning from MCP to the same source preserves its position; clicking the active source still returns to top', () => {
  const returned = clickSource(true, 'a')
  assert.equal(returned.reset, false)
  assert.equal(returned.selected, 'a')
  assert.equal(returned.store.scrollTops.a, 560)
  const repeated = clickSource(false, 'a')
  assert.equal(repeated.reset, true)
  assert.equal(repeated.store.scrollTops.a, 0)
})

test('switching from MCP to another source cannot overwrite the previous source with MCP scrollTop', () => {
  const returned = clickSource(true, 'b')
  assert.equal(returned.selected, 'b')
  assert.equal(returned.store.scrollTops.a, 560)
  assert.equal(returned.store.scrollTops.b, 920)
  assert.equal(clickSource(false, 'b').store.scrollTops.a, 30, 'ordinary source switching still saves the outgoing position')
})

test('the current tab stays selected until the requested screen is ready and the latest click wins', async () => {
  const start = source.indexOf('const selectSourceTab = useCallback(')
  const end = source.indexOf('const handleTabPointerUp', start)
  const pending = new Map()
  const selected = []
  const view = { type: 'browse', sourceId: 'a' }
  const store = { view, rows: { b: [], c: [], slow: [] }, scrollTops: {}, state: { sources: ['b', 'c', 'slow'].map(id => ({ id })) } }
  const select = vm.runInNewContext(source.slice(start, end) + '\nselectSourceTab', {
    AbortController, Image: class {},
    isMcpTab: false, activeSourceId: 'a', view, showingUpdates: false, installedFilterSources: new Set(),
    useCallback: callback => callback, SESSION_STORE: store, tabSelection: { current: null }, detailEpochRef: { current: {} },
    gridRef: { current: { scrollTop: 150 } }, setActiveSourceId: id => selected.push(id),
    scrollActiveTabIntoView() {}, scrollContentToTop() {}, loadMarketSource() {}, setRows() {}, showToast() {},
    withCatalogPreparation: (task, controller) => {
      const result = task(controller.signal)
      pending.get('slow')?.signal === controller.signal && controller.abort(new DOMException('Deadline', 'TimeoutError'))
      return result
    },
    prepareMarketTab: (id, _rows, signal) => new Promise(resolve => pending.set(id, { resolve, signal })),
  })
  const first = select('b')
  assert.deepEqual(selected, [])
  const second = select('c')
  assert.equal(pending.get('b').signal.aborted, true)
  pending.get('b').resolve()
  await first
  assert.deepEqual(selected, [])
  pending.get('c').resolve()
  await second
  assert.deepEqual(selected, ['c'])
  assert.equal(store.scrollTops.a, 150)
  const timed = select('slow')
  assert.equal(pending.get('slow').signal.reason.name, 'TimeoutError')
  pending.get('slow').resolve()
  await timed
  assert.deepEqual(selected, ['c', 'slow'], 'a prepared fallback screen still opens when the artwork timer expires')
})

test('source scroll restoration runs on leaving MCP and never writes into the MCP container', () => {
  const start = source.indexOf('const pendingScrollTopRef = useRef(null);')
  const end = source.indexOf('useEffect(() => {\n\t\t\tconst onDocClick', start)
  assert.ok(start > 0 && end > start)
  const refs = [], hooks = [], frames = new Map()
  const store = { scrollTops: { a: 560, b: 920 } }
  const rows = { a: [] }
  const gridRef = { current: { scrollTop: 0 } }
  let cursor = 0, frameId = 0, work
  const effect = (callback, deps) => {
    const index = cursor++, previous = hooks[index]
    if (!previous || deps.some((dep, i) => !Object.is(dep, previous.deps[i]))) {
      work.push(() => { previous?.cleanup?.(); hooks[index] = { deps, cleanup: callback() } })
    }
  }
  const render = (activeSourceId, isSourceBrowse) => {
    cursor = 0; work = []
    vm.runInNewContext(source.slice(start, end), {
      activeSourceId, isSourceBrowse, filter: 'all', query: '', sortBy: 'default', SESSION_STORE: store, gridRef, rows,
      useRef(initial) { const i = cursor++; return refs[i] ||= { current: initial } },
      useSafeLayoutEffect: effect, useEffect: effect,
      stopScrollTopAnim() {}, updateGridMask,
      requestAnimationFrame(callback) { const id = ++frameId; frames.set(id, callback); return id },
      cancelAnimationFrame(id) { frames.delete(id) },
    })
    work.forEach(callback => callback())
  }
  function updateGridMask() {}
  render('a', true)
  assert.equal(gridRef.current.scrollTop, 560)
  gridRef.current = { scrollTop: 30 }
  render('a', false)
  assert.equal(frames.size, 0, 'entering MCP cancels the pending source restore frame')
  assert.equal(gridRef.current.scrollTop, 30)
  gridRef.current = { scrollTop: 0 }
  render('a', true)
  assert.equal(gridRef.current.scrollTop, 560, 'returning to the same source restores before paint')
  render('a', false)
  gridRef.current = { scrollTop: 50 }
  render('b', false)
  assert.equal(gridRef.current.scrollTop, 50)
  gridRef.current = { scrollTop: 0 }
  render('b', true)
  assert.equal(gridRef.current.scrollTop, 0, 'wait for a source with saved scroll and a cold catalog')
  rows.b = []
  render('b', true)
  assert.equal(gridRef.current.scrollTop, 920, 'returning to a different source uses its own position')
})
