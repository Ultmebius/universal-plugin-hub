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
  const parts = ['mcp/connection-form.js', 'mcp/oauth.js', 'mcp/native-fields.js', 'mcp/native-import.js', 'dialogs/add-mcp.js']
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
  assert.equal(byText('测试连接').props.disabled, true)
  await change(field, 'Bearer replacement')
  assert.equal(byText('测试连接').props.disabled, false)
  await click('测试连接')
  assert.deepEqual(calls.at(-1).data.headers, { Authorization: 'Bearer replacement' })
  await click('Add')
  await change(view.root.findByProps({ placeholder: 'Bearer ...' }), 'Bearer duplicate')
  assert.equal(byText('保存并启用').props.disabled, true)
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

test('import is explicit, delegated to DSH with only ids/digests and command consent; normalized collisions cannot be submitted together', async t => {
  const picks = []
  const remote = {
    scanImports: async () => ({ ok: true, value: [
      { kind: 'codex', state: 'read', servers: [{ id: 'a', digest: 'first', name: 'doc-a', url: 'PRIVATE' }] },
      { kind: 'claude-code', state: 'read', servers: [
        { id: 'b', digest: 'second', name: 'Doc_A', command: 'node fixture.js', disabled: true },
        { id: 'c', digest: 'third', name: 'taken', blocked: { kind: 'name-taken' } },
      ] },
    ] }),
    importServers: async selected => { picks.push(structuredClone(selected)); return { ok: true, value: [{ id: 'b', status: 'skipped' }] } },
  }
  const { view, byLabel, byText, change, click, calls } = await mount(t, { getImportService: () => remote })
  await click('从 Codex / Claude Code 导入到 DSH')
  assert.ok(!JSON.stringify(view.toJSON()).includes('PRIVATE'))
  assert.equal(byText('导入到 DSH').props.disabled, true)
  assert.equal(byLabel('taken').props.disabled, true)
  await change(byLabel('doc-a'), true)
  await change(byLabel('Doc_A'), true)
  assert.equal(byLabel('doc-a').props.checked, false)
  await click('导入到 DSH')
  assert.deepEqual(picks, [])
  assert.equal(byText('确认导入并启用').props.disabled, true)
  await change(view.root.findByType('input'), true)
  await click('确认导入并启用')
  assert.deepEqual(picks, [[{ id: 'b', digest: 'second' }]])
  assert.match(JSON.stringify(view.toJSON()), /配置已变化/)
  assert.deepEqual(calls, [])
})
