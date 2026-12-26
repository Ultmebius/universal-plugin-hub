import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import vm from 'node:vm'
import { mountRoutes } from '../src/routes.js'
import { installedDir, sourceCacheDir, writeState } from '../src/store.js'
import { readMarketplace } from '../src/parser.js'
import { getConnectorId, toolCallIconGroups, writeCordisPatch, writeMcpToolsState } from '../src/install.js'
import { apply as applyHub } from '../src/index.js'

test('tool-call icon API exposes only unambiguous, installed plugin tool names and public icon data', async () => {
  const root = mkdtempSync(join(tmpdir(), 'uph-tool-call-icons-'))
  const previous = process.env.DSH_HOME
  process.env.DSH_HOME = root
  let handler
  mountRoutes({ register(route) { handler = route.handler } })
  const server = createServer((req, res) => handler(req, res))
  try {
    const connectors = [
      ['exa-plugin', 'exa'],
      ['disabled-plugin', 'disabled'],
      ['ambiguous-plugin', 'shared'],
      ['nested-plugin', 'exa__nested'],
      ['missing-plugin', 'missing'],
    ]
    for (const [plugin, connector] of connectors.slice(0, -1)) {
      mkdirSync(installedDir(plugin), { recursive: true })
      writeFileSync(join(installedDir(plugin), '.mcp.json'), JSON.stringify({
        mcpServers: { [connector]: { url: 'https://fixture.invalid/mcp' } },
      }))
    }
    writeState({ sources: [], plugins: connectors.map(([name]) => ({ name, displayName: name === 'exa-plugin' ? 'Exa' : name, sourceId: 'fixture', enabled: name !== 'disabled-plugin' })) })
    mkdirSync(sourceCacheDir('fixture'), { recursive: true })
    writeFileSync(join(sourceCacheDir('fixture'), 'marketplace.json'), JSON.stringify({
      plugins: [{ name: 'EXA-Plugin', homepage: 'https://example.test' }, { name: 'unrelated' }],
    }))
    assert.deepEqual(readMarketplace('fixture', new Set(['exa-plugin'])).map(row => row.name), ['exa-plugin'])
    const broken = sourceCacheDir('broken-fixture')
    mkdirSync(join(broken, '.claude-plugin'), { recursive: true })
    writeFileSync(join(broken, '.claude-plugin', 'marketplace.json'), JSON.stringify({
      plugins: [
        { name: 'exa-plugin', homepage: 'https://wrong.example.test' },
        { name: 'unrelated', source: { source: 'git-subdir', url: 'https://example.test/repo', path: '../outside' } },
      ],
    }))
    writeFileSync(join(broken, 'marketplace.json'), JSON.stringify({
      plugins: [{ name: 'exa-plugin', homepage: 'https://fallback.example.test' }],
    }))
    const selected = readMarketplace('broken-fixture', new Set(['exa-plugin']))
    assert.equal(selected[0].homepage, readMarketplace('broken-fixture')[0].homepage)
    const entries = [...connectors, ['user-mcp', 'shared'], ['user-mcp', 'standalone']].map(([plugin, connector]) => ({
      id: getConnectorId(plugin, connector), name: '@deepseek-ai/dsh-mcp-client',
      config: { serverName: connector, headers: { 'x-api-key': 'fixture-secret' } },
    }))
    writeCordisPatch([{ insert: entries }])
    writeMcpToolsState(Object.fromEntries(connectors.map(([plugin, connector]) => [
      `${plugin}::${connector}`, { cachedTools: [{ name: 'search' }, { name: 'read.file' }, { name: 'nested__search' }] },
    ])))
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
    const response = await fetch(`http://127.0.0.1:${server.address().port}/universal-plugin-hub/api/tool-call-icons`)
    assert.equal(response.status, 200)
    const data = await response.json()
    const suffix = createHash('sha256').update('exa\0read.file').digest('hex').slice(0, 12)
    assert.deepEqual(data.groups.map(({ plugin, tools }) => [plugin.displayName, tools]), [
      ['Exa', [
        { name: 'mcp__exa__search', rawName: 'search' },
        { name: `mcp__exa__read_file_${suffix}`, rawName: 'read.file' },
      ]],
    ])
    assert.doesNotMatch(JSON.stringify(data), /fixture-secret|fixture\.invalid|headers/)
    assert.equal(data.groups[0].plugin.homepage, 'https://example.test')
    assert.deepEqual(readMarketplace('fixture').map(row => row.name), ['exa-plugin', 'unrelated'])
    const listeners = new Map()
    const cleanups = []
    const hostCtx = {
      webServer: { register: () => () => {} },
      effect(effect) { cleanups.push(effect()) },
      on(event, listener) { listeners.set(event, listener); return () => listeners.delete(event) },
    }
    applyHub({ inject(services, fn) { if (services.includes('webServer')) fn(hostCtx) } })
    try {
      const boot = []
      listeners.get('webserver/index-inject')?.(boot)
      const parsedBoot = JSON.parse(JSON.stringify(boot))
      assert.deepEqual(
        parsedBoot.find(entry => entry?.name === '__UPH_TOOL_CALL_ICONS__'),
        { kind: 'global', name: '__UPH_TOOL_CALL_ICONS__', value: data.groups },
      )
      assert.doesNotMatch(JSON.stringify(boot), /fixture-secret|fixture\.invalid|headers/)
    } finally {
      for (const cleanup of cleanups.reverse()) cleanup?.()
    }
  } finally {
    await new Promise(resolve => server.close(resolve))
    if (previous === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previous
    rmSync(root, { recursive: true, force: true })
  }
})

test('tool calls use the shared marketplace brand instead of a cached alias title', () => {
  const root = mkdtempSync(join(tmpdir(), 'uph-tool-brand-'))
  const previous = process.env.DSH_HOME
  process.env.DSH_HOME = root
  try {
    const dir = join(sourceCacheDir('brand-fixture'), '.claude-plugin')
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'marketplace.json'), JSON.stringify({
      plugins: [{ name: 'revenuecat', source: './' }, { name: 'rc', source: './' }],
    }))
    writeFileSync(join(dir, 'plugin.json'), JSON.stringify({ name: 'revenuecat', displayName: 'RevenueCat' }))
    mkdirSync(installedDir('rc'), { recursive: true })
    writeFileSync(join(installedDir('rc'), '.mcp.json'), JSON.stringify({
      mcpServers: { billing: { url: 'https://fixture.invalid/mcp' } },
    }))
    writeState({ sources: [], plugins: [{ name: 'rc', displayName: 'Rc', sourceId: 'brand-fixture', enabled: true }] })
    writeCordisPatch([{ insert: [{
      id: getConnectorId('rc', 'billing'), name: '@deepseek-ai/dsh-mcp-client', config: { serverName: 'billing' },
    }] }])
    writeMcpToolsState({ 'rc::billing': { cachedTools: [{ name: 'search' }] } })
    assert.deepEqual(toolCallIconGroups().map(g => [g.plugin.name, g.plugin.displayName]), [['rc', 'RevenueCat']])
  } finally {
    if (previous === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previous
    rmSync(root, { recursive: true, force: true })
  }
})

test('plugin icons stay in the leading slot on hover, expansion and errors', () => {
  const source = readFileSync(new URL('../client/client.js', import.meta.url), 'utf8')
  const start = source.indexOf('\tconst TOOL_CALL_ROW =')
  const end = source.indexOf('\tfunction formatToolCallLabel(', start)
  assert.ok(start >= 0 && end > start, 'toolCallIconCss must be present')
  const css = vm.runInNewContext(source.slice(start, end) +
    '\ntoolCallIconCss(["mcp__exa__web_search_exa", "not a tool"], "data:image/png;base64,AAAA")')
  assert.match(css, /:is\(\[data-chat-call-id\], \[data-chat-call-id\] > \[data-slot="tool\.call\.toolview"\]\) > \[data-variant="others"\]\[data-tool="mcp__exa__web_search_exa"\]/)
  assert.doesNotMatch(css, /data-open|data-state="error"/)
  assert.match(css, /:not\(\[data-state="stopped"\]\)/)
  assert.match(css, /span:first-child::before/)
  assert.match(css, /span:first-child > \*\s*\{\s*visibility: hidden/)
  assert.match(css, /@media \(forced-colors: none\)/)
  assert.doesNotMatch(css, /border(?:-radius)?:|corner-shape:|box-shadow:/)
  assert.doesNotMatch(source, /\.cpm-connector-owner-icon \{[^}]*--cpm-icon-radius:/)
  assert.match(css, /data:image\/png;base64,AAAA/)
  assert.doesNotMatch(css, /not a tool|\[data-tool\^=/)
  const opaqueCss = vm.runInNewContext(source.slice(start, end) +
    '\ntoolCallIconCss(["mcp__exa__web_search_exa"], "data:image/png;base64,AAAA", true)')
  assert.match(opaqueCss, /border-radius: var\(--cpm-icon-tile-radius\)/)
  assert.match(opaqueCss, /corner-shape: var\(--cpm-icon-corner-shape\)/)
  const alpha = new Uint8ClampedArray(16 * 16 * 4)
  const sample = { clearRect() {}, drawImage() {}, getImageData: () => ({ data: alpha }) }
  const needsClipping = vm.runInNewContext(source.slice(start, end) + '\niconNeedsClipping')
  const image = { naturalWidth: 48, naturalHeight: 48 }
  alpha.fill(255)
  assert.equal(needsClipping(image, sample), true)
  for (const pixel of [0, 15, 240, 255]) alpha[pixel * 4 + 3] = 0
  assert.equal(needsClipping(image, sample), true, 'a rounded tile still shares the common curve')
  alpha.fill(0)
  for (let y = 0; y < 16; y++) {
    for (let x = 0; x < 16; x++) {
      if ((x - 7.5) ** 2 + (y - 7.5) ** 2 < 64) alpha[(y * 16 + x) * 4 + 3] = 255
    }
  }
  assert.equal(needsClipping(image, sample), false, 'a transparent circular logo keeps its outline')
  alpha.fill(0)
  for (const pixel of [0, 17, 34, 51, 119, 135, 221, 238, 255]) alpha[pixel * 4 + 3] = 255
  assert.equal(needsClipping(image, sample), false)
})

test('chat preserves Exa’s supplied tile and uses transparent artwork supplied by other plugins', () => {
  const source = readFileSync(new URL('../client/client.js', import.meta.url), 'utf8')
  const start = source.indexOf('const BRAND_ICON_KEYS =')
  const end = source.indexOf('function CatalogPluginIcon', start)
  const tile = 'data:image/png;base64,tile'
  const artwork = '/universal-plugin-hub/api/plugin-icon?path=assets/Exa.svg'
  const transparent = 'data:image/svg+xml;base64,transparent'
  const context = {
    BRAND_ICONS: { exa: tile },
    getGithubAvatarUrl: () => null,
    exa: { name: 'exa', icons: { portrait: { dark: [artwork] } } },
    custom: { name: 'custom', icons: { dark: [transparent] } },
  }
  const first = vm.runInNewContext(source.slice(start, end) + '\n[getPluginIconCandidates(exa, true)[0], getPluginIconCandidates(custom, true)[0]]', context)
  assert.deepEqual(Array.from(first), [tile, transparent])
  assert.match(source, /const urls = getPluginIconCandidates\(plugin, dark\)/)
})

test('tool-call labels split off only the first separator for the native DSH dot', () => {
  const source = readFileSync(new URL('../client/client.js', import.meta.url), 'utf8')
  const start = source.indexOf('\tfunction formatToolCallLabel(')
  const end = source.indexOf('\n\tfunction ', start + 1)
  assert.ok(start >= 0 && end > start, 'formatToolCallLabel must be present')
  const format = vm.runInNewContext(source.slice(start, end) + '\nformatToolCallLabel')
  const name = 'mcp__exa__web_search_exa'
  const summary = value => format(name, value, 'Exa', 'web_search_exa')
  assert.equal(summary(name + ' · latest_news · from MCP').detail, 'latest_news · from MCP')
  assert.equal(summary(name).title, 'Exa MCP web search exa')
  assert.equal(summary(name).detail, '')
  assert.equal(summary('latest_news from ' + name), null)
  assert.equal(summary(name + '_other · latest'), null)
})

function toolLabelFixture() {
  const source = readFileSync(new URL('../client/client.js', import.meta.url), 'utf8')
  const start = source.indexOf('\tconst TOOL_CALL_ROW =')
  const end = source.indexOf('\tfunction installToolCallIcons(', start)
  function row(name, suffix, state = 'ok') {
    const text = { isConnected: true, data: name + suffix }
    const title = { text: { isConnected: true, data: '工具调用' }, getAttribute: () => null }
    const attributes = new Map()
    const separator = {
      previousElementSibling: title,
      isConnected: true,
      getAttribute: key => attributes.get(key) ?? null,
      setAttribute: (key, value) => attributes.set(key, value),
      removeAttribute: key => attributes.delete(key),
    }
    const summary = { previousElementSibling: separator, querySelector: () => null, text }
    return {
      text, separator, title: title.text, state, isConnected: true, nodeType: 1,
      name,
      closest(selector) { return !this.name && selector.includes('[data-tool]') ? null : this },
      getAttribute(key) { return key === 'data-state' ? this.state : this.name },
      querySelector(selector) {
        if (selector === ':scope > span:first-child') return this.status ? { textContent: this.status } : null
        return { querySelectorAll: () => [summary] }
      },
    }
  }
  const rows = []
  let notify
  const highlights = new Map()
  const observed = new Map()
  const body = {}
  const labels = vm.runInNewContext(source.slice(start, end) + '\ncreateToolCallLabels()', {
    MutationObserver: class {
      constructor(callback) {
        notify = (target, previousText) => {
          const records = [{ type: 'attributes', target, addedNodes: [], removedNodes: [] }]
          if (previousText !== undefined) {
            target.text.parentElement = target
            records.push({ type: 'characterData', target: target.text, oldValue: previousText, addedNodes: [], removedNodes: [] })
          }
          callback(records)
        }
      }
      observe(target, options) { observed.set(target, options) }
      disconnect() { observed.clear() }
    },
    Highlight: Set,
    CSS: { highlights },
    document: {
      body,
      querySelectorAll: selector => {
        assert.match(selector, /\[data-chat-call-id\] > \[data-slot="tool\.call\.toolview"\]/)
        return rows
      },
      createTreeWalker: summary => ({ nextNode: () => summary.text }),
      createRange: () => ({
        setStart(node, start) { this.node = node; this.start = start },
        setEnd(_node, end) { this.end = end },
      }),
    },
  })
  const groups = [
    { plugin: { displayName: 'Exa' }, tools: [{ name: 'mcp__exa__search', rawName: 'search' }] },
    { plugin: { displayName: 'Computer use' }, tools: [{ name: 'mcp__computer_use__js', rawName: 'js' }] },
  ]
  return { labels, groups, row, rows, notify, highlights, observed, body, source }
}

test('a live failure without output restores the full summary when branding is removed', () => {
  const { labels, groups, row, rows, notify } = toolLabelFixture()
  const call = row('mcp__exa__search', ' · latest headlines', 'running')
  rows.push(call)
  labels.update(groups)
  assert.equal(call.text.data, 'latest headlines')
  call.state = 'error'
  notify(call)
  labels.update([])
  assert.equal(call.text.data, 'mcp__exa__search · latest headlines')
  assert.equal(call.title.data, '工具调用')
  labels.dispose()
})

test('a restored failure without output shows the tool name exactly once', () => {
  const { labels, groups, row, rows, notify } = toolLabelFixture()
  const call = row('mcp__exa__search', ' · latest headlines', 'error')
  const empty = row('mcp__exa__search', '', 'error')
  empty.status = '调用失败'
  rows.push(call, empty)
  labels.update(groups)
  notify(call)
  assert.equal(call.title.data, 'Exa MCP search')
  assert.equal(call.text.data, 'latest headlines')
  assert.equal(empty.title.data, 'Exa MCP search')
  assert.equal(empty.text.data, '调用失败')
  assert.equal(empty.separator.getAttribute('data-uph-tool-separator'), '')
  labels.dispose()
  assert.equal(call.text.data, 'mcp__exa__search · latest headlines')
  assert.equal(empty.text.data, 'mcp__exa__search')
})

test('a failed call with blank arguments stays visible even without a host status span', () => {
  const { labels, groups, row, rows } = toolLabelFixture()
  const call = row('mcp__exa__search', ' ·   ', 'error')
  rows.push(call)
  labels.update(groups)
  assert.equal(call.text.data, '调用失败')
  labels.dispose()
  assert.equal(call.text.data, 'mcp__exa__search ·   ')
})

test('a name-only live call shows the host failure status until output arrives or the state changes', () => {
  const { labels, groups, row, rows, notify } = toolLabelFixture()
  const call = row('mcp__computer_use__js', '', 'running')
  rows.push(call)
  labels.update(groups)
  assert.equal(call.text.data, '')
  call.state = 'error'
  call.status = 'Failed'
  notify(call)
  notify(call)
  assert.equal(call.text.data, 'Failed')
  assert.equal(call.separator.getAttribute('data-uph-tool-separator'), '')
  call.state = 'ok'
  notify(call)
  assert.equal(call.text.data, '')
  assert.equal(call.separator.getAttribute('data-uph-tool-separator'), 'empty')
  call.state = 'error'
  notify(call)
  call.text.data = 'Window closed'
  notify(call, 'Failed')
  assert.equal(call.text.data, 'Window closed')
  labels.dispose()
  assert.equal(call.text.data, 'Window closed')
})

test('success and failure share the branded title and native separator, preserving the red error', () => {
  const { labels, groups, row, rows, notify, highlights, observed, body, source } = toolLabelFixture()
  const exa = row('mcp__exa__search', ' · latest headlines')
  const repeated = row('mcp__exa__search', ' · failed cmd', 'running')
  const standalone = row('mcp__standalone__search', ' · latest headlines')
  const failed = row('mcp__computer_use__js', '', 'error')
  const error = 'Error: Error: The selected window lost foreground or changed bounds during capture.'
  failed.text.data = error
  rows.push(exa, standalone, failed, repeated)
  labels.update(groups)
  assert.equal(!!observed.get(body).characterData, false, 'do not observe text across unrelated chats')
  assert.equal(observed.get(exa).characterData, true, 'observe streamed text on the branded row')
  assert.equal(observed.has(standalone), false)
  assert.equal(exa.title.data, 'Exa MCP search')
  assert.equal(exa.text.data, 'latest headlines')
  repeated.state = 'error'
  const previousText = repeated.text.data
  repeated.text.data = 'failed cmd'
  notify(repeated, previousText)
  assert.equal(repeated.text.data, 'failed cmd')
  assert.equal(exa.separator.getAttribute('data-uph-tool-separator'), '')
  assert.equal(standalone.title.data, '工具调用')
  assert.equal(standalone.text.data, 'mcp__standalone__search · latest headlines')
  assert.match(source, /\[data-uph-tool-separator="empty"\]/)
  const [brand] = highlights.get('uph-mcp-brand')
  assert.equal(brand.node.data.slice(brand.start, brand.end), 'Exa MCP')
  assert.equal(failed.title.data, 'Computer use MCP js')
  assert.equal(failed.separator.getAttribute('data-uph-tool-separator'), '')
  assert.match(source, /\[data-uph-tool-separator\]\)\s*\{[^}]*max-inline-size:[^}]*text-overflow: ellipsis/)
  assert.equal(failed.text.data, error)
  assert.ok(observed.get(failed).attributeFilter.includes('data-state'))
  notify(failed)
  const ranges = [...highlights.get('uph-mcp-brand')]
  assert.equal(ranges.length, 3)
  assert.equal(ranges[1].node, failed.title)
  assert.equal(ranges[1].node.data.slice(ranges[1].start, ranges[1].end), 'Computer use MCP')
  exa.state = 'error'
  exa.text.data = error
  notify(exa)
  assert.equal(exa.title.data, 'Exa MCP search')
  assert.equal(exa.text.data, error)
  exa.state = 'ok'
  exa.text.data = 'mcp__exa__search'
  notify(exa)
  notify(exa)
  assert.equal(exa.separator.getAttribute('data-uph-tool-separator'), 'empty')
  assert.equal(exa.text.data, '')
  exa.text.data = 'mcp__exa__search · latest headlines'
  notify(exa)
  assert.equal(exa.title.data, 'Exa MCP search')
  assert.equal(exa.separator.getAttribute('data-uph-tool-separator'), '')
  assert.equal(exa.text.data, 'latest headlines')
  assert.match(source, /::highlight\(uph-mcp-brand\)\s*\{\s*color: #4d6bfe/i)
  exa.name = null
  notify(exa)
  assert.equal(exa.title.data, '工具调用')
  assert.equal(exa.text.data, 'mcp__exa__search · latest headlines')
  labels.dispose()
  assert.equal(repeated.text.data, 'failed cmd')
  assert.equal(failed.title.data, '工具调用')
  assert.equal(failed.separator.getAttribute('data-uph-tool-separator'), null)
  assert.equal(failed.text.data, error)
  assert.equal(exa.separator.getAttribute('data-uph-tool-separator'), null)
  assert.equal(exa.title.data, '工具调用')
  assert.equal(exa.text.data, 'mcp__exa__search · latest headlines')
  assert.equal(highlights.has('uph-mcp-brand'), false)
})

test('only successful ownership mutations invalidate chat branding', async () => {
  const source = readFileSync(new URL('../client/client.js', import.meta.url), 'utf8')
  const start = source.indexOf('\tasync function api(')
  const end = source.indexOf('\n\t//', start)
  let body = { ok: true }
  const events = []
  const api = vm.runInNewContext(source.slice(start, end) + '\napi', {
    Event,
    fetch: async () => ({ ok: true, json: async () => body }),
    document: { dispatchEvent: event => events.push(event.type) },
  })
  const post = { method: 'POST' }
  await api('/plugins/exa/connectors/exa/tools/toggle', post)
  await api('/mcps/custom/tools/toggle', post)
  body = { ok: false }
  await api('/plugins/exa/connectors/exa/toggle', post)
  assert.deepEqual(events, [])
  body = { ok: true }
  await api('/plugins/exa/connectors/exa/toggle', post)
  assert.deepEqual(events, ['uph-mcp-branding-changed'])
})

test('chat branding loads on demand, survives switching chats, and reuses boot artwork', async () => {
  const source = readFileSync(new URL('../client/client.js', import.meta.url), 'utf8')
  const start = source.indexOf('\tconst TOOL_CALL_ROW =')
  const end = source.indexOf('\tfunction Section(', start)
  const style = {
    dataset: {},
    sheet: { cssRules: [], insertRule(rule, index) { this.cssRules.splice(index, 0, rule) } },
    get textContent() { return this.base },
    set textContent(value) { this.base = value; this.sheet.cssRules.length = 0 },
    remove() { this.removed = true },
  }
  const icon = 'data:image/png;base64,AAAA'
  let onRows
  let visible = false
  let visibleRows = []
  let requests = 0
  const decoded = []
  const listeners = new Map()
  let pending
  let clock = 0
  let transientFailures = 1
  let finishSlowIcon
  const slowIcon = new Promise(resolve => { finishSlowIcon = resolve })
  const group = name => ({ plugin: { name }, tools: [{ name: `mcp__${name}__search`, rawName: 'search' }] })
  let groups = [group('exa'), group('slow')]
  const context = {
    AbortController,
    Date: { now: () => clock },
    api: async (_path, { signal }) => {
      requests++
      return pending ? pending(signal) : { groups }
    },
    getPluginIconCandidates: plugin => [plugin.name === 'exa' ? icon : plugin.icon || plugin.name],
    isDarkMode: () => false,
    Image: class {
      async decode() {
        decoded.push(this.src)
        if (this.src === 'broken') throw new Error('broken image')
        if (this.src === 'slow') await slowIcon
        if (this.src === 'transient' && transientFailures-- > 0) throw new Error('temporary failure')
      }
    },
    MutationObserver: class {
      constructor(callback) { this.callback = callback }
      observe() { onRows = this.callback }
      disconnect() {}
    },
    document: {
      hidden: false,
      body: {},
      createElement: () => style,
      head: { append() {} },
      querySelector: () => visible ? {} : null,
      querySelectorAll: () => visible ? visibleRows : [],
      addEventListener(type, fn) { listeners.set(type, fn) },
      removeEventListener(type) { listeners.delete(type) },
    },
    setInterval() { assert.fail('chat branding must not poll') },
  }
  const cssStart = source.indexOf('\tconst ICON_SHAPE_CSS =')
  const cssEnd = source.indexOf('\tconst CSS =', cssStart)
  const code = source.slice(cssStart, cssEnd) + source.slice(start, end) + '\ninstallToolCallIcons({})'
  const dispose = vm.runInNewContext(code, context)
  await new Promise(resolve => setImmediate(resolve))
  const invalidate = () => listeners.get('uph-mcp-branding-changed')()
  assert.equal(requests, 0, 'no requests before an MCP row exists')
  assert.deepEqual(decoded, [], 'no decoding on a chat without MCP rows')
  await invalidate()
  assert.equal(requests, 0)
  visible = true
  const row = {
    nodeType: 1, isConnected: true, matches: () => true, querySelectorAll: () => [],
    getAttribute: () => 'mcp__slow__search', querySelector: () => null,
  }
  const exaRow = { ...row, getAttribute: () => 'mcp__exa__search' }
  visibleRows = [exaRow, row]
  onRows([{ target: {}, addedNodes: [row], removedNodes: [] }])
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(requests, 1)
  assert.ok(style.sheet.cssRules.some(rule => rule.includes(icon)))
  assert.deepEqual(decoded, [icon, 'slow'])
  visible = false
  await invalidate()
  assert.equal(requests, 1)
  assert.ok(style.sheet.cssRules.some(rule => rule.includes(icon)), 'switching to an empty chat preserves ready styles')
  visible = true
  groups = [group('broken')]
  await invalidate()
  finishSlowIcon()
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(style.sheet.cssRules.length, 0)
  assert.match(style.textContent, /uph-mcp-brand/)
  visible = false
  await invalidate()
  assert.equal(requests, 2, 'refresh pauses after leaving the MCP conversation')

  let completeOldRequest, oldSignal
  pending = signal => {
    oldSignal = signal
    return new Promise(resolve => { completeOldRequest = resolve })
  }
  visible = true
  const oldRequest = invalidate()
  pending = undefined
  groups = []
  await invalidate()
  assert.equal(oldSignal.aborted, true)
  completeOldRequest({ groups: [group('exa')] })
  await oldRequest
  assert.equal(style.sheet.cssRules.length, 0, 'a superseded response cannot restore removed branding')

  groups = [group('transient')]
  await invalidate()
  const transientRow = { ...row, getAttribute: () => 'mcp__transient__search' }
  const added = [{ target: {}, addedNodes: [transientRow], removedNodes: [] }]
  onRows(added)
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(style.sheet.cssRules.length, 0)
  onRows(added)
  assert.equal(decoded.filter(url => url === 'transient').length, 1, 'streaming cannot spin on failed artwork')
  clock += 10001
  onRows(added)
  await new Promise(resolve => setImmediate(resolve))
  assert.ok(style.sheet.cssRules.some(rule => rule.includes('transient')), 'a later row retries an icon after a transient failure')

  const oversized = group('oversized')
  oversized.plugin.icon = icon + 'A'.repeat(256 * 1024)
  groups = [oversized, ...Array.from({ length: 15 }, (_, index) => {
    const entry = group(`plugin${index}`)
    entry.plugin.icon = `${icon}#${index}`
    return entry
  })]
  decoded.length = 0
  await invalidate()
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(decoded, [], 'ordinary refreshes do not decode unused artwork')
  dispose()
  assert.equal(listeners.size, 0)
  assert.equal(style.removed, true)

  // Restoring an old chat on a cold renderer must not wait for the branding API.
  context.__UPH_TOOL_CALL_ICONS__ = [group('exa'), oversized]
  context.setTimeout = setTimeout
  context.clearTimeout = clearTimeout
  decoded.length = 0
  visibleRows = [exaRow]
  pending = signal => new Promise((_resolve, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }))
  const coldStart = vm.runInNewContext(code, { ...context })
  await coldStart.ready
  assert.deepEqual(decoded, [icon])
  assert.ok(style.sheet.cssRules.some(rule => rule.includes(icon)), 'boot icon is styled with the API still pending')
  coldStart()
})
