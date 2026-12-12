import assert from 'node:assert/strict'
import test from 'node:test'
import { bindHostIntegrations, resolveOptionalService } from '../src/host/services.js'
import { resolveRuntimeDshVersion } from '../src/host/runtime.js'
import { createProfileApplicator } from '../src/host/hmr.js'
import * as runtime from '../src/runtime.js'
import * as store from '../src/store.js'

test('Cordis service lookup respects the injection proxy and resolves the active package owner at call time', () => {
  assert.equal(store.resolveOptionalService, resolveOptionalService)
  assert.equal(runtime.createProfileApplicator, createProfileApplicator)
  const scope = {
    get hmr() { throw new Error('forbidden proxy property access') },
    get() { return undefined },
  }
  assert.equal(resolveOptionalService(scope, 'hmr'), undefined)
  const host = { root: { get(key) {
    assert.equal(key, 'pluginPackages')
    return { packageOf(name, url) {
      assert.equal(url, import.meta.url)
      if (name === '@deepseek-ai/dsh-app-boot') throw Error('older profile')
      return { version: '0.3.0-alpha.1' }
    } }
  } } }
  assert.equal(resolveRuntimeDshVersion(host, scope, import.meta.url), '0.3.0-alpha.1')
  host.root.get = () => undefined
  assert.equal(resolveRuntimeDshVersion(host, scope, import.meta.url), undefined)
})

test('scoped skill fallback keeps the global provider and disposes agent effects on reload', () => {
  const callbacks = new Map(), active = new Set(), warnings = []
  const ctx = {
    inject(deps, bind) { callbacks.set(deps.join(','), bind) },
    logger: { warn(message) { warnings.push(message) } },
  }
  const mount = name => {
    assert.equal(active.has(name), false)
    active.add(name)
    return () => active.delete(name)
  }
  let refreshCount = 0
  bindHostIntegrations(ctx, {
    skills: {
      attach(registry, refresh) { assert.equal(registry, 'installed'); refresh(); return mount('global') },
      attachAgents(scope, factory) { assert.equal(factory, null); return mount('scoped') },
    },
    loadScope() { throw Error('no scope') },
    attachAtPluginsAgentHook: () => mount('mention'),
    attachPluginHooksRuntime: () => mount('hook'),
    attachAtPluginsSessionTitleHook: () => mount('title'),
  })
  for (let round = 0; round < 2; round++) {
    const stops = []
    for (const bind of callbacks.values()) bind({
      skills: 'installed',
      emit(name) { assert.equal(name, 'plugin-manager/changed'); refreshCount++ },
      effect(start) { stops.push(start()) },
    })
    assert.equal(active.size, 5)
    for (const dispose of stops.reverse()) dispose()
    assert.equal(active.size, 0)
  }
  assert.equal(warnings.length, 2)
  assert.equal(refreshCount, 2)
})
