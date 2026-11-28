import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import vm from 'node:vm'
import React from 'react'
import { create, act } from 'react-test-renderer'

const clientSource = readFileSync(new URL('../client/client.js', import.meta.url), 'utf8')
globalThis.IS_REACT_ACT_ENVIRONMENT = true

/** Extract concatenated visible text from a react-test-renderer node subtree. */
function textOf(node) {
  if (node === null || node === undefined || typeof node === 'boolean') return ''
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(textOf).join('')
  if (Array.isArray(node.children)) return node.children.map(textOf).join('')
  return ''
}

function makeMockNode() {
  return {
    scrollTop: 0,
    scrollLeft: 0,
    scrollHeight: 600,
    clientHeight: 400,
    scrollWidth: 600,
    clientWidth: 400,
    offsetLeft: 0,
    offsetWidth: 80,
    children: [],
    parentElement: null,
    addEventListener() {},
    removeEventListener() {},
    getBoundingClientRect: () => ({ top: 100, bottom: 160, left: 0, right: 240, width: 240, height: 60 }),
  }
}

/** Execute client.js in a minimal React harness and return its registered Main component and document event dispatcher. */
function loadMainHarness({ sources, plugins, rows }) {
  const storage = new Map()
  const localStorage = {
    getItem: (k) => (storage.has(k) ? storage.get(k) : null),
    setItem: (k, v) => storage.set(k, String(v)),
    removeItem: (k) => storage.delete(k),
  }
  const docListeners = new Map()

  const fakeFetch = async (url, options = {}) => {
    const method = (options.method || 'GET').toUpperCase()
    const cleanUrl = String(url).replace(/^\/universal-plugin-hub\/api/, '')
    if (method === 'GET' && cleanUrl === '/state') {
      return { ok: true, status: 200, json: async () => structuredClone({ sources, plugins }) }
    }
    if (method === 'GET' && cleanUrl === '/mcps') {
      return { ok: true, status: 200, json: async () => ({ mcps: [] }) }
    }
    if (method === 'GET' && cleanUrl === '/tool-call-icons') {
      return { ok: true, status: 200, json: async () => ({ groups: [] }) }
    }
    if (method === 'GET' && cleanUrl.startsWith('/market?sourceId=')) {
      const sourceId = decodeURIComponent(cleanUrl.split('sourceId=')[1])
      return { ok: true, status: 200, json: async () => ({ plugins: structuredClone(rows[sourceId] || []) }) }
    }
    if (method === 'POST' && cleanUrl === '/market/refresh') {
      const body = JSON.parse(options.body || '{}')
      return { ok: true, status: 200, json: async () => ({ plugins: structuredClone(rows[body.sourceId] || []) }) }
    }
    return { ok: true, status: 200, json: async () => ({}) }
  }

  let capturedModule = null
  const context = {
    React,
    fetch: fakeFetch,
    localStorage,
    URL,
    Buffer,
    Event: class Event { constructor(type) { this.type = type } },
    AbortController: class AbortController { constructor() { this.signal = {} } abort() {} },
    performance: { now: () => 0 },
    requestAnimationFrame: () => 1,
    cancelAnimationFrame: () => {},
    ResizeObserver: undefined,
    MutationObserver: class { observe() {} disconnect() {} },
    setTimeout,
    clearTimeout,
    window: {
      __ModuleLoader__: {
        load: ({ factory }) => {
          capturedModule = factory((name) => (name === 'react' ? React : {}))
        },
      },
      fetch: fakeFetch,
      addEventListener() {},
      removeEventListener() {},
      setTimeout,
      clearTimeout,
      matchMedia: () => ({ matches: false }),
      getComputedStyle: () => ({ backgroundColor: '', color: '' }),
    },
    document: {
      hidden: false,
      addEventListener(type, fn) {
        if (!docListeners.has(type)) docListeners.set(type, new Set())
        docListeners.get(type).add(fn)
      },
      removeEventListener(type, fn) {
        docListeners.get(type)?.delete(fn)
      },
      dispatchEvent() {},
      head: { appendChild() {}, append() {} },
      getElementById: () => null,
      createElement: () => ({ setAttribute() {}, dataset: {}, style: {}, remove() {}, textContent: '', getContext: () => null }),
      querySelector: () => null,
      querySelectorAll: () => [],
      documentElement: { classList: { contains: () => false }, getAttribute: () => null },
      body: { classList: { contains: () => false }, getAttribute: () => null, contains: () => true },
    },
    navigator: { clipboard: { writeText() {} } },
  }

  vm.runInNewContext(clientSource, context)

  let MainComponent = null
  capturedModule.apply({
    slots: {
      inject: (_slot, fn) => fn(),
      register: (desc, Comp) => {
        if (desc.name === 'main') MainComponent = Comp
      },
    },
    on: () => () => {},
    theme: { current: 'light' },
  })
  assert.ok(MainComponent, 'Main component must register via apply')
  return {
    MainComponent,
    async dispatchDoc(type, event) {
      const fns = [...(docListeners.get(type) || [])]
      await act(async () => {
        for (const fn of fns) fn(event)
      })
    },
  }
}

/** Compatibility wrapper returning the registered Main component directly. */
function loadMainComponent(opts) {
  return loadMainHarness(opts).MainComponent
}

async function flush() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 10))
  })
}

test('filter menu shows total installed plugin count on 已安装 alongside current source count on 全部插件', async (t) => {
  const cases = [
    {
      label: 'with 8 installed plugins across multiple sources',
      plugins: Array.from({ length: 8 }, (_, idx) => ({
        id: `${idx < 2 ? 'anthropic' : 'other'}/installed-${idx}`,
        name: `installed-${idx}`,
        sourceId: idx < 2 ? 'anthropic' : 'other',
      })),
      expectedInstalledLabel: '已安装 (8)',
    },
    {
      label: 'with zero installed plugins',
      plugins: [],
      expectedInstalledLabel: '已安装 (0)',
    },
  ]

  for (const { label, plugins, expectedInstalledLabel } of cases) {
    await t.test(label, async () => {
      const MainComponent = loadMainComponent({
        sources: [
          { id: 'anthropic', name: 'Anthropic', builtin: true },
          { id: 'other', name: 'Other Marketplace' },
        ],
        plugins,
        rows: {
          anthropic: [{ id: 'anthropic/only-one', name: 'only-one', description: 'Single catalog entry' }],
          other: [{ id: 'other/extra', name: 'extra', description: 'Other catalog entry' }],
        },
      })

      let renderer
      try {
        await act(async () => {
          renderer = create(React.createElement(MainComponent), { createNodeMock: () => makeMockNode() })
        })
        await flush()

        const filterBtn = renderer.root.find((n) => n.type === 'button' && String(n.props?.className || '').includes('cpm-filter'))
        assert.equal(textOf(filterBtn), '全部插件')

        await act(async () => { filterBtn.props.onClick() })

        const menuItems = renderer.root.findAll((n) => n.props?.className === 'cpm-menu-item')
        assert.deepEqual(menuItems.map(textOf), ['全部插件 (1)', expectedInstalledLabel])

        await act(async () => { menuItems[1].props.onClick() })
        await flush()

        const updatedFilterBtn = renderer.root.find((n) => n.type === 'button' && String(n.props?.className || '').includes('cpm-filter'))
        assert.equal(textOf(updatedFilterBtn), '已安装')
      } finally {
        if (renderer) {
          await act(async () => { renderer.unmount() })
        }
      }
    })
  }
})

test('topbar dropdowns stay mutually exclusive, dismiss on Escape or tab switch, and CustomSelect closes on Escape', async () => {
  const { MainComponent, dispatchDoc } = loadMainHarness({
    sources: [
      { id: 'anthropic', name: 'Anthropic', builtin: true },
      { id: 'other', name: 'Other Marketplace' },
    ],
    plugins: [],
    rows: {
      anthropic: [{ id: 'anthropic/only-one', name: 'only-one', description: 'Single catalog entry' }],
      other: [{ id: 'other/extra', name: 'extra', description: 'Other catalog entry' }],
    },
  })

  let renderer
  try {
    await act(async () => {
      renderer = create(React.createElement(MainComponent), { createNodeMock: () => makeMockNode() })
    })
    await flush()

    const findBtn = (cls) => renderer.root.find((n) => n.type === 'button' && String(n.props?.className || '').includes(cls))
    const openMenus = () => renderer.root.findAll((n) => String(n.props?.className || '').split(/\s+/).includes('cpm-menu-pop'))
    const menuLabels = () => renderer.root.findAll((n) => n.props?.className === 'cpm-menu-item').map(textOf)

    await act(async () => { findBtn('cpm-sort').props.onClick() })
    assert.equal(openMenus().length, 1)
    assert.equal(findBtn('cpm-sort').props['aria-expanded'], true)
    assert.deepEqual(menuLabels(), ['默认排序', '名称 (A-Z)', '名称 (Z-A)'])

    await act(async () => { findBtn('cpm-add-btn').props.onClick() })
    assert.equal(openMenus().length, 1, 'clicking + must auto-close sort dropdown')
    assert.equal(findBtn('cpm-sort').props['aria-expanded'], false)
    assert.equal(findBtn('cpm-sort').props.className.includes('open'), false)
    assert.equal(findBtn('cpm-add-btn').props['aria-expanded'], true)
    assert.deepEqual(menuLabels(), ['添加插件市场', '上传插件 / Skills', '添加 MCP'])

    await act(async () => { findBtn('cpm-filter').props.onClick() })
    assert.equal(openMenus().length, 1, 'clicking filter must auto-close + dropdown')
    assert.equal(findBtn('cpm-add-btn').props['aria-expanded'], false)
    assert.equal(findBtn('cpm-filter').props['aria-expanded'], true)

    await act(async () => { findBtn('cpm-sort').props.onClick() })
    assert.equal(openMenus().length, 1, 'clicking sort must auto-close filter dropdown')
    assert.equal(findBtn('cpm-filter').props['aria-expanded'], false)

    await act(async () => { findBtn('cpm-sort').props.onClick() })
    assert.equal(openMenus().length, 0, 'clicking open trigger again closes menu')

    await act(async () => { findBtn('cpm-add-btn').props.onClick() })
    assert.equal(openMenus().length, 1)
    await dispatchDoc('keydown', { key: 'Escape' })
    assert.equal(openMenus().length, 0, 'Escape dismisses open topbar dropdown')

    await act(async () => { findBtn('cpm-sort').props.onClick() })
    assert.equal(openMenus().length, 1)
    await dispatchDoc('mousedown', { target: { closest: () => null } })
    assert.equal(openMenus().length, 0, 'outside mousedown dismisses open topbar dropdown')

    await act(async () => { findBtn('cpm-sort').props.onClick() })
    assert.equal(openMenus().length, 1)
    const secondTab = renderer.root.findAll((n) => n.type === 'button' && String(n.props?.className || '').includes('cpm-tab'))
      .find((t) => textOf(t).includes('Other Marketplace'))
    await act(async () => {
      secondTab.props.onPointerDown?.({ button: 0, pointerId: 1, clientX: 10, clientY: 10, currentTarget: makeMockNode() })
      secondTab.props.onPointerUp?.({ button: 0, pointerId: 1, clientX: 10, clientY: 10, currentTarget: makeMockNode() })
      secondTab.props.onClick?.({ stopPropagation() {} })
    })
    await flush()
    assert.equal(openMenus().length, 0, 'switching source tab closes open topbar dropdown')

    await act(async () => { findBtn('cpm-add-btn').props.onClick() })
    const addMcpItem = renderer.root.findAll((n) => n.props?.className === 'cpm-menu-item').find((n) => textOf(n) === '添加 MCP')
    await act(async () => { addMcpItem.props.onClick() })
    await flush()

    const selectTrigger = renderer.root.find((n) => n.type === 'button' && String(n.props?.className || '').includes('cpm-select-trigger'))
    assert.equal(selectTrigger.props['aria-expanded'], false)
    await act(async () => { selectTrigger.props.onClick() })
    assert.equal(renderer.root.findAll((n) => String(n.props?.className || '').includes('cpm-select-menu')).length, 1)
    assert.equal(renderer.root.find((n) => n.type === 'button' && String(n.props?.className || '').includes('cpm-select-trigger')).props['aria-expanded'], true)
    await dispatchDoc('keydown', { key: 'Escape' })
    assert.equal(renderer.root.findAll((n) => String(n.props?.className || '').includes('cpm-select-menu')).length, 0, 'Escape dismisses CustomSelect menu')
  } finally {
    if (renderer) {
      await act(async () => { renderer.unmount() })
    }
  }
})

test('installed group badges stay circular for single-digit counts and switch to capsule for multi-digit counts', async () => {
  const makeInstalled = (sourceId, count) => Array.from({ length: count }, (_, idx) => ({
    id: `${sourceId}/p-${idx}`,
    name: `${sourceId}-p-${idx}`,
    sourceId,
  }))
  const plugins = [
    ...makeInstalled('s1', 1),
    ...makeInstalled('s9', 9),
    ...makeInstalled('s10', 10),
    ...makeInstalled('s1234', 1234),
  ]
  const { MainComponent } = loadMainHarness({
    sources: [
      { id: 's1', name: 'Source One' },
      { id: 's9', name: 'Source Nine' },
      { id: 's10', name: 'Source Ten' },
      { id: 's1234', name: 'Source Huge' },
    ],
    plugins,
    rows: {
      s1: [{ id: 's1/p-0', name: 's1-p-0', description: 'One' }],
      s9: [],
      s10: [],
      s1234: [],
    },
  })

  let renderer
  try {
    await act(async () => {
      renderer = create(React.createElement(MainComponent), { createNodeMock: () => makeMockNode() })
    })
    await flush()

    const filterBtn = renderer.root.find((n) => n.type === 'button' && String(n.props?.className || '').includes('cpm-filter'))
    await act(async () => { filterBtn.props.onClick() })
    const installedItem = renderer.root.findAll((n) => n.props?.className === 'cpm-menu-item').find((n) => textOf(n).startsWith('已安装'))
    await act(async () => { installedItem.props.onClick() })
    await flush()

    const groups = renderer.root.findAll((n) => n.props?.className === 'cpm-installed-group')
    const badgesByTitle = new Map(groups.map((grp) => {
      const title = textOf(grp.find((n) => n.props?.className === 'cpm-installed-group-title'))
      const badge = grp.find((n) => String(n.props?.className || '').split(/\s+/).includes('cpm-badge'))
      const num = badge.find((n) => n.props?.className === 'cpm-badge-num')
      return [title, { className: badge.props.className, text: textOf(num) }]
    }))

    assert.deepEqual(badgesByTitle.get('Source One'), { className: 'cpm-badge', text: '1' })
    assert.deepEqual(badgesByTitle.get('Source Nine'), { className: 'cpm-badge', text: '9' })
    assert.deepEqual(badgesByTitle.get('Source Ten'), { className: 'cpm-badge is-capsule', text: '10' })
    assert.deepEqual(badgesByTitle.get('Source Huge'), { className: 'cpm-badge is-capsule', text: '1234' })
  } finally {
    if (renderer) {
      await act(async () => { renderer.unmount() })
    }
  }
})
