import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { tmpdir } from 'node:os'
import { createServer } from 'node:http'
import { runInNewContext } from 'node:vm'
import React, { act } from 'react'
import { create } from 'react-test-renderer'
import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js'
import { ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js'

const root = mkdtempSync(join(tmpdir(), 'uph-mcp-native-'))
process.env.DSH_HOME = root
process.env.DSH_PROFILE = 'desktop'
globalThis.IS_REACT_ACT_ENVIRONMENT = true
after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5 }))

const { mountRoutes } = await import('../src/routes.js')
const { getConnectorEntry, readMcpToolsState } = await import('../src/install.js')
let handler
mountRoutes({ register(route) { handler = route.handler } })
async function call(path, body, headers = {}, expectedStatus) {
  const req = {
    url: '/universal-plugin-hub/api' + path, method: body !== undefined ? 'POST' : 'GET',
    headers: { host: '127.0.0.1:8080', origin: 'http://127.0.0.1:8080', 'x-uph-mask-bearer': '1', ...headers },
    on(event, cb) {
      if (event === 'data' && body !== undefined) cb(JSON.stringify(body))
      if (event === 'end') cb()
    },
  }
  const res = { writeHead(status, fields) { this.status = status; this.fields = fields }, end(payload) { this.body = JSON.parse(payload) } }
  await handler(req, res)
  if (expectedStatus) assert.equal(res.status, expectedStatus)
  if (path === '/mcps/reveal-bearer') assert.equal(res.fields['Cache-Control'], 'no-store')
  return res.body
}

test('Hub verifies, saves, reloads and clears stdio working directories, including spaces and relative paths', async () => {
  const script = join(root, 'cwd probe.mjs')
  const fixture = new URL('./fixtures/paged-stdio-server.mjs', import.meta.url)
  writeFileSync(script, "import { writeFileSync } from 'node:fs';writeFileSync(process.env.CWD_MARKER,process.cwd());await import(" + JSON.stringify(fixture.href) + ")")
  const marker = join(root, 'actual cwd')
  const dir = join(root, 'work directory')
  mkdirSync(dir)
  const name = 'cwd-test', data = { name, transport: 'stdio', command: process.execPath, args: [script, 'empty'], env: { CWD_MARKER: marker }, cwd: dir }
  const actual = () => resolve(readFileSync(marker, 'utf8')).toLowerCase()
  const entry = () => getConnectorEntry('user-mcp', name)?.config
  assert.equal((await call('/mcps/verify', { ...data, probeOnly: true })).ok, true)
  assert.equal(actual(), resolve(dir).toLowerCase())
  assert.equal(entry(), undefined)
  assert.equal((await call('/mcps', data)).ok, true)
  assert.equal(resolve(entry().cwd).toLowerCase(), resolve(dir).toLowerCase())
  assert.equal((await call('/mcps/toggle', { name, enabled: false })).ok, true)
  assert.equal((await call('/mcps/toggle', { name, enabled: true })).ok, true)
  assert.equal(resolve(entry().cwd).toLowerCase(), resolve(dir).toLowerCase())
  assert.equal((await call('/mcps/update', { ...data, cwd: './scripts' })).ok, true)
  assert.equal(actual(), resolve('./scripts').toLowerCase())
  assert.equal(entry().cwd, './scripts')
  assert.equal((await call('/mcps/update', { ...data, cwd: '' })).ok, true)
  assert.equal(actual(), process.cwd().toLowerCase())
  assert.equal(entry().cwd, undefined)
  assert.equal((await call('/mcps')).mcps.find(item => item.name === name).cwd, undefined)
})

// [token length without prefix, API size class]. Cover both edges of each range.
const bearerSizes = [[16, 1], [17, 2], [32, 2], [33, 3], [40, 3], [48, 3], [49, 4], [256, 4]]

test('saved Authorization stays masked, survives a blank edit and never follows a URL change', async t => {
  let value = 'Bearer fixture-secret'
  const hits = []
  const http = createServer(async (req, res) => {
    hits.push(req.headers.authorization)
    if (req.headers.authorization !== value) return res.writeHead(401).end()
    const server = new Server({ name: 'fixture', version: '1' }, { capabilities: { tools: {} } })
    server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: [] }))
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined })
    res.on('close', () => void server.close())
    await server.connect(transport)
    await transport.handleRequest(req, res)
  })
  await new Promise(resolve => http.listen(0, '127.0.0.1', resolve))
  t.after(() => { http.closeAllConnections(); http.close() })
  const name = 'bearer-test', url = 'http://127.0.0.1:' + http.address().port + '/mcp'
  const data = { name, transport: 'http', url, oauth: 'none', headers: { authorization: value, 'X-Mode': 'local' } }
  assert.equal((await call('/mcps', data)).ok, true)
  const row = (await call('/mcps')).mcps.find(item => item.name === name)
  assert.equal(row.hasBearer, true)
  assert.equal(row.bearerSize, 1)
  assert.deepEqual(row.headers, { 'X-Mode': 'local' })
  assert.ok(!JSON.stringify(row).includes('fixture-secret'))
  assert.deepEqual(await call('/mcps/reveal-bearer', { name, url }), { ok: true, token: 'fixture-secret' })
  for (const headers of [{ origin: undefined }, { origin: 'null' }, { origin: 'https://other.invalid' }, { 'sec-fetch-site': 'cross-site' }]) {
    const denied = await call('/mcps/reveal-bearer', { name, url }, headers, 403)
    assert.equal(denied.token === undefined, true, 'only same-origin requests may reveal a token')
    assert.ok(denied.error)
  }
  for (const lookup of [{ name, url: url + '/changed' }, { name: 'missing', url }]) {
    const refused = await call('/mcps/reveal-bearer', lookup)
    assert.equal(refused.ok, false)
    assert.equal(refused.token, undefined)
  }
  const edited = { ...data, keepBearer: true, headers: { 'X-Mode': 'new' } }
  assert.equal((await call('/mcps/verify', { ...edited, probeOnly: true })).ok, true)
  assert.equal((await call('/mcps/update', edited)).ok, true)
  assert.deepEqual(getConnectorEntry('user-mcp', name).config.headers, { Authorization: value, 'X-Mode': 'new' })
  assert.ok(hits.length && hits.every(item => item === value))
  const count = hits.length
  for (const path of ['/mcps/verify', '/mcps/update']) {
    const conflict = await call(path, { ...edited, oauth: 'custom' }, {}, 400)
    assert.match(conflict.error, /认证方式/)
    const refused = await call(path, { ...edited, url: url + '/changed' }, {}, 400)
    assert.match(refused.error, /重新输入/)
    await call(path, { ...edited, headers: { authorization: 'Bearer other' } }, {}, 400)
    assert.equal(hits.length, count)
  }
  const failed = await call('/mcps/verify', { ...data, probeOnly: true, headers: { Authorization: 'Bearer wrong-token' } })
  assert.equal(failed.ok, false)
  assert.equal(failed.status, 401)
  assert.equal(failed.authExpired, undefined)
  assert.ok(!JSON.stringify(failed).includes('wrong-token'))
  assert.ok(!JSON.stringify(readMcpToolsState()).includes('fixture-secret'))
  for (const [length, size] of bearerSizes) {
    value = 'Bearer ' + 'z'.repeat(length)
    assert.equal((await call('/mcps/update', { ...data, headers: { Authorization: value } })).ok, true)
    const saved = (await call('/mcps')).mcps.find(item => item.name === name)
    assert.equal(saved.bearerSize, size)
    assert.deepEqual(saved.headers, {})
    assert.ok(!JSON.stringify(saved).includes('z'.repeat(length)))
  }
})

test('reveal rejects non-object payloads without reporting an internal server error', async () => {
  for (const body of [null, [], 'invalid']) {
    const reply = await call('/mcps/reveal-bearer', body, {}, 400)
    assert.equal(reply.token, undefined)
  }
})

test('reveal does not resurrect an old Bearer when the active registration has removed all headers', async () => {
  const { readState, writeState } = await import('../src/store.js')
  const { readCordisPatch, writeCordisPatch } = await import('../src/host/patch.js')
  const { registerConnector } = await import('../src/mcp/definitions.js')
  const state = readState(), patch = readCordisPatch()
  const name = 'removed-header', url = 'https://fixture.invalid/mcp'
  const row = { name, transport: 'http', url, oauth: 'none', headers: { Authorization: 'Bearer obsolete' } }
  try {
    writeState({ ...state, userMcps: [...(state.userMcps || []), row] })
    assert.equal((await call('/mcps/reveal-bearer', { name, url })).token, 'obsolete')
    registerConnector('user-mcp', name, { transport: 'http', url, headers: {} })
    assert.equal(getConnectorEntry('user-mcp', name).config.headers, undefined)
    const denied = await call('/mcps/reveal-bearer', { name, url }, {}, 404)
    assert.equal(denied.token, undefined)
  } finally {
    writeCordisPatch(patch)
    writeState(state)
  }
})

test('reveal rejects saved OAuth records even when a legacy Authorization header is present', async () => {
  const { readState, writeState } = await import('../src/store.js')
  const name = 'oauth-only', url = 'https://fixture.invalid/oauth'
  const state = readState()
  const row = { name, transport: 'http', url, oauth: 'custom', headers: { Authorization: 'Bearer not-for-preview' } }
  writeState({ ...state, userMcps: [...(state.userMcps || []), row] })
  try {
    const denied = await call('/mcps/reveal-bearer', { name, url }, {}, 404)
    assert.equal(denied.token, undefined)
    assert.doesNotMatch(JSON.stringify(denied), /not-for-preview/)
  } finally {
    writeState(state)
  }
})

function clientFixture(reveal = async () => ({ ok: false })) {
  const parts = ['mcp/connection-form.js', 'mcp/oauth.js', 'mcp/native-fields.js', 'dialogs/add-mcp.js']
  const src = parts.map(path => readFileSync(new URL('../client/src/' + path, import.meta.url), 'utf8')).join('\n')
  const calls = []
  const ctx = {
    ...React, React, h: React.createElement, AbortController,
    window: { fetch: async (url, opts) => {
      if (url.endsWith('/verify')) calls.push({ path: '/verify', data: JSON.parse(opts.body) })
      return { ok: true, json: async () => ({ ok: true }) }
    } },
    IconClose: () => null, IconPlus: () => null, IconTrash: () => null, IconEye: () => null, IconEyeOff: () => null,
    CustomSelect: props => React.createElement('select', props),
    useDialogEscape() {}, clearMcpToolsCache() {}, showApplicationToast() {}, backdropDismissProps: () => ({}),
    ConfirmDialogBox: ({ onConfirm, confirmLabel }) => React.createElement('button', { onClick: onConfirm }, confirmLabel),
    api: async (path, opts) => {
      calls.push({ path, data: opts.json || JSON.parse(opts.body) })
      return path === '/mcps/reveal-bearer' ? reveal(opts.signal) : { ok: true }
    },
  }
  runInNewContext(src + '\nglobalThis.Form=AddMcpDialog;', ctx)
  return { Form: ctx.Form, calls }
}
async function mount(t, props = {}, reveal) {
  const { Form, calls } = clientFixture(reveal)
  let view
  await act(async () => { view = create(React.createElement(Form, { onSaved() {}, showToast() {}, ...props })) })
  t.after(() => act(async () => { view.unmount() }))
  const byLabel = label => view.root.findByProps({ 'aria-label': label })
  const byText = text => view.root.findAllByType('button').find(node => node.children.includes(text))
  const change = (node, value) => act(async () => { node.props.onChange({ target: { value, checked: value } }) })
  const click = text => act(async () => { await byText(text).props.onClick() })
  const select = (index, value) => act(async () => view.root.findAllByType('select')[index].props.onChange(value))
  return { view, byLabel, byText, change, click, calls, select }
}

test('new MCP opens on Streamable HTTP with no authentication; existing stdio keeps its transport', async t => {
  const { view } = await mount(t)
  assert.deepEqual(view.root.findAllByType('select').map(node => node.props.value), ['http', 'none'])
  assert.equal(view.root.findAllByProps({ placeholder: 'https://...' }).length, 1)
  const local = await mount(t, { initial: { name: 'local', transport: 'stdio', command: 'node' } })
  assert.equal(local.view.root.findByType('select').props.value, 'stdio')
  assert.equal(local.view.root.findByProps({ placeholder: 'npx' }).props.value, 'node')
})

test('Headers follows the auth selector except for Bearer, and stays populated when changing modes', async t => {
  const initial = { name: 'test', transport: 'http', url: 'https://fixture.invalid', headers: { 'X-Mode': 'fast' } }
  const { view, byLabel, select } = await mount(t, { initial })
  for (const [mode, fields] of [
    ['custom', ['Headers', 'Client ID', 'Client Secret', 'Callback port', 'Scope']],
    ['auto_register', ['Headers', 'Scope']],
    ['bearer', ['Bearer Token', 'Headers']],
    ['none', ['Headers']],
  ]) {
    await select(1, mode)
    const labels = view.root.findAllByProps({ className: 'cpm-mcp-label' }).map(node => node.children[0])
    assert.deepEqual(labels, ['Name', 'Transport', 'URL', 'Authentication', ...fields])
    assert.equal(byLabel('请求头值 1').props.value, 'fast')
  }
})

test('Callback port keeps native stepping and tracks the hovered half without editing the draft', async t => {
  const { view, select, change } = await mount(t)
  await select(1, 'custom')
  const port = view.root.findByProps({ id: 'add-mcp-oauthCallbackPort' })
  assert.equal(port.props.type, 'number')
  await change(port, '4321')
  const target = { dataset: {}, getBoundingClientRect: () => ({ top: 100, height: 34 }) }
  for (const [clientY, direction] of [[110, 'up'], [125, 'down']]) {
    port.props.onPointerMove({ currentTarget: target, clientY })
    assert.equal(target.dataset.stepHover, direction)
    assert.equal(port.props.value, '4321')
  }
  port.props.onPointerLeave({ currentTarget: target })
  assert.equal(target.dataset.stepHover, undefined)
  port.props.onPointerEnter({ currentTarget: target, clientY: 112 })
  assert.equal(target.dataset.stepHover, 'up')
})

test('Bearer collapses empty rows on selection and keeps partial and additional headers editable', async t => {
  const initial = { name: 'test', transport: 'http', url: 'https://fixture.invalid' }
  const { view, byLabel, byText, change, click, calls } = await mount(t, { initial })
  const auth = () => view.root.findAllByType('select').find(s => s.props.options.some(o => o.value === 'bearer'))
  const keys = () => view.root.findAllByProps({ placeholder: '请求头名称' })
  await click('添加请求头')
  assert.equal(keys().length, 1)
  await act(async () => auth().props.onChange('bearer'))
  assert.equal(keys().length, 0)
  assert.equal(byLabel('Bearer Token').props.placeholder, '例如 sk-abc123，无需加 Bearer 前缀')
  const labels = () => view.root.findAllByProps({ className: 'cpm-mcp-label' }).map(node => node.children[0])
  assert.deepEqual(labels().slice(-4), ['URL', 'Authentication', 'Bearer Token', 'Headers'])
  assert.doesNotMatch(JSON.stringify(view.toJSON()), /请输入 Bearer Token|cpm-mcp-card-box/)
  assert.equal(byText('测试连接').props.disabled, true)
  await click('添加请求头')
  await change(keys()[0], 'X-Mode')
  await act(async () => auth().props.onChange('none'))
  assert.deepEqual(labels().slice(-3), ['URL', 'Authentication', 'Headers'])
  await act(async () => auth().props.onChange('bearer'))
  assert.equal(keys()[0].props.value, 'X-Mode')
  await change(view.root.findByProps({ placeholder: '请求头值' }), 'fast')
  await change(byLabel('Bearer Token'), 'abc123')
  await click('保存并启用')
  assert.deepEqual(calls.at(-1).data.headers, { Authorization: 'Bearer abc123', 'X-Mode': 'fast' })
  await act(async () => byLabel('移除请求头 1').props.onClick())
  assert.equal(keys().length, 0)
  assert.ok(byText('添加请求头'))
})

test('saved tokens have their full native password length before the first click and no tooltip', async t => {
  const base = { name: 'fixture', transport: 'http', url: 'https://fixture.invalid' }
  for (const [length, size] of bearerSizes) {
    const token = 'z'.repeat(length)
    for (const [config, expectedReads] of [
      [{ hasBearer: true, bearerSize: size, headers: { 'X-Mode': 'local' } }, 1],
      [{ headers: { Authorization: 'bEaReR   ' + token } }, 0],
    ]) {
      const { byLabel, calls } = await mount(t, { initial: { ...base, ...config } }, async () => ({ token }))
      const field = () => byLabel('Bearer Token').props
      assert.equal(field().value, token)
      assert.equal(field().type, 'password')
      assert.equal(field().title, undefined)
      assert.doesNotMatch(field().placeholder, /•/)
      await act(async () => { field().onFocus?.(); field().onBlur?.() })
      assert.equal(field().value, token)
      assert.equal(calls.length, expectedReads)
    }
  }
  for (const bearerSize of [undefined, 0, 1.5, 5000000]) {
    const { byLabel } = await mount(t, { initial: { ...base, hasBearer: true, bearerSize } }, async () => ({ token: 'real-value' }))
    assert.equal(byLabel('Bearer Token').props.value, 'real-value')
  }
})

test('editing a hidden token works in place and never forwards a partial edit to another URL', async t => {
  const initial = { name: 'demo', url: 'https://fixture.invalid', transport: 'http', hasBearer: true }
  const { byLabel, byText, click, calls, change, view } = await mount(t, { initial }, async () => ({ token: 'abcd' }))
  assert.equal(byLabel('Bearer Token').props.value, 'abcd')
  await change(byLabel('Bearer Token'), 'abXcd')
  await click('测试连接')
  assert.equal(calls.at(-1).data.headers.Authorization, 'Bearer abXcd')
  await change(view.root.findByProps({ placeholder: 'https://...' }), 'https://other.invalid')
  assert.equal(byLabel('Bearer Token').props.value, '')
  assert.equal(byLabel('Bearer Token').props.type, 'password')
  assert.equal(byText('测试连接').props.disabled, true)
  assert.equal(byText('保存并启用').props.disabled, true)
  await change(byLabel('Bearer Token'), 'replacement')
  await click('测试连接')
  assert.equal(calls.at(-1).data.url, 'https://other.invalid')
  assert.equal(calls.at(-1).data.headers.Authorization, 'Bearer replacement')
  assert.equal(calls.at(-1).data.keepBearer, undefined)
})

test('changing the destination again hides the next Bearer after clearing a visible replacement', async t => {
  const initial = { name: 'demo', url: 'https://fixture.invalid', transport: 'http', hasBearer: true }
  const { byLabel, change, view } = await mount(t, { initial }, async () => ({ token: 'saved' }))
  const url = view.root.findByProps({ placeholder: 'https://...' })
  const field = () => byLabel('Bearer Token')
  await change(url, 'https://second.invalid')
  await change(field(), 'second-token')
  await act(async () => byLabel('显示令牌').props.onClick())
  assert.equal(field().props.type, 'text')
  await change(url, 'https://third.invalid')
  assert.equal(field().props.value, '')
  await change(field(), 'third-token')
  assert.equal(field().props.type, 'password')
})

test('switching URL or auth cancels loading the selected credential and discards late values', async t => {
  const reads = []
  const initial = { name: 'demo', url: 'https://fixture.invalid', transport: 'http', hasBearer: true }
  const { byLabel, change, view, select } = await mount(t, { initial }, signal => new Promise(resolve => reads.push({ signal, resolve })))
  const field = () => byLabel('Bearer Token').props
  const url = view.root.findByProps({ placeholder: 'https://...' })
  assert.equal(field().value, '')
  assert.doesNotMatch(field().placeholder, /•/)
  await change(url, 'https://other.invalid')
  assert.equal(reads.length, 1)
  assert.ok(reads[0].signal.aborted)
  await change(url, initial.url)
  await select(1, 'none')
  assert.equal(reads.length, 2)
  assert.ok(reads[1].signal.aborted)
  await select(1, 'bearer')
  assert.equal(reads.length, 3)
  await act(async () => reads[2].resolve({ token: 'current' }))
  await act(async () => { for (const read of reads.slice(0, 2)) read.resolve({ token: 'stale' }) })
  assert.equal(field().value, 'current')
  assert.equal(field().type, 'password')
})

test('OAuth secret can be previewed while editing a replacement only', async t => {
  const initial = { name: 'demo', url: 'https://fixture.invalid', transport: 'http', oauth: 'custom', oauthHasClientSecret: true }
  const { view, byLabel, calls, change } = await mount(t, { initial })
  const field = () => view.root.findByProps({ id: 'add-mcp-oauthClientSecret' })
  assert.equal(field().props.value, '')
  assert.match(field().props.placeholder, /已保存/)
  assert.equal(view.root.findAllByProps({ 'aria-label': '显示客户端密钥' }).length, 0)
  await change(field(), 'new-secret')
  assert.equal(field().props.type, 'password')
  await act(async () => byLabel('显示客户端密钥').props.onClick())
  assert.equal(field().props.type, 'text')
  await change(field(), '')
  assert.equal(field().props.type, 'password')
  assert.deepEqual(calls, [])
})

test('the eye reveals only the selected saved token and never copies the preview into a save', async t => {
  const initial = { name: 'github', transport: 'http', url: 'https://fixture.invalid', hasBearer: true }
  const { view, byLabel, click, change, calls } = await mount(t, { initial }, async () => ({ token: 'saved-credential' }))
  const eye = label => act(async () => { await byLabel(label).props.onClick() })
  const input = () => byLabel('Bearer Token')
  assert.equal(calls.length, 1)
  assert.equal(input().props.type, 'password')
  assert.equal(input().props.value, 'saved-credential')
  await eye('显示令牌')
  assert.deepEqual(structuredClone(calls[0]), { path: '/mcps/reveal-bearer', data: { name: initial.name, url: initial.url } })
  assert.equal(input().props.type, 'text')
  assert.equal(input().props.value, 'saved-credential')
  await click('保存并启用')
  assert.equal(calls.at(-1).data.keepBearer, true)
  assert.doesNotMatch(JSON.stringify(calls), /saved-credential/)
  await eye('隐藏令牌')
  assert.equal(input().props.value, 'saved-credential')
  assert.equal(input().props.type, 'password')
  await change(input(), 'replacement')
  await eye('显示令牌')
  assert.equal(input().props.value, 'replacement')
  assert.equal(input().props.type, 'text')
  assert.equal(calls.length, 2)
  await change(input(), '')
  assert.equal(input().props.type, 'password')
  await eye('显示令牌')
  await change(view.root.findByProps({ placeholder: 'https://...' }), 'https://other.invalid')
  assert.equal(input().props.value, '')
  assert.equal(input().props.type, 'password')
})

test('plugin previews use the owned header locally and hide again on authentication change', async t => {
  const initial = { name: 'github', transport: 'http', url: 'https://fixture.invalid', headers: { Authorization: 'Bearer plugin-value' } }
  const { byLabel, select, calls } = await mount(t, { initial, owner: 'demo-plugin' })
  await act(async () => { await byLabel('显示令牌').props.onClick() })
  assert.equal(byLabel('Bearer Token').props.value, 'plugin-value')
  await select(1, 'none')
  await select(1, 'bearer')
  assert.equal(byLabel('Bearer Token').props.type, 'password')
  assert.equal(byLabel('Bearer Token').props.value, 'plugin-value')
  assert.deepEqual(calls, [])
})

test('a failed reveal stays masked and allows retry without changing the submitted draft', async t => {
  let failures = 0
  const initial = { name: 'demo', transport: 'http', url: 'https://fixture.invalid', hasBearer: true }
  const { byLabel, view, calls, click } = await mount(t, { initial }, async () => {
    if (!failures++) throw new Error('private fixture diagnostic')
    return { token: 'saved-fixture' }
  })
  assert.equal(byLabel('Bearer Token').props.value, '')
  assert.equal(byLabel('Bearer Token').props.type, 'password')
  assert.doesNotMatch(JSON.stringify(view.toJSON()), /private fixture diagnostic/)
  const alert = view.root.findByProps({ role: 'alert' })
  assert.match(alert.children.join(''), /重试/)
  assert.doesNotMatch(byLabel('Bearer Token').props['aria-description'] || '', /已保存/)
  assert.ok(alert.props.id)
  assert.equal(byLabel('Bearer Token').props['aria-describedby'], alert.props.id)
  await act(async () => { await byLabel('显示令牌').props.onClick() })
  assert.equal(byLabel('Bearer Token').props.value, 'saved-fixture')
  assert.equal(byLabel('Bearer Token').props['aria-describedby'], undefined)
  assert.match(byLabel('Bearer Token').props['aria-description'], /已保存/)
  await click('保存并启用')
  assert.equal(calls.at(-1).data.keepBearer, true)
})

test('a second eye click cancels pending reveal and a late response cannot replace a retry', async t => {
  const reads = []
  const initial = { name: 'demo', url: 'https://fixture.invalid', transport: 'http', hasBearer: true }
  const { byLabel } = await mount(t, { initial }, signal => new Promise(resolve => reads.push({ signal, resolve })))
  const press = label => act(async () => { byLabel(label).props.onClick() })
  assert.equal(byLabel('Bearer Token').props['aria-busy'], true)
  assert.doesNotMatch(byLabel('Bearer Token').props['aria-description'] || '', /已保存/)
  await press('显示令牌')
  await press('取消显示令牌')
  assert.equal(reads.length, 1)
  assert.equal(reads[0].signal.aborted, true)
  assert.equal(byLabel('Bearer Token').props['aria-busy'], false)
  assert.doesNotMatch(byLabel('Bearer Token').props['aria-description'] || '', /已保存/)
  await press('显示令牌')
  assert.equal(reads.length, 2)
  await act(async () => reads[1].resolve({ token: 'current' }))
  await act(async () => reads[0].resolve({ token: 'stale' }))
  assert.equal(byLabel('Bearer Token').props.value, 'current')
  await press('隐藏令牌')
  assert.equal(byLabel('Bearer Token').props.value, 'current')
})

test('editing a revealed token drops the preview and submits exactly the visible draft', async t => {
  const initial = { name: 'demo', url: 'https://fixture.invalid', transport: 'http', hasBearer: true }
  const { byLabel, change, calls, click } = await mount(t, { initial }, async () => ({ token: 'abcd' }))
  await act(async () => { await byLabel('显示令牌').props.onClick() })
  for (const text of ['abXcd', 'abXYcd', 'new-token']) {
    await change(byLabel('Bearer Token'), text)
    assert.equal(byLabel('Bearer Token').props.value, text)
  }
  await click('保存并启用')
  assert.equal(calls.at(-1).data.headers.Authorization, 'Bearer new-token')
  assert.equal(calls.at(-1).data.keepBearer, undefined)
})

test('a delayed reveal cannot overwrite newly typed credentials', async t => {
  let resolve, signal
  const initial = { name: 'demo', url: 'https://fixture.invalid', transport: 'http', hasBearer: true }
  const { byLabel, change } = await mount(t, { initial }, s => {
    signal = s
    return new Promise(done => { resolve = done })
  })
  await act(async () => { byLabel('显示令牌').props.onClick() })
  await change(byLabel('Bearer Token'), 'new-value')
  assert.equal(signal.aborted, true)
  await act(async () => resolve({ token: 'stale' }))
  assert.equal(byLabel('Bearer Token').props.type, 'password')
  assert.equal(byLabel('Bearer Token').props.value, 'new-value')
})

test('a masked GitHub Bearer retains the full native length without putting a token or the mask in the payload', async t => {
  const initial = { name: 'github', transport: 'http', url: 'https://api.githubcopilot.com/mcp/', hasBearer: true, bearerSize: 3 }
  const { view, byLabel, change, click, calls } = await mount(t, { initial }, async () => ({ token: 'z'.repeat(40) }))
  const field = () => byLabel('Bearer Token')
  const url = view.root.findByProps({ placeholder: 'https://...' })
  assert.equal(field().props.value.length, 40)
  assert.equal(field().props.title, undefined)
  assert.match(field().props['aria-description'], /已保存/)
  await change(field(), 'fixture-replacement')
  assert.equal(field().props.title, undefined)
  await click('测试连接')
  assert.equal(calls.at(-1).data.headers.Authorization, 'Bearer fixture-replacement')
  assert.equal(calls.at(-1).data.keepBearer, undefined)
  await change(field(), '')
  assert.match(field().props.placeholder, /留空/)
  await change(url, 'https://another.invalid/mcp/')
  assert.match(field().props.placeholder, /重新输入/)
  assert.equal(field().props['aria-description'], undefined)
  await change(url, initial.url)
  assert.equal(field().props.value.length, 40)
  await click('保存并启用')
  assert.equal(calls.at(-1).data.keepBearer, true)
  assert.equal(calls.at(-1).data.headers.Authorization, undefined)
  assert.doesNotMatch(JSON.stringify(calls), /•|z{40}/)
})

test('the actual Hub form reuses a stored Bearer only on the same URL, masks credentials and blocks duplicate Authorization', async t => {
  const initial = { name: 'fixture', transport: 'http', url: 'https://fixture.invalid', headers: { Authorization: 'Bearer old-secret' } }
  const { view, byLabel, byText, change, click, calls } = await mount(t, { initial })
  const field = () => byLabel('Bearer Token')
  assert.equal(field().props.type, 'password')
  assert.equal(field().props.value, 'old-secret')
  assert.equal(field().props.title, undefined)
  assert.doesNotMatch(JSON.stringify(calls), /old-secret/)
  await click('保存并启用')
  assert.equal(calls.at(-1).data.keepBearer, true)
  assert.equal(calls.at(-1).data.headers.Authorization, undefined)
  await change(view.root.findByProps({ placeholder: 'https://...' }), 'https://elsewhere.invalid')
  assert.match(field().props.placeholder, /重新输入/)
  assert.equal(byText('测试连接').props.disabled, true)
  await change(field(), 'Bearer replacement')
  assert.equal(byText('测试连接').props.disabled, false)
  await click('测试连接')
  assert.deepEqual(calls.at(-1).data.headers, { Authorization: 'Bearer replacement' })
  await click('添加请求头')
  await change(view.root.findByProps({ placeholder: '请求头值' }), 'Bearer duplicate')
  assert.equal(byText('保存并启用').props.disabled, true)
  const key = view.root.findByProps({ placeholder: '请求头名称' })
  assert.equal(key.props['aria-invalid'], true)
  await change(key, ' aUtHoRiZaTiOn ')
  assert.equal(byText('测试连接').props.disabled, true)
  assert.match(view.root.findByProps({ role: 'alert' }).children.join(''), /Authorization/)
  await change(key, 'X-Token')
  assert.equal(byText('保存并启用').props.disabled, false)
  assert.equal(view.root.findAllByProps({ role: 'alert' }).length, 0)
})

test('argument actions share one group and JSON mode keeps a single guarded return action', async t => {
  const { view, select, byText, byLabel, click, change } = await mount(t)
  await select(0, 'stdio')
  const group = () => view.root.findByProps({ role: 'group', 'aria-label': '参数操作' })
  assert.deepEqual(group().findAllByType('button').map(n => n.children.at(-1)), ['添加参数', 'JSON'])
  await click('JSON')
  assert.equal(group().findAllByType('button').length, 1)
  await change(byLabel('参数 JSON'), '[')
  assert.equal(byText('逐项编辑').props.disabled, true)
  assert.equal(byLabel('参数 JSON').props['aria-invalid'], true)
  const alert = view.root.findByProps({ role: 'alert' })
  assert.ok(alert.props.id)
  assert.equal(byLabel('参数 JSON').props['aria-describedby'], alert.props.id)
  await change(byLabel('参数 JSON'), '["a b"]')
  assert.equal(byText('逐项编辑').props.disabled, false)
  assert.equal(byLabel('参数 JSON').props['aria-describedby'], undefined)
  assert.equal(view.root.findAllByProps({ role: 'alert' }).length, 0)
  await click('逐项编辑')
  assert.equal(byLabel('参数 1').props.value, 'a b')
})

test('the stdio form shows the right help for each argument mode and places flat variables before cwd', async t => {
  const { view, byLabel, change, click, select } = await mount(t)
  await select(0, 'stdio')
  await click('添加参数')
  assert.equal(byLabel('参数 1').props.placeholder, '每行一个参数，含空格也不用加引号')
  await click('添加参数')
  assert.equal(byLabel('参数 2').props.placeholder, '参数 2')
  await change(byLabel('参数 1'), 'my server')
  assert.equal(byLabel('参数 2').props.placeholder, '每行一个参数，含空格也不用加引号')
  await act(async () => byLabel('移除参数 2').props.onClick())
  await click('JSON')
  assert.equal(byLabel('参数 JSON').props.placeholder, '["-y", "my server"]')
  assert.equal(byLabel('参数 JSON').props.value, '["my server"]')
  await click('逐项编辑')
  assert.equal(byLabel('参数 1').props.value, 'my server')
  await click('添加环境变量')
  await change(byLabel('环境变量名称 1'), 'API_KEY')
  assert.equal(byLabel('环境变量值 1').props.type, 'password')
  const controls = view.root.findAllByType('input')
  assert.ok(controls.indexOf(byLabel('参数 1')) < controls.indexOf(byLabel('环境变量名称 1')))
  assert.ok(controls.indexOf(byLabel('环境变量值 1')) < controls.indexOf(byLabel('工作目录 (cwd)')))
  assert.doesNotMatch(JSON.stringify(view.toJSON()), /cpm-mcp-card-box/)
})

test('the actual Hub form confirms untrusted local commands and sends each argument and cwd to test and save', async t => {
  const { view, byLabel, click, calls, change, select } = await mount(t)
  await select(0, 'stdio')
  await change(view.root.findByProps({ placeholder: 'mcp-name，如 github、notion' }), 'local')
  await change(view.root.findByProps({ placeholder: 'npx' }), 'node')
  await click('添加参数')
  await change(byLabel('参数 1'), 'directory with spaces/main.js')
  await change(byLabel('工作目录 (cwd)'), 'C:\\work dir')
  for (const label of ['测试连接', '保存并启用']) {
    const before = calls.length
    await click(label)
    assert.equal(calls.length, before)
    await click('确认运行')
    assert.deepEqual(calls.at(-1).data.args, ['directory with spaces/main.js'])
    assert.equal(calls.at(-1).data.cwd, 'C:\\work dir')
  }
})

test('Hub opens directly on the MCP form even when DSH provides native import', async t => {
  const { view, byText, calls } = await mount(t, { getImportService: () => assert.fail('leave import to DSH') })
  assert.ok(!byText('从 Codex / Claude Code 导入到 DSH'))
  assert.equal(view.root.findAllByType('input')[0].props.placeholder, 'mcp-name，如 github、notion')
  assert.deepEqual(calls, [])
})
