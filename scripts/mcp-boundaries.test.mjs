import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parse } from 'acorn'
import * as installer from '../src/install.js'
import * as definitions from '../src/mcp/definitions.js'
import * as connectors from '../src/mcp/connectors.js'
import * as transport from '../src/mcp/transport.js'
import * as discovery from '../src/mcp/discovery.js'
import * as state from '../src/mcp/tools-state.js'
import * as plugin from '../src/mcp/plugin.js'

test('legacy MCP entry points alias the same services without exposing private caches', () => {
  const publicApi = new Map([
    [definitions, 'getConnectorId getConnectorEntry connectorRequiresAuth isConnectorAuthenticated oauthConnectorStatus isConnectorActive getPluginConnectors substitutePluginRoot registerConnector userMcpConfig'],
    [connectors, 'unregisterConnector removeUserMcp renameUserMcp toggleConnector verifyConnectorAuth probeConnectorAuth probeUserMcpUpdate enableConnector saveConnectorAuth'],
    [transport, 'queryStdioToolsList cancelActivePluginProbes'],
    [discovery, 'fetchConnectorTools'],
    [state, 'readMcpToolsState writeMcpToolsState getDisabledTools setToolDisabled'],
  ])
  for (const [owner, names] of publicApi) {
    for (const name of names.split(' ')) {
      assert.equal(typeof owner[name], 'function', name)
      assert.equal(installer[name], owner[name], name)
    }
  }
  for (const name of ['MCP_ACTIVATIONS', 'MCP_TOOLS_INFLIGHT', 'MEMORY_TOOLS_CACHE']) {
    assert.equal(name in installer, false, name)
  }
})

test('the Hub MCP graph never imports the installer, HTTP routes, or native connector adapter', () => {
  const root = new URL('../src/', import.meta.url)
  const folder = new URL('mcp/', root)
  const forbidden = new Set(['install.js', 'routes.js', 'host/connectors.js'].map(name => new URL(name, root).href))
  const done = new Set(), active = new Set()
  function check(url) {
    assert.equal(forbidden.has(url.href), false, 'forbidden dependency: ' + url.pathname)
    if (done.has(url.href)) return
    if (active.has(url.href)) {
      assert.equal(url.href.startsWith(folder.href), false, 'MCP dependency cycle: ' + url.pathname)
      return
    }
    active.add(url.href)
    const ast = parse(readFileSync(url, 'utf8'), { ecmaVersion: 'latest', sourceType: 'module' })
    function visit(node) {
      if (!node || typeof node !== 'object') return
      const specifier = node.source?.value
      if (typeof specifier === 'string' && specifier.startsWith('.')) check(new URL(specifier, url))
      for (const value of Object.values(node)) {
        if (Array.isArray(value)) value.forEach(visit)
        else if (value?.type) visit(value)
      }
    }
    visit(ast)
    active.delete(url.href)
    done.add(url.href)
  }
  for (const file of readdirSync(folder).filter(name => name.endsWith('.js'))) check(new URL(file, folder))
  assert.ok(done.has(new URL('mcp/transport.js', root).href))
})

test('upgrade invalidation and uninstall touch only the matching owner and keep the original OAuth bridge', t => {
  const home = mkdtempSync(join(tmpdir(), 'uph-mcp-boundary-'))
  const previous = process.env.DSH_HOME
  process.env.DSH_HOME = home
  t.after(() => {
    if (previous === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previous
    rmSync(home, { recursive: true, force: true })
  })
  const original = { cachedTools: [{ name: 'list' }], cachedToolsResolved: true, disabledTools: ['list'], verifiedStdioConfig: 'old' }
  const owner = 'sample::files', other = 'sample-2::files'
  installer.writeMcpToolsState({ [owner]: original, [other]: original }, { required: true })
  for (const map of [state.MEMORY_TOOLS_CACHE, state.MCP_TOOLS_INFLIGHT]) {
    map.set(owner, {})
    map.set(other, {})
    t.after(() => map.delete(other))
  }
  plugin.invalidateInstalledTools('sample', [{ name: 'files' }])
  assert.deepEqual(state.readMcpToolsState(), { [owner]: { disabledTools: ['list'] }, [other]: original })
  for (const map of [state.MEMORY_TOOLS_CACHE, state.MCP_TOOLS_INFLIGHT]) {
    assert.equal(map.has(owner), false)
    assert.equal(map.has(other), true)
  }
  plugin.clearOwnedTools('sample', new Set(['files']))
  assert.deepEqual(installer.readMcpToolsState(), { [other]: original })
  const bridge = definitions.oauthConnectorRegistration('sample', 'test', { url: 'https://example.invalid/mcp', oauth: 'auto_register' })
  assert.deepEqual(bridge.args, [fileURLToPath(new URL('../src/oauth-bridge.js', import.meta.url))])
})
