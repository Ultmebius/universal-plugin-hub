import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { EventEmitter } from 'node:events'
import { Readable } from 'node:stream'
import vm from 'node:vm'
import React from 'react'
import { create, act } from 'react-test-renderer'

const TEST_HOME = mkdtempSync(join(tmpdir(), 'uph-local-del-'))
process.env.DSH_HOME = TEST_HOME
process.env.DSH_PROFILE = 'desktop'

const store = await import('../src/store.js')
const install = await import('../src/install.js')
const { mountRoutes } = await import('../src/routes.js')

const clientSource = readFileSync(new URL('../client/client.js', import.meta.url), 'utf8')
globalThis.IS_REACT_ACT_ENVIRONMENT = true

test.after(() => {
  try { rmSync(TEST_HOME, { recursive: true, force: true }) } catch {}
})

function resetBackend() {
  try { rmSync(TEST_HOME, { recursive: true, force: true }) } catch {}
  mkdirSync(join(TEST_HOME, 'profiles', 'desktop'), { recursive: true })
  writeFileSync(join(TEST_HOME, 'profiles', 'desktop', 'cordis.patch.yml'), '[]\n', 'utf8')
  store.writeState({ sources: [], plugins: [] })
}

function seedLocalPlugin(name, displayName = name) {
  const dir = join(store.sourceCacheDir('local'), name)
  mkdirSync(join(dir, '.claude-plugin'), { recursive: true })
  writeFileSync(join(dir, '.claude-plugin', 'plugin.json'), JSON.stringify({
    name,
    displayName,
    version: '1.0.0',
    description: `Local ${name}`,
  }))
  return dir
}

function createMountedRoutes() {
  let handler = null
  mountRoutes({
    register(opts) {
      handler = opts.handler
      return () => {}
    },
  })
  return async ({ method = 'GET', path = '/', body = null }) => {
    const req = Readable.from(body == null ? [] : [Buffer.from(JSON.stringify(body), 'utf8')])
    req.method = method
    req.url = `/universal-plugin-hub/api${path}`
    req.headers = { host: '127.0.0.1:3000', origin: 'http://127.0.0.1:3000', 'content-type': 'application/json' }
    const res = new EventEmitter()
    let status = 200
    const chunks = []
    res.writeHead = (code) => { status = code }
    res.setHeader = () => {}
    res.end = (chunk) => {
      if (chunk) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)))
      res.emit('finish')
    }
    const done = new Promise((resolve) => res.once('finish', resolve))
    await handler(req, res)
    await done
    return { status, body: JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') }
  }
}

test('DELETE /plugins/local/:name enforces uninstall-first, deletes source files, and removes empty local tab', async () => {
  resetBackend()
  const callApi = createMountedRoutes()
  seedLocalPlugin('comp-use', 'Computer Use')
  seedLocalPlugin('helper-one', 'Helper One')
  const marketTabDir = join(store.sourceCacheDir('local-my-pack'), 'packed-plugin')
  mkdirSync(join(store.sourceCacheDir('local-my-pack'), '.claude-plugin'), { recursive: true })
  mkdirSync(join(marketTabDir, '.claude-plugin'), { recursive: true })
  writeFileSync(join(store.sourceCacheDir('local-my-pack'), '.claude-plugin', 'marketplace.json'), JSON.stringify({
    name: 'My Pack',
    plugins: [{ name: 'packed-plugin', source: './packed-plugin' }],
  }))
  writeFileSync(join(marketTabDir, '.claude-plugin', 'plugin.json'), JSON.stringify({ name: 'packed-plugin', version: '1.0.0' }))

  store.writeState({
    sources: [
      { id: 'anthropic', name: 'Anthropic', url: 'https://github.com/anthropics/claude-plugins-official.git', addedAt: 1 },
      { id: 'local', name: 'Local Plugins', url: 'local://', addedAt: 2 },
      { id: 'local-my-pack', name: 'My Pack', url: 'local-market://local-my-pack', addedAt: 3 },
    ],
    tabOrder: ['anthropic', 'local', 'local-my-pack'],
    plugins: [],
  })

  await install.installPlugin({ sourceId: 'local', pluginName: 'comp-use' })

  // Installed plugin cannot be deleted directly from local list
  const conflictRes = await callApi({ method: 'DELETE', path: '/plugins/local/comp-use' })
  assert.equal(conflictRes.status, 409)
  assert.equal(existsSync(join(store.sourceCacheDir('local'), 'comp-use')), true)

  // Missing plugin returns 404; local-my-pack plugins cannot be targeted via /plugins/local/:name
  assert.equal((await callApi({ method: 'DELETE', path: '/plugins/local/nonexistent' })).status, 404)
  assert.equal((await callApi({ method: 'DELETE', path: '/plugins/local/packed-plugin' })).status, 404)
  assert.equal(existsSync(marketTabDir), true)

  // Uninstall first, then delete comp-use while helper-one remains
  await install.uninstallPlugin('comp-use')
  const firstDel = await callApi({ method: 'DELETE', path: '/plugins/local/comp-use' })
  assert.equal(firstDel.status, 200)
  assert.equal(firstDel.body.ok, true)
  assert.equal(firstDel.body.sourceRemoved, false)
  assert.equal(firstDel.body.remainingCount, 1)
  assert.equal(existsSync(join(store.sourceCacheDir('local'), 'comp-use')), false)
  assert.equal(existsSync(join(store.sourceCacheDir('local'), 'helper-one')), true)
  assert.equal(store.readState().sources.some((s) => s.id === 'local'), true)

  // Delete the last remaining local plugin -> empty local tab and folder are removed
  const lastDel = await callApi({ method: 'DELETE', path: '/plugins/local/helper-one' })
  assert.equal(lastDel.status, 200)
  assert.equal(lastDel.body.ok, true)
  assert.equal(lastDel.body.sourceRemoved, true)
  assert.equal(lastDel.body.remainingCount, 0)
  assert.equal(existsSync(store.sourceCacheDir('local')), false)
  const finalState = store.readState()
  assert.equal(finalState.sources.some((s) => s.id === 'local'), false)
  assert.equal(finalState.tabOrder.includes('local'), false)
  assert.equal(finalState.sources.some((s) => s.id === 'local-my-pack'), true)
})

function textOf(node) {
  if (node == null || typeof node === 'boolean') return ''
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

function createMemoryStorage() {
  const map = new Map()
  return {
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => { map.set(k, String(v)) },
    removeItem: (k) => { map.delete(k) },
  }
}

function mountHub({ initialSources, initialPlugins = [], initialRows = {} }) {
  let stateData = {
    sources: structuredClone(initialSources),
    plugins: structuredClone(initialPlugins),
  }
  const rowsData = structuredClone(initialRows)
  const localStorage = createMemoryStorage()
  const fetchCalls = []

  const fakeFetch = async (url, options = {}) => {
    const method = (options.method || 'GET').toUpperCase()
    const cleanUrl = String(url).replace(/^\/universal-plugin-hub\/api/, '')
    fetchCalls.push({ url: cleanUrl, method })
    if (method === 'GET' && cleanUrl === '/state') {
      return { ok: true, status: 200, json: async () => structuredClone(stateData) }
    }
    if (method === 'GET' && cleanUrl === '/mcps') {
      return { ok: true, status: 200, json: async () => ({ mcps: [] }) }
    }
    if (method === 'GET' && cleanUrl === '/tool-call-icons') {
      return { ok: true, status: 200, json: async () => ({ groups: [] }) }
    }
    if (method === 'GET' && cleanUrl.startsWith('/market?sourceId=')) {
      const sourceId = decodeURIComponent(cleanUrl.split('sourceId=')[1])
      return { ok: true, status: 200, json: async () => ({ plugins: structuredClone(rowsData[sourceId] || []) }) }
    }
    if (method === 'POST' && cleanUrl === '/market/refresh') {
      const body = JSON.parse(options.body || '{}')
      return { ok: true, status: 200, json: async () => ({ plugins: structuredClone(rowsData[body.sourceId] || []) }) }
    }
    if (method === 'GET' && cleanUrl.startsWith('/plugins/')) {
      const parts = cleanUrl.slice('/plugins/'.length).split('/').map(decodeURIComponent)
      const row = (rowsData[parts[0]] || []).find((p) => p.name === parts[1])
      return { ok: true, status: 200, json: async () => ({ plugin: row || null }) }
    }
    if (method === 'DELETE' && cleanUrl.startsWith('/plugins/local/')) {
      const name = decodeURIComponent(cleanUrl.slice('/plugins/local/'.length))
      rowsData.local = (rowsData.local || []).filter((p) => p.name !== name)
      const remainingCount = rowsData.local.length
      const sourceRemoved = remainingCount === 0
      if (sourceRemoved) {
        stateData = {
          ...stateData,
          sources: stateData.sources.filter((s) => s.id !== 'local'),
        }
      } else {
        stateData = {
          ...stateData,
          sources: stateData.sources.map((s) => (s.id === 'local' ? { ...s, pluginCount: remainingCount } : s)),
        }
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({
          ok: true,
          pluginName: name,
          sourceId: 'local',
          remainingCount,
          sourceRemoved,
          plugins: structuredClone(rowsData.local),
        }),
      }
    }
    return { ok: true, status: 200, json: async () => ({}) }
  }

  let capturedModule = null
  const instrumentedSource = clientSource.replace(
    'const SESSION_STORE = {',
    'const SESSION_STORE = globalThis.__TEST_SESSION_STORE__ = {',
  )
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
      addEventListener() {},
      removeEventListener() {},
      dispatchEvent() {},
      head: { appendChild() {}, append() {} },
      getElementById: () => null,
      createElement: () => ({ setAttribute() {}, dataset: {}, style: {}, remove() {}, textContent: '', getContext: () => null }),
      querySelector: () => null,
      documentElement: { classList: { contains: () => false }, getAttribute: () => null },
      body: { classList: { contains: () => false }, getAttribute: () => null, contains: () => true },
    },
    navigator: { clipboard: { writeText() {} } },
  }
  vm.runInNewContext(instrumentedSource, context)

  let MainComponent = null
  capturedModule.apply({
    slots: {
      inject: (_slot, fn) => fn(),
      register: (desc, Comp) => { if (desc.name === 'main') MainComponent = Comp },
    },
    on: () => () => {},
    theme: { current: 'light' },
  })

  let renderer
  const flush = async () => {
    await act(async () => { await new Promise((r) => setTimeout(r, 15)) })
  }

  return {
    fetchCalls,
    get sessionStore() { return context.__TEST_SESSION_STORE__ },
    async render() {
      await act(async () => {
        renderer = create(React.createElement(MainComponent), { createNodeMock: makeMockNode })
      })
      await flush()
      return renderer
    },
    flush,
    getTabs() {
      return renderer.root.findAll((n) => n.type === 'button' && String(n.props?.className || '').includes('cpm-tab'))
    },
    findTab(name) {
      return this.getTabs().find((t) => textOf(t).includes(name))
    },
    async clickTab(name) {
      const tab = this.findTab(name)
      assert.ok(tab, `tab "${name}" should exist`)
      await act(async () => {
        tab.props.onPointerDown?.({ button: 0, pointerId: 1, clientX: 10, clientY: 10, currentTarget: makeMockNode() })
        tab.props.onPointerUp?.({ button: 0, pointerId: 1, clientX: 10, clientY: 10, currentTarget: makeMockNode() })
        tab.props.onClick?.({ stopPropagation() {} })
      })
      await flush()
    },
    getButtons() {
      return renderer.root.findAllByType('button')
    },
    async unmount() {
      if (renderer) await act(async () => { renderer.unmount() })
    },
  }
}

test('Client DetailView shows Delete only for uninstalled local plugins and auto-removes empty Local Plugins tab', async () => {
  const hub = mountHub({
    initialSources: [
      { id: 'anthropic', name: 'Anthropic', url: 'https://github.com/anthropics/claude-plugins-official.git', builtin: true },
      { id: 'local', name: 'Local Plugins', url: 'local://', pluginCount: 2 },
      { id: 'local-pack', name: 'Uploaded Pack', url: 'local-market://local-pack' },
    ],
    initialPlugins: [
      { id: 'local/installed-local', sourceId: 'local', name: 'installed-local', displayName: 'Installed Local', enabled: true },
    ],
    initialRows: {
      anthropic: [{ name: 'remote-plug', id: 'anthropic/remote-plug', sourceId: 'anthropic', displayName: 'Remote Plug' }],
      local: [
        { name: 'installed-local', id: 'local/installed-local', sourceId: 'local', displayName: 'Installed Local' },
        { name: 'alpha-local', id: 'local/alpha-local', sourceId: 'local', displayName: 'Alpha Local' },
      ],
      'local-pack': [{ name: 'pack-plug', id: 'local-pack/pack-plug', sourceId: 'local-pack', displayName: 'Pack Plug' }],
    },
  })

  try {
    const renderer = await hub.render()

    // 1) Remote tab uninstalled DetailView has Install, NO Delete
    const remoteCard = renderer.root.find((n) => n.props?.className === 'cpm-card')
    await act(async () => { remoteCard.props.onClick() })
    await hub.flush()
    let titleButtons = renderer.root.find((n) => n.props?.className === 'cpm-title-row').findAllByType('button')
    assert.equal(titleButtons.some((b) => textOf(b) === 'Delete'), false, 'remote plugin must not show Delete')
    assert.equal(titleButtons.some((b) => textOf(b) === 'Install'), true)

    // Back -> Uploaded Pack (local-market://) uninstalled DetailView has NO Delete
    await act(async () => { renderer.root.find((n) => n.props?.className === 'cpm-back').props.onClick() })
    await hub.flush()
    await hub.clickTab('Uploaded Pack')
    const packCard = renderer.root.find((n) => n.props?.className === 'cpm-card')
    await act(async () => { packCard.props.onClick() })
    await hub.flush()
    titleButtons = renderer.root.find((n) => n.props?.className === 'cpm-title-row').findAllByType('button')
    assert.equal(titleButtons.some((b) => textOf(b) === 'Delete'), false, 'local-market:// plugin must not show Delete')

    // 2) Switch to Local Plugins -> Installed Local opens ManagePage with Remove, NO Delete
    await act(async () => { renderer.root.find((n) => n.props?.className === 'cpm-back').props.onClick() })
    await hub.flush()
    await hub.clickTab('Local Plugins')
    const cards = renderer.root.findAll((n) => n.props?.className === 'cpm-card')
    const installedCard = cards.find((c) => textOf(c).includes('Installed Local'))
    await act(async () => { installedCard.props.onClick() })
    await hub.flush()
    titleButtons = renderer.root.find((n) => n.props?.className === 'cpm-title-row').findAllByType('button')
    assert.equal(titleButtons.some((b) => textOf(b) === 'Remove'), true)
    assert.equal(titleButtons.some((b) => textOf(b) === 'Delete'), false, 'installed local plugin must not show Delete')

    // 3) Back -> Open uninstalled Alpha Local -> shows Delete to the left of Install
    await act(async () => { renderer.root.find((n) => n.props?.className === 'cpm-back').props.onClick() })
    await hub.flush()
    const alphaCard = renderer.root.findAll((n) => n.props?.className === 'cpm-card').find((c) => textOf(c).includes('Alpha Local'))
    await act(async () => { alphaCard.props.onClick() })
    await hub.flush()
    titleButtons = renderer.root.find((n) => n.props?.className === 'cpm-title-row').findAllByType('button')
    const delIdx = titleButtons.findIndex((b) => textOf(b) === 'Delete')
    const instIdx = titleButtons.findIndex((b) => textOf(b) === 'Install')
    assert.ok(delIdx >= 0 && instIdx > delIdx, 'Delete must appear to the left of Install')
    assert.equal(titleButtons[delIdx].props.className.includes('cpm-btn-danger'), true)
    assert.equal(titleButtons[delIdx].findAllByType('svg').length, 0, 'Delete must be plain text with no icon')

    // 4) Click Delete -> confirmation dialog -> confirm -> removes alpha-local and keeps Local Plugins tab (installed-local still exists)
    await act(async () => { titleButtons[delIdx].props.onClick() })
    await hub.flush()
    const dialogTitle = renderer.root.find((n) => n.props?.id === 'cpm-confirm-delete-local-title')
    assert.match(textOf(dialogTitle), /永久删除 Alpha Local/)
    const confirmDelBtn = renderer.root.findAllByType('button').find((b) => textOf(b) === '删除')
    assert.ok(confirmDelBtn)
    await act(async () => { await confirmDelBtn.props.onClick() })
    await hub.flush()

    assert.equal(hub.fetchCalls.some((c) => c.method === 'DELETE' && c.url === '/plugins/local/alpha-local'), true)
    assert.equal(hub.sessionStore.view.type, 'browse')
    assert.equal(hub.sessionStore.view.sourceId, 'local')
    assert.ok(hub.findTab('Local Plugins'), 'Local Plugins tab stays while another plugin remains')
    assert.equal(renderer.root.findAll((n) => n.props?.className === 'cpm-card').some((c) => textOf(c).includes('Alpha Local')), false)
  } finally {
    await hub.unmount()
  }

  // 5) Deleting the very last plugin in Local Plugins removes the Local Plugins tab and switches away
  const lastHub = mountHub({
    initialSources: [
      { id: 'anthropic', name: 'Anthropic', url: 'https://github.com/anthropics/claude-plugins-official.git', builtin: true },
      { id: 'local', name: 'Local Plugins', url: 'local://', pluginCount: 1 },
    ],
    initialRows: {
      anthropic: [{ name: 'remote-plug', id: 'anthropic/remote-plug', sourceId: 'anthropic', displayName: 'Remote Plug' }],
      local: [{ name: 'only-local', id: 'local/only-local', sourceId: 'local', displayName: 'Only Local' }],
    },
  })

  try {
    const renderer = await lastHub.render()
    await lastHub.clickTab('Local Plugins')
    const onlyCard = renderer.root.find((n) => n.props?.className === 'cpm-card')
    await act(async () => { onlyCard.props.onClick() })
    await lastHub.flush()
    const delBtn = renderer.root.findAllByType('button').find((b) => textOf(b) === 'Delete')
    assert.ok(delBtn)
    await act(async () => { delBtn.props.onClick() })
    await lastHub.flush()
    const confirmBtn = renderer.root.findAllByType('button').find((b) => textOf(b) === '删除')
    await act(async () => { await confirmBtn.props.onClick() })
    await lastHub.flush()

    assert.equal(lastHub.findTab('Local Plugins'), undefined, 'empty Local Plugins tab must be removed')
    assert.equal(lastHub.sessionStore.activeSourceId, 'anthropic')
    assert.equal(lastHub.sessionStore.view.type, 'browse')
    assert.equal(lastHub.sessionStore.view.sourceId, 'anthropic')
    assert.equal(Object.prototype.hasOwnProperty.call(lastHub.sessionStore.sourceViews || {}, 'local'), false)
  } finally {
    await lastHub.unmount()
  }
})

test('deleting the last local plugin preserves active staged uploads in .temp and cleans up when none exist', async () => {
  resetBackend()
  let handler = null
  mountRoutes({
    register(opts) {
      handler = opts.handler
      return () => {}
    },
  })
  const callRaw = async ({ method = 'GET', path = '/', rawBody = null, contentType = 'application/json', headers = {} }) => {
    const bodyBuf = rawBody == null ? null : (Buffer.isBuffer(rawBody) ? rawBody : Buffer.from(rawBody))
    const req = Readable.from(bodyBuf ? [bodyBuf] : [])
    req.method = method
    req.url = `/universal-plugin-hub/api${path}`
    req.headers = { host: '127.0.0.1:3000', origin: 'http://127.0.0.1:3000', 'content-type': contentType, ...headers }
    const res = new EventEmitter()
    let status = 200
    const chunks = []
    res.writeHead = (code) => { status = code }
    res.setHeader = () => {}
    res.end = (chunk) => {
      if (chunk) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)))
      res.emit('finish')
    }
    const done = new Promise((resolve) => res.once('finish', resolve))
    await handler(req, res)
    await done
    return { status, body: JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') }
  }

  seedLocalPlugin('last-local', 'Last Local')
  store.writeState({
    sources: [
      { id: 'anthropic', name: 'Anthropic', url: 'https://github.com/anthropics/claude-plugins-official.git', addedAt: 1 },
      { id: 'local', name: 'Local Plugins', url: 'local://', addedAt: 2 },
    ],
    plugins: [],
  })

  // Stage a SKILL.md upload before deleting the last local plugin
  const skillMd = '---\nname: staged-skill-preserve\ndescription: Staged skill survives local plugin delete\n---\nBody\n'
  const inspectRes = await callRaw({
    method: 'POST',
    path: '/plugins/local/inspect?filename=SKILL.md',
    contentType: 'application/octet-stream',
    rawBody: skillMd,
  })
  assert.equal(inspectRes.status, 200)
  assert.equal(inspectRes.body.ok, true)
  const uploadId = inspectRes.body.uploadId
  assert.ok(uploadId, 'stream upload must stage an uploadId in local/.temp')

  const delRes = await callRaw({ method: 'DELETE', path: '/plugins/local/last-local' })
  assert.equal(delRes.status, 200)
  assert.equal(delRes.body.sourceRemoved, true)
  assert.equal(existsSync(join(store.sourceCacheDir('local'), 'last-local')), false)
  assert.equal(existsSync(join(store.sourceCacheDir('local'), '.temp')), true, 'active staged .temp uploads must survive deleting last local plugin')

  // The staged uploadId must remain valid for confirmation import
  const importRes = await callRaw({
    method: 'POST',
    path: '/skills/import',
    rawBody: JSON.stringify({ uploadId }),
  })
  assert.equal(importRes.status, 200)
  assert.equal(importRes.body.ok, true)

  // When NO staged upload is active, deleting the last local plugin removes sourceCacheDir('local') completely
  seedLocalPlugin('final-local', 'Final Local')
  store.writeState({
    sources: [{ id: 'local', name: 'Local Plugins', url: 'local://', addedAt: 3 }],
    plugins: [],
  })
  const finalDel = await callRaw({ method: 'DELETE', path: '/plugins/local/final-local' })
  assert.equal(finalDel.status, 200)
  assert.equal(finalDel.body.sourceRemoved, true)
  assert.equal(existsSync(store.sourceCacheDir('local')), false)
})

test('market variants retain their own scope from each card to detail and install confirmation', async () => {
  const rows = [9,6].map((count,i) => ({
    name: i ? 'core-skills' : 'hyperframes', sourceId: 'anthropic',
    id: 'anthropic/' + (i ? 'core-skills' : 'hyperframes'),
    displayName:'HyperFrames by HeyGen', author:'HeyGen', skillVariant:true,
    shortDescription: i ? '旧版核心包 · 6 个技能' : '完整版 · 9 个技能',
    description: i ? 'Legacy core-only installation' : 'Recommended: all published skills',
    detail:{ skills:Array.from({length:count},(_,n)=>({command:'/demo-'+n})) },
  }))
  const hub=mountHub({initialSources:[{id:'anthropic',name:'Anthropic',builtin:true}],initialRows:{anthropic:rows}})
  try {
    const renderer=await hub.render()
    const find=cls=>renderer.root.findAll(n=>n.props?.className===cls)
    const click=async node=>{await act(async()=>{node.props.onClick({stopPropagation(){}})});await hub.flush()}
    for (const row of [rows[1],rows[0],rows[1]]) {
      const card=find('cpm-card').find(n=>textOf(n).includes(row.shortDescription))
      assert.ok(card,row.shortDescription)
      await click(card)
      assert.ok(textOf(find('cpm-by')).includes(row.shortDescription), 'detail '+row.name)
      assert.ok(textOf(find('cpm-desc')).includes(row.description))
      assert.equal(find('cpm-pill').filter(n=>textOf(n).startsWith('/demo-')).length,row.detail.skills.length)
      await click(find('cpm-title-row')[0].findAllByType('button').find(b=>textOf(b)==='Install'))
      assert.ok(textOf(find('cpm-install-dialog-sub')).includes(row.shortDescription),'confirm '+row.name)
      await click(hub.getButtons().find(b=>textOf(b)==='取消'))
      await click(find('cpm-back')[0])
    }
  } finally {await hub.unmount()}
})
