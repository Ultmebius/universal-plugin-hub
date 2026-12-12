import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { runInNewContext } from 'node:vm'
import React from 'react'
import { create, act } from 'react-test-renderer'

globalThis.IS_REACT_ACT_ENVIRONMENT = true
const source = readFileSync(new URL('../client/src/mcp/browser.js', import.meta.url), 'utf8')

test('MCP browser masks the user list, ignores superseded reads and cancels all view-owned reads on teardown', async () => {
  const store = { mcps: [], mcpView: { expandedServers: new Set() } }
  const reads = []
  let controller, testRenderer, toolSignal
  const useBrowser = runInNewContext(source + '\nuseMcpBrowser', {
    ...React, React, AbortController, SESSION_STORE: store, GLOBAL_MCP_TOOLS_CACHE: {},
    useHoverPreview: () => [null, () => {}, {}],
    useDshConnectors: () => ({ rows: [] }), groupMcpRows: () => ({}), useAutoMcpTools() {},
    runMcpToolsLoad: ({ options }) => { toolSignal = options.signal },
    api: (path, options) => new Promise(resolve => reads.push({ path, options, resolve })),
  })
  const state = { plugins: [] }
  function Fixture() {
    controller = useBrowser({ state, view: { type: 'mcp' }, browseUnmountedRef: React.useRef(false) })
    return null
  }
  await act(async () => { testRenderer = create(React.createElement(Fixture)) })
  assert.equal(reads.length, 1)
  assert.equal(reads[0].path, '/mcps')
  assert.equal(reads[0].options.headers['X-UPH-Mask-Bearer'], '1')
  const latest = controller.refreshMcps()
  assert.equal(reads[0].options.signal.aborted, true)
  const rows = [{ name: 'latest', enabled: false }]
  await act(async () => { reads[1].resolve({ mcps: rows }); await latest })
  await act(async () => { reads[0].resolve({ mcps: [{ name: 'stale' }] }) })
  assert.equal(store.mcps, rows)
  controller.loadGlobalTools('user-mcp', 'latest')
  const pending = controller.refreshMcps()
  await act(() => testRenderer.unmount())
  assert.equal(toolSignal.aborted, true)
  assert.equal(reads[2].options.signal.aborted, true)
  reads[2].resolve({ mcps: [] })
  assert.equal(await pending, null)
  assert.equal(store.mcps, rows)
})
