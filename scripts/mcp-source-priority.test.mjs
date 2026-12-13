import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

const home = mkdtempSync(join(tmpdir(), 'hub-priority-'))
process.env.DSH_HOME = home
process.env.DSH_PROFILE = 'desktop'
process.env.DSH_AGENTS_HOME = join(home, 'agents')
process.env.UPH_OAUTH_STORE_DIR = join(home, 'oauth')
mkdirSync(join(home, 'profiles', 'desktop'), { recursive: true })
after(() => rmSync(home, { recursive: true, force: true }))
const { listConnectors } = await import('../src/parser.js')

function write(dir, file, data) {
  const path = join(dir, file)
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, typeof data === 'string' ? data : JSON.stringify(data))
}
const base = 'https://example.test/mcp'
const endpoint = client => ({ url: base + '?client=' + client, headers: { 'x-source': client } })
function mixed(dir) {
  write(dir, '.claude-plugin/plugin.json', { name: 'exa', mcpServers: { exa: endpoint('claude') } })
  write(dir, 'mcp.json', { mcpServers: { exa: endpoint('agent') } })
  write(dir, 'server.json', { name: 'ai.exa/exa', remotes: [{ type: 'streamable-http', url: base }] })
}

test('connector name placeholders keep concrete MCP definitions and allow later real overrides', () => {
  const dir = join(home, 'placeholders')
  const mcpServers = { alpha: { command: 'node', args: ['server.js'] }, beta: endpoint('real') }
  const [local, remote, empty] = listConnectors(dir, { mcpServers, connectors: ['alpha', { name: 'beta' }, 'empty'] })
  assert.equal(local.command, 'node')
  assert.deepEqual(local.args, ['server.js'])
  assert.equal(remote.url, mcpServers.beta.url)
  assert.deepEqual(remote.headers, mcpServers.beta.headers)
  assert.equal(empty.name, 'empty')
  assert.equal(listConnectors(dir, { mcpServers, connectors: [{name:'alpha',url:base}, 'alpha'] })[0].url,base)
})

test('one Claude connector wins over portable and registry sources without merging headers', () => {
  const dir = join(home, 'mixed')
  mixed(dir)
  const rows = listConnectors(dir)
  assert.deepEqual(rows.map(c => c.name), ['exa'])
  assert.equal(rows[0].url, base + '?client=claude')
  assert.deepEqual(rows[0].headers, { 'x-source': 'claude' })
})

test('Claude root first, later declarations win by name, distinct services survive', () => {
  const dir = join(home, 'claude')
  write(dir, '.mcp.json', { mcpServers: { a: endpoint('root'), b: { url: base } } })
  write(dir, 'more.json', { a: endpoint('file'), c: endpoint('custom') })
  write(dir, '.claude-plugin/plugin.json', { name: 'demo', mcpServers: ['./more.json', { a: endpoint('inline') }] })
  write(dir, 'mcp.json', { mcpServers: { otherClient: endpoint('agent') } })
  assert.deepEqual(listConnectors(dir).map(c => c.url), [base + '?client=inline', base, base + '?client=custom'])
})

test('Codex explicit file takes precedence over default, then portable works on its own', () => {
  const dir = join(home, 'codex')
  write(dir, '.codex-plugin/plugin.json', { name: 'code', mcpServers: './other.json' })
  write(dir, 'other.json', { primary: endpoint('code') })
  write(dir, '.mcp.json', { ignored: endpoint('unused') })
  assert.deepEqual(listConnectors(dir).map(c => c.name), ['primary'])
  const portable = join(home, 'portable')
  write(portable, 'mcp.json', { mcpServers: { portable: endpoint('agent') } })
  write(portable, 'server.json', { name: 'demo/second', remotes: [{ type: 'http', url: base }] })
  assert.deepEqual(listConnectors(portable).map(c => c.name), ['portable'])
})

test('broken declarations report a problem and never select a fallback service', () => {
  const dir = join(home, 'invalid')
  write(dir, 'server.json', { name: 'demo/second', remotes: [{ type: 'http', url: base }] })
  write(dir, '.mcp.json', '{invalid')
  const rows = listConnectors(dir)
  assert.deepEqual(rows.map(c => c.name), [])
  assert.match(rows.warning, /MCP/)
  write(dir, '.mcp.json', { mcpServers: {} })
  assert.equal(listConnectors(dir)[0].registryOnly, true)
  for (const mcpServers of ['./missing.json', { broken: null }, { broken: {} }]) {
    const result = listConnectors(dir, { mcpServers })
    assert.equal(result.length, 0)
    assert.match(result.warning, /MCP/)
  }
})

const { installedDir, readState, writeState, sourceCacheDir } = await import('../src/store.js')
const { installedPluginDetail, installPlugin, togglePlugin } = await import('../src/install.js')
const { saveConnectorAuth } = await import('../src/mcp/connectors.js')
const { getConnectorEntry } = await import('../src/mcp/definitions.js')
const { readMcpToolsState, writeMcpToolsState } = await import('../src/mcp/tools-state.js')
const { oauthCredentialKey } = await import('../src/oauth-config.js')
const { readOAuthRecord, writeOAuthRecord } = await import('../src/oauth-store.js')
const { execFileSync } = await import('node:child_process')
const { createServer } = await import('node:http')

test('configured numbered connector stays manageable even while disabled, cache alone does not retain it', async () => {
  const dir = installedDir('saved')
  mixed(dir)
  writeState({ ...readState(), plugins: [{ name: 'saved', sourceId: 'original', enabled: false }] })
  const saved = readMcpToolsState()
  saved['saved::exa-2'] = { cachedTools: [{ name: 'previous' }] }
  writeMcpToolsState(saved)
  assert.deepEqual(installedPluginDetail('saved').connectors.map(c => c.name), ['exa'])
  saved['saved::exa-2'].savedConnectorTemplate = endpoint('manual')
  writeMcpToolsState(saved)
  const row = installedPluginDetail('saved').connectors.find(c => c.name === 'exa-2')
  assert.equal(row?.url, base + '?client=manual')
  assert.equal(row.enabled, false)
  assert.equal(row.configured, true)
})

test('real HTTP probes preserve old OAuth, numbered connector and tool choices across update, restart and toggle', async t => {
  const calls = []
  const server = createServer(async (req, res) => {
    let data = ''
    for await (const chunk of req) data += chunk
    if (req.method !== 'POST') return res.writeHead(405).end()
    const msg = JSON.parse(data)
    calls.push([req.url, req.headers['x-source'], req.headers.authorization])
    if (msg.id == null) return res.writeHead(202).end()
    const result = msg.method === 'initialize'
      ? { protocolVersion: msg.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'local', version: '1' } }
      : { tools: [{ name: 'search', inputSchema: { type: 'object' } }] }
    res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result }))
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => server.close())
  const url = 'http://127.0.0.1:' + server.address().port + '/mcp'
  const oldUrl = url + '?client=agent'
  const sourceId = 'fixture'
  const dir = sourceCacheDir(sourceId)
  write(dir, '.claude-plugin/marketplace.json', { name: 'local', plugins: [{ name: 'exa', source: './' }] })
  write(dir, '.claude-plugin/plugin.json', { name: 'exa', mcpServers: { exa: { url: url + '?client=claude', headers: { 'x-source': 'claude' } } } })
  write(dir, 'mcp.json', { mcpServers: { exa: { url: oldUrl } } })
  write(dir, 'server.json', { name: 'ai.exa/exa', remotes: [{ type: 'http', url }] })
  writeState({ ...readState(), sources: [{ id: sourceId, name: 'Fixture', url: 'offline' }] })
  const install = () => installPlugin({ sourceId, pluginName: 'exa' })
  assert.deepEqual((await install()).connectors, ['exa'])
  async function waitFor(fn) {
    for (let i = 0; i < 100; i++) {
      if (fn()) return
      await new Promise(resolve => setTimeout(resolve, 50))
    }
    assert.ok(fn(), 'local MCP did not reconnect')
  }
  await waitFor(() => getConnectorEntry('exa', 'exa'))
  assert.ok(calls.some(([path, source]) => path === '/mcp?client=claude' && source === 'claude'))
  calls.length = 0
  const key = oauthCredentialKey('exa', 'exa', oldUrl, 'auto_register')
  writeOAuthRecord(key, { tokens: { access_token: 'local-test', token_type: 'Bearer' } })
  assert.ok(saveConnectorAuth('exa', 'exa', { url: oldUrl, oauth: 'auto_register', headers: { 'x-source': 'agent' } }).ok)
  assert.ok(saveConnectorAuth('exa', 'exa-2', { url }, { rememberDefinition: false }).ok)
  const state = readMcpToolsState()
  state['exa::exa'].disabledTools = ['search']
  writeMcpToolsState(state)
  assert.deepEqual((await install()).connectors, ['exa', 'exa-2'])
  const verify = () => {
    const rows = installedPluginDetail('exa').connectors
    assert.deepEqual(rows.map(c => c.url), [oldUrl, url])
    assert.equal(rows[0].headers['x-source'], 'agent')
    assert.equal(rows[0].oauth, 'auto_register')
    assert.equal(readOAuthRecord(key).tokens.access_token, 'local-test')
    assert.deepEqual(readMcpToolsState()['exa::exa'].disabledTools, ['search'])
  }
  verify()
  const script = "import {installedPluginDetail} from './src/install.js';console.log(JSON.stringify(installedPluginDetail('exa').connectors.map(c=>c.url)))"
  assert.deepEqual(JSON.parse(execFileSync(process.execPath, ['--input-type=module', '-e', script], { encoding: 'utf8' })), [oldUrl, url])
  await togglePlugin('exa', false)
  verify()
  assert.equal(getConnectorEntry('exa', 'exa-2'), null)
  await togglePlugin('exa', true)
  await waitFor(() => installedPluginDetail('exa').connectors.filter(c => c.connected).length === 2)
  verify()
  assert.ok(calls.some(([path, source, token]) => path === '/mcp?client=agent' && source === 'agent' && token === 'Bearer local-test'))
  assert.ok(calls.every(([path,, token]) => path === '/mcp?client=agent' || (path === '/mcp' && !token)))
  write(dir, '.mcp.json', '{broken')
  await assert.rejects(install(), /MCP/)
  verify()
})

test('Claude default stays ahead of Codex metadata overlay, including a same-name conflict', () => {
  const dir = join(home, 'overlay')
  write(dir, '.claude-plugin/plugin.json', { name: 'demo' })
  write(dir, '.mcp.json', { mcpServers: { main: endpoint('root') } })
  write(dir, '.codex-plugin/plugin.json', { name: 'demo', mcpServers: { main: endpoint('code') } })
  assert.deepEqual(listConnectors(dir).map(c => c.url), [base + '?client=root'])
})

test('unreadable Claude manifest cannot silently select an alternate endpoint', () => {
  const dir = join(home, 'bad-manifest')
  mixed(dir)
  write(dir, '.claude-plugin/plugin.json', '{')
  const rows = listConnectors(dir)
  assert.equal(rows.length, 0)
  assert.match(rows.warning, /MCP/)
})

test('an active pre-upgrade URL with no saved template is displayed without inheriting new headers', () => {
  const name = 'legacy'
  mixed(installedDir(name))
  const state = readState()
  state.plugins.push({ name, sourceId: 'original', enabled: true })
  writeState(state)
  assert.ok(saveConnectorAuth(name, 'exa', { url: base, headers: {} }, { rememberDefinition: false }).ok)
  const row = installedPluginDetail(name).connectors[0]
  assert.equal(row.url, base)
  assert.deepEqual(row.headers, {})
})

for (const claude of [true, false]) {
  test('marketplace field persistence keeps ' + (claude ? 'Claude root' : 'Codex explicit') + ' precedence', async () => {
    const name = claude ? 'sidecar' : 'codex-only'
    const dir = sourceCacheDir(name)
    write(dir, '.claude-plugin/marketplace.json', { name, plugins: [{ name, source: './', skills: ['./skills'] }] })
    if (claude) write(dir, '.claude-plugin/plugin.json', { name })
    write(dir, '.mcp.json', { mcpServers: { main: endpoint('root'), extra: endpoint('extra') } })
    write(dir, '.codex-plugin/plugin.json', { name, mcpServers: { main: endpoint('code') } })
    const state = readState()
    state.sources.push({ id: name, name, url: 'offline' })
    writeState(state)
    await installPlugin({ sourceId: name, pluginName: name, initialEnabled: false })
    assert.deepEqual(installedPluginDetail(name).connectors.map(c => c.url),
      claude ? [base + '?client=root', base + '?client=extra'] : [base + '?client=code'])
  })
}

test('a configured numbered registry connector survives an update to the same explicit URL', () => {
  const name = 'same-url'
  const dir = installedDir(name)
  mixed(dir)
  const state = readState()
  state.plugins.push({ name, sourceId: 'original', enabled: true })
  writeState(state)
  assert.ok(saveConnectorAuth(name, 'exa-2', { url: base, headers: { 'x-source': 'saved' } }).ok)
  write(dir, 'mcp.json', { mcpServers: { exa: { url: base } } })
  write(dir, '.claude-plugin/plugin.json', { name, mcpServers: { exa: { url: base } } })
  const rows = installedPluginDetail(name).connectors
  assert.deepEqual(rows.map(c => c.name), ['exa', 'exa-2'])
  assert.equal(rows[1].headers['x-source'], 'saved')
  assert.deepEqual(listConnectors(dir).map(c => c.name), ['exa'])
})

test('marketplace preflight retains invalid-only manifest and rejects broken overlays and mixed maps', async t => {
  const { describePlugin } = await import('../src/parser.js')
  for (const [key, files] of Object.entries({
    single: { '.claude-plugin/plugin.json': '{' },
    sidecar: { '.claude-plugin/plugin.json': { name: 'bad' }, '.codex-plugin/plugin.json': '{' },
    mixed: { '.mcp.json': { api: endpoint('root') }, '.claude-plugin/plugin.json': { name: 'bad', mcpServers: { api: null, other: endpoint('valid') } } },
  })) await t.test(key, () => {
    const dir = join(home, 'bad', key)
    for (const [path, data] of Object.entries(files)) write(dir, path, data)
    write(dir, 'mcp.json', { fallback: endpoint('agent') })
    const rows = describePlugin(dir, { rowFallback: { name: 'bad', source: './' } }).connectors
    assert.match(rows.warning || '', /MCP/)
    assert.ok(!rows.some(c => c.name === 'fallback' || c.name === 'api'))
  })
})
