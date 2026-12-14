import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { tmpdir } from 'node:os'
import vm from 'node:vm'
import { parse } from 'acorn'

const root = mkdtempSync(join(tmpdir(), 'uph-mcp-auto-refresh-'))
const prevHome = process.env.DSH_HOME
const prevProfile = process.env.DSH_PROFILE
process.env.DSH_HOME = join(root, 'dsh')
process.env.DSH_PROFILE = 'desktop'

after(() => {
  if (prevHome === undefined) delete process.env.DSH_HOME
  else process.env.DSH_HOME = prevHome
  if (prevProfile === undefined) delete process.env.DSH_PROFILE
  else process.env.DSH_PROFILE = prevProfile
  rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
})

const store = await import('../src/store.js')
const install = await import('../src/install.js')

const clientSource = readFileSync(new URL('../client/client.js', import.meta.url), 'utf8')
const clientAst = parse(clientSource, { ecmaVersion: 'latest', sourceType: 'script' })

function extractFunctions(source, ast) {
  const found = new Map()
  function walk(node) {
    if (!node || typeof node !== 'object') return
    if (node.type === 'FunctionDeclaration' && node.id?.name) {
      found.set(node.id.name, source.slice(node.start, node.end))
    }
    for (const value of Object.values(node)) {
      for (const child of Array.isArray(value) ? value : [value]) walk(child)
    }
  }
  walk(ast)
  return found
}

const clientFns = extractFunctions(clientSource, clientAst)

function writeJson(file, data) {
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, JSON.stringify(data, null, 2), 'utf8')
}

function mockHttpMcpFetch(getTools) {
  return async (_url, init = {}) => {
    const raw = typeof init.body === 'string' ? init.body : ''
    if (!raw) return new Response(null, { status: 202 })
    const { id, method } = JSON.parse(raw)
    if (method === 'notifications/initialized') return new Response(null, { status: 202 })
    const result = method === 'initialize'
      ? { protocolVersion: '2025-03-26', capabilities: { tools: {} }, serverInfo: { name: 'fixture-mcp', version: '1.0.0' } }
      : { tools: getTools() }
    return Response.json({ jsonrpc: '2.0', id, result })
  }
}

function setupClientHarness(t, { initialCache = {}, fetchHandler }) {
  const req = createRequire(import.meta.url)
  const React = req('react')
  const TestRenderer = req('react-test-renderer')
  const { act } = TestRenderer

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

  const storage = new Map()
  storage.set('cpm_mcp_tools_cache_v1', JSON.stringify(initialCache))
  const dispatchedEvents = []

  let loadedModule = null
  const mockEl = () => ({
    id: '', textContent: '', style: {}, children: [], classList: { contains: () => false, add() {}, remove() {} },
    setAttribute() {}, getAttribute: () => null, appendChild() {}, removeChild() {}, remove() {},
    contains: () => false, closest: () => null, querySelector: () => null, querySelectorAll: () => [], focus() {},
    addEventListener() {}, removeEventListener() {},
    getBoundingClientRect: () => ({ left: 0, right: 100, top: 0, bottom: 20, width: 100, height: 20 }),
    scrollTop: 0, scrollLeft: 0, scrollWidth: 0, scrollHeight: 0, clientWidth: 1000, clientHeight: 1000, parentElement: null,
  })
  const mockDoc = {
    getElementById: () => null, createElement: mockEl, head: { appendChild() {}, querySelectorAll: () => [] },
    body: mockEl(), documentElement: mockEl(), querySelector: () => null, querySelectorAll: () => [],
    addEventListener() {}, removeEventListener() {},
    dispatchEvent(event) { dispatchedEvents.push(event?.type || String(event)) },
  }
  const mockWin = {
    fetch: fetchHandler,
    __ModuleLoader__: { load: (def) => { loadedModule = def } },
    addEventListener() {}, removeEventListener() {},
    getComputedStyle: () => ({ backgroundColor: '', color: '' }),
    matchMedia: () => ({ matches: false }),
    setTimeout, clearTimeout,
  }

  setTempGlobal('window', mockWin)
  setTempGlobal('document', mockDoc)
  setTempGlobal('localStorage', {
    getItem: (k) => (storage.has(k) ? storage.get(k) : null),
    setItem: (k, v) => { storage.set(k, String(v)) },
    removeItem: (k) => { storage.delete(k) },
  })
  setTempGlobal('MutationObserver', class { observe() {} disconnect() {} })
  setTempGlobal('ResizeObserver', class { observe() {} disconnect() {} })
  setTempGlobal('IntersectionObserver', class { observe() {} disconnect() {} })
  setTempGlobal('requestAnimationFrame', (cb) => setTimeout(() => cb(Date.now()), 0))
  setTempGlobal('cancelAnimationFrame', (id) => clearTimeout(id))
  setTempGlobal('Event', class { constructor(type) { this.type = type } })
  setTempGlobal('Image', class { constructor() { this.onload = null; this.onerror = null } set src(_) {} })
  setTempGlobal('matchMedia', mockWin.matchMedia)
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
  assert.equal(typeof MainSection, 'function')

  return { React, TestRenderer, act, MainSection, mockCtx, mockEl, storage, dispatchedEvents }
}

test('backend cacheConnectorTools skips rewriting .mcp-tools-state.json when tools are unchanged', async (t) => {
  const previousFetch = globalThis.fetch
  t.after(() => { globalThis.fetch = previousFetch })
  let currentTools = [{ name: 'alpha', description: 'Alpha tool', inputSchema: { type: 'object' } }]
  globalThis.fetch = mockHttpMcpFetch(() => currentTools)

  writeJson(store.statePath(), { sources: [], plugins: [], userMcps: [] })
  const cfg = install.userMcpConfig('http-cache-check', { transport: 'http', url: 'https://mcp.cache-test.local/mcp' })
  const probe = await install.probeConnectorAuth('user-mcp', 'http-cache-check', cfg)
  assert.equal(probe.ok, true, probe.error)
  const saved = install.saveConnectorAuth('user-mcp', 'http-cache-check', cfg, { probe })
  assert.equal(saved.ok, true)

  const stateFile = join(store.dshHome(), '.mcp-tools-state.json')
  const past = new Date(Date.now() - 10_000)
  utimesSync(stateFile, past, past)
  const beforeMtime = statSync(stateFile).mtimeMs

  const unchangedRes = await install.fetchConnectorTools('user-mcp', 'http-cache-check', true)
  assert.equal(unchangedRes.ok, true)
  assert.deepEqual(unchangedRes.tools.map((x) => x.name), ['alpha'])
  assert.equal(statSync(stateFile).mtimeMs, beforeMtime, 'unchanged tools must not rewrite .mcp-tools-state.json')

  currentTools = [
    { name: 'alpha', description: 'Alpha tool', inputSchema: { type: 'object' } },
    { name: 'beta', description: 'Beta tool', inputSchema: { type: 'object' } },
  ]
  const updatedRes = await install.fetchConnectorTools('user-mcp', 'http-cache-check', true)
  assert.equal(updatedRes.ok, true)
  assert.deepEqual(updatedRes.tools.map((x) => x.name), ['alpha', 'beta'])
  assert.notEqual(statSync(stateFile).mtimeMs, beforeMtime, 'changed tools must update .mcp-tools-state.json')
  const persisted = JSON.parse(readFileSync(stateFile, 'utf8'))
  assert.deepEqual(persisted['user-mcp::http-cache-check'].cachedTools.map((x) => x.name), ['alpha', 'beta'])
})

test('McpDiscoveryStatus excludes deleted/renamed tools from disabled count while preserving valid ones', () => {
  const component = clientFns.get('McpDiscoveryStatus')
  assert.ok(component)
  const context = { h: (type, props, ...children) => ({ type, props: props || {}, children }), IconArrow: () => null }
  vm.runInNewContext(component + '\nglobalThis.status = McpDiscoveryStatus', context)

  const ghostOnly = context.status({
    info: { tools: [{ name: 'new_tool_a' }, { name: 'new_tool_b' }], disabledTools: ['deleted_old_tool'] },
  })
  const textGhost = JSON.stringify(ghostOnly)
  assert.equal(ghostOnly.children[0].children[0], '2 tools')
  assert.doesNotMatch(textGhost, /disabled/)

  const mixed = context.status({
    info: { tools: [{ name: 'keep_on' }, { name: 'keep_off' }], disabledTools: ['keep_off', 'deleted_old_tool'] },
  })
  const textMixed = JSON.stringify(mixed)
  assert.equal(mixed.children[0].children[0], '1 tool (1 disabled)')
  assert.match(textMixed, /\(1 disabled\)/)
})

test('plugin OAuth timeouts offer retry and preserve the working sign-in', async t => {
  const connector = { name: 'hyperframes', type: 'http', url: 'https://fixture.test/mcp', oauth: 'auto_register', configured: true, oauthAuthenticated: true }
  const probes = []
  const response = body => ({ ok: true, status: 200, json: async () => body })
  const h = setupClientHarness(t, { fetchHandler: async (url, opts) => {
    if (url.endsWith('/state')) return response({
      sources: [{ id: 'official', name: 'Official', builtin: true }],
      plugins: [{ name: 'fixture', sourceId: 'official', installed: true, enabled: true, connectors: [connector] }],
    })
    if (url.endsWith('/toggle')) return response({ ok: false, timedOut: true, stage: 'initialize', error: 'MCP 初始化超时（8 秒）' })
    if (url.endsWith('/verify')) {
      probes.push(JSON.parse(opts.body))
      return response(probes.length === 1
        ? { ok: false, timedOut: true, stage: 'initialize', message: 'MCP 初始化超时（8 秒）' }
        : { ok: true, toolsCount: 27 })
    }
    return response({ ok: true, groups: [], plugins: [], mcps: [] })
  } })
  let renderer
  await h.act(async () => {
    renderer = h.TestRenderer.create(ReactCreate(h, h.MainSection, { ctx: h.mockCtx }), { createNodeMock: h.mockEl })
    await new Promise(resolve => setTimeout(resolve, 30))
  })
  try {
    const button = label => renderer.root.findAll(n => n.type === 'button' && (n.children.includes(label) || n.props['aria-label'] === label || n.findAll(c => c.children?.includes?.(label)).length))[0]
    const click = label => h.act(async () => { assert.ok(button(label), label); await button(label).props.onClick() })
    await click('MCP')
    await click('启用')
    assert.ok(button('重试'), 'enable timeout leaves a retry on the row')
    await click('编辑 MCP 配置 hyperframes')
    await click('测试连接')
    assert.ok(!button('登录并连接'))
    const footer = renderer.root.findByProps({ className: 'cpm-mcp-footer' })
    await h.act(async () => { await footer.find(n => n.type === 'button' && n.children.includes('重试')).props.onClick() })
    assert.deepEqual(probes.map(p => p.probeOnly), [true, true])
    assert.ok(button('测试连接'))
  } finally {
    await h.act(async () => renderer.unmount())
  }
})

test('a saved custom OAuth secret does not force a second login when activation times out', async t => {
  const connector = { name: 'custom', type: 'http', url: 'https://fixture.test/mcp', oauth: 'custom', oauthClientId: 'fixture' }
  const response = body => ({ ok: true, status: 200, json: async () => body })
  const calls = []
  const h = setupClientHarness(t, { fetchHandler: async (url, opts) => {
    if (url.endsWith('/state')) return response({
      sources: [{ id: 'official', name: 'Official', builtin: true }],
      plugins: [{ name: 'fixture', sourceId: 'official', installed: true, enabled: true, connectors: [connector] }],
    })
    if (url.endsWith('/verify') || url.endsWith('/auth')) {
      calls.push([url.split('/').pop(), JSON.parse(opts.body).oauthClientSecret])
      return response(url.endsWith('/verify') ? { ok: true } : { ok: false, timedOut: true, error: 'MCP 初始化超时' })
    }
    return response({ ok: true, groups: [], plugins: [], mcps: [] })
  } })
  let renderer
  await h.act(async () => {
    renderer = h.TestRenderer.create(ReactCreate(h, h.MainSection, { ctx: h.mockCtx }), { createNodeMock: h.mockEl })
    await new Promise(resolve => setTimeout(resolve, 30))
  })
  try {
    const button = label => renderer.root.findAll(n => n.type === 'button' && (n.props['aria-label'] === label || n.children.includes(label) || n.findAll(c => c.children?.includes?.(label)).length))[0]
    const click = label => h.act(async () => { assert.ok(button(label), label); await button(label).props.onClick() })
    await click('MCP')
    await click('编辑 MCP 配置 custom')
    await h.act(async () => renderer.root.find(n => n.type === 'input' && n.props.id?.endsWith('-oauthClientSecret')).props.onChange({ target: { value: 'test-secret' } }))
    await click('登录并连接')
    assert.equal(button('重试')?.props.disabled, false)
    assert.ok(!button('登录并连接'))
    await click('重试')
    assert.deepEqual(calls.map(([route]) => route), ['verify', 'auth', 'auth'])
    assert.equal(calls.at(-1)[1], '')
  } finally { await h.act(async () => renderer.unmount()) }
})

test('a late HTTP challenge cannot override the current plugin auth choice or URL', async t => {
  const connector = { name: 'remote', type: 'http', url: 'https://fixture.test/mcp', oauth: 'none', configured: false, authHint: 'discover' }
  const response = body => ({ ok: true, status: 200, json: async () => body })
  let respond
  const h = setupClientHarness(t, { fetchHandler: async url => {
    if (url.endsWith('/state')) return response({
      sources: [{ id: 'official', name: 'Official', builtin: true }],
      plugins: [{ name: 'fixture', sourceId: 'official', installed: true, enabled: true, connectors: [connector] }],
    })
    if (url.endsWith('/auth')) return new Promise(resolve => { respond = () => resolve(response({ ok: false, authHint: 'bearer', error: 'HTTP 401' })) })
    if (url.endsWith('/verify')) return response({ ok: false, authHint: 'auto_register', status: 401 })
    return response({ ok: true, groups: [], plugins: [], mcps: [] })
  } })
  let renderer
  await h.act(async () => {
    renderer = h.TestRenderer.create(ReactCreate(h, h.MainSection, { ctx: h.mockCtx }), { createNodeMock: h.mockEl })
    await new Promise(resolve => setTimeout(resolve, 30))
  })
  try {
    const button = label => renderer.root.findAll(n => n.type === 'button' && (n.props['aria-label'] === label || n.children.includes(label) || n.findAll(c => c.children?.includes?.(label)).length))[0]
    const auth = () => renderer.root.find(n => n.props.options?.some?.(o => o.value === 'bearer'))
    await h.act(async () => button('MCP').props.onClick())
    for (const change of ['mode', 'url']) {
      await h.act(async () => button('编辑 MCP 配置 remote').props.onClick())
      let pending
      await h.act(async () => { pending = button('保存并启用').props.onClick() })
      await h.act(async () => {
        if (change === 'mode') auth().props.onChange('none')
        else renderer.root.findByProps({ value: connector.url }).props.onChange({ target: { value: 'https://different.test/mcp' } })
      })
      await h.act(async () => { respond(); await pending })
      assert.equal(auth().props.value, 'none', change)
      await h.act(async () => button('测试连接').props.onClick())
      assert.equal(auth().props.value, change === 'mode' ? 'none' : 'auto_register')
      await h.act(async () => renderer.root.findByProps({className:'cpm-mcp-close-top'}).props.onClick())
    }
  } finally { await h.act(async () => renderer.unmount()) }
})

test('expired OAuth turns the MCP off and both row controls show the sign-in prompt', async (t) => {
  const connector = { name: 'exa', type: 'http', url: 'https://fixture.test/mcp', oauth: 'auto_register', enabled: true, connected: true, oauthAuthenticated: true }
  const toggleRequests = []
  const response = (body) => ({ ok: true, status: 200, json: async () => body })
  const h = setupClientHarness(t, {
    initialCache: { 'exa::exa': { tools: [{ name: 'old_search' }], disabledTools: [] } },
    fetchHandler: async (url) => {
      const path = new URL(String(url), 'http://localhost').pathname
      if (path.endsWith('/state')) return response({
        sources: [{ id: 'official', name: 'Official', builtin: true }],
        plugins: [{ name: 'exa', sourceId: 'official', installed: true, enabled: true, connectors: [connector] }],
      })
      if (path.endsWith('/mcps')) return response({ mcps: [{ ...connector, name: 'personal', transport: 'http', enabled: false, oauthAuthenticated: false, authExpired: true }] })
      if (path.endsWith('/tools')) return response({ ok: false, authExpired: true, tools: [], disabledTools: [] })
      if (path.endsWith('/toggle')) toggleRequests.push(path)
      return response({ ok: true, groups: [], plugins: [] })
    },
  })
  let renderer
  await h.act(async () => {
    renderer = h.TestRenderer.create(ReactCreate(h, h.MainSection, { ctx: h.mockCtx }), { createNodeMock: h.mockEl })
    await new Promise((resolve) => setTimeout(resolve, 30))
  })
  try {
    const findButton = (predicate) => renderer.root.findAll(node => node.type === 'button' && predicate(node))[0]
    const mcpTab = findButton(node => node.findAll(child => child.children?.includes?.('MCP')).length > 0)
    await h.act(async () => { mcpTab.props.onClick(); await new Promise((resolve) => setTimeout(resolve, 30)) })

    const exaToggle = findButton(node => node.props['aria-label'] === '重新登录 exa')
    assert.ok(renderer.root.findAll(node => node.children.includes('登录凭证已过期')).length >= 2)
    const personalToggle = findButton(node => node.props['aria-label'] === '重新登录 personal')
    assert.equal(exaToggle?.props.className, 'cpm-toggle')
    assert.equal(personalToggle?.props.className, 'cpm-toggle')
    assert.equal(findButton(node => node.props.className === 'cpm-mcp-expand'), undefined)

    const exaGear = exaToggle.parent.findByProps({ 'aria-label': '编辑 MCP 配置 exa' })
    for (const trigger of [exaToggle, exaGear, personalToggle]) {
      await h.act(async () => { await trigger.props.onClick() })
      const footer = renderer.root.findByProps({ className: 'cpm-mcp-footer-main' })
      assert.ok(footer.findAll(node => node.type === 'span' && node.props.role === 'status' && node.children.includes('凭证已过期，请重新登录')).length)
      assert.equal(findButton(node => node.children.includes('登录并连接'))?.props.disabled, false)
      assert.equal(findButton(node => node.children.includes('保存并启用'))?.props.disabled, true)
      await h.act(async () => { findButton(node => node.props.className === 'cpm-mcp-close-top').props.onClick() })
    }
    assert.deepEqual(toggleRequests, [])
  } finally {
    await h.act(async () => renderer.unmount())
  }
})

test('runWithConcurrency and createMcpRefreshQueue bound concurrency, deduplicate keys, and cancel pending work', async () => {
  const runnerSrc = clientFns.get('runWithConcurrency')
  const queueSrc = clientFns.get('createMcpRefreshQueue')
  assert.ok(runnerSrc && queueSrc)
  const ctx = {}
  vm.runInNewContext(`${runnerSrc}\n${queueSrc}\nglobalThis.runWithConcurrency = runWithConcurrency\nglobalThis.createMcpRefreshQueue = createMcpRefreshQueue`, ctx)

  let inFlight = 0
  let maxInFlight = 0
  const output = await ctx.runWithConcurrency([1, 2, 3, 4, 5], 2, async (n) => {
    inFlight++
    maxInFlight = Math.max(maxInFlight, inFlight)
    await new Promise((r) => setTimeout(r, 15))
    inFlight--
    return n * 10
  })
  assert.equal(maxInFlight, 2)
  assert.deepEqual([...output], [10, 20, 30, 40, 50])

  const queue = ctx.createMcpRefreshQueue(2)
  const executed = []
  let releaseFirst
  const firstGate = new Promise((r) => { releaseFirst = r })

  assert.equal(queue.enqueue('a', async () => { executed.push('a-start'); await firstGate; executed.push('a-end') }), true)
  assert.equal(queue.enqueue('a', async () => { executed.push('a-dup') }), false)
  assert.equal(queue.enqueue('b', async () => { executed.push('b-start'); await firstGate }), true)
  assert.equal(queue.enqueue('c', async () => { executed.push('c-should-be-cleared') }), true)
  assert.equal(queue.enqueue('c', async () => { executed.push('c-dup') }), false)

  await new Promise((r) => setTimeout(r, 10))
  assert.deepEqual(executed, ['a-start', 'b-start'])
  queue.clearPending()
  releaseFirst()
  await new Promise((r) => setTimeout(r, 20))
  assert.deepEqual(executed, ['a-start', 'b-start', 'a-end'])

  queue.dispose()
  assert.equal(queue.enqueue('d', async () => { executed.push('d-after-dispose') }), false)
})

test('opening panel silently background-refreshes enabled MCPs with 60s cooldown, handles stdio toggle-on, and scopes topbar refresh to MCP tab', { timeout: 20000 }, async (t) => {
  let fakeNow = 1_000_000
  const RealDateNow = Date.now
  Date.now = () => fakeNow
  t.after(() => { Date.now = RealDateNow })

  let userStdioEnabled = true
  let exaConnEnabled = true
  let userStdioTools = [{ name: 'old_user_tool' }, { name: 'new_user_tool' }]
  let pluginExaTools = [{ name: 'exa_search' }, { name: 'exa_crawl' }]
  let serverCachedUserTools = [{ name: 'old_user_tool' }]
  let serverCachedExaTools = [{ name: 'exa_search' }]
  let marketRefreshCalls = 0
  const freshRequests = []
  let failFreshFor = new Set()
  let deferUserFresh = null

  const buildPlugins = () => [{
    name: 'exa',
    sourceId: 'official',
    displayName: 'Exa',
    description: 'Search',
    installed: true,
    enabled: true,
    installedAt: 1,
    skills: [],
    commands: [],
    agents: [],
    hooks: [],
    lspServers: [],
    connectors: [
      { name: 'exa', type: 'http', url: 'https://mcp.exa.ai/mcp', configured: true, enabled: exaConnEnabled, connected: exaConnEnabled, pending: false },
      { name: 'off-conn', type: 'stdio', command: 'node', configured: true, enabled: false, connected: false, pending: false },
    ],
  }]

  const buildMcps = () => [
    { name: 'user-stdio', transport: 'stdio', command: 'node', args: ['srv.js'], enabled: userStdioEnabled },
    { name: 'user-off', transport: 'stdio', command: 'node', args: ['off.js'], enabled: false },
  ]

  const fetchHandler = async (url, opts = {}) => {
    const u = String(url)
    if (u.endsWith('/state')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          sources: [{ id: 'official', name: 'Official', url: 'https://example.com/official.git', builtin: true, pluginCount: 1 }],
          plugins: buildPlugins(),
        }),
      }
    }
    if (u.includes('/market?')) {
      return { ok: true, status: 200, json: async () => ({ plugins: [{ name: 'exa', sourceId: 'official', displayName: 'Exa', description: 'Search', skills: [] }] }) }
    }
    if (u.endsWith('/market/refresh')) {
      marketRefreshCalls += 1
      return { ok: true, status: 200, json: async () => ({ plugins: [{ name: 'exa', sourceId: 'official', displayName: 'Exa', description: 'Search', skills: [] }] }) }
    }
    if (u.endsWith('/mcps')) {
      return { ok: true, status: 200, json: async () => ({ mcps: buildMcps() }) }
    }
    if (u.endsWith('/mcps/toggle')) {
      const body = JSON.parse(opts.body || '{}')
      if (body.name === 'user-stdio') userStdioEnabled = body.enabled !== false
      return { ok: true, status: 200 }
    }
    if (u.endsWith('/plugins/exa/connectors/exa/toggle')) {
      const body = JSON.parse(opts.body || '{}')
      exaConnEnabled = body.enabled !== false
      return { ok: true, status: 200, json: async () => ({ ok: true, plugin: buildPlugins()[0] }) }
    }
    if (u.endsWith('/tool-call-icons')) return { ok: true, status: 200, json: async () => ({ groups: [] }) }
    if (u.includes('/tools')) {
      const isFresh = u.includes('?fresh=1')
      const isUser = u.includes('/mcps/user-stdio/')
      const isPlugin = u.includes('/plugins/exa/connectors/exa/')
      const targetKey = isUser ? 'user-mcp::user-stdio' : (isPlugin ? 'exa::exa' : u)
      if (isFresh) freshRequests.push(targetKey)
      if (isFresh && isUser && deferUserFresh) {
        await deferUserFresh
      }
      if (isFresh && failFreshFor.has(targetKey)) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            ok: true,
            stale: true,
            message: 'Connection refused',
            tools: isUser ? serverCachedUserTools : serverCachedExaTools,
            disabledTools: [],
          }),
        }
      }
      if (isFresh) {
        if (isUser) serverCachedUserTools = userStdioTools
        if (isPlugin) serverCachedExaTools = pluginExaTools
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({
          ok: true,
          tools: isUser ? serverCachedUserTools : serverCachedExaTools,
          disabledTools: [],
        }),
      }
    }
    return { ok: true, status: 200, json: async () => ({ ok: true }) }
  }

  const h = setupClientHarness(t, {
    initialCache: {
      'user-mcp::user-stdio': { tools: [{ name: 'old_user_tool' }], disabledTools: [] },
      'user-mcp::user-off': { tools: [{ name: 'off_tool' }], disabledTools: [] },
      'exa::exa': { tools: [{ name: 'exa_search' }], disabledTools: [] },
      'exa::off-conn': { tools: [{ name: 'off_conn_tool' }], disabledTools: [] },
    },
    fetchHandler,
  })

  // 1. Mount panel on Marketplace tab -> background refreshes enabled MCPs only, dispatches branding event for changed plugin tools
  let renderer
  await h.act(async () => {
    renderer = h.TestRenderer.create(ReactCreate(h, h.MainSection, { ctx: h.mockCtx }), { createNodeMock: () => h.mockEl() })
    await new Promise((r) => setTimeout(r, 60))
  })
  try {
    assert.deepEqual(
      [...freshRequests].sort(),
      ['exa::exa', 'user-mcp::user-stdio'],
      'opening panel must silently refresh enabled user and plugin MCPs and skip disabled ones',
    )
    assert.equal(
      h.dispatchedEvents.filter((e) => e === 'uph-mcp-branding-changed').length,
      1,
      'changing plugin MCP tool list must notify chat branding',
    )

    // Switch to MCP tab -> sees updated tools immediately; within 60s cooldown no duplicate ?fresh=1
    const mcpTabBtn = h.TestRenderer && renderer.root.findAll((n) => n.type === 'button' && n.findAll((c) => c.children?.includes?.('MCP')).length > 0)[0]
    assert.ok(mcpTabBtn)
    await h.act(async () => {
      mcpTabBtn.props.onClick()
      await new Promise((r) => setTimeout(r, 30))
    })
    assert.equal(freshRequests.length, 2, 'switching to MCP tab within 60s cooldown must not re-probe')
    const expandBtns = renderer.root.findAll((n) => n.type === 'button' && n.props.className === 'cpm-mcp-expand')
    assert.equal(expandBtns.length, 2)
    assert.match(JSON.stringify(renderer.toJSON()), /"2 tools"/)

    // Expand user-stdio tools panel so we can verify no flicker/collapse during refreshes
    await h.act(async () => {
      expandBtns[0].props.onClick({ stopPropagation() {} })
      await new Promise((r) => setTimeout(r, 20))
    })
    assert.equal(renderer.root.findAll((n) => n.props.className === 'cpm-mcp-tools-panel').length, 1)

    // 2. Unmount and remount within 60s -> cooldown prevents re-probe
    await h.act(async () => { renderer.unmount() })
    fakeNow += 30_000
    await h.act(async () => {
      renderer = h.TestRenderer.create(ReactCreate(h, h.MainSection, { ctx: h.mockCtx }), { createNodeMock: () => h.mockEl() })
      await new Promise((r) => setTimeout(r, 50))
    })
    assert.equal(freshRequests.length, 2, 'reopening panel within 60s cooldown must skip ?fresh=1')

    // 3. Advance past 60s, fail background refresh silently (no warning/error rendered, old cache kept)
    await h.act(async () => { renderer.unmount() })
    fakeNow += 65_000
    failFreshFor = new Set(['exa::exa'])
    await h.act(async () => {
      renderer = h.TestRenderer.create(ReactCreate(h, h.MainSection, { ctx: h.mockCtx }), { createNodeMock: () => h.mockEl() })
      await new Promise((r) => setTimeout(r, 50))
    })
    assert.equal(freshRequests.length, 4, 'reopening panel after 60s must refresh again')
    assert.equal(
      h.dispatchedEvents.filter((e) => e === 'uph-mcp-branding-changed').length,
      1,
      'unchanged tools or failed refreshes must not emit extra branding events',
    )
    const mcpTab2 = renderer.root.findAll((n) => n.type === 'button' && n.findAll((c) => c.children?.includes?.('MCP')).length > 0)[0]
    await h.act(async () => {
      mcpTab2.props.onClick()
      await new Promise((r) => setTimeout(r, 30))
    })
    const treeSilentFail = JSON.stringify(renderer.toJSON())
    assert.doesNotMatch(treeSilentFail, /刷新失败|Connection refused/, 'background refresh failure with cached tools must stay completely silent')

    // The expanded row survives reopening and background refresh.
    const expandBeforeManual = renderer.root.findAll((n) => n.type === 'button' && n.props.className === 'cpm-mcp-expand')[0]
    assert.equal(expandBeforeManual.props['aria-expanded'], true)

    // 4. Manual topbar refresh on MCP tab -> forces ?fresh=1 for all enabled MCPs, skips /market/refresh, preserves expanded list while loading, shows inline warning + Toast on partial failure
    let releaseDeferred
    deferUserFresh = new Promise((r) => { releaseDeferred = r })
    userStdioTools = [{ name: 'old_user_tool' }, { name: 'new_user_tool' }, { name: 'v3_tool' }]
    const topbarRefreshBtn = renderer.root.findAll((n) => n.type === 'button' && String(n.props.className || '').includes('cpm-icon-btn') && !n.props.title)[0]
    assert.ok(topbarRefreshBtn)

    const freshBeforeManual = freshRequests.length
    const marketBeforeManual = marketRefreshCalls
    let manualPromise
    await h.act(async () => {
      manualPromise = topbarRefreshBtn.props.onClick()
      await new Promise((r) => setTimeout(r, 20))
    })
    // While in-flight: old expanded panel stays open and no "正在解析工具" spinner replaces counts
    const inFlightTree = JSON.stringify(renderer.toJSON())
    assert.doesNotMatch(inFlightTree, /正在解析工具/)
    assert.equal(renderer.root.findAll((n) => n.props.className === 'cpm-mcp-tools-panel').length, 1)

    releaseDeferred()
    deferUserFresh = null
    await h.act(async () => {
      await manualPromise
      await new Promise((r) => setTimeout(r, 30))
    })
    assert.equal(marketRefreshCalls, marketBeforeManual, 'topbar refresh on MCP tab must NOT refresh marketplace')
    assert.deepEqual(
      freshRequests.slice(freshBeforeManual).sort(),
      ['exa::exa', 'user-mcp::user-stdio'],
      'topbar refresh on MCP tab must force refresh all enabled user + plugin MCPs even within cooldown',
    )
    const afterManualTree = JSON.stringify(renderer.toJSON())
    assert.match(afterManualTree, /"3 tools"/)
    assert.match(afterManualTree, /v3_tool/)
    assert.match(afterManualTree, /刷新失败，显示上次解析结果：Connection refused/, 'manual failure must show inline warning on failed row')
    assert.match(afterManualTree, /部分 MCP 刷新失败/, 'manual partial failure must show summary Toast')

    // 5. Toggling stdio MCP OFF -> ON bypasses 60s cooldown and triggers silent background ?fresh=1
    failFreshFor.clear()
    const freshBeforeToggle = freshRequests.length
    const userToggleBtn = renderer.root.findAll((n) => n.type === 'button' && String(n.props.className || '').includes('cpm-toggle'))[0]
    await h.act(async () => {
      await userToggleBtn.props.onClick()
      await new Promise((r) => setTimeout(r, 30))
    })
    assert.equal(userStdioEnabled, false)
    assert.equal(freshRequests.length, freshBeforeToggle, 'toggling OFF must not refresh')
    userStdioTools = [...userStdioTools, { name: 'v4_tool' }]
    const userToggleOnBtn = renderer.root.findAll((n) => n.type === 'button' && String(n.props.className || '').includes('cpm-toggle'))[0]
    await h.act(async () => {
      await userToggleOnBtn.props.onClick()
      await new Promise((r) => setTimeout(r, 50))
    })
    assert.equal(userStdioEnabled, true)
    assert.deepEqual(
      freshRequests.slice(freshBeforeToggle),
      ['user-mcp::user-stdio'],
      're-enabling stdio MCP must bypass 60s cooldown and background-refresh its tools',
    )
    assert.match(JSON.stringify(renderer.toJSON()), /"4 tools"/)

    // 5b. Toggling HTTP MCP OFF -> ON must NOT fire a duplicate ?fresh=1 (backend already probed on enable)
    const freshBeforeHttpToggle = freshRequests.length
    const allTogglesBeforeHttpOff = renderer.root.findAll((n) => n.type === 'button' && String(n.props.className || '').includes('cpm-toggle'))
    assert.equal(allTogglesBeforeHttpOff.length, 4)
    await h.act(async () => {
      await allTogglesBeforeHttpOff[2].props.onClick()
      await new Promise((r) => setTimeout(r, 30))
    })
    assert.equal(exaConnEnabled, false)
    const allTogglesBeforeHttpOn = renderer.root.findAll((n) => n.type === 'button' && String(n.props.className || '').includes('cpm-toggle'))
    await h.act(async () => {
      await allTogglesBeforeHttpOn[2].props.onClick()
      await new Promise((r) => setTimeout(r, 50))
    })
    assert.equal(exaConnEnabled, true)
    assert.equal(
      freshRequests.length,
      freshBeforeHttpToggle,
      're-enabling HTTP MCP must reuse backend enable probe via cooldown instead of double-probing ?fresh=1',
    )

    // 6. Switching back to Marketplace tab -> topbar refresh triggers /market/refresh and does NOT trigger MCP ?fresh=1
    const marketTabBtn = renderer.root.findAll((n) => n.type === 'button' && String(n.props.className || '').includes('cpm-tab') && n.findAll((c) => c.children?.includes?.('Official')).length > 0)[0]
    assert.ok(marketTabBtn)
    await h.act(async () => {
      marketTabBtn.props.onClick({ detail: 0 })
      await new Promise((r) => setTimeout(r, 20))
    })
    const freshBeforeMarketBtn = freshRequests.length
    const marketBeforeMarketBtn = marketRefreshCalls
    const marketRefreshBtn = renderer.root.findAll((n) => n.type === 'button' && String(n.props.className || '').includes('cpm-icon-btn') && !n.props.title)[0]
    await h.act(async () => {
      await marketRefreshBtn.props.onClick()
      await new Promise((r) => setTimeout(r, 30))
    })
    assert.equal(marketRefreshCalls, marketBeforeMarketBtn + 1, 'topbar refresh on Marketplace tab must still refresh market catalog')
    assert.equal(freshRequests.length, freshBeforeMarketBtn, 'topbar refresh on Marketplace tab must NOT refresh MCP tools')
  } finally {
    await h.act(async () => { renderer?.unmount() })
  }
})

function ReactCreate(h, Comp, props) {
  return h.React.createElement(Comp, props)
}

test('cold start with empty localStorage displays disk cache and still schedules background ?fresh=1; DetailView toggle refreshes stdio MCP; connected in-flight probe is not pending', { timeout: 20000 }, async (t) => {
  let fakeNow = 2_000_000
  const RealDateNow = Date.now
  Date.now = () => fakeNow
  t.after(() => { Date.now = RealDateNow })

  let plugEnabled = true
  let plugBInstalled = false
  let plugBEnabled = true
  const freshRequests = []
  const liveToolsA = [{ name: 'fresh_live_tool' }]
  const liveToolsB = [{ name: 'plug_b_tool' }]

  const buildPlugA = () => ({
    name: 'plug-a',
    sourceId: 'official',
    displayName: 'Plug A',
    description: 'Plugin A',
    installed: true,
    enabled: plugEnabled,
    installedAt: 1,
    skills: [],
    commands: [],
    agents: [],
    hooks: [],
    lspServers: [],
    connectors: [
      { name: 'conn-a', type: 'stdio', command: 'node', configured: true, enabled: plugEnabled, connected: plugEnabled, pending: false },
    ],
  })

  const buildPlugB = () => ({
    name: 'plug-b',
    sourceId: 'official',
    displayName: 'Plug B',
    description: 'Plugin B',
    installed: true,
    enabled: plugBEnabled,
    installedAt: 2,
    skills: [],
    commands: [],
    agents: [],
    hooks: [],
    lspServers: [],
    connectors: [
      { name: 'conn-b', type: 'stdio', command: 'node', configured: true, enabled: plugBEnabled, connected: plugBEnabled, pending: false },
    ],
  })

  const marketRowA = { id: 'official/plug-a', name: 'plug-a', sourceId: 'official', displayName: 'Plug A', description: 'Plugin A', skills: [] }
  const marketRowB = { id: 'official/plug-b', name: 'plug-b', sourceId: 'official', displayName: 'Plug B', description: 'Plugin B', skills: [] }
  const fetchHandler = async (url, opts = {}) => {
    const u = String(url)
    if (u.endsWith('/state')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          sources: [{ id: 'official', name: 'Official', url: 'https://example.com/official.git', pluginCount: 2 }],
          plugins: plugBInstalled ? [buildPlugA(), buildPlugB()] : [buildPlugA()],
        }),
      }
    }
    if (u.includes('/market?')) {
      return { ok: true, status: 200, json: async () => ({ plugins: [marketRowA, marketRowB] }) }
    }
    if (u.endsWith('/plugins/install')) {
      plugBInstalled = true
      plugBEnabled = true
      return { ok: true, status: 200, json: async () => ({ ok: true, plugin: buildPlugB() }) }
    }
    if (u.endsWith('/plugins/plug-a') || u.includes('/plugins/plug-a?')) {
      return { ok: true, status: 200, json: async () => ({ plugin: { ...marketRowA, ...buildPlugA() } }) }
    }
    if (u.endsWith('/plugins/plug-b') || u.includes('/plugins/plug-b?')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({ plugin: plugBInstalled ? { ...marketRowB, ...buildPlugB() } : marketRowB }),
      }
    }
    if (u.endsWith('/plugins/plug-a/toggle')) {
      const body = JSON.parse(opts.body || '{}')
      plugEnabled = body.enabled !== false
      return { ok: true, status: 200, json: async () => ({ ok: true, plugin: buildPlugA() }) }
    }
    if (u.endsWith('/plugins/plug-b/toggle')) {
      const body = JSON.parse(opts.body || '{}')
      plugBEnabled = body.enabled !== false
      return { ok: true, status: 200, json: async () => ({ ok: true, plugin: buildPlugB() }) }
    }
    if (u.endsWith('/mcps')) return { ok: true, status: 200, json: async () => ({ mcps: [] }) }
    if (u.endsWith('/tool-call-icons')) return { ok: true, status: 200, json: async () => ({ groups: [] }) }
    if (u.includes('/plugins/plug-a/connectors/conn-a/tools')) {
      if (u.includes('?fresh=1')) {
        freshRequests.push('plug-a::conn-a')
        return { ok: true, status: 200, json: async () => ({ ok: true, tools: liveToolsA, disabledTools: [] }) }
      }
      // Initial non-fresh load returns cached:true from .mcp-tools-state.json
      return { ok: true, status: 200, json: async () => ({ ok: true, cached: true, tools: [{ name: 'cached_disk_tool' }], disabledTools: [] }) }
    }
    if (u.includes('/plugins/plug-b/connectors/conn-b/tools')) {
      if (u.includes('?fresh=1')) freshRequests.push('plug-b::conn-b')
      return { ok: true, status: 200, json: async () => ({ ok: true, tools: liveToolsB, disabledTools: [] }) }
    }
    return { ok: true, status: 200, json: async () => ({ ok: true }) }
  }

  // Empty localStorage -> simulate cold start with disk-cached tools on backend
  const h = setupClientHarness(t, { initialCache: {}, fetchHandler })
  let renderer
  await h.act(async () => {
    renderer = h.TestRenderer.create(ReactCreate(h, h.MainSection, { ctx: h.mockCtx }), { createNodeMock: h.mockEl })
    await new Promise((r) => setTimeout(r, 80))
  })

  try {
    assert.deepEqual(
      freshRequests,
      ['plug-a::conn-a'],
      'cold start with empty localStorage receiving cached:true must still schedule background ?fresh=1',
    )
    const mcpTabBtn = renderer.root.findAll((n) => n.type === 'button' && n.findAll((c) => c.children?.includes?.('MCP')).length > 0)[0]
    await h.act(async () => {
      mcpTabBtn.props.onClick()
      await new Promise((r) => setTimeout(r, 30))
    })
    assert.match(JSON.stringify(renderer.toJSON()), /"1 tool"/)
    const expandBtn = renderer.root.find((n) => n.type === 'button' && n.props.className === 'cpm-mcp-expand')
    await h.act(async () => { expandBtn.props.onClick({ stopPropagation() {} }) })
    assert.match(JSON.stringify(renderer.toJSON()), /fresh_live_tool/)

    // Now test DetailView toggle OFF -> ON syncs cooldown and refreshes stdio connector even within 60s
    const officialTabBtn = renderer.root.findAll((n) => n.type === 'button' && String(n.props.className || '').includes('cpm-tab') && n.findAll((c) => c.children?.includes?.('Official')).length > 0)[0]
    await h.act(async () => {
      officialTabBtn.props.onClick({ detail: 0 })
      await new Promise((r) => setTimeout(r, 30))
    })
    const cardB = renderer.root.findAll((n) => n.props?.className === 'cpm-card').find((c) => c.findAll((x) => x.children?.includes?.('Plug B')).length > 0)
    assert.ok(cardB)
    await h.act(async () => {
      cardB.props.onClick()
      await new Promise((r) => setTimeout(r, 30))
    })
    const installBtn = renderer.root.findAll((n) => n.type === 'button' && n.children?.includes?.('Install'))[0]
    assert.ok(installBtn)
    await h.act(async () => {
      installBtn.props.onClick()
      await new Promise((r) => setTimeout(r, 20))
    })
    const confirmInstallBtn = renderer.root.findAll((n) => n.type === 'button' && n.children?.includes?.('确认安装'))[0]
    assert.ok(confirmInstallBtn)
    await h.act(async () => {
      await confirmInstallBtn.props.onClick()
      await new Promise((r) => setTimeout(r, 50))
    })

    const detailToggleOff = renderer.root.find((n) => n.type === 'button' && String(n.props.className || '').includes('cpm-toggle'))
    const freshBeforeDetailToggle = freshRequests.length
    await h.act(async () => {
      await detailToggleOff.props.onClick()
      await new Promise((r) => setTimeout(r, 30))
    })
    assert.equal(plugBEnabled, false)
    const detailToggleOn = renderer.root.find((n) => n.type === 'button' && String(n.props.className || '').includes('cpm-toggle'))
    await h.act(async () => {
      await detailToggleOn.props.onClick()
      await new Promise((r) => setTimeout(r, 60))
    })
    assert.equal(plugBEnabled, true)
    assert.deepEqual(
      freshRequests.slice(freshBeforeDetailToggle),
      ['plug-b::conn-b'],
      're-enabling a stdio plugin via DetailView must sync cooldown and trigger ?fresh=1',
    )
  } finally {
    await h.act(async () => { renderer?.unmount() })
  }

  // Backend check: connected connector remains pending:false while fetchConnectorTools(..., true) is in flight
  const previousFetch = globalThis.fetch
  let gateToolsList = false
  let releaseHttpProbe
  const httpProbeGate = new Promise((r) => { releaseHttpProbe = r })
  globalThis.fetch = async (_url, init = {}) => {
    const raw = typeof init.body === 'string' ? init.body : ''
    if (!raw) return new Response(null, { status: 202 })
    const { id, method } = JSON.parse(raw)
    if (method === 'tools/list') {
      if (gateToolsList) await httpProbeGate
      return Response.json({ jsonrpc: '2.0', id, result: { tools: [{ name: 't1', description: 't1', inputSchema: { type: 'object' } }] } })
    }
    if (method === 'notifications/initialized') return new Response(null, { status: 202 })
    return Response.json({
      jsonrpc: '2.0',
      id,
      result: { protocolVersion: '2025-03-26', capabilities: { tools: {} }, serverInfo: { name: 'fixture', version: '1.0.0' } },
    })
  }
  try {
    writeJson(store.statePath(), { sources: [{ id: 'local', name: 'Local Plugins', url: 'local://', addedAt: 1 }], plugins: [] })
    const localSrc = join(store.sourceCacheDir('local'), 'connected-pending-check')
    writeJson(join(localSrc, '.claude-plugin', 'plugin.json'), {
      name: 'connected-pending-check',
      version: '1.0.0',
      mcpServers: { remote: { type: 'http', url: 'https://mcp.pending-check.local/mcp' } },
    })
    await install.installPlugin({ sourceId: 'local', pluginName: 'connected-pending-check' })
    const patchFile = join(store.dshHome(), 'profiles', 'desktop', 'cordis.patch.yml')
    const connectorId = install.getConnectorId('connected-pending-check', 'remote')
    writeFileSync(
      patchFile,
      JSON.stringify([{
        insert: [{
          id: connectorId,
          name: '@deepseek-ai/dsh-mcp-client',
          config: { serverName: 'remote', transport: 'http', url: 'https://mcp.pending-check.local/mcp' },
        }],
      }], null, 2),
      'utf8',
    )
    await install.probeConnectorAuth('connected-pending-check', 'remote', {
      transport: 'http',
      url: 'https://mcp.pending-check.local/mcp',
    })
    install.saveConnectorAuth('connected-pending-check', 'remote', {
      transport: 'http',
      url: 'https://mcp.pending-check.local/mcp',
    }, { probe: { ok: true, verified: true, tools: [{ name: 't1', description: 't1', inputSchema: { type: 'object' } }] } })

    gateToolsList = true
    const inflightFresh = install.fetchConnectorTools('connected-pending-check', 'remote', true)
    await new Promise((r) => setTimeout(r, 25))
    const detailWhileProbing = install.installedPluginDetail('connected-pending-check')
    const connState = detailWhileProbing?.connectors?.find((c) => c.name === 'remote')
    assert.equal(connState?.connected, true)
    assert.equal(connState?.pending, false, 'already-connected connector must stay pending:false during background ?fresh=1 probe')
    releaseHttpProbe()
    await inflightFresh
  } finally {
    releaseHttpProbe?.()
    globalThis.fetch = previousFetch
  }
})
