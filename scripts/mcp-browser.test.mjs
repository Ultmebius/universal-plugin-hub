import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { runInNewContext } from 'node:vm'
import React from 'react'
import { create, act } from 'react-test-renderer'

globalThis.IS_REACT_ACT_ENVIRONMENT = true
const source = readFileSync(new URL('../client/src/mcp/browser.js', import.meta.url), 'utf8')

test('MCP browser masks the user list, ignores superseded reads and cancels all view-owned reads on teardown', async () => {
  const store = { mcps: [], mcpView: { expandedServers: new Set() } }
  const reads = []
  let controller, testRenderer, toolSignal
  const useBrowser = runInNewContext(source + '\nuseMcpBrowser', {
    ...React, React, AbortController, SESSION_STORE: store, GLOBAL_MCP_TOOLS_CACHE: {},
    useHoverPreview: () => [null, () => {}, {}],
    useDshConnectors: () => ({ rows: [] }), groupMcpRows: () => ({}), useAutoMcpTools() {},
    runMcpToolsLoad: ({ options }) => { toolSignal = options.signal },
    api: (path, options) => new Promise(resolve => reads.push({ path, options, resolve })),
  })
  const state = { plugins: [] }
  function Fixture() {
    controller = useBrowser({ state, view: { type: 'mcp' }, browseUnmountedRef: React.useRef(false) })
    return null
  }
  await act(async () => { testRenderer = create(React.createElement(Fixture)) })
  assert.equal(reads.length, 1)
  assert.equal(reads[0].path, '/mcps')
  assert.equal(reads[0].options.headers['X-UPH-Mask-Bearer'], '1')
  const latest = controller.refreshMcps()
  assert.equal(reads[0].options.signal.aborted, true)
  const rows = [{ name: 'latest', enabled: false }]
  await act(async () => { reads[1].resolve({ mcps: rows }); await latest })
  await act(async () => { reads[0].resolve({ mcps: [{ name: 'stale' }] }) })
  assert.equal(store.mcps, rows)
  controller.loadGlobalTools('user-mcp', 'latest')
  const pending = controller.refreshMcps()
  await act(() => testRenderer.unmount())
  assert.equal(toolSignal.aborted, true)
  assert.equal(reads[2].options.signal.aborted, true)
  reads[2].resolve({ mcps: [] })
  assert.equal(await pending, null)
  assert.equal(store.mcps, rows)
})

test('a fast MCP tab click joins the startup read and publishes groups once the host is ready', async () => {
  const reads = [], renders = []
  const store = { mcps: null, mcpView: { expandedServers: new Set() } }
  const host = { rows: [], initialPending: true }
  const { warmHubMcps, useMcpBrowser } = runInNewContext(source + '\n({warmHubMcps,useMcpBrowser})', {
    ...React, React, h: React.createElement, AbortController, setTimeout, clearTimeout, SESSION_STORE: store,
    GLOBAL_MCP_TOOLS_CACHE: {}, useHoverPreview: () => [null, () => {}, {}],
    useDshConnectors: () => host, useAutoMcpTools() {},
    groupMcpRows: () => ({ servers: [], plugins: [], official: [] }),
    McpOverview: () => { renders.push(store.mcps.length); return null },
    api: (path, options) => new Promise(resolve => reads.push({ path, options, resolve })),
  })
  const stop = warmHubMcps()
  let browser, renderer
  function Fixture() {
    browser = useMcpBrowser({ state: { plugins: [] }, view: { type: 'mcp' }, browseUnmountedRef: React.useRef(false) })
    return browser.renderMcpSurface()
  }
  try {
    assert.equal(reads[0].options.headers['X-UPH-Mask-Bearer'], '1')
    await act(async () => { renderer = create(React.createElement(Fixture)) })
    await browser.refreshMcps({ onOpen: true })
    assert.equal(reads.length, 1)
    stop()
    assert.equal(reads[0].options.signal.aborted, false, 'startup cleanup must not cancel the browser-owned request')
    await act(async () => { reads[0].resolve({ mcps: [{ name: 'server' }] }) })
    assert.deepEqual(renders, [])
    host.initialPending = false
    await act(() => renderer.update(React.createElement(Fixture)))
    assert.equal(renders[0], 1)
    host.initialPending = true
    await act(() => renderer.update(React.createElement(Fixture)))
    assert.equal(renderer.root.findAllByProps({ role: 'status' }).length, 0, 'a reconnect retains visible rows')
  } finally {
    await act(() => renderer?.unmount())
    stop()
  }
})

test('a warm list that lands between render and subscription survives a failed revalidation', async () => {
  const store = { mcps: null, mcpView: { expandedServers: new Set() } }
  const useBrowser = runInNewContext(source + '\nuseMcpBrowser', {
    ...React, React, AbortController, setTimeout, clearTimeout, SESSION_STORE: store, GLOBAL_MCP_TOOLS_CACHE: {},
    useHoverPreview: () => [null, () => {}, {}], useDshConnectors: () => ({ rows: [] }),
    groupMcpRows: () => ({}), useAutoMcpTools() {},
    api: async () => { throw new Error('revalidation failed') },
  })
  let renderer
  function Fixture() {
    const view = useBrowser({ state: { plugins: [] }, view: { type: 'browse' }, browseUnmountedRef: React.useRef(false) })
    React.useLayoutEffect(() => { store.mcps = [{ name: 'before-subscription' }] }, [])
    return view.showMcpTab ? 'MCP' : null
  }
  try {
    await act(async () => { renderer = create(React.createElement(Fixture)) })
    assert.equal(renderer.toJSON(), 'MCP')
  } finally { await act(() => renderer?.unmount()) }
})

test('opening MCP can recover when the joined startup read fails before the host is ready', async () => {
  const store = { mcps: null, mcpView: { expandedServers: new Set() } }
  let rejectBoot, browser, renderer
  let available = false
  const boot = new Promise((_, reject) => { rejectBoot = reject })
  const { warmHubMcps, useMcpBrowser } = runInNewContext(source + '\n({warmHubMcps,useMcpBrowser})', {
    ...React, React, AbortController, setTimeout, clearTimeout, SESSION_STORE: store, GLOBAL_MCP_TOOLS_CACHE: {},
    useHoverPreview: () => [null, () => {}, {}], useDshConnectors: () => ({ rows: [] }),
    groupMcpRows: () => ({}), useAutoMcpTools() {},
    api: () => available ? Promise.resolve({ mcps: [{ name: 'recovered' }] }) : boot,
  })
  const stop = warmHubMcps()
  function Fixture() {
    browser = useMcpBrowser({ state: { plugins: [] }, view: { type: 'mcp' }, browseUnmountedRef: React.useRef(false) })
    return null
  }
  try {
    await act(async () => { renderer = create(React.createElement(Fixture)) })
    await browser.refreshMcps({ onOpen: true })
    available = true
    await act(async () => { rejectBoot(new Error('host starting')) })
    assert.equal(store.mcps?.[0]?.name, 'recovered')
  } finally {
    await act(() => renderer?.unmount())
    stop()
  }
})

// Render the real controller and row actions. Only the surrounding DSH host is stubbed.
async function renderPluginConnectors(t, plugins, options = {}) {
  const calls = []
  const state = { plugins }
  let browser, renderer
  const useBrowser = runInNewContext(source + '\nuseMcpBrowser', {
    ...React, React, h: React.createElement, AbortController,
    SESSION_STORE: { mcps: [], mcpView: { expandedServers: new Set() } },
    GLOBAL_MCP_TOOLS_CACHE: {}, useHoverPreview: () => [null, () => {}, {}],
    useDshConnectors: () => ({ rows: [] }),
    groupMcpRows: (_, __, rows, query) => ({ official: [], servers: [], plugins: rows.filter(r => r.owner.includes(query)) }),
    useAutoMcpTools() {}, markMcpRefreshCooldown() {}, bumpMcpToolsSeq() {},
    runWithConcurrency: (targets, _, load) => Promise.all(targets.map(load)),
    runMcpToolsLoad: options.load, MCP_TOOLS_MANUAL_CONCURRENCY: 2,
    McpOverview: ({ pluginRows }) => React.createElement('section', null, pluginRows),
    IconSettings: () => null, IconArrow: () => null,
    McpDiscoveryStatus: ({ expanded, onExpand }) => React.createElement('button', { 'aria-expanded': expanded, onClick: onExpand }, 'Tools'),
    PluginIcon: ({ plugin }) => React.createElement('i', { 'data-owner': plugin.name }),
    api: async (path, options) => {
      if (path === '/mcps') return { mcps: [] }
      calls.push([path, options.json])
      return { ok: true }
    },
  })
  function Fixture() {
    browser = useBrowser({ state, view: { type: 'mcp' }, browseUnmountedRef: React.useRef(false),
      refreshState: options.refresh || (async () => {}), showToast: options.toast || assert.fail, openManage: options.openManage, setIsRefreshing() {} })
    return browser.renderMcpSurface()
  }
  await act(async () => { renderer = create(React.createElement(Fixture)) })
  t.after(async () => { await act(() => renderer.unmount()) })
  return {
    calls, get browser() { return browser },
    get rows() { return renderer.root.findByType('section').children },
    change: async plugins => {
      state.plugins = plugins
      await act(() => renderer.update(React.createElement(Fixture)))
    },
  }
}

function owner(name, groupKey, enabled = false, extra = {}) {
  return { name, displayName: 'Plugin ' + name, enabled: true,
    connectors: [{ name: 'shared', type: 'http', enabled, connected: enabled, groupKey, ...extra }] }
}

test('plugin connectors stay flat with their own icon, connector name and independent controls', async t => {
  const waiting = owner('alpha', 'same'), active = owner('beta', 'same', true)
  const opened = []
  const view = await renderPluginConnectors(t, [waiting, active, owner('other', 'distinct', true)], {
    openManage: (record, _, tab) => opened.push([record.name, tab]),
  })
  assert.equal(view.rows.length, 3)
  const [alpha, beta, other] = view.rows
  for (const [i, name] of ['alpha', 'beta', 'other'].entries()) {
    const row = view.rows[i]
    assert.equal(row.props['aria-label'], 'Plugin ' + name + ' 的 shared')
    const icon = row.findByProps({ className: 'cpm-connector-owner-icon' })
    assert.equal(icon.findByType('i').props['data-owner'], name)
    assert.equal(icon.props.title, undefined)
    assert.equal(icon.props.onMouseEnter, undefined)
    assert.deepEqual(row.findAllByType('span').flatMap(s => s.children.filter(c => typeof c === 'string')), ['shared', 'http'])
    row.props.onClick({ target: { closest: () => null } })
  }
  assert.deepEqual(opened, [['alpha', 'connectors'], ['beta', 'connectors'], ['other', 'connectors']])
  const click = async node => act(async () => { await node.props.onClick({ stopPropagation() {} }) })
  const tools = row => row.findByProps({ children: 'Tools' })
  await click(tools(beta))
  assert.equal(tools(beta).props['aria-expanded'], true)
  assert.equal(tools(other).props['aria-expanded'], false)
  await click(beta.findByProps({ 'aria-label': '编辑 MCP 配置 shared' }))
  assert.equal(view.browser.editMcpOwner, 'beta')
  await click(alpha.findByProps({ 'aria-label': '编辑 MCP 配置 shared' }))
  assert.equal(view.browser.editMcpOwner, 'alpha')
  await click(alpha.findByProps({ 'aria-label': '启用' }))
  assert.deepEqual(JSON.parse(JSON.stringify(view.calls)), [['/plugins/alpha/connectors/shared/toggle', { enabled: true }]])
  await view.change([waiting, owner('beta', 'changed', true)])
  assert.equal(view.rows.length, 2)
  await view.change([waiting])
  assert.equal(view.rows.length, 1)
  assert.equal(view.rows[0].findByType('i').props['data-owner'], 'alpha')
})

test('disabled and unverified sources have direct switches while expired credentials still require login', async t => {
  const view = await renderPluginConnectors(t, [
    owner('beta', 'same'), owner('alpha', 'same'),
    owner('unverified-1'), owner('unverified-2'), owner('expired', 'same', false, { authExpired: true }),
  ])
  assert.equal(view.rows.length, 5)
  for (const row of view.rows.slice(0, 4)) assert.equal(row.findAllByProps({ 'aria-label': '启用' }).length, 1)
  await act(() => view.rows[4].findByProps({ 'aria-label': '重新登录 shared' }).props.onClick())
  assert.equal(view.browser.editMcpOwner, 'expired')
  assert.equal(view.calls.length, 0)
  await act(() => view.browser.setMcpQuery('alpha'))
  assert.equal(view.rows.length, 1)
  assert.equal(view.rows[0].findByType('i').props['data-owner'], 'alpha')
  await act(() => view.rows[0].findByProps({ 'aria-label': '编辑 MCP 配置 shared' }).props.onClick())
  assert.equal(view.browser.editMcpOwner, 'alpha')
})

test('refresh cancellation during reconciliation is silent and matching owner labels do not repeat', async t => {
  const plugins = [{ ...owner('shared', 'same', true), displayName: 'shared' }]
  const notices = []
  let reads = 0
  const view = await renderPluginConnectors(t, plugins, {
    load: async () => ({ ok: true }),
    refresh: async () => {
      if (++reads === 2) throw new DOMException('Cancelled', 'AbortError')
      return { plugins }
    },
    toast: title => notices.push(title),
  })
  await act(() => view.browser.refreshMcpView())
  assert.equal(reads, 2)
  assert.deepEqual(notices, [])
  assert.equal(view.rows[0].props['aria-label'], 'shared')
})

test('manual MCP refresh reconciles plugin rows after a rejected handshake and identifies its owner', async t => {
  const plugins = [owner('alpha', 'same', true), owner('beta', 'same', true)]
  let rejected = false, reconciled = false
  const notices = []
  const view = await renderPluginConnectors(t, plugins, {
    load: async ({owner}) => {
      if (owner === 'alpha') return { ok: true }
      rejected = true
      return { ok: false, error: '403' }
    },
    refresh: async () => {
      if (rejected) reconciled = true
      return { plugins }
    },
    toast: (title, detail) => notices.push(detail),
  })
  await act(() => view.browser.refreshMcpView())
  assert.ok(reconciled)
  assert.match(notices.at(-1), /beta/i)
})
