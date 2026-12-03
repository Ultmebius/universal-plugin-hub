import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, existsSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { tmpdir } from 'node:os'
import { Readable } from 'node:stream'
import { setTimeout as pause } from 'node:timers/promises'
import { mountRoutes } from '../src/routes.js'
import { ARTWORK_FORMAT } from '../src/catalog-artwork.js'
import { marketRoot, readState, writeState, sourceCacheDir, statePath, normalizeGitRepoUrl, sourceIdFromGitUrl } from '../src/store.js'
import { createSkillsManager } from '../src/skills.js'

function write(file, data) {
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, typeof data === 'string' ? data : JSON.stringify(data))
}

test('DELETE /sources/:sourceId cleans up state.tabOrder and preserves remaining order', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'hub-source-delete-'))
  const oldHome = process.env.DSH_HOME
  const oldAgents = process.env.DSH_AGENTS_HOME
  process.env.DSH_HOME = join(root, 'dsh')
  process.env.DSH_AGENTS_HOME = join(root, 'agents')

  let handler
  mountRoutes(
    { register(route) { handler = route.handler } },
    (() => {
      write(join(process.env.DSH_AGENTS_HOME, 'skills', 'demo-skill', 'SKILL.md'), '---\nname: demo-skill\ndescription: demo\n---\nbody\n')
      return createSkillsManager()
    })(),
  )

  const request = async (method, path, headers = {}, body) => {
    const res = {
      status: 0,
      headers: {},
      body: null,
      writeHead(status, hdrs) {
        this.status = status
        this.headers = hdrs || {}
      },
      end(chunk) {
        this.body = chunk ? JSON.parse(String(chunk)) : null
      },
    }
    const req = Readable.from(body === undefined ? [] : [Buffer.from(JSON.stringify(body))])
    await handler(Object.assign(req, { method, url: `/universal-plugin-hub/api${path}`, headers }), res)
    return res
  }

  try {
    await t.test('market artwork is prepared during naming and removed with the source', async () => {
      const sourceId = 'example-prefetch-market'
      const url = 'https://github.com/example/prefetch-market.git'
      const checkout = sourceCacheDir(sourceId)
      write(join(checkout, '.git', 'uph-clone-complete'), '')
      write(join(checkout, '.git', 'config'), `[remote "origin"]\n  url = ${url}\n`)
      write(join(checkout, '.claude-plugin', 'marketplace.json'), { plugins: [{ name: 'tile', source: './tiles/tile' }] })
      write(join(checkout, 'tiles', 'tile', '.antigravity-plugin', 'plugin.json'), { name: 'tile', logo: './icon.svg' })
      const svg = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16"><circle fill="#55aaff" cx="8" cy="8" r="6"/></svg>'
      write(join(checkout, 'tiles', 'tile', 'icon.svg'), svg)
      const snapshotFile = join(marketRoot(), 'catalog-artwork', `v${ARTWORK_FORMAT}`, `${sourceId}.json`)
      const headers = { 'x-uph-catalog-view': 'compact' }
      assert.equal((await request('POST', '/sources/ensure', headers, { url })).body.pluginCount, 1)
      for (let attempt = 0; attempt < 50 && !existsSync(snapshotFile); attempt++) await pause(20)
      assert.ok(existsSync(snapshotFile), 'preview warms artwork before the user confirms the source')
      const added = await request('POST', '/sources', headers, { url, name: 'Artwork test market' })
      assert.equal(added.body.plugins[0].iconsDeferred, true)
      const artwork = await request('GET', `/market/artwork?sourceId=${sourceId}`)
      assert.deepEqual(artwork.body.icons.tile, { src: 'data:image/svg+xml;base64,' + Buffer.from(svg).toString('base64') })
      const compact = await request('GET', `/market?sourceId=${sourceId}`, headers)
      assert.equal(compact.body.artworkPreview.sourceId, sourceId)
      assert.equal(compact.body.artworkPreview.format, ARTWORK_FORMAT)
      assert.deepEqual(compact.body.artworkPreview.icons, artwork.body.icons)
      assert.equal((await request('DELETE', `/sources/${sourceId}`)).status, 200)
      assert.equal(existsSync(snapshotFile), false)
    })

    await t.test('fresh state seeds Anthropic once', async () => {
      const initial = readState()
      assert.deepEqual(initial.sources.map((source) => source.id), ['anthropic'])
      assert.equal(Object.hasOwn(initial.sources[0], 'builtin'), false)
      const del = await request('DELETE', '/sources/anthropic')
      assert.equal(del.status, 200)
      assert.deepEqual(readState().sources, [])
    })

    await t.test('legacy Anthropic can be reordered, deleted with its cache, and added again', async () => {
      const url = 'https://github.com/anthropics/claude-plugins-official.git'
      write(join(sourceCacheDir('anthropic'), '.claude-plugin', 'marketplace.json'), { plugins: [] })
      write(statePath(), {
        sources: [
          { id: 'anthropic', name: 'Anthropic', url, builtin: true },
          { id: 'custom-alpha', name: 'Alpha', url: 'https://github.com/example/alpha.git' },
        ],
        plugins: [],
      })
      const before = await request('GET', '/state')
      assert.equal(Object.hasOwn(before.body.sources.find((source) => source.id === 'anthropic'), 'builtin'), false)

      const order = ['custom-alpha', 'skills-local', 'anthropic']
      const reordered = await request('POST', '/sources/reorder', {}, { sourceIds: order })
      assert.equal(reordered.status, 200)
      assert.deepEqual((await request('GET', '/state')).body.sources.map((source) => source.id), order)

      const del = await request('DELETE', '/sources/anthropic')
      assert.equal(del.status, 200)
      assert.deepEqual(readState().tabOrder, ['custom-alpha', 'skills-local'])
      assert.deepEqual((await request('GET', '/state')).body.sources.map((source) => source.id), ['custom-alpha', 'skills-local'])
      assert.equal(existsSync(sourceCacheDir('anthropic')), false)

      const staleReorder = await request('POST', '/sources/reorder', {}, { sourceIds: order })
      assert.equal(staleReorder.status, 200)
      assert.deepEqual(readState().tabOrder, ['custom-alpha', 'skills-local'])

      // Supply a cached checkout for the new add, so the test does not need GitHub.
      write(join(sourceCacheDir('anthropic'), '.git', 'uph-clone-complete'), '')
      write(join(sourceCacheDir('anthropic'), '.git', 'config'), `[remote "origin"]\n  url = ${url}\n`)
      const preview = await request('POST', '/sources/ensure', {}, { url: 'anthropics/claude-plugins-official' })
      assert.equal(preview.status, 200)
      assert.equal(preview.body.sourceId, 'anthropic')
      const added = await request('POST', '/sources', {}, { url, name: 'Anthropic' })
      assert.equal(added.status, 200)
      assert.equal(added.body.source.id, 'anthropic')
      assert.deepEqual((await request('GET', '/state')).body.sources.map((source) => source.id), order)
    })

    await t.test('removes deleted sourceId from state.tabOrder and reflects immediately in GET /state', async () => {
      write(join(sourceCacheDir('custom-alpha'), '.claude-plugin', 'marketplace.json'), {
        plugins: [{ name: 'alpha-plugin', source: './' }],
      })
      write(join(sourceCacheDir('custom-beta'), '.claude-plugin', 'marketplace.json'), {
        plugins: [{ name: 'beta-plugin', source: './' }],
      })
      writeState({
        sources: [
          { id: 'anthropic', name: 'Anthropic', url: 'https://github.com/anthropics/claude-plugins-official.git' },
          { id: 'custom-alpha', name: 'Alpha', url: 'https://github.com/example/alpha.git' },
          { id: 'custom-beta', name: 'Beta', url: 'https://github.com/example/beta.git' },
        ],
        plugins: [],
        tabOrder: ['anthropic', 'custom-alpha', 'skills-local', 'custom-beta'],
      })

      const del = await request('DELETE', '/sources/custom-alpha')
      assert.equal(del.status, 200)
      assert.deepEqual(del.body, { ok: true })

      const saved = readState()
      assert.equal(saved.sources.some((s) => s.id === 'custom-alpha'), false)
      assert.deepEqual(saved.tabOrder, ['anthropic', 'skills-local', 'custom-beta'])
      assert.equal(existsSync(sourceCacheDir('custom-alpha')), false)

      const stateRes = await request('GET', '/state')
      assert.equal(stateRes.status, 200)
      assert.deepEqual(stateRes.body.sources.map((s) => s.id), ['anthropic', 'skills-local', 'custom-beta'])
    })

    await t.test('does not synthesize tabOrder when absent on state', async () => {
      write(join(sourceCacheDir('custom-gamma'), '.claude-plugin', 'marketplace.json'), { plugins: [] })
      writeState({
        sources: [
          { id: 'anthropic', name: 'Anthropic', url: 'https://github.com/anthropics/claude-plugins-official.git' },
          { id: 'custom-gamma', name: 'Gamma', url: 'https://github.com/example/gamma.git' },
        ],
        plugins: [],
      })

      const del = await request('DELETE', '/sources/custom-gamma')
      assert.equal(del.status, 200)
      const saved = readState()
      assert.equal(saved.tabOrder, undefined)
    })

    await t.test('installed plugins and cross-origin requests still block deletion', async () => {
      writeState({
        sources: [
          { id: 'anthropic', name: 'Anthropic', url: 'https://github.com/anthropics/claude-plugins-official.git' },
          { id: 'custom-busy', name: 'Busy', url: 'https://github.com/example/busy.git' },
        ],
        plugins: [
          { name: 'github', sourceId: 'anthropic', enabled: false },
          { name: 'busy-plugin', sourceId: 'custom-busy', enabled: true },
        ],
        tabOrder: ['anthropic', 'custom-busy', 'skills-local'],
      })

      const busyRes = await request('DELETE', '/sources/custom-busy')
      assert.equal(busyRes.status, 500)
      assert.deepEqual(readState().tabOrder, ['anthropic', 'custom-busy', 'skills-local'])

      const anthropicRes = await request('DELETE', '/sources/anthropic')
      assert.equal(anthropicRes.status, 500)
      assert.match(anthropicRes.body.error, /仍有已安装插件/)
      assert.deepEqual(readState().tabOrder, ['anthropic', 'custom-busy', 'skills-local'])

      const xOriginRes = await request('DELETE', '/sources/custom-busy', {
        origin: 'https://evil.example',
        host: '127.0.0.1:3000',
      })
      assert.equal(xOriginRes.status, 403)
      assert.deepEqual(readState().tabOrder, ['anthropic', 'custom-busy', 'skills-local'])
    })

    await t.test('POST /sources/reorder keeps existing sources in tabOrder when request contains only stale IDs', async () => {
      writeState({
        sources: [
          { id: 'custom-alpha', name: 'Alpha', url: 'https://github.com/example/alpha.git' },
          { id: 'custom-beta', name: 'Beta', url: 'https://github.com/example/beta.git' },
        ],
        plugins: [],
        tabOrder: ['custom-alpha', 'custom-beta'],
      })
      const res = await request('POST', '/sources/reorder', {}, { sourceIds: ['deleted-only'] })
      assert.equal(res.status, 200)
      const saved = readState()
      assert.deepEqual(saved.tabOrder, ['custom-alpha', 'custom-beta'])
      assert.deepEqual(saved.sources.map((s) => s.id), ['custom-alpha', 'custom-beta'])
    })
  } finally {
    if (oldHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = oldHome
    if (oldAgents === undefined) delete process.env.DSH_AGENTS_HOME
    else process.env.DSH_AGENTS_HOME = oldAgents
    rmSync(root, { recursive: true, force: true })
  }
})

test('normalizeGitRepoUrl strips trailing slashes and sourceIdFromGitUrl normalizes official marketplace variants', () => {
  assert.equal(
    normalizeGitRepoUrl('https://github.com/anthropics/claude-plugins-official/'),
    'https://github.com/anthropics/claude-plugins-official.git',
  )
  assert.equal(
    normalizeGitRepoUrl('anthropics/claude-plugins-official/'),
    'https://github.com/anthropics/claude-plugins-official.git',
  )
  assert.equal(
    normalizeGitRepoUrl('github.com/anthropics/claude-plugins-official/'),
    'https://github.com/anthropics/claude-plugins-official.git',
  )
  assert.equal(sourceIdFromGitUrl('anthropics/claude-plugins-official'), 'anthropic')
  assert.equal(sourceIdFromGitUrl('https://github.com/anthropics/claude-plugins-official/'), 'anthropic')
  assert.equal(sourceIdFromGitUrl('http://github.com/anthropics/claude-plugins-official'), 'anthropic')
})
