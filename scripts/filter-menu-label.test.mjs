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
function loadMainHarness({ sources, plugins, rows, mcps = [], storage = new Map(), refreshCalls, updatePlugin, readState = () => ({ sources, plugins }), host, dshRequest }) {
  const localStorage = {
    getItem: (k) => (storage.has(k) ? storage.get(k) : null),
    setItem: (k, v) => storage.set(k, String(v)),
    removeItem: (k) => storage.delete(k),
  }
  const docListeners = new Map()

  const fakeFetch = async (url, options = {}) => {
    const method = (options.method || 'GET').toUpperCase()
    const cleanUrl = String(url).replace(/^\/universal-plugin-hub\/api/, '')
    if (dshRequest && cleanUrl.startsWith('/dsh-servers')) {
      const response = dshRequest(cleanUrl, options)
      return { ok: true, status: 200, json: async () => response }
    }
    if (method === 'GET' && cleanUrl === '/state') {
      return { ok: true, status: 200, json: async () => structuredClone(readState()) }
    }
    if (method === 'GET' && cleanUrl === '/mcps') {
      return { ok: true, status: 200, json: async () => ({ mcps }) }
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
      refreshCalls?.push(body.sourceId)
      return { ok: true, status: 200, json: async () => ({ plugins: structuredClone(rows[body.sourceId] || []) }) }
    }
    const updateMatch = method === 'POST' && cleanUrl.match(/^\/plugins\/([^/]+)\/update$/)
    if (updateMatch && updatePlugin) {
      const result = await updatePlugin(decodeURIComponent(updateMatch[1]))
      return { ok: true, status: 200, json: async () => result }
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
      querySelector: selector => host?.querySelector?.(selector) ?? null,
      querySelectorAll: () => [],
      documentElement: { classList: { contains: () => false }, getAttribute: () => null },
      body: { classList: { contains: () => false }, getAttribute: () => null, contains: () => true },
    },
    navigator: { clipboard: { writeText() {} } },
  }

  vm.runInNewContext(clientSource, context)

  let MainComponent = null
  capturedModule.apply({
    ...host,
    slots: {
      inject: (_slot, fn) => fn(),
      register: (desc, Comp) => {
        if (desc.name === 'main') MainComponent = Comp
        if (desc.name === 'connectors.actions') host?.onConnectorAction?.(Comp)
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

test('silent version checks spin the refresh button and omit unversioned plugins from updates', async () => {
  const sources = [{ id:'first', name:'First' }]
  const plugins = [{sourceId:'first', name:'no-version', displayName:'No version', enabled:true}]
  const rows = {first:[{...plugins[0], version:'1.4.0'}]}
  for (const checking of [['first'], []]) {
    const updateChecks = {instance:1, revision:1, checking, failed:checking.length?[]:['first'],
      entries:rows.first, unknown:[{name:'no-version',sourceId:'first'}]}
    const Main = loadMainComponent({sources,plugins,rows,readState:()=>({sources,plugins,updateChecks})})
    let renderer
    try {
      await act(async () => { renderer = create(React.createElement(Main), {createNodeMock:makeMockNode}) })
      await flush()
      const refresh=renderer.root.findByProps({'aria-label':'刷新'})
      const filter=renderer.root.find(n=>n.type==='button' && n.props.className?.split(' ').includes('cpm-filter'))
      await act(async()=>{filter.props.onClick({})})
      const top=renderer.root.findByProps({className:'cpm-topbar-right'})
      assert.doesNotMatch(textOf(top), /正在检查|缺少版本|未完成检查|无法比较|可更新/)
      assert.equal(refresh.props.className.includes('is-refreshing'),!!checking.length)
      assert.equal(refresh.props.disabled,false)
      assert.ok(renderer.root.findByProps({'aria-label':'已安装 (1)'}))
    } finally { await act(async()=>renderer?.unmount()) }
  }
})

async function flush() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 10))
  })
}

for (const registered of [true, false]) test(`native MCP badge, disclosure and editor across Skills round trips (registered tools: ${registered})`, async t => {
  let probes = 0
  const streams = {}, saves = [], stops = []
  const raw = { transport: 'stdio', command: 'node', args: ['one two'], env: { TOKEN: '${credential:EXAMPLE}' } }
  const server = { id: 'native', name: 'context7', raw, state: 'on' }
  const icon = 'data:image/svg+xml;base64,PHN2Zy8+'
  const opened = []
  let Action
  const remote = {
    $on: () => () => {},
    $stream({ name }) {
      let next
      return streams[name] = {
        [Symbol.asyncIterator]() { return this },
        next() { return new Promise(resolve => { next = resolve }) },
        emit(value) { next({ done: false, value: { value, accept() {} } }) },
        dispose() { next?.({ done: true }) }, restart() {},
      }
    },
    pluginManager: { listBundles: async () => ({ ok: true, value: [
      { name: '@deepseek-ai/dsh-notion', installed: true, enabled: true, meta: { icon } },
    ] }), setBundleEnabled() {} },
    connectors: {
      setServerEnabled() {}, removeServer() {},
      async saveServer(...args) { saves.push(args); return { ok: true } },
    },
    connectorAccounts: {},
    mcpManager: { async probe(name) {
      probes++
      assert.equal(name, 'context7')
      return { ok: true, value: { ok: true, toolNames: ['resolve', 'query'], closeConfirmed: true, truncated: false } }
    } },
  }
  const host = {
    get: key => key === 'layout' ? { panelInfo: { getSnapshot: () => ({activePanelId:'plugins'}) }, selectPanel() {} } : undefined,
    onConnectorAction: component => { Action = component },
    querySelector: selector => selector.includes('-connectors') ? {getAttribute:()=> 'false',click:()=>opened.push('tab')} : null,
    effect(fn, label) { if (label.endsWith('MCP list')) stops.push(fn()) },
    inject([service], bind) {
      if (service === 'pluginNavigation' && registered) {
        bind({pluginNavigation:{openBundle:name=>opened.push(name),openList:()=>opened.push('list')},effect(fn){stops.push(fn())}})
        return
      }
      if (!service.startsWith('remote:') && !service.startsWith('remote.')) return
      let stop
      bind({ remote, effect(fn) { stop = fn() } })
      return { dispose() { stop?.() } }
    },
  }
  let disabledTools = []
  const storage = new Map()
  const Main = loadMainComponent({
    sources: [{ id: 'first', name: 'First' }, { id: 'skills-local', name: 'Skills' }],
    plugins: [], rows: { first: [], 'skills-local': [] }, mcps: [{ name: 'codegraph', transport: 'stdio' }],
    host, storage,
    dshRequest(path, options) {
      if (path.endsWith('/toggle')) {
        const { id, toolName, enabled } = JSON.parse(options.body)
        assert.equal(id, 'native')
        disabledTools = enabled ? [] : [toolName]
        return { ok: true, disabledTools }
      }
      return { available: true, servers: [], revision: '', catalog: [
        { id: server.id, name: server.name, tools: registered ? [{ name: 'resolve' }, { name: 'query' }] : [], disabledTools, canToggleTools: registered },
      ] }
    },
  })
  streams.connectors.emit({ available: true, servers: [server], revision: 'v1' })
  streams.mcpManager.emit([{ name: server.name, configured: true, status: { state: 'connected', toolCount: 2 } }])
  await flush()
  let renderer
  t.after(async () => { await act(() => renderer?.unmount()); stops.forEach(fn => fn()) })
  await act(async () => { renderer = create(React.createElement(Main), { createNodeMock: makeMockNode }) })
  await flush()
  const root = renderer.root
  const btn = (label, parent = root) => parent.find(n => n.type === 'button' && textOf(n) === label)
  const click = node => act(async () => { await node.props.onClick({ detail: 0, stopPropagation() {} }) })
  const native = () => root.findByProps({ 'data-connector-source': 'dsh-custom' })
  for (const tab of ['MCP', 'Skills', 'MCP']) {
    await click(btn(tab))
    assert.equal(root.findAll(n => n.type === 'button' && /\bcpm-sort\b/.test(n.props.className)).length, tab === 'Skills' ? 1 : 0)
    if (tab === 'Skills') continue
    assert.equal(root.findAll(n => n.type === 'button' && /\bcpm-filter\b/.test(n.props.className)).length, 0)
    assert.match(textOf(root.findByProps({className:'cpm-mcp-user-section'})), /codegraphstdio.*context7stdio2 tools/)
    const official = root.findByProps({ 'data-connector-source': 'dsh-official' })
    assert.equal(official.findByType('img').props.src, icon)
    assert.equal(official.findAllByProps({role:'switch'}).length,1)
    assert.equal(official.findAllByProps({'aria-label':'编辑 MCP 配置 Notion'}).length,0)
    for (const row of [official, native()]) {
      assert.equal(row.props.title, undefined)
      assert.equal(row.findAll(n => typeof n.type === 'string' && !!n.props.title).length, 0)
    }
  }
  const official = root.findByProps({ 'data-connector-source': 'dsh-official' })
  await click(btn('Notion',official))
  await act(async()=>native().props.onClick({target:{closest:()=>true}}))
  assert.deepEqual(opened,registered ? ['@deepseek-ai/dsh-notion'] : [])
  await act(async()=>native().props.onClick({target:{closest:()=>null}}))
  if (registered) {
    let action
    await act(async()=>{action=create(React.createElement(Action,{setView:view=>opened.push({...view})}))})
    await act(async()=>action.unmount())
    assert.deepEqual(opened,['@deepseek-ai/dsh-notion','list','tab',{kind:'server',id:server.id}])
  } else assert.match(textOf(root),/无法打开 DSH 配置/)
  const beforeActions = opened.length
  const expand = () => native().findByProps({className:'cpm-mcp-expand'})
  assert.equal(expand().props['aria-expanded'], false)
  await click(expand())
  assert.equal(probes, 0)
  if (!registered) await click(btn('读取工具'))
  assert.equal(probes, registered ? 0 : 1)
  assert.equal(expand().props['aria-expanded'], true)
  await click(btn('query', native()))
  assert.deepEqual(disabledTools, registered ? ['query'] : [])
  assert.equal(!!btn('query', native()).props['aria-disabled'], !registered)
  assert.equal(btn('query', native()).props['aria-pressed'], !registered)
  assert.equal(btn('resolve', native()).props['aria-pressed'], true)
  assert.equal(textOf(expand()), registered ? '1 tool (1 disabled)' : '2 tools')
  await click(expand())
  assert.equal(textOf(expand()), registered ? '1 tool (1 disabled)' : '2 tools')
  assert.equal(native().findAllByProps({className:'cpm-mcp-tools-panel'}).length, 0)
  await click(expand())
  assert.equal(probes, registered ? 0 : 1)
  assert.equal(expand().props['aria-expanded'], true)
  await click(native().findByProps({ 'aria-label': '编辑 MCP 配置 context7' }))
  assert.equal(opened.length, beforeActions)
  const command = root.findByProps({placeholder:'npx'})
  assert.equal(command.props.value, 'node')
  await act(() => command.props.onChange({ target: { value: 'node' } }))
  await click(btn('保存'))
  await click(btn('确认运行'))
  assert.equal(saves.length, 1)
  const [[draft, rev, id]] = saves
  assert.equal(id, 'native')
  assert.equal(rev, 'v1')
  assert.equal(draft.env[0].ref, 'EXAMPLE')
  assert.equal(draft.env[0].value, '')
  assert.deepEqual(Array.from(draft.args), ['one two'])
  assert.doesNotMatch(JSON.stringify([...storage]), /credential:EXAMPLE/)
})

test('DSH 0.4 MCP row click navigates directly via pluginNavigation.openSection without connectors.actions', async (t) => {
  const streams = {}, stops = [], opened = []
  let actionMounted = false
  const server = { id: 'native', name: 'context7', raw: { transport: 'stdio', command: 'node' }, state: 'on' }
  const remote = {
    $on: () => () => {},
    $stream({ name }) {
      let next
      return streams[name] = {
        [Symbol.asyncIterator]() { return this },
        next() { return new Promise(resolve => { next = resolve }) },
        emit(value) { next({ done: false, value: { value, accept() {} } }) },
        dispose() { next?.({ done: true }) }, restart() {},
      }
    },
    pluginManager: { listBundles: async () => ({ ok: true, value: [] }), setBundleEnabled() {} },
    connectors: { setServerEnabled() {}, removeServer() {}, saveServer: async () => ({ ok: true }) },
    connectorAccounts: {},
    mcpManager: {},
  }
  const host = {
    get: key => key === 'layout' ? { panelInfo: { getSnapshot: () => ({ activePanelId: 'plugins' }) }, selectPanel() { opened.push('selectPanel') } } : undefined,
    onConnectorAction: () => { actionMounted = true },
    querySelector: () => { throw new Error('DSH 0.4 openSection must not query legacy connectors tab DOM') },
    effect(fn, label) { if (label.endsWith('MCP list')) stops.push(fn()) },
    inject([service], bind) {
      if (service === 'pluginNavigation') {
        bind({
          pluginNavigation: {
            openBundle: name => opened.push(['openBundle', name]),
            openSection: (sectionId, entryId) => opened.push(['openSection', sectionId, entryId]),
          },
          effect(fn) { stops.push(fn()) },
        })
        return
      }
      if (!service.startsWith('remote:')) return
      let stop
      bind({ remote, effect(fn) { stop = fn() } })
      return { dispose() { stop?.() } }
    },
  }
  const Main = loadMainComponent({
    sources: [{ id: 'first', name: 'First' }],
    plugins: [], rows: { first: [] }, mcps: [],
    host, storage: new Map(),
    dshRequest: () => ({ available: true, servers: [], revision: '', catalog: [] }),
  })
  streams.connectors.emit({ available: true, servers: [server], revision: 'v1' })
  await flush()
  let renderer
  t.after(async () => { await act(() => renderer?.unmount()); stops.forEach(fn => fn()) })
  await act(async () => { renderer = create(React.createElement(Main), { createNodeMock: makeMockNode }) })
  await flush()
  const btn = label => renderer.root.find(n => n.type === 'button' && textOf(n) === label)
  await act(async () => { await btn('MCP').props.onClick({ detail: 0, stopPropagation() {} }) })
  const native = renderer.root.findByProps({ 'data-connector-source': 'dsh-custom' })
  await act(async () => { native.props.onClick({ target: { closest: () => null } }) })
  assert.equal(actionMounted, true, 'slot registration remains harmlessly wired for DSH 0.3 hosts')
  assert.deepEqual(opened, [['openSection', 'connectors', 'server:native']])
})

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
        assert.deepEqual(menuItems.map(item => item.props['aria-label']), ['全部插件 (1)', expectedInstalledLabel])
        assert.deepEqual(menuItems.map(item => textOf(item.findByProps({ className: 'cpm-filter-count' }))),
          ['1', expectedInstalledLabel.match(/\d+/)[0]])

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
    const checkMenu = count => {
      const [menu] = openMenus()
      assert.equal(menu.props.role, 'group')
      const items = menu.findAllByType('button')
      assert.equal(items.length, count)
      for (const item of items) {
        assert.equal(item.props.type, 'button')
        assert.equal(item.findAllByType('svg').length, 1, 'one leading icon, no trailing checkmark')
        assert.equal(item.findByType('svg').props['aria-hidden'], true)
      }
    }

    await act(async () => { findBtn('cpm-sort').props.onClick() })
    assert.equal(openMenus().length, 1)
    assert.equal(findBtn('cpm-sort').props['aria-expanded'], true)
    assert.deepEqual(menuLabels(), ['默认排序', '名称 (A-Z)', '名称 (Z-A)'])
    checkMenu(3)
    assert.deepEqual(openMenus()[0].findAllByType('button').map(item => item.props['aria-pressed']), [true, false, false])

    await act(async () => { findBtn('cpm-add-btn').props.onClick() })
    assert.equal(openMenus().length, 1, 'clicking + must auto-close sort dropdown')
    assert.equal(findBtn('cpm-sort').props['aria-expanded'], false)
    assert.equal(findBtn('cpm-sort').props.className.includes('open'), false)
    assert.equal(findBtn('cpm-add-btn').props['aria-expanded'], true)
    assert.deepEqual(menuLabels(), ['添加插件市场', '上传插件 / Skills', '添加 MCP'])
    checkMenu(3)

    await act(async () => { findBtn('cpm-filter').props.onClick() })
    assert.equal(openMenus().length, 1, 'clicking filter must auto-close + dropdown')
    checkMenu(2)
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

    const triggers = renderer.root.findAll((n) => n.type === 'button' && String(n.props?.className || '').includes('cpm-select-trigger'))
    assert.deepEqual(triggers.map(textOf), ['Streamable HTTP', 'None'])
    const selectMenus = () => renderer.root.findAll((n) => String(n.props?.className || '').includes('cpm-select-menu'))
    for (const trigger of triggers) {
      assert.equal(trigger.props['aria-expanded'], false)
      await act(async () => { trigger.props.onClick() })
      assert.equal(selectMenus().length, 1)
      assert.equal(trigger.props['aria-expanded'], true)
      await dispatchDoc('keydown', { key: 'Escape' })
      assert.equal(selectMenus().length, 0, 'Escape dismisses CustomSelect menu')
      assert.equal(trigger.props['aria-expanded'], false)
    }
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

test('updates aggregate original sources, remember seen versions, and return to all plugins at zero', async () => {
  const sources = [
    { id: 'first', name: 'First Market' },
    { id: 'second', name: 'Second Market' },
    { id: 'unused', name: 'Unused Market' },
  ]
  const plugin = (sourceId, name, version) => ({ id: `${sourceId}/${name}`, sourceId, name, version })
  const plugins = [
    plugin('first', 'alpha', '1.0.0'),
    plugin('second', 'beta', '2.0.0'),
    plugin('first', 'stable', '2.0.0'),
  ]
  const rows = {
    first: [plugin('first', 'alpha', '1.1.0'), plugin('first', 'stable', '2.0.0-rc.2')],
    second: [plugin('second', 'beta', '2.0.0+build.8'), plugin('second', 'alpha', '9.0.0')],
  }
  const storage = new Map()
  const refreshCalls = []
  const updateCalls = []
  let rejectFirstUpdate = true
  const updatePlugin = (name) => {
    updateCalls.push(name)
    if (rejectFirstUpdate) {
      rejectFirstUpdate = false
      return { ok: false, error: 'Test refresh failure' }
    }
    const record = plugins.find((item) => item.name === name)
    record.version = rows[record.sourceId].find((item) => item.name === name).version
    return { ok: true, application: 'applied', skills: [] }
  }

  let renderer
  const mount = async () => {
    const Main = loadMainComponent({ sources, plugins, rows, storage, refreshCalls, updatePlugin })
    await act(async () => { renderer = create(React.createElement(Main), { createNodeMock: makeMockNode }) })
    await flush()
  }
  const click = async (node) => { await act(async () => { await node.props.onClick({ stopPropagation() {} }) }) }
  const button = (className) => renderer.root.find((node) => node.type === 'button' && node.props.className?.split(' ').includes(className))
  const updateItem = () => renderer.root.findAll((node) => node.type === 'button' && node.props.className?.split(' ').includes('cpm-menu-item'))
    .find((node) => textOf(node).startsWith('可更新'))
  const hasNotice = () => (button('cpm-filter').props['aria-label'] || '').includes('新更新')
  const names = () => renderer.root.findAllByProps({ className: 'cpm-card-name-text' }).map(textOf)
  const updateButton = (name) => renderer.root.find((node) => node.type === 'button' && node.props['aria-label'] === `更新 ${name}`)

  try {
    await mount()
    assert.equal(hasNotice(), true)
    await click(button('cpm-filter'))
    assert.equal(hasNotice(), true, 'opening the menu alone leaves the notice unread')
    assert.equal(updateItem().props['aria-label'], '可更新 (1)')
    assert.equal(textOf(updateItem().findByProps({ className: 'cpm-updates-count' })), '1')
    const filterMenu = renderer.root.findByProps({ 'aria-label': '筛选插件' })
    assert.equal(filterMenu.findAllByType('svg').length, 3)
    assert.equal(updateItem().findByType('svg').props['aria-hidden'], true)
    assert.match(updateItem().props.className, /\bis-unread\b/)
    await click(updateItem())
    assert.equal(hasNotice(), false)
    assert.deepEqual(names(), ['alpha'])

    await act(async () => { renderer.unmount() })
    await mount()
    assert.equal(hasNotice(), false, 'the same version stays read after a reload')
    await click(button('cpm-filter'))
    assert.doesNotMatch(updateItem().props.className, /\bis-unread\b/)
    await click(updateItem())

    rows.first[0].version = '1.2.0'
    refreshCalls.length = 0
    await click(button('cpm-icon-btn'))
    assert.deepEqual([...refreshCalls].sort(), ['first', 'second'])
    assert.equal(hasNotice(), true, 'a later version of a seen plugin triggers a new notice')
    await click(button('cpm-filter'))
    await click(updateItem())

    rows.second[0].version = '2.1.0'
    await click(button('cpm-icon-btn'))
    assert.equal(hasNotice(), true)
    await click(button('cpm-filter'))
    assert.equal(updateItem().props['aria-label'], '可更新 (2)')
    await click(updateItem())
    assert.deepEqual(names(), ['alpha', 'beta'])
    assert.deepEqual(renderer.root.findAllByProps({ className: 'cpm-installed-group-title' }).map(textOf), ['First Market', 'Second Market'])
    assert.equal(renderer.root.findAll((node) => node.type === 'button' && textOf(node) === '管理').length, 0)

    const search = renderer.root.findByProps({ placeholder: 'Search plugins...' })
    await act(async () => { search.props.onChange({ target: { value: 'no-matching-plugin' } }) })
    assert.deepEqual(names(), [])
    assert.equal(textOf(button('cpm-filter')), '可更新', 'search does not change the total or exit the filter')
    await act(async () => { search.props.onChange({ target: { value: '' } }) })

    await click(updateButton('alpha'))
    assert.deepEqual(names(), ['alpha', 'beta'], 'a failed update stays in the list')
    await click(updateButton('alpha'))
    assert.deepEqual(names(), ['beta'])
    await click(updateButton('beta'))
    assert.deepEqual(updateCalls, ['alpha', 'alpha', 'beta'])
    assert.equal(textOf(button('cpm-filter')), '全部插件')
    assert.equal(hasNotice(), false)
    await click(button('cpm-filter'))
    assert.equal(updateItem(), undefined)
  } finally {
    if (renderer) await act(async () => { renderer.unmount() })
  }
})

test('MCP shows refresh and add only, while the marketplace keeps its update notice and multi-digit count', async () => {
  const plugins = Array.from({ length: 10 }, (_, i) => ({ sourceId: 'first', name: 'p' + i, version: '1.0.0' }))
  const Main = loadMainComponent({
    sources: [{ id: 'first', name: 'First Market' }],
    plugins, rows: { first: plugins.map(p => ({ ...p, id: 'first/' + p.name, version: '2.0.0' })) },
    mcps: [{ name: 'example', command: 'example' }],
  })
  let renderer
  const tab = label => renderer.root.find(n => n.props.className?.split(' ').includes('cpm-tab') && textOf(n) === label)
  const click = node => act(async () => { await node.props.onClick({ detail: 0, stopPropagation() {} }) })
  try {
    await act(async () => { renderer = create(React.createElement(Main), { createNodeMock: makeMockNode }) })
    await flush()
    await click(tab('MCP'))
    const toolbar = renderer.root.findByProps({ className: 'cpm-topbar-right' })
    assert.deepEqual(toolbar.findAllByType('button').map(b => b.props['aria-label']), ['刷新', '添加'])
    await click(tab('First Market'))
    const filter = renderer.root.find(n => n.type === 'button' && n.props.className?.split(' ').includes('cpm-filter'))
    assert.match(filter.props['aria-label'], /有新更新/)
    await click(filter)
    const updates = renderer.root.findByProps({ 'aria-label': '可更新 (10)' })
    const badge = updates.findByProps({ className: 'cpm-updates-count is-multidigit' })
    assert.equal(textOf(badge.findByProps({ className: 'cpm-badge-num' })), '10')
  } finally {
    if (renderer) await act(async () => renderer.unmount())
  }
})

for (const origin of ['已安装', '全部插件']) {
  test(`updates open from ${origin} and restore its search, filter and scroll after the last update`, async () => {
    const sources = [{ id: 'first', name: 'First Market' }]
    const plugins = ['alpha', 'beta'].map(name => ({ name, sourceId: 'first', version: '1.0.0' }))
    const rows = { first: plugins.map(p => ({ ...p, id: 'first/' + p.name, version: '2.0.0' })) }
    const Main = loadMainComponent({
      sources, plugins, rows, mcps: [{ name: 'example', command: 'example' }],
      updatePlugin(name) {
        plugins.find(p => p.name === name).version = '2.0.0'
        return { ok: true, application: 'applied', skills: [] }
      },
    })
    let renderer
    let grid
    const mock = element => {
      const node = makeMockNode()
      if (/^cpm-grid(?:-container)?(?: |$)/.test(element.props.className || '')) grid = node
      return node
    }
    const click = async node => act(async () => { await node.props.onClick({ stopPropagation() {} }) })
    const find = name => renderer.root.find(n => n.type === 'button' && n.props.className?.split(' ').includes(name))
    const choose = async label => {
      await click(find('cpm-filter'))
      await click(renderer.root.find(n => n.type === 'button' && n.props.className?.includes('cpm-menu-item') && textOf(n).startsWith(label)))
    }
    const search = () => renderer.root.findByProps({ placeholder: 'Search plugins...' })
    const update = name => click(renderer.root.findByProps({ 'aria-label': '更新 ' + name }))
    const term = 'alpha'
    try {
      await act(async () => { renderer = create(React.createElement(Main), { createNodeMock: mock }) })
      await flush()
      if (origin === '已安装') await choose(origin)
      await act(async () => search().props.onChange({ target: { value: term } }))
      grid.scrollTop = 135
      await choose('可更新')
      assert.equal(search().props.value, '')
      assert.equal(textOf(find('cpm-filter')), '可更新')
      await choose('可更新')
      await update('alpha')
      assert.equal(textOf(find('cpm-filter')), '可更新')
      await act(async () => search().props.onChange({ target: { value: 'beta' } }))
      await update('beta')
      assert.equal(search().props.value, term)
      assert.equal(textOf(find('cpm-filter')), origin)
      assert.equal(grid.scrollTop, 135)
    } finally {
      if (renderer) await act(async () => renderer.unmount())
    }
  })
}

for (const destination of ['MCP', 'Second Market']) test(`switching from updates to ${destination} wins over a late completion`, async () => {
  const sources = [{ id: 'first', name: 'First Market' }, { id: 'second', name: 'Second Market' }]
  const plugins = [{ name: 'alpha', sourceId: 'first', version: '1.0.0' }]
  const rows = { first: [{ ...plugins[0], id: 'first/alpha', version: '2.0.0' }], second: [] }
  let finish
  const Main = loadMainComponent({
    sources, plugins, rows, mcps: [{ name: 'example', command: 'example' }],
    updatePlugin: () => new Promise(resolve => { finish = resolve }),
  })
  let renderer
  const tab = label => renderer.root.find(n => n.props.className?.split(' ').includes('cpm-tab') && textOf(n) === label)
  const click = node => act(async () => { await node.props.onClick({ detail: 0, stopPropagation() {} }) })
  try {
    await act(async () => { renderer = create(React.createElement(Main), { createNodeMock: makeMockNode }) })
    await flush()
    await click(renderer.root.find(n => n.type === 'button' && n.props.className?.split(' ').includes('cpm-filter')))
    await click(renderer.root.findByProps({ 'aria-label': '可更新 (1)' }))
    let pending
    await act(async () => { pending = renderer.root.findByProps({ 'aria-label': '更新 alpha' }).props.onClick({ stopPropagation() {} }) })
    await click(tab(destination))
    await act(async () => {
      plugins[0].version = '2.0.0'
      finish({ ok: true, application: 'applied', skills: [] })
      await pending
    })
    assert.match(tab(destination).props.className, /\bactive\b/)
    assert.equal(renderer.root.findAllByProps({ placeholder: 'Search MCP...' }).length, destination === 'MCP' ? 1 : 0)
  } finally {
    if (renderer) await act(async () => renderer.unmount())
  }
})

test('management reports updates only from the original catalog and with a known installed version', async () => {
  const installed = (name, version) => ({ name, sourceId: 'original', version })
  const market = (plugin, sourceId, extra) => ({ ...plugin, sourceId, id: `${sourceId}/${plugin.name}`, version: '9.0.0', ...extra })
  const plugins = [installed('alias', '1.0.0'), installed('missing', '1.0.0'), installed('unversioned'), installed('outdated', '1.0.0')]
  const rows = {
    original: [market(plugins[1], 'original', { sourceMissing: true }), market(plugins[2], 'original'), market(plugins[3], 'original')],
    mirror: [market(plugins[0], 'mirror')],
  }
  const sources = [{ id: 'original', name: 'Original' }, { id: 'mirror', name: 'Mirror' }]
  const Main = loadMainComponent({ sources, plugins, rows })
  let renderer
  const click = async (node) => { await act(async () => { await node.props.onClick({ stopPropagation() {} }) }) }
  try {
    await act(async () => { renderer = create(React.createElement(Main), { createNodeMock: makeMockNode }) })
    await flush()
    await click(renderer.root.find(node => node.type === 'button' && node.props.className?.split(' ').includes('cpm-filter')))
    await click(renderer.root.find(node => node.type === 'button' && node.props.className === 'cpm-menu-item' && textOf(node).startsWith('已安装')))
    for (const record of plugins) {
      const row = renderer.root.find(node => node.type === 'div' && node.props.className === 'cpm-card' && textOf(node).startsWith(record.name))
      await click(row)
      const update = renderer.root.find(node => node.type === 'button' && textOf(node) === 'Update')
      assert.equal(update.props.disabled, record.name !== 'outdated', record.name)
      await click(renderer.root.find(node => node.type === 'button' && textOf(node) === 'Back'))
    }
  } finally {
    if (renderer) await act(async () => { renderer.unmount() })
  }
})
