import test from 'node:test'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { readFileSync } from 'node:fs'
import vm from 'node:vm'
import { parse } from 'acorn'

const clientSource = readFileSync(new URL('../client/client.js', import.meta.url), 'utf8')
const clientAst = parse(clientSource, { ecmaVersion: 'latest', sourceType: 'script' })

function extractFunction(name) {
  let result = null
  function walk(node) {
    if (result || !node || typeof node !== 'object') return
    if (node.type === 'FunctionDeclaration' && node.id?.name === name) {
      result = clientSource.slice(node.start, node.end)
      return
    }
    for (const value of Object.values(node)) {
      for (const child of Array.isArray(value) ? value : [value]) walk(child)
    }
  }
  walk(clientAst)
  return result
}

function extractLabel(children) {
  for (const child of Array.isArray(children) ? children : [children]) {
    if (typeof child === 'string') return child
    if (child && typeof child === 'object' && child.props?.children) {
      const nested = extractLabel(child.props.children)
      if (nested) return nested
    }
  }
  return ''
}

function setupClientAppHarness(t, { sources, plugins = [], rowsBySource = {}, reducedMotion = false, containerWidth = 680, mcpNames = ['user-srv'] } = {}) {
  const req = createRequire(import.meta.url)
  const React = req('react')
  const TestRenderer = req('react-test-renderer')

  const savedGlobals = new Map()
  const setTempGlobal = (k, v) => {
    savedGlobals.set(k, Object.prototype.hasOwnProperty.call(globalThis, k) ? globalThis[k] : Symbol.for('__unset__'))
    globalThis[k] = v
  }
  t.after(() => {
    for (const [k, v] of savedGlobals.entries()) {
      if (v === Symbol.for('__unset__')) delete globalThis[k]
      else globalThis[k] = v
    }
  })

  const slotsByName = new Map()
  let cursor = 0
  const tabGap = 2
  const slotDefs = [
    { name: 'MCP', width: 46 },
    ...sources.map((s) => ({ name: s.name, width: s.width || 110 })),
  ]
  for (const def of slotDefs) {
    if (cursor > 0) cursor += tabGap
    slotsByName.set(def.name, { left: cursor, width: def.width })
    cursor += def.width
  }
  const totalTabWidth = cursor

  const tabListeners = new Map()
  let _tabScrollLeft = 0
  let tabScrollWriteCount = 0
  const tabBarEl = {
    clientWidth: containerWidth,
    clientHeight: 38,
    scrollWidth: totalTabWidth,
    scrollHeight: 38,
    parentElement: { tagName: 'DIV' },
    get scrollLeft() { return _tabScrollLeft },
    set scrollLeft(v) {
      const max = Math.max(0, this.scrollWidth - this.clientWidth)
      const next = Math.max(0, Math.min(max, Number(v) || 0))
      tabScrollWriteCount += 1
      if (next !== _tabScrollLeft) {
        _tabScrollLeft = next
        for (const fn of tabListeners.get('scroll') || []) fn({ target: this })
      }
    },
    addEventListener(type, fn) {
      if (!tabListeners.has(type)) tabListeners.set(type, new Set())
      tabListeners.get(type).add(fn)
    },
    removeEventListener(type, fn) {
      tabListeners.get(type)?.delete(fn)
    },
    dispatchWheel(deltaY) {
      for (const fn of tabListeners.get('wheel') || []) {
        fn({ deltaY, deltaX: 0, preventDefault() {}, stopPropagation() {} })
      }
    },
    getBoundingClientRect() {
      return { left: 40, right: 40 + this.clientWidth, top: 60, bottom: 98, width: this.clientWidth, height: 38 }
    },
  }

  const createGenericEl = () => ({
    id: '', textContent: '', style: {}, children: [],
    classList: { contains: () => false, add() {}, remove() {} },
    setAttribute() {}, getAttribute: () => null, appendChild() {}, removeChild() {}, remove() {},
    contains: () => false, closest: () => null, querySelector: () => null, querySelectorAll: () => [], focus() {},
    addEventListener() {}, removeEventListener() {},
    getBoundingClientRect: () => ({ left: 40, right: 740, top: 100, bottom: 600, width: 700, height: 500 }),
    scrollTop: 0, scrollLeft: 0, scrollWidth: 700, scrollHeight: 1200, clientWidth: 700, clientHeight: 500, parentElement: { tagName: 'DIV' },
  })

  const bodyEl = createGenericEl()
  bodyEl.contains = () => true

  let loadedModule = null
  const mockDoc = {
    getElementById: () => null,
    createElement: createGenericEl,
    head: { appendChild() {}, querySelectorAll: () => [] },
    body: bodyEl,
    documentElement: createGenericEl(),
    querySelector: () => null,
    querySelectorAll: () => [],
    addEventListener() {},
    removeEventListener() {},
    dispatchEvent() {},
  }
  const rafCalls = []
  const tabStepRafCalls = []
  const mockWin = {
    __ModuleLoader__: { load: (def) => { loadedModule = def } },
    addEventListener() {},
    removeEventListener() {},
    getComputedStyle: () => ({ backgroundColor: '', color: '' }),
    matchMedia: (q) => ({ matches: q.includes('prefers-reduced-motion') ? reducedMotion : false }),
    setTimeout,
    clearTimeout,
  }

  let currentSources = sources
  let stateFetchCount = 0
  const fetchHandler = async (url) => {
    const u = String(url)
    if (u.endsWith('/state')) {
      stateFetchCount += 1
      // Return a fresh sources array reference each time to verify refreshState never resets tab scroll.
      currentSources = currentSources.map((s) => ({ ...s }))
      return { ok: true, status: 200, json: async () => ({ sources: currentSources, plugins }) }
    }
    if (u.includes('/market?')) {
      const m = u.match(/sourceId=([^&]+)/)
      const sid = m ? decodeURIComponent(m[1]) : ''
      return { ok: true, status: 200, json: async () => ({ plugins: rowsBySource[sid] || [] }) }
    }
    if (u.endsWith('/mcps')) {
      return { ok: true, status: 200, json: async () => ({
        mcps: mcpNames.map(name => ({ name, transport: 'stdio', command: 'node', enabled: true })),
      }) }
    }
    if (u.includes('/tools')) {
      return { ok: true, status: 200, json: async () => ({ ok: true, tools: [{ name: 't1' }], disabledTools: [] }) }
    }
    if (u.endsWith('/tool-call-icons')) {
      return { ok: true, status: 200, json: async () => ({ groups: [] }) }
    }
    return { ok: true, status: 200, json: async () => ({ ok: true }) }
  }

  const storage = new Map()
  setTempGlobal('window', mockWin)
  setTempGlobal('document', mockDoc)
  setTempGlobal('localStorage', {
    getItem: (k) => (storage.has(k) ? storage.get(k) : null),
    setItem: (k, v) => { storage.set(k, String(v)) },
    removeItem: (k) => { storage.delete(k) },
  })
  const resizeCallbacks = []
  setTempGlobal('MutationObserver', class { observe() {} disconnect() {} })
  setTempGlobal('ResizeObserver', class {
    constructor(cb) { if (typeof cb === 'function') resizeCallbacks.push(cb) }
    observe() {}
    disconnect() {}
  })
  setTempGlobal('IntersectionObserver', class { observe() {} disconnect() {} })
  setTempGlobal('requestAnimationFrame', (cb) => {
    const id = setTimeout(() => cb(performance.now()), 16)
    rafCalls.push(id)
    if (cb?.name === 'step') tabStepRafCalls.push(id)
    return id
  })
  setTempGlobal('cancelAnimationFrame', (id) => clearTimeout(id))
  setTempGlobal('Event', class { constructor(type) { this.type = type } })
  setTempGlobal('Image', class { set src(_) {} })
  setTempGlobal('matchMedia', mockWin.matchMedia)
  setTempGlobal('getComputedStyle', () => ({ columnGap: String(tabGap) }))
  setTempGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  setTempGlobal('fetch', fetchHandler)

  new Function(clientSource)()
  const clientExports = loadedModule.factory((id) => (id === 'react' ? React : {}))
  let MainSection = null
  const mockCtx = {
    theme: { getTheme: () => 'dark' },
    effect: () => {},
    slots: {
      inject: (_slot, reg) => reg(),
      register: (meta, comp) => { if (meta?.name === 'main') MainSection = comp },
    },
  }
  clientExports.apply(mockCtx)

  const mcpGrids = []
  const createNodeMock = (element) => {
    const cls = String(element.props?.className || '')
    if (cls.includes('cpm-topbar-left')) return tabBarEl
    if (cls.includes('cpm-grid-container') && element.props.onWheelCapture) {
      const grid = createGenericEl()
      mcpGrids.push(grid)
      return grid
    }
    if (cls.includes('cpm-tab')) {
      const label = extractLabel(element.props?.children)
      const slot = slotsByName.get(label)
      if (slot) {
        return {
          isConnected: true,
          // Keep a mismatched offsetLeft to prove runtime reveal uses getBoundingClientRect().
          offsetLeft: 9999,
          offsetWidth: slot.width,
          parentElement: tabBarEl,
          getClientRects: () => [{}],
          getBoundingClientRect: () => ({
            left: 40 + slot.left - tabBarEl.scrollLeft,
            right: 40 + slot.left + slot.width - tabBarEl.scrollLeft,
            top: 64,
            bottom: 94,
            width: slot.width,
            height: 30,
          }),
          setPointerCapture() {},
          releasePointerCapture() {},
        }
      }
    }
    return createGenericEl()
  }

  return {
    React,
    TestRenderer,
    act: TestRenderer.act,
    MainSection,
    mockCtx,
    tabBarEl,
    mcpGrids,
    slotsByName,
    rafCalls,
    tabStepRafCalls,
    resizeCallbacks,
    triggerResize() {
      for (const cb of [...resizeCallbacks]) cb()
    },
    get stateFetchCount() { return stateFetchCount },
    get tabScrollWriteCount() { return tabScrollWriteCount },
    createNodeMock,
  }
}

test('returning to the panel restores the MCP tab, each tool list and the MCP scroll position', async (t) => {
  const h = setupClientAppHarness(t, {
    sources: [{ id: 'anthropic', name: 'Anthropic', virtual: true }],
    mcpNames: ['first-server', 'second-server'],
    reducedMotion: true,
  })
  let renderer
  const mount = () => h.act(async () => {
    renderer = h.TestRenderer.create(h.React.createElement(h.MainSection, { ctx: h.mockCtx }), {
      createNodeMock: h.createNodeMock,
    })
  })
  const unmount = () => h.act(async () => { renderer.unmount() })
  const tab = label => renderer.root.findAll(node => node.type === 'button'
    && String(node.props.className).startsWith('cpm-tab')
    && extractLabel(node.props.children) === label)[0]
  const tools = () => renderer.root.findAll(node => node.props.className === 'cpm-mcp-expand')
  const toggleTools = index => h.act(async () => { tools()[index].props.onClick({ stopPropagation() {} }) })
  const assertMcpView = (scrollTop, expanded) => {
    assert.match(tab('MCP').props.className, /\bactive\b/)
    assert.doesNotMatch(tab('Anthropic').props.className, /\bactive\b/)
    assert.deepEqual(tools().map(button => button.props['aria-expanded']), expanded)
    assert.equal(h.mcpGrids.at(-1).scrollTop, scrollTop)
  }
  await mount()
  try {
    await h.act(async () => { tab('MCP').props.onClick() })
    await toggleTools(0)
    h.mcpGrids.at(-1).scrollTop = 320
    await unmount()
    await mount()
    assertMcpView(320, [true, false])

    await h.act(async () => { tab('Anthropic').props.onClick({ detail: 0 }) })
    assert.match(tab('Anthropic').props.className, /\bactive\b/)
    assert.equal(tools().length, 0)
    await h.act(async () => { tab('MCP').props.onClick() })
    assertMcpView(320, [true, false])

    await toggleTools(0)
    await toggleTools(1)
    h.mcpGrids.at(-1).scrollTop = 180
    await unmount()
    await mount()
    assertMcpView(180, [false, true])
  } finally {
    await unmount()
  }
})

test('computeTabRevealScrollLeft accurately reveals clipped tabs regardless of offsetParent and handles edge caps', () => {
  const fnSource = extractFunction('computeTabRevealScrollLeft')
  assert.ok(fnSource, 'computeTabRevealScrollLeft must exist')
  const compute = vm.runInNewContext(`${fnSource}\ncomputeTabRevealScrollLeft`, {})

  const tabs = [
    { id: 'mcp', left: 0, width: 46 },
    { id: 'anthropic', left: 48, width: 84 },
    { id: 'ocr', left: 134, width: 136 },
    { id: 'kw', left: 272, width: 124 },
    { id: 'skills', left: 398, width: 54 },
    { id: 'mwg', left: 454, width: 154 },
    { id: 'local', left: 610, width: 102 },
    { id: 'ponytail', left: 714, width: 72 },
    { id: 'ppt', left: 788, width: 90 },
  ]
  const scrollWidth = 878
  const clientWidth = 680
  const maxScroll = scrollWidth - clientWidth // 198
  let currentScroll = 0

  const container = {
    clientWidth,
    scrollWidth,
    get scrollLeft() { return currentScroll },
    getBoundingClientRect: () => ({ left: 40, width: clientWidth }),
  }
  const elFor = (t) => ({
    offsetLeft: 9999,
    offsetWidth: t.width,
    getBoundingClientRect: () => ({ left: 40 + t.left - currentScroll, width: t.width }),
  })

  // 1. Clicking partially clipped right-side tab ("ponytail": 714..786) clears 24px fade with 32px clearance, exposing "ppt" peek.
  const ponytailTarget = compute(container, elFor(tabs[7]), currentScroll)
  assert.equal(ponytailTarget, 786 - clientWidth + 32) // 138
  currentScroll = ponytailTarget
  // Re-clicking is idempotent (no jitter / backwards scroll).
  assert.equal(compute(container, elFor(tabs[7]), currentScroll), 138)

  // 2. Clicking last tab ("ppt": 788..878) snaps cleanly to maxScroll (198).
  const pptTarget = compute(container, elFor(tabs[8]), currentScroll)
  assert.equal(pptTarget, maxScroll)
  currentScroll = pptTarget
  assert.equal(compute(container, elFor(tabs[8]), currentScroll), maxScroll)

  // 3. Clicking an interior tab partially behind left fade ("ocr": 134..270 at scrollLeft=198) clears 20px left fade with 28px clearance.
  const ocrTarget = compute(container, elFor(tabs[2]), currentScroll)
  assert.equal(ocrTarget, 134 - 28) // 106
  currentScroll = ocrTarget
  assert.equal(compute(container, elFor(tabs[2]), currentScroll), 106)

  // 4. Clicking first tab ("mcp": 0..46) snaps cleanly to 0.
  assert.equal(compute(container, elFor(tabs[0]), currentScroll), 0)

  // 5. Wide tab in narrow viewport aligns cleanly to start edge without oscillation.
  currentScroll = 0
  const narrow = {
    clientWidth: 200,
    scrollWidth: 600,
    get scrollLeft() { return currentScroll },
    getBoundingClientRect: () => ({ left: 0, width: 200 }),
  }
  const wideTab = {
    getBoundingClientRect: () => ({ left: 120 - currentScroll, width: 180 }),
  }
  const wideTarget = compute(narrow, wideTab, 0)
  assert.equal(wideTarget, 120 - 28)
  currentScroll = wideTarget
  assert.equal(compute(narrow, wideTab, currentScroll), 92)
})

test('a same-slot drop returns to the exact origin and waits for both position and surface', async (t) => {
  const sources = [{ id: 'anthropic', name: 'Anthropic', builtin: true }, { id: 'ocr', name: 'Open Code Review' }]
  const h = setupClientAppHarness(t, { sources })
  const position = Promise.withResolvers()
  const surface = Promise.withResolvers()
  const overlay = {
    style: {},
    getAnimations: ({ subtree }) => {
      assert.equal(subtree, true)
      return [{ finished: position.promise }, { finished: surface.promise }]
    },
  }
  const isOverlay = node => node.props.className?.includes('cpm-tab-drag-overlay')
  const createNodeMock = node => isOverlay(node) ? overlay : h.createNodeMock(node)
  let renderer
  await h.act(async () => {
    renderer = h.TestRenderer.create(h.React.createElement(h.MainSection, { ctx: h.mockCtx }), { createNodeMock })
  })
  try {
    const tab = renderer.root.find(n => n.type === 'button' && n.props.onPointerMove && extractLabel(n.props.children) === 'Open Code Review')
    const target = h.createNodeMock(tab)
    const { left, top } = target.getBoundingClientRect()
    const e = { currentTarget: target, pointerId: 7, pointerType: 'mouse', clientX: left + 30, clientY: top + 15, button: 0, preventDefault() {} }
    await h.act(async () => {
      tab.props.onPointerDown(e)
      await new Promise(resolve => setTimeout(resolve, 220))
    })
    const overlays = () => renderer.root.findAll(isOverlay)
    assert.match(overlays()[0].props.className, /\bis-hovered\b/)
    assert.equal(overlays()[0].props['aria-hidden'], true)
    const moved = { ...e, clientX: e.clientX + 10 }
    await h.act(async () => tab.props.onPointerMove(moved))
    assert.equal(overlay.style.transform, `translate3d(${left + 10}px, ${top}px, 0)`)
    await h.act(async () => tab.props.onPointerUp(moved))
    assert.equal(overlay.style.transform, `translate3d(${left}px, ${top}px, 0)`)
    await h.act(async () => position.resolve())
    assert.match(overlays()[0].props.className, /\bis-snapping\b/)
    await h.act(async () => surface.resolve())
    assert.equal(overlays().length, 0)
    assert.doesNotMatch(tab.props.className, /is-placeholder|\bactive\b/)
  } finally {
    await h.act(async () => renderer.unmount())
  }
})

test('entering ManagePage and refreshing state keeps the scrolled tab position, and clicking clipped tabs or MCP reveals them fully', { timeout: 15000 }, async (t) => {
  const sources = [
    { id: 'anthropic', name: 'Anthropic', builtin: true, width: 84 },
    { id: 'ocr', name: 'Open Code Review', width: 136 },
    { id: 'kw', name: 'Knowledge Work', width: 124 },
    { id: 'skills-local', name: 'Skills', virtual: true, width: 54 },
    { id: 'mwg', name: 'Modern Web Guidance', width: 154 },
    { id: 'local', name: 'Local Plugins', pluginCount: 1, width: 102 },
    { id: 'ponytail', name: 'Ponytail', width: 72 },
    { id: 'ppt-master', name: 'PPT Master', width: 90 },
  ]
  const plugins = [
    { name: 'ppt-master-plugin', displayName: 'Ppt master', sourceId: 'ppt-master', version: '6.10.0', enabled: true, skills: ['ppt-master'], connectors: [] },
  ]
  const rowsBySource = {
    anthropic: [{ id: 'a1', name: 'a-plugin', sourceId: 'anthropic', description: 'A' }],
    ponytail: [{ id: 'p1', name: 'pony-plugin', sourceId: 'ponytail', description: 'P' }],
    'ppt-master': [{ id: 'ppt1', name: 'ppt-master-plugin', displayName: 'Ppt master', sourceId: 'ppt-master', description: 'Generate PPTX' }],
  }

  const h = setupClientAppHarness(t, { sources, plugins, rowsBySource })
  const maxScroll = h.tabBarEl.scrollWidth - h.tabBarEl.clientWidth

  let renderer
  await h.act(async () => {
    renderer = h.TestRenderer.create(h.React.createElement(h.MainSection, { ctx: h.mockCtx }), { createNodeMock: h.createNodeMock })
    await new Promise((r) => setTimeout(r, 80))
  })

  const findTab = (label) => renderer.root.findAll((n) => n.type === 'button' && String(n.props.className || '').includes('cpm-tab') && extractLabel(n.props.children) === label)[0]

  try {
    // A middle release can land on a source after capture was cancelled.
    await h.act(async () => {
      findTab('PPT Master').props.onPointerUp({ button: 1, pointerId: 1 })
    })
    assert.doesNotMatch(findTab('PPT Master').props.className, /\bactive\b/)

    // 1. Rapid wheel events accumulate cleanly all the way to the end instead of dropping intermediate deltas.
    await h.act(async () => {
      h.tabBarEl.dispatchWheel(110)
      h.tabBarEl.dispatchWheel(110)
      h.tabBarEl.dispatchWheel(110)
      await new Promise((r) => setTimeout(r, 260))
    })
    assert.equal(h.tabBarEl.scrollLeft, maxScroll, 'rapid wheel events must reach maxScroll at the end of the tab strip')

    // 2. Activate the last tab ("PPT Master"), then open its ManagePage (triggering refreshState with new state.sources).
    const pptTab = findTab('PPT Master')
    assert.ok(pptTab)
    await h.act(async () => {
      pptTab.props.onPointerDown({ button: 0, isPrimary: true, pointerId: 1, clientX: 600, clientY: 79, currentTarget: {}, target: { closest: () => null } })
      pptTab.props.onPointerUp({ button: 0, pointerId: 1, clientX: 600, clientY: 79 })
      pptTab.props.onClick({ detail: 1 })
      await new Promise((r) => setTimeout(r, 100))
    })
    assert.equal(h.tabBarEl.scrollLeft, maxScroll)

    const manageBtn = renderer.root.findAll((n) => n.type === 'button' && extractLabel(n.props.children) === '管理')[0]
    assert.ok(manageBtn, 'Manage button should be rendered on installed PPT Master card')
    const stateFetchesBeforeManage = h.stateFetchCount
    await h.act(async () => {
      manageBtn.props.onClick({ stopPropagation() {} })
      await new Promise((r) => setTimeout(r, 100))
    })
    assert.ok(h.stateFetchCount > stateFetchesBeforeManage, 'ManagePage must trigger refreshState()')
    assert.equal(h.tabBarEl.scrollLeft, maxScroll, 'entering ManagePage + state refresh must NOT reset tab scroll back to 0')

    // Click < Back to return to BrowseView; tab scroll stays preserved at maxScroll.
    const backBtn = renderer.root.findAll((n) => n.type === 'button' && String(n.props.className || '').includes('cpm-back'))[0]
    assert.ok(backBtn)
    await h.act(async () => {
      backBtn.props.onClick()
      await new Promise((r) => setTimeout(r, 80))
    })
    assert.equal(h.tabBarEl.scrollLeft, maxScroll, 'returning from ManagePage must preserve end tab scroll position')

    // 3. Click the pinned "MCP" tab while scrolled to the end -> auto-scrolls smoothly back to 0 so MCP is visible.
    const mcpTab = findTab('MCP')
    assert.ok(mcpTab)
    await h.act(async () => {
      mcpTab.props.onClick()
    })
    await h.act(async () => {
      await new Promise((r) => setTimeout(r, 340))
    })
    assert.equal(h.tabBarEl.scrollLeft, 0, 'switching to pinned MCP tab must auto-scroll left to reveal MCP')

    // 4. While on MCP (with activeSourceId STILL "ppt-master"), click "PPT Master" again -> closes MCP AND auto-scrolls to maxScroll.
    const pptFromMcp = findTab('PPT Master')
    await h.act(async () => {
      pptFromMcp.props.onPointerDown({ button: 0, isPrimary: true, pointerId: 2, clientX: 600, clientY: 79, currentTarget: {}, target: { closest: () => null } })
      pptFromMcp.props.onPointerUp({ button: 0, pointerId: 2, clientX: 600, clientY: 79 })
      pptFromMcp.props.onClick({ detail: 1 })
    })
    await h.act(async () => {
      await new Promise((r) => setTimeout(r, 340))
    })
    assert.equal(h.tabBarEl.scrollLeft, maxScroll, 'clicking PPT Master from MCP (same activeSourceId) must reveal PPT Master at end')

    // 5. Switch to "Anthropic" (reveals at 0), then click clipped "Ponytail" -> Ponytail clears the right fade.
    const anthropicTab = findTab('Anthropic')
    await h.act(async () => {
      anthropicTab.props.onPointerDown({ button: 0, isPrimary: true, pointerId: 3, clientX: 120, clientY: 79, currentTarget: {}, target: { closest: () => null } })
      anthropicTab.props.onPointerUp({ button: 0, pointerId: 3, clientX: 120, clientY: 79 })
      anthropicTab.props.onClick({ detail: 1 })
    })
    await h.act(async () => {
      await new Promise((r) => setTimeout(r, 340))
    })
    const anthropicSlot = h.slotsByName.get('Anthropic')
    assert.equal(h.tabBarEl.scrollLeft, anthropicSlot.left - 28, 'clicking Anthropic clears the left fade while keeping preceding MCP edge visible')

    const ponytailTab = findTab('Ponytail')
    await h.act(async () => {
      ponytailTab.props.onPointerDown({ button: 0, isPrimary: true, pointerId: 4, clientX: 650, clientY: 79, currentTarget: {}, target: { closest: () => null } })
      ponytailTab.props.onPointerUp({ button: 0, pointerId: 4, clientX: 650, clientY: 79 })
      ponytailTab.props.onClick({ detail: 1 })
    })
    await h.act(async () => {
      await new Promise((r) => setTimeout(r, 340))
    })
    const ponytailSlot = h.slotsByName.get('Ponytail')
    const expectedPonytailScroll = (ponytailSlot.left + ponytailSlot.width) - h.tabBarEl.clientWidth + 32
    assert.equal(h.tabBarEl.scrollLeft, expectedPonytailScroll, 'clicking partially clipped Ponytail must clear the right fade and keep PPT Master peeking')

    // 6. Wheel away to 0 without changing activeSourceId, close & reopen the panel -> fresh session clears SESSION_STORE.tabsScrollLeft and auto-reveals Ponytail.
    await h.act(async () => {
      h.tabBarEl.dispatchWheel(-300)
      await new Promise((r) => setTimeout(r, 240))
    })
    assert.equal(h.tabBarEl.scrollLeft, 0)
    await h.act(async () => { renderer.unmount() })
    await h.act(async () => {
      renderer = h.TestRenderer.create(h.React.createElement(h.MainSection, { ctx: h.mockCtx }), { createNodeMock: h.createNodeMock })
      await new Promise((r) => setTimeout(r, 80))
    })
    assert.equal(h.tabBarEl.scrollLeft, expectedPonytailScroll, 'reopening panel must clear stale SESSION_STORE.tabsScrollLeft and reveal active tab')
  } finally {
    await h.act(async () => { renderer?.unmount() })
  }
})

test('prefers-reduced-motion switches tab scroll immediately without animation frames and .cpm-topbar-left configures relative + scroll-padding-inline', async (t) => {
  const topbarCss = clientSource.match(/\.cpm-topbar-left\s*\{([^}]+)\}/)?.[1]
  assert.ok(topbarCss, '.cpm-topbar-left CSS block must exist')
  assert.match(topbarCss, /position:\s*relative;/)
  assert.match(topbarCss, /scroll-padding-inline:\s*28px;/)

  const sources = [
    { id: 'anthropic', name: 'Anthropic', builtin: true, width: 120 },
    { id: 'ocr', name: 'Open Code Review', width: 220 },
    { id: 'kw', name: 'Knowledge Work', width: 220 },
    { id: 'ppt-master', name: 'PPT Master', width: 200 },
  ]
  const h = setupClientAppHarness(t, { sources, reducedMotion: true, containerWidth: 500 })
  const maxScroll = h.tabBarEl.scrollWidth - h.tabBarEl.clientWidth
  let renderer
  await h.act(async () => {
    renderer = h.TestRenderer.create(h.React.createElement(h.MainSection, { ctx: h.mockCtx }), { createNodeMock: h.createNodeMock })
    await new Promise((r) => setTimeout(r, 50))
  })
  try {
    const pptTab = renderer.root.findAll((n) => n.type === 'button' && String(n.props.className || '').includes('cpm-tab') && extractLabel(n.props.children) === 'PPT Master')[0]
    assert.ok(pptTab)
    const tabRafsBefore = h.tabStepRafCalls.length
    await h.act(async () => {
      pptTab.props.onPointerDown({ button: 0, isPrimary: true, pointerId: 1, clientX: 400, clientY: 79, currentTarget: {}, target: { closest: () => null } })
      pptTab.props.onPointerUp({ button: 0, pointerId: 1, clientX: 400, clientY: 79 })
      pptTab.props.onClick({ detail: 1 })
    })
    assert.equal(h.tabBarEl.scrollLeft, maxScroll)
    assert.equal(h.tabStepRafCalls.length, tabRafsBefore, 'reduced motion must reveal the tab synchronously without rAF tweening')
  } finally {
    await h.act(async () => { renderer?.unmount() })
  }
})

test('mounting with clientWidth=0 defers initial active-tab reveal until ResizeObserver reports non-zero width', { timeout: 15000 }, async (t) => {
  const sources = [
    { id: 'anthropic', name: 'Anthropic', width: 84 },
    { id: 'ocr', name: 'Open Code Review', width: 136 },
    { id: 'kw', name: 'Knowledge Work', width: 124 },
    { id: 'mwg', name: 'Modern Web Guidance', width: 154 },
    { id: 'ponytail', name: 'Ponytail', width: 72 },
    { id: 'ppt-master', name: 'PPT Master', width: 190 },
  ]
  const plugins = [
    { name: 'ppt-master-plugin', displayName: 'Ppt master', sourceId: 'ppt-master', version: '6.10.0', enabled: true, skills: ['ppt-master'], connectors: [] },
  ]
  const rowsBySource = {
    'ppt-master': [{ id: 'ppt1', name: 'ppt-master-plugin', displayName: 'Ppt master', sourceId: 'ppt-master', description: 'Generate PPTX' }],
  }
  const h = setupClientAppHarness(t, { sources, plugins, rowsBySource, containerWidth: 460 })
  const maxScroll = h.tabBarEl.scrollWidth - 460

  let renderer
  await h.act(async () => {
    renderer = h.TestRenderer.create(h.React.createElement(h.MainSection, { ctx: h.mockCtx }), { createNodeMock: h.createNodeMock })
    await new Promise((r) => setTimeout(r, 60))
  })
  const findTab = (label) => renderer.root.findAll((n) => n.type === 'button' && String(n.props.className || '').includes('cpm-tab') && extractLabel(n.props.children) === label)[0]
  try {
    const pptTab = findTab('PPT Master')
    assert.ok(pptTab)
    await h.act(async () => {
      pptTab.props.onPointerDown({ button: 0, isPrimary: true, pointerId: 1, clientX: 400, clientY: 79, currentTarget: {}, target: { closest: () => null } })
      pptTab.props.onPointerUp({ button: 0, pointerId: 1, clientX: 400, clientY: 79 })
      pptTab.props.onClick({ detail: 1 })
    })
    await h.act(async () => { await new Promise((r) => setTimeout(r, 340)) })
    assert.equal(h.tabBarEl.scrollLeft, maxScroll)

    // Unmount (panel close resets tabsScrollLeft=null while preserving activeSourceId='ppt-master')
    await h.act(async () => { renderer.unmount() })

    // Simulate reopening when the container initially measures clientWidth === 0 before layout finishes
    h.tabBarEl.clientWidth = 0
    h.tabBarEl.scrollLeft = 0
    await h.act(async () => {
      renderer = h.TestRenderer.create(h.React.createElement(h.MainSection, { ctx: h.mockCtx }), { createNodeMock: h.createNodeMock })
      await new Promise((r) => setTimeout(r, 60))
    })
    assert.equal(h.tabBarEl.scrollLeft, 0)

    // Once real layout width lands and ResizeObserver notifies, active tab PPT Master must be revealed
    h.tabBarEl.clientWidth = 460
    await h.act(async () => {
      h.triggerResize()
      await new Promise((r) => setTimeout(r, 40))
    })
    assert.equal(h.tabBarEl.scrollLeft, maxScroll, 'deferred ResizeObserver reveal must scroll to maxScroll instead of latching at 0')
  } finally {
    await h.act(async () => { renderer?.unmount() })
  }
})
