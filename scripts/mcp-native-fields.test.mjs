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
async function call(path, body) {
  const req = {
    url: '/universal-plugin-hub/api' + path, method: body ? 'POST' : 'GET',
    headers: { host: '127.0.0.1:8080', origin: 'http://127.0.0.1:8080', 'x-uph-mask-bearer': '1' },
    on(event, cb) {
      if (event === 'data' && body) cb(JSON.stringify(body))
      if (event === 'end') cb()
    },
  }
  const res = { writeHead(status) { this.status = status }, end(payload) { this.body = JSON.parse(payload) } }
  await handler(req, res)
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

test('saved Authorization stays masked, survives a blank edit and never follows a URL change', async t => {
  const value = 'Bearer fixture-secret'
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
  assert.deepEqual(row.headers, { 'X-Mode': 'local' })
  assert.ok(!JSON.stringify(row).includes('fixture-secret'))
  const edited = { ...data, keepBearer: true, headers: { 'X-Mode': 'new' } }
  assert.equal((await call('/mcps/verify', { ...edited, probeOnly: true })).ok, true)
  assert.equal((await call('/mcps/update', edited)).ok, true)
  assert.deepEqual(getConnectorEntry('user-mcp', name).config.headers, { Authorization: value, 'X-Mode': 'new' })
  assert.ok(hits.length && hits.every(item => item === value))
  const count = hits.length
  for (const path of ['/mcps/verify', '/mcps/update']) {
    const refused = await call(path, { ...edited, url: url + '/changed' })
    assert.match(refused.error, /重新输入/)
    assert.equal(hits.length, count)
  }
  const failed = await call('/mcps/verify', { ...data, probeOnly: true, headers: { Authorization: 'Bearer wrong-token' } })
  assert.equal(failed.ok, false)
  assert.equal(failed.status, 401)
  assert.equal(failed.authExpired, undefined)
  assert.ok(!JSON.stringify(failed).includes('wrong-token'))
  assert.ok(!JSON.stringify(readMcpToolsState()).includes('fixture-secret'))
})

function clientFixture() {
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
    api: async (path, opts) => { calls.push({ path, data: JSON.parse(opts.body) }); return { ok: true } },
  }
  runInNewContext(src + '\nglobalThis.Form=AddMcpDialog;', ctx)
  return { Form: ctx.Form, calls }
}
async function mount(t, props = {}) {
  const { Form, calls } = clientFixture()
  let view
  await act(async () => { view = create(React.createElement(Form, { onSaved() {}, showToast() {}, ...props })) })
  t.after(() => act(async () => { view.unmount() }))
  const byLabel = label => view.root.findByProps({ 'aria-label': label })
  const byText = text => view.root.findAllByType('button').find(node => node.children.includes(text))
  const change = (node, value) => act(async () => { node.props.onChange({ target: { value, checked: value } }) })
  const click = text => act(async () => { await byText(text).props.onClick() })
  return { view, byLabel, byText, change, click, calls }
}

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

test('the actual Hub form reuses a stored Bearer only on the same URL, masks credentials and blocks duplicate Authorization', async t => {
  const initial = { name: 'fixture', transport: 'http', url: 'https://fixture.invalid', headers: { Authorization: 'Bearer old-secret' } }
  const { view, byLabel, byText, change, click, calls } = await mount(t, { initial })
  const field = byLabel('Bearer Token')
  assert.equal(field.props.type, 'password')
  assert.equal(field.props.value, '')
  assert.ok(!JSON.stringify(view.toJSON()).includes('old-secret'))
  await click('保存并启用')
  assert.equal(calls.at(-1).data.keepBearer, true)
  assert.equal(calls.at(-1).data.headers.Authorization, undefined)
  await change(view.root.findByProps({ placeholder: 'https://...' }), 'https://elsewhere.invalid')
  assert.match(field.props.placeholder, /重新输入/)
  assert.equal(byText('测试连接').props.disabled, true)
  await change(field, 'Bearer replacement')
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

test('the stdio form shows the right help for each argument mode and places flat variables before cwd', async t => {
  const { view, byLabel, change, click } = await mount(t)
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
  const { view, byLabel, click, calls, change } = await mount(t)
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
