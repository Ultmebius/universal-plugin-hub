import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import fs, { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

const root = mkdtempSync(join(tmpdir(), 'uph-ecosystem-'))
const sandbox = { DSH_HOME: join(root, 'home'), DSH_PROFILE: 'desktop', UPH_OAUTH_STORE_DIR: join(root, 'oauth') }
const previous = Object.fromEntries(Object.keys(sandbox).map(key => [key, process.env[key]]))
Object.assign(process.env, sandbox)
after(() => {
  for (const [key, value] of Object.entries(previous)) {
    if (value == null) delete process.env[key]
    else process.env[key] = value
  }
  rmSync(root, { recursive: true, force: true, maxRetries: 5 })
})

const parser = await import('../src/parser.js')
const store = await import('../src/store.js')
const install = await import('../src/install.js')

function write(path, value) {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, typeof value === 'string' ? value : JSON.stringify(value))
}

test('one Claude/Codex descriptor keeps command, auth and agent internals out of marketplace detail', () => {
  const sourceId = 'both'
  const dir = store.sourceCacheDir(sourceId)
  write(join(dir, '.claude-plugin', 'plugin.json'), {
    name: 'vendor-name', version: 'v2.7.0', author: { name: 'Alice' },
    commands: { build: { content: '---\ndescription: Build it\n---\nInternal command body' } },
    mcpServers: { api: { url: 'https://example.test', oauth: 'custom', oauthScope: 'read', oauthClientId: 'fixture-client', oauthClientSecret: 'private-value' } },
    hooks: { Stop: [{ hooks: [{ type: 'command', command: 'echo example' }] }] },
    lspServers: { sample: { command: 'example', settings: { mode: 'sample' } } },
  })
  write(join(dir, '.codex-plugin', 'plugin.json'), {
    name: 'overlay', interface: { displayName: 'Two formats', shortDescription: 'Description' },
    prompts: ['old'],
  })
  write(join(dir, 'skills', 'lint', 'SKILL.md'), '# Lint')
  write(join(dir, 'agents', 'review.md'), '---\nname: review\ndescription: Reviews changes\n---\nPrivate instructions\n')
  write(join(dir, '.mcp.json'), { mcpServers: {
    api: { command: 'unused', oauth: 'none' },
  } })
  const rowFallback = { sourceId, name: 'alias', source: './', prompts: ['new'], strict: false }
  const plugin = parser.describePlugin(dir, { rowFallback, dataDir: join(root, 'data') })
  assert.equal(plugin.name, 'alias')
  assert.equal(plugin.version, '2.7.0')
  assert.equal(plugin.displayName, 'Two formats')
  assert.equal(plugin.author, 'Alice')
  assert.equal(plugin.description, 'Description')
  assert.equal(plugin.source, './')
  assert.equal(plugin.ownership.id, 'both/alias')
  assert.equal(plugin.ownership.installDir, dir)
  assert.equal(plugin.ownership.dataDir, join(root, 'data'))
  assert.deepEqual(plugin.ownership.skills, ['lint', 'build'])
  assert.deepEqual(plugin.ownership.commands, ['build'])
  assert.deepEqual(plugin.ownership.agents, ['review'])
  assert.deepEqual(plugin.ownership.prompts, ['new'])
  assert.deepEqual(plugin.ownership.hooks, ['Stop'])
  assert.deepEqual(plugin.ownership.connectors, ['api'])
  assert.deepEqual(plugin.ownership.lspServers, ['sample'])
  assert.deepEqual(plugin.lspServers[0].configuration, { mode: 'sample' })
  assert.match(plugin.agents[0].instructions, /Private instructions/)
  assert.deepEqual(plugin.authentication.get('api'), { oauth: 'custom', oauthScope: 'read', headers: [], env: [] })
  assert.equal(plugin.connectors.find(c => c.name === 'api').url, 'https://example.test')
  assert.doesNotMatch(JSON.stringify([...plugin.authentication]), /private-value/)
  assert.deepEqual(plugin.connectors, parser.listConnectors(dir))
  const detail = parser.pluginDetail(sourceId, 'alias', './', rowFallback)
  assert.deepEqual(detail.skills, plugin.skills)
  assert.deepEqual(detail.prompts, plugin.prompts)
  assert.deepEqual(detail.icons, plugin.icons)
  assert.equal(detail.connectors.find(c => c.name === 'api').displayUrl, 'https://example.test')
  assert.doesNotMatch(JSON.stringify(detail), /private-value|Private instructions|Internal command body|ownership|dataDir|authentication/)
})

test('capabilities are lazy within an operation and never cached across upgrades or sources', () => {
  const dir = join(root, 'lazy')
  write(join(dir, '.codex-plugin', 'plugin.json'), { name: 'tool', commands: { first: { content: 'First task' } } })
  const first = parser.describePlugin(dir, { sourceId: 'old' })
  assert.deepEqual(first.ownership.commands, ['first'])
  write(join(dir, 'commands', 'second.md'), 'Second task')
  write(join(dir, 'skills', 'later', 'SKILL.md'), 'Generated during installation')
  assert.deepEqual(first.ownership.skills, ['later', 'first'])
  assert.equal(first.commands, first.commands)
  const second = parser.describePlugin(dir, { sourceId: 'new' })
  assert.deepEqual(second.ownership.commands, ['first', 'second'])
  assert.notEqual(first.ownership.id, second.ownership.id)
  assert.equal(first.dataDir, join(dir, '.plugin-data'))
})

test('portable, local and Git rows share a descriptor without changing overlay or source precedence', () => {
  const dir = join(root, 'market')
  write(join(dir, '.agents', 'plugins', 'marketplace.json'), { plugins: [
    { name: 'here', source: { source: 'local', path: './plugins/here' } },
    { name: 'there', source: { source: 'github', repo: 'fixture/repo', ref: 'stable' } },
  ] })
  const pkg = join(dir, 'plugins', 'here')
  write(join(pkg, 'plugin.json'), {
    name: 'here', extensions: { 'com.openai': { version: 'v1.2.3', interface: { developerName: 'Developer' } } },
  })
  write(join(pkg, '.codex-plugin', 'plugin.json'), { name: 'ignored', version: '9.9.9' })
  const rows = parser.parseMarketplaceFromDisk('fixture', dir)
  const local = parser.describePlugin(pkg, { rowFallback: rows.find(r => r.name === 'here') })
  assert.equal(local.version, '1.2.3')
  assert.equal(local.author, 'Developer')
  assert.equal(local.source, './plugins/here')
  const checkout = join(root, 'checkout')
  write(join(checkout, 'package.json'), { version: 'v4.0', 'claude-plugin': { name: 'there', prompts: ['review'] } })
  const git = parser.describePlugin(checkout, { rowFallback: rows.find(r => r.name === 'there') })
  assert.equal(git.version, '4.0')
  assert.deepEqual(git.ownership.prompts, ['review'])
  assert.equal(git.source.url, 'https://github.com/fixture/repo.git')
  assert.equal(git.source.ref, 'stable')
})

test('install, upgrade, detail and removal agree on ownership without rescanning MCP definitions', async () => {
  const sourceId = 'lifecycle'
  const pluginName = 'example'
  const cache = store.sourceCacheDir(sourceId)
  const dir = join(cache, pluginName)
  const target = store.installedDir(pluginName)
  write(join(cache, '.claude-plugin', 'marketplace.json'), { plugins: [{ name: pluginName, source: './example' }] })
  write(join(dir, '.claude-plugin', 'plugin.json'), { name: pluginName, version: '1.0.0' })
  write(join(dir, 'commands', 'compute.md'), 'Run the computation.')
  write(join(dir, '.mcp.json'), { mcpServers: { alpha: { command: 'example' } } })
  const state = store.readState()
  state.sources.push({ id: sourceId, name: 'Fixture', url: 'https://example.test/fixture.git' })
  store.writeState(state)
  const original = fs.readFileSync
  let reads = 0
  fs.readFileSync = function (file, ...args) {
    if (file === join(target, '.mcp.json')) reads++
    return original.call(this, file, ...args)
  }
  syncBuiltinESMExports()
  try {
    const initial = await install.installPlugin({ sourceId, pluginName, initialEnabled: false })
    assert.equal(reads, 1, 'installation should share one scan of the installed connector definitions')
    assert.equal(initial.plugin.connectorCount, 1)
    assert.deepEqual(initial.connectors, ['alpha'])
    assert.deepEqual(initial.skills, ['/compute'])
    write(join(dir, '.claude-plugin', 'plugin.json'), { name: pluginName, version: '2.0.0' })
    write(join(dir, '.mcp.json'), { mcpServers: { beta: { command: 'example' } } })
    parser.invalidateMarketplaceCache(sourceId)
    const updated = await install.installPlugin({ sourceId, pluginName, initialEnabled: false })
    const plugin = parser.describePlugin(target, { sourceId, pluginName })
    const detail = install.installedDetails().find(row => row.name === pluginName)
    assert.equal(plugin.dataDir, store.pluginDataDir(pluginName))
    assert.equal(updated.plugin.version, '2.0.0')
    assert.equal(detail.version, updated.plugin.version)
    assert.deepEqual(plugin.ownership.connectors, ['beta'])
    assert.deepEqual(updated.connectors, plugin.ownership.connectors)
    assert.deepEqual(detail.connectors.map(c => c.name), plugin.ownership.connectors)
    assert.deepEqual(detail.skills.map(s => s.name), plugin.ownership.skills)
    assert.equal(detail.enabled, false)
    await install.uninstallPlugin(pluginName)
    assert.equal(existsSync(target), false)
    assert.equal(install.installedDetails().some(row => row.name === pluginName), false)
  } finally {
    fs.readFileSync = original
    syncBuiltinESMExports()
  }
})
