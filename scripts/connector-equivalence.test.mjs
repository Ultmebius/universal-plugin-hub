import test, { after, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { tmpdir } from 'node:os'
import { setTimeout as delay } from 'node:timers/promises'

const home = mkdtempSync(join(tmpdir(), 'hub-equivalence-'))
const previous = process.env.DSH_HOME
process.env.DSH_HOME = home
beforeEach(() => { process.env.DSH_HOME = mkdtempSync(join(home, 'case-')) })
after(() => {
  if (previous == null) delete process.env.DSH_HOME
  else process.env.DSH_HOME = previous
  rmSync(home, { recursive: true, force: true })
})

const { readState, writeState, installedDir, sourceCacheDir } = await import('../src/store.js')
const {
  installedPluginDetail, togglePlugin, installPlugin, uninstallPlugin, toggleConnector, setToolDisabled,
  readMcpToolsState, writeMcpToolsState, enableConnector, getConnectorEntry, getConnectorId,
} = await import('../src/install.js')
const { MCP_ACTIVATIONS } = await import('../src/mcp/tools-state.js')
const { CONNECTOR_ID_CONFLICT } = await import('../src/mcp/definitions.js')
const { MCP_AUTH_TIMEOUT_MS } = await import('../src/mcp/transport.js')
const repoRoot = new URL('../', import.meta.url)
const { warmInstalledConnectorTools } = await import('../src/mcp/discovery.js')

function write(file, data) {
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, JSON.stringify(data))
}

function plugin(name, config, service = 'search') {
  write(join(installedDir(name), '.mcp.json'), { mcpServers: { [service]: config } })
  const record = { name, enabled: true, installedAt: Date.now(), sourceId: 'local' }
  const state = readState()
  writeState({ ...state, plugins: [...state.plugins.filter(p => p.name !== name), record] })
  return record
}

const row = owner => installedPluginDetail(owner).connectors[0]
const group = owner => row(owner).groupKey

test('only equivalent resolved services share a process-local opaque group', () => {
  const url = 'http://127.0.0.1:8080/path?key=secret-value'
  const config = { url, headers: { 'X-Project': 'example', 'X-Region': 'abc' } }
  plugin('one', config)
  plugin('two', { url, headers: { 'X-Region': 'abc', 'X-Project': 'example' } })
  const id = group('one')
  assert.ok(id)
  assert.equal(id, group('two'))
  assert.doesNotMatch(id, /secret-value|example|127\.0\.0\.1/)
  for (const [owner, diff] of Object.entries({
    path: { url: url.replace('path', 'other') },
    port: { url: url.replace('8080', '8081') },
    token: { url: url + '2' },
    header: { headers: { 'X-Project': 'other', 'X-Region': 'abc' } },
    stream: { type: 'sse' },
  })) {
    plugin(owner, { ...config, ...diff })
    assert.notEqual(group(owner), id, owner)
  }
  plugin('alias', config, 'other')
  assert.notEqual(group('alias'), id)
  plugin('unresolved', { url, headers: { foo: '${TOKEN}' } })
  plugin('login', { url: 'https://example.test' })
  assert.ok(!group('unresolved'))
  assert.ok(!group('login'))
  setToolDisabled('two', 'search', 'edit', true)
  assert.notEqual(group('two'), id)
  setToolDisabled('two', 'search', 'edit', false)
  assert.equal(group('two'), id)
  plugin('header-case', { url, headers: { 'x-project': 'example', 'X-REGION': 'abc' } })
  assert.equal(group('header-case'), id)
  plugin('ambiguous-headers', { url, headers: { 'X-Project': 'one', 'x-project': 'two' } })
  assert.ok(!group('ambiguous-headers'))
})

test('stdio compares actual command, arguments, cwd and expanded environment', () => {
  const config = { command: process.execPath, args: ['a', 'b'], env: { ACCOUNT: 'shared' } }
  plugin('local-one', config)
  plugin('local-two', config)
  const id = group('local-one')
  assert.ok(id)
  assert.equal(group('local-two'), id)
  for (const [owner, diff] of Object.entries({
    exec: { command: 'other' }, args: { args: ['b', 'a'] }, cwd: { cwd: './' },
    env: { env: { ACCOUNT: 'other' } }, root: { args: ['${PLUGIN_ROOT}'] },
  })) {
    plugin(owner, { ...config, ...diff })
    assert.notEqual(group(owner), id, owner)
  }
  const scoped = { ...config, env: { CONFIG: '${PLUGIN_DATA}' } }
  plugin('scoped-one', scoped)
  plugin('scoped-two', scoped)
  assert.ok(group('scoped-one') && group('scoped-two'))
  assert.notEqual(group('scoped-one'), group('scoped-two'))
  for (const owner of ['root-a', 'root-b']) plugin(owner, { ...config, args: ['${PLUGIN_ROOT}'] })
  assert.ok(group('root-a') && group('root-b'))
  assert.notEqual(group('root-a'), group('root-b'))
  for (const [name, diff] of Object.entries({
    runtime: { args: ['-e', 'read(process.env.PLUGIN_DATA)'] },
    override: { env: { PLUGIN_ROOT: '${PLUGIN_ROOT}' } },
  })) {
    plugin(name + '-a', { ...config, ...diff })
    plugin(name + '-b', { ...config, ...diff })
    assert.equal(group(name + '-a'), undefined, name)
    assert.equal(group(name + '-b'), undefined, name)
  }
})

async function fixture(t) {
  const calls = { starts: 0, deny: false }
  const server = createServer(async (req, res) => {
    if (req.method !== 'POST') return res.writeHead(405).end()
    let body = ''
    for await (const data of req) body += data
    const { method, id, params } = JSON.parse(body)
    if (id == null) return res.writeHead(202).end()
    if (method === 'initialize') {
      calls.starts++
      await delay(40)
      if (calls.deny) return res.writeHead(403).end()
    }
    const result = method === 'initialize'
      ? { protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'local', version: '1' } }
      : { tools: [] }
    res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ jsonrpc: '2.0', id, result }))
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => server.close())
  return { calls, config: { url: 'http://127.0.0.1:' + server.address().port + '/mcp' } }
}

async function settled() {
  const deadline = Date.now() + 2 * MCP_AUTH_TIMEOUT_MS + 1000
  while (MCP_ACTIVATIONS.size && Date.now() < deadline) await delay(20)
  assert.equal(MCP_ACTIVATIONS.size, 0)
}

test('concurrent installs start once, explicit switches survive plugin off/on and updates', async t => {
  const { config, calls } = await fixture(t)
  const sourceId = 'pair'
  const dir = sourceCacheDir(sourceId)
  const names = ['alpha', 'beta']
  write(join(dir, '.claude-plugin/marketplace.json'), {
    name: 'fixture', plugins: names.map(name => ({ name, source: './' + name })),
  })
  for (const name of names) write(join(dir, name, '.claude-plugin/plugin.json'), { name, mcpServers: { search: config } })
  writeState({ ...readState(), sources: [{ id: sourceId, name: 'Fixture', url: 'offline' }] })
  const install = pluginName => installPlugin({ sourceId, pluginName })
  await Promise.all(names.map(install))
  await settled()
  assert.equal(calls.starts, 1)
  const [active, idle] = names.sort((a, b) => Number(row(b).enabled) - Number(row(a).enabled))
  assert.equal(row(active).connected, true)
  assert.equal(row(idle).enabled, false)
  assert.equal(group(active), group(idle))
  await install(idle)
  await togglePlugin(idle, false)
  await togglePlugin(idle, true)
  await settled()
  assert.equal(calls.starts, 1)
  assert.equal((await toggleConnector(idle, 'search', true)).ok, true)
  await togglePlugin(idle, false)
  await togglePlugin(idle, true)
  await settled()
  assert.equal(row(idle).connected, true)
  assert.equal(row(active).connected, true)
  const restart = `
    import { installedDetails } from './src/install.js'
    console.log(JSON.stringify(installedDetails().filter(p => ['alpha', 'beta'].includes(p.name))
      .map(p => [p.connectors[0].connected, p.connectors[0].groupKey])))
  `
  const restored = JSON.parse(execFileSync(process.execPath, ['--input-type=module', '-e', restart], { cwd: repoRoot, encoding: 'utf8' }))
  assert.equal(restored.length, 2)
  assert.equal(restored[0][0], true)
  assert.equal(restored[1][0], true)
  assert.ok(restored[0][1])
  assert.equal(restored[0][1], restored[1][1])
  assert.notEqual(restored[0][1], group(active))
  toggleConnector(idle, 'search', false)
  await togglePlugin(idle, false)
  await togglePlugin(idle, true)
  await install(idle)
  await settled()
  assert.equal(row(idle).enabled, false)
  assert.equal(row(active).connected, true)
  assert.ok(!JSON.stringify(readMcpToolsState()).includes(group(active)))
  await uninstallPlugin(active)
  assert.equal(getConnectorEntry(idle, 'search'), null)
})

test('upgrade recognizes only unmarked legacy registrations matching the previous plugin default', async t => {
  const { config } = await fixture(t)
  const names = ['default-owner','custom-owner']
  const install = marketplace('legacy', names)
  for (const name of names) {
    const old = config.url + '/' + name
    await install(name, { url: old })
    if (name === 'custom-owner') {
      await enableConnector(name, 'search', { url: old + '/mine' }, { rememberDefinition: false })
    }
    const state = readMcpToolsState(), key = name + '::search'
    assert.equal(state[key].pluginConnectorOwned, true)
    delete state[key].pluginActivation
    state[key].disabledTools = ['restricted']
    writeMcpToolsState(state)
    await install(name, { url: old + '/new' })
    assert.equal(getConnectorEntry(name, 'search')?.config.url, old + (name === 'default-owner' ? '/new' : '/mine'))
    assert.deepEqual(readMcpToolsState()[key].disabledTools, ['restricted'])
  }
})

test('case-only differences in HTTP field names do not start a second connection', async t => {
  const { config, calls } = await fixture(t)
  for (const [name, field, value] of [['one', 'X-Project', 'a'], ['two', 'x-project', 'a'], ['three', 'X-Project', 'b']]) {
    const service = { ...config, headers: { [field]: value } }
    const record = plugin(name, service)
    warmInstalledConnectorTools(name, [{ name: 'search', ...service }], record)
  }
  await settled()
  assert.equal(calls.starts, 2)
  assert.deepEqual(['one', 'two', 'three'].map(name => row(name).connected), [true, false, true])
})

test('a failed write during deactivation keeps the live connection and the previous preference', async t => {
  const { config } = await fixture(t)
  const name = 'persist-failure'
  plugin(name, config)
  assert.equal((await enableConnector(name, 'search', config, { rememberDefinition: false })).ok, true)
  const state = readMcpToolsState()
  const originalRename = fs.renameSync, originalWrite = fs.writeFileSync
  let failing = '.mcp-tools-state.json'
  const fail = file => {
    if (String(file).endsWith(failing)) throw new Error('storage unavailable')
  }
  const rename = t.mock.method(fs, 'renameSync', (from, to) => { fail(to); return originalRename(from, to) })
  const write = t.mock.method(fs, 'writeFileSync', (file, ...args) => { fail(file); return originalWrite(file, ...args) })
  syncBuiltinESMExports()
  try {
    for (failing of ['.mcp-tools-state.json', 'cordis.patch.yml']) {
      assert.throws(() => toggleConnector(name, 'search', false), /storage unavailable/)
      assert.equal(getConnectorEntry(name, 'search')?.config.url, config.url)
      assert.deepEqual(readMcpToolsState(), state)
    }
  } finally {
    rename.mock.restore()
    write.mock.restore()
    syncBuiltinESMExports()
  }
  assert.equal(toggleConnector(name, 'search', false).ok, true)
  assert.equal(readMcpToolsState()[name + '::search'].pluginActivation, 'off')
})

test('an obsolete automatic probe cannot suppress the new installation of the same connector', async t => {
  const { config } = await fixture(t)
  plugin('replaced', config)
  let current = true
  const first = enableConnector('replaced', 'search', config, {
    automatic: true, rememberDefinition: false, canEnable: () => current,
  })
  current = false
  const next = { url: config.url + '/next' }
  const second = enableConnector('replaced', 'search', next, {
    automatic: true, rememberDefinition: false, canEnable: () => true,
  })
  const [oldResult, newResult] = await Promise.all([first, second])
  assert.equal(oldResult.ok, false)
  assert.equal(newResult.ok, true)
  assert.equal(getConnectorEntry('replaced', 'search').config.url, next.url)
})

test('a registry entry restores only a previously enabled manual service, using its saved endpoint', async t => {
  const { config, calls } = await fixture(t)
  const { writeCordisPatch } = await import('../src/install.js')
  const owner = 'saved-registry'
  const record = plugin(owner, config)
  const registry = [{ name: 'search', registryOnly: true, url: config.url + '/changed' }]
  assert.equal((await enableConnector(owner, 'search', config)).ok, true)
  writeCordisPatch([])
  warmInstalledConnectorTools(owner, registry, record)
  await settled()
  assert.equal(getConnectorEntry(owner, 'search')?.config.url, config.url)
  assert.equal(readMcpToolsState()[owner + '::search'].pluginActivation, 'manual')
  toggleConnector(owner, 'search', false)
  warmInstalledConnectorTools(owner, registry, record)
  await settled()
  assert.equal(calls.starts, 2)
  assert.equal(getConnectorEntry(owner, 'search'), null)
})

test('failed automatic probes release the group and a pending manual enable takes precedence', async t => {
  const { config, calls } = await fixture(t)
  const a = plugin('retry-a', config)
  const b = plugin('retry-b', config)
  const warm = record => warmInstalledConnectorTools(record.name, [{ name: 'search', ...config }], record)
  calls.deny = true
  warm(a)
  await settled()
  assert.equal(row(a.name).enabled, false)
  assert.ok(!group(a.name), 'an authorization failure must split the failing owner from healthy rows')
  calls.deny = false
  const manual = enableConnector(a.name, 'search', config)
  warm(b)
  assert.ok((await manual).ok)
  await settled()
  assert.equal(calls.starts, 2)
  assert.equal(row(b.name).enabled, false)
  assert.equal(row(a.name).connected, true)
})

test('verified header credentials group by account, and changing one owner splits only that row', async t => {
  const { config } = await fixture(t)
  const as = token => ({ ...config, headers: { Authorization: 'Bearer ' + token } })
  plugin('acct-a', as('first'))
  plugin('acct-b', as('first'))
  assert.ok(!group('acct-a'))
  for (const owner of ['acct-a', 'acct-b']) {
    assert.equal((await enableConnector(owner, 'search', as('first'))).ok, true)
  }
  const shared = group('acct-a')
  assert.ok(shared)
  assert.equal(group('acct-b'), shared)
  assert.equal((await enableConnector('acct-b', 'search', as('second'))).ok, true)
  assert.ok(group('acct-b'))
  assert.notEqual(group('acct-b'), shared)
  assert.equal(group('acct-a'), shared)
  toggleConnector('acct-b', 'search', false)
  assert.equal(row('acct-a').connected, true)
  assert.notEqual(group('acct-b'), shared)
})

function marketplace(id, names) {
  const dir = sourceCacheDir(id)
  write(join(dir, '.claude-plugin/marketplace.json'), {
    name: id, plugins: names.map(name => ({ name, source: './' + name })),
  })
  writeState({ ...readState(), sources: [{ id, name: id, url: 'offline' }] })
  return async (name, config, initialEnabled = true) => {
    write(join(dir, name, '.claude-plugin/plugin.json'), { name, mcpServers: { search: config } })
    await installPlugin({ sourceId: id, pluginName: name, initialEnabled })
    await settled()
  }
}

test('an updated default follows its new URL, drops a duplicate, and never reuses an obsolete registration for login', async t => {
  const { config, calls } = await fixture(t)
  const install = marketplace('upgrade', ['updating', 'existing'])
  await install('updating', config)
  const changed = { url: config.url + '/changed' }
  await install('updating', changed)
  assert.equal(getConnectorEntry('updating', 'search')?.config.url, changed.url)
  await install('existing', config)
  const before = calls.starts
  await install('updating', config)
  assert.equal(getConnectorEntry('updating', 'search'), null)
  assert.equal(calls.starts, before)
  assert.equal(row('existing').connected, true)
  await install('updating', changed)
  assert.equal(getConnectorEntry('updating', 'search')?.config.url, changed.url)
  await install('updating', { ...changed, headers: { Authorization: 'Bearer ${TOKEN}' } })
  assert.equal(getConnectorEntry('updating', 'search'), null)
  assert.equal(calls.starts, before + 1)
  assert.equal((await enableConnector('updating', 'search', changed)).ok, true)
  await install('updating', config)
  assert.equal(getConnectorEntry('updating', 'search')?.config.url, changed.url)
})

test('an automatically launched stdio connector switches to the updated command arguments', async () => {
  const install = marketplace('stdio-upgrade', ['cli', 'owner-env'])
  const argv = label => ['-e', `
    require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
      const { id, method, params } = JSON.parse(line)
      if (id == null) return
      const result = method === 'initialize'
        ? { protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'cli', version: '1' } }
        : { tools: [] }
      console.log(JSON.stringify({ jsonrpc: '2.0', id, result }))
    })
  `, label]
  await install('cli', { command: process.execPath, args: argv('first') })
  assert.equal(getConnectorEntry('cli', 'search')?.config.args.at(-1), 'first')
  await install('cli', { command: process.execPath, args: argv('second') })
  assert.equal(getConnectorEntry('cli', 'search')?.config.args.at(-1), 'second')
  const legacy = readMcpToolsState()
  delete legacy['cli::search'].pluginActivation
  writeMcpToolsState(legacy)
  await install('cli', { command: process.execPath, args: argv('third') })
  assert.equal(getConnectorEntry('cli', 'search')?.config.args.at(-1), 'third')
  await install('owner-env', { command: process.execPath, args: argv('second'), env: { PLUGIN_DATA: '${PLUGIN_DATA}' } }, false)
  assert.equal(getConnectorEntry('owner-env', 'search'), null)
  await togglePlugin('owner-env', true)
  await settled()
  assert.equal(getConnectorEntry('owner-env', 'search')?.config.args.at(-1), 'second')
})

test('connector IDs isolate hyphen boundaries and punctuation, including after a sibling is removed', async t => {
  const { config } = await fixture(t)
  const names = [['one-two', 'search'], ['one', 'two-search'], ['one', 'two.search']]
  plugin('one-two', config)
  plugin('one', { url: config.url + '/two' }, 'two-search')
  write(join(installedDir('one'), '.mcp.json'), { mcpServers: {
    'two-search': { url: config.url + '/two' }, 'two.search': { url: config.url + '/three' },
  } })
  const urls = [config.url, config.url + '/two', config.url + '/three']
  const entryUrl = ([owner, name]) => getConnectorEntry(owner, name)?.config.url
  for (const [i, [owner, name]] of names.entries()) {
    assert.equal(entryUrl([owner, name]), undefined)
    assert.equal((await enableConnector(owner, name, { url: urls[i] })).ok, true)
  }
  assert.deepEqual(names.map(entryUrl), urls)
  assert.equal(new Set(names.map(([owner, name]) => getConnectorId(owner, name))).size, 3)
  assert.deepEqual(installedPluginDetail('one').connectors.map(c => c.displayUrl).sort(), urls.slice(1).sort())
  await uninstallPlugin('one-two')
  assert.deepEqual(names.map(entryUrl), [undefined, ...urls.slice(1)])
  toggleConnector('one', 'two.search', false)
  assert.equal(entryUrl(names[1]), urls[1])
  assert.equal(entryUrl(names[2]), undefined)
})

test('colliding plugin slugs retain independent registrations when either owner is removed', async t => {
  const { config } = await fixture(t)
  const install = marketplace('slug', ['plug.in', 'plug-in'])
  const changed = { url: config.url + '/other' }
  await install('plug.in', config)
  const original = getConnectorId('plug.in', 'search')
  await install('plug-in', changed)
  const secondary = getConnectorId('plug-in', 'search')
  assert.notEqual(original, secondary)
  assert.equal(getConnectorId('plug.in', 'search'), original)
  assert.equal(getConnectorEntry('plug-in', 'search')?.config.url, changed.url)
  assert.equal(getConnectorEntry('plug.in', 'search')?.config.url, config.url)
  toggleConnector('plug-in', 'search', false)
  assert.equal(row('plug.in').connected, true)
  assert.ok((await toggleConnector('plug-in', 'search', true)).ok)
  await uninstallPlugin('plug.in')
  assert.equal(getConnectorId('plug-in', 'search'), secondary)
  assert.equal(getConnectorEntry('plug-in', 'search')?.config.url, changed.url)
  const restart = `
    import { getConnectorEntry } from './src/install.js'
    console.log(getConnectorEntry('plug-in', 'search')?.id)
  `
  assert.equal(execFileSync(process.execPath, ['--input-type=module', '-e', restart], { cwd: repoRoot, encoding: 'utf8' }).trim(), secondary)
  await install('plug.in', config)
  await uninstallPlugin('plug-in')
  assert.equal(getConnectorEntry('plug.in', 'search')?.config.url, config.url)
})

test('a missing installation directory does not transfer a live legacy connector to a colliding owner', async t => {
  const { config } = await fixture(t)
  plugin('missing.a', config)
  assert.ok((await enableConnector('missing.a', 'search', config)).ok)
  rmSync(installedDir('missing.a'), { recursive: true, force: true })
  plugin('missing-a', { url: config.url + '/other' })
  assert.equal(getConnectorEntry('missing-a', 'search')?.config.url, undefined)
  assert.equal((await toggleConnector('missing-a', 'search', true)).error, CONNECTOR_ID_CONFLICT)
  await uninstallPlugin('missing-a')
  assert.equal(getConnectorEntry('missing.a', 'search')?.config.url, config.url)
})

test('a previously ambiguous legacy slug cannot borrow credentials or overwrite a live registration', async t => {
  const { config } = await fixture(t)
  plugin('old.a', config)
  assert.ok((await enableConnector('old.a', 'search', config)).ok)
  plugin('old-a', { url: config.url + '/other' })
  assert.equal(getConnectorEntry('old-a', 'search'), null)
  assert.ok(!group('old-a'))
  assert.equal((await toggleConnector('old-a', 'search', true)).error, CONNECTOR_ID_CONFLICT)
  toggleConnector('old-a', 'search', false)
  await uninstallPlugin('old-a')
  assert.equal(getConnectorEntry('old.a', 'search')?.config.url, config.url)
})
