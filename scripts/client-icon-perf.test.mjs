import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import vm from 'node:vm'
import React from 'react'
import { create, act } from 'react-test-renderer'

const clientSource = readFileSync(new URL('../client/client.js', import.meta.url), 'utf8')
globalThis.IS_REACT_ACT_ENVIRONMENT = true

function loadIconRuntime(overrides = {}) {
  const start = clientSource.indexOf('const BRAND_ICONS = {')
  const end = clientSource.indexOf('\tfunction PluginCard(', start)
  assert.ok(start > 0 && end > start, 'icon components block must exist in client.js')

  const context = {
    ...React,
    React,
    h: React.createElement,
    URL,
    setTimeout,
    clearTimeout,
    localStorage: { getItem: () => '[]', setItem() {} },
    ...overrides,
  }
  vm.runInNewContext(
    clientSource.slice(start, end) +
      '\nconst __origFallback = PluginIconFallback;\n' +
      'PluginIconFallback = function WrappedFallback(props) { globalThis.__fallbackRenders++; return __origFallback(props); };\n' +
      'globalThis.__fallbackRenders = 0;\n' +
      'globalThis.PluginIcon = PluginIcon;\n' +
      'globalThis.PluginIconImage = PluginIconImage;\n' +
      'globalThis.PluginIconFallback = PluginIconFallback;\n' +
      'globalThis.OriginalFallback = __origFallback;\n' +
      'globalThis.artworkHook = useCatalogArtwork;\n' +
      'globalThis.warmCatalogImages = warmCatalogImages;\n' +
      'globalThis.candidates = getPluginIconCandidates;\n' +
      'globalThis.fitArtwork = fitArtwork;\n' +
      'globalThis.saveArtworkHead = saveCatalogArtworkHead;\n' +
      'globalThis.readArtworkHead = sourceId => readCatalogArtworkSeed(sourceId)?.icons;\n' +
      'globalThis.rememberArtwork = rememberCatalogArtwork;\n',
    context,
  )
  context.marketArtwork = (plugin, artwork, eager, isDark) => {
    let tree
    act(() => { tree = create(React.createElement(context.PluginIcon, { plugin, artwork, eager, isDark, catalog: true })) })
    const props = tree.root.findByType('span').props
    act(() => tree.unmount())
    return { props }
  }
  return {
    context,
    resetFallbackCount() {
      context.__fallbackRenders = 0
    },
    get fallbackRenders() {
      return context.__fallbackRenders
    },
  }
}

test('inline data: icons keep .cpm-icon-underlay opacity contract without mounting hidden fallback <img>', () => {
  const { context, resetFallbackCount } = loadIconRuntime()
  const inlineData = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='
  const localUrl = '/universal-plugin-hub/api/plugin-icon?sourceId=s&name=demo&path=icon.png&v=1'

  // 1. PluginIcon with preferPreview: true and inline local preview
  resetFallbackCount()
  let tree
  act(() => {
    tree = create(React.createElement(context.PluginIcon, {
      plugin: {
        name: 'demo',
        icons: {
          light: [localUrl],
          previews: { [localUrl]: inlineData },
        },
      },
      isDark: false,
      eager: true,
      preferPreview: true,
    }))
  })

  const json = tree.toJSON()
  assert.equal(json.children[0].props.className, 'cpm-icon-underlay')
  assert.equal(json.children[0].props.style.opacity, 0, 'underlay must be transparent when inline image is active')
  assert.equal(json.children[0].children, null, 'inline icon must NOT mount fallback inside underlay on frame 0')
  assert.equal(context.__fallbackRenders, 0, 'PluginIconFallback must NOT render when inline preview is active')

  const imgs = tree.root.findAllByType('img')
  assert.equal(imgs.length, 1, 'only one <img> should be mounted for an inline icon')
  assert.equal(imgs[0].props.src, inlineData)

  // 2. If the inline icon errors and index advances to the non-data URL, fallback mounts immediately
  act(() => {
    imgs[0].props.onError()
  })
  const afterError = tree.toJSON()
  assert.equal(afterError.children[0].props.style.opacity, 1, 'underlay becomes visible while next candidate loads')
  assert.ok(context.__fallbackRenders >= 1, 'fallback must render immediately once inline icon errors to non-data URL')
  const imgsAfterError = tree.root.findAllByType('img')
  assert.equal(imgsAfterError.length, 2, 'fallback <img> and next candidate <img> both mount after inline failure')
  const underlayImg = afterError.children[0].children[0].children[0]
  assert.equal(underlayImg.type, 'img')
  assert.equal(underlayImg.props.fetchPriority, 'low', 'fallback mounted behind pending non-inline candidate must be deprioritized')

  act(() => tree.unmount())
})

test('direct inline PluginIconImage candidate does not mount hidden fallback <img> until error', () => {
  const { context, resetFallbackCount } = loadIconRuntime()
  const inlineSvg = 'data:image/svg+xml;base64,PHN2Zz48L3N2Zz4='

  resetFallbackCount()
  let tree
  act(() => {
    tree = create(React.createElement(context.PluginIcon, {
      plugin: {
        name: 'direct-inline',
        icons: { light: [inlineSvg] },
      },
      isDark: false,
      eager: true,
    }))
  })

  const json = tree.toJSON()
  assert.equal(json.children[0].props.className, 'cpm-icon-underlay')
  assert.equal(json.children[0].props.style.opacity, 0)
  assert.equal(json.children[0].children, null)
  assert.equal(tree.root.findAllByType('img').length, 1)
  act(() => { tree.root.findByType('img').props.onError() })
  assert.equal(context.__fallbackRenders, 1)
  assert.notEqual(tree.root.findByType('img').props.src, inlineSvg, 'failed inline artwork must never be the fallback')
  act(() => tree.unmount())
})

test('catalog opens with saved artwork and only publishes the newest complete snapshot', async () => {
  const requests = []
  const storage = new Map()
  const lastScroll = { current: 0 }
  let clock = 1000
  let deferred
  const { context } = loadIconRuntime({
    localStorage: { getItem: (key) => storage.get(key), setItem: (key, value) => storage.set(key, value), removeItem: (key) => storage.delete(key) },
    api: (path) => new Promise((resolve) => requests.push({ path, resolve })),
    __UPH_CATALOG_ARTWORK__: { format: 7, sourceId: 'fixture', updatedAt: 50, icons: {} },
    Date: { now: () => clock },
    setTimeout: (callback) => { deferred = callback; return 1 },
    clearTimeout: () => { deferred = null },
  })
  const rows = [{ name: 'alpha' }, { name: 'removed' }]
  const first = { alpha: { src: 'data:image/png;base64,b2xk' }, removed: { src: 'data:image/png;base64,YQ==' } }
  const fresh = { alpha: { src: 'data:image/png;base64,bmV3' } }
  context.saveArtworkHead('fixture', first, rows, 100)
  function Snapshot({ catalog }) {
    const { icons } = context.artworkHook('fixture', catalog, lastScroll)
    return React.createElement('output', null, JSON.stringify(icons))
  }
  let tree
  const shown = () => JSON.parse(tree.toJSON().children[0])
  act(() => { tree = create(React.createElement(Snapshot, { catalog: rows })) })
  assert.deepEqual(shown(), first)
  act(() => { tree.update(React.createElement(Snapshot, { catalog: rows.slice(0, 1) })) })
  assert.deepEqual(shown(), first)
  assert.deepEqual(requests.map(({ path }) => path), Array(2).fill('/market/artwork?sourceId=fixture'))
  lastScroll.current = clock
  await act(async () => { requests[1].resolve({ format: 7, revision: 'new', updatedAt: 200, icons: fresh }) })
  assert.deepEqual(shown(), first, 'a ready batch waits for scrolling to stop')
  clock += 200
  act(() => { deferred() })
  assert.deepEqual(shown(), fresh, 'the removed entry is discarded with the old snapshot')
  await act(async () => { requests[0].resolve({ format: 7, revision: 'old', updatedAt: 80, icons: first }) })
  assert.deepEqual(shown(), fresh)
  act(() => tree.unmount())
})

test('the first paint has brand or bundled artwork with no letter placeholder', () => {
  const { context } = loadIconRuntime()
  const exa = context.marketArtwork({ name: 'exa', sourceId: 'anthropic', iconsDeferred: true }, undefined, true)
  const active = context.marketArtwork({ name: 'activecampaign', iconsDeferred: true }, undefined, true)
  const agent = context.marketArtwork({ name: 'agent-sdk-dev', iconsDeferred: true }, undefined, true)
  assert.match(exa.props.style['--cpm-local-artwork'], /data:image\/png/)
  assert.match(active.props.style['--cpm-local-artwork'], /data:image\/webp/)
  assert.notEqual(agent.props['data-cpm-graphic'], undefined)
  for (const image of [exa, active, agent]) assert.ok(!Object.hasOwn(image.props, 'data-icon-initial'))
})

test('a catalog card keeps its current artwork while a replacement loads, fails, or is transparent', () => {
  const plugin = { name: 'fixture' }
  const first = 'data:image/png;base64,b2xk'
  const next = 'data:image/png;base64,bmV3'
  const empty = 'data:image/png;base64,ZW1wdHk='
  const pixels = new Uint8ClampedArray(48 * 48 * 4)
  const { context } = loadIconRuntime({ document: { createElement: () => ({ getContext: () => ({
    clearRect() {}, drawImage(image) { pixels.fill(image.src === empty ? 0 : 255) },
    getImageData() { return { data: pixels } },
  }) }) } })
  const render = src => React.createElement(context.PluginIcon, { plugin, catalog: true, artwork: { src } })
  const loaded = src => {
    const attrs = new Set()
    return { src, complete: true, naturalWidth: 38, naturalHeight: 38,
      hasAttribute: key => attrs.has(key), setAttribute: key => attrs.add(key) }
  }
  let tree
  const images = () => tree.root.findAllByType('img')
  act(() => { tree = create(render(first)) })
  act(() => images()[0].props.onLoad({ currentTarget: loaded(first) }))
  act(() => tree.update(render(next)))
  assert.deepEqual(images().map(image => image.props.src), [first, next])

  const failed = loaded(next)
  act(() => images()[1].props.onError({ currentTarget: failed }))
  assert.ok(failed.hasAttribute('data-failed'))
  assert.equal(images()[0].props.src, first)

  act(() => tree.update(render(empty)))
  const transparent = loaded(empty)
  act(() => images()[1].props.onLoad({ currentTarget: transparent }))
  assert.ok(transparent.hasAttribute('data-failed'))
  assert.ok(!transparent.hasAttribute('data-ready'))
  assert.deepEqual(images().map(image => image.props.src), [first, empty])

  const replacement = 'data:image/png;base64,dGhpcmQ='
  act(() => tree.update(render(replacement)))
  act(() => images()[1].props.onLoad({ currentTarget: loaded(replacement) }))
  assert.deepEqual(images().map(image => image.props.src), [replacement])
  act(() => tree.unmount())
})

test('older icon storage and late snapshots cannot override current artwork', () => {
  const old = { src: 'data:image/png;base64,b2xk' }
  const fresh = { src: 'data:image/png;base64,bmV3' }
  const storage = new Map([
    ['cpm_catalog_artwork_head_v3', JSON.stringify(['fixture'])],
    ['cpm_catalog_artwork_head_v3:fixture', JSON.stringify({ updatedAt: 9999, icons: { plugin: old } })],
    ['cpm_catalog_artwork_head_v4:fixture', JSON.stringify({ updatedAt: 200, icons: { plugin: old, other: old } })],
    ['unrelated', 'keep'],
  ])
  const { context } = loadIconRuntime({
    localStorage: {
      get length() { return storage.size },
      key: index => [...storage.keys()][index],
      getItem: key => storage.get(key) || null,
      setItem: (key, value) => storage.set(key, value),
      removeItem: key => storage.delete(key),
    },
    __UPH_CATALOG_ARTWORK__: { format: 7, sourceId: 'fixture', updatedAt: 200, icons: { plugin: fresh } },
  })
  assert.equal(context.readArtworkHead('fixture').plugin, fresh, 'server wins a timestamp tie')
  assert.equal(context.readArtworkHead('fixture').other.src, old.src, 'the browser cache fills gaps from a different display order')
  assert.equal(storage.has('cpm_catalog_artwork_head_v3:fixture'), false)
  assert.equal(storage.has('cpm_catalog_artwork_head_v3'), false)
  assert.equal(storage.get('unrelated'), 'keep')
  context.saveArtworkHead('fixture', { plugin: fresh }, [{ name: 'plugin' }], 300)
  context.saveArtworkHead('fixture', { plugin: old }, [{ name: 'plugin' }], 250)
  assert.equal(context.readArtworkHead('fixture').plugin.src, fresh.src)
  const latest = { revision: 'latest', updatedAt: 300, icons: { plugin: fresh } }
  assert.equal(context.rememberArtwork('fixture', latest), latest)
  assert.equal(context.rememberArtwork('fixture', { revision: 'older', updatedAt: 250, icons: { plugin: old } }), latest)
})

test('catalog artwork responses cannot replace a newer startup icon with older bytes', async () => {
  const current = { example: { src: 'data:image/png;base64,bmV3' } }
  const old = { example: { src: 'data:image/png;base64,b2xk' } }
  const rows = [{ name: 'example' }]
  let response = { format: 7, revision: 'older', updatedAt: 40, icons: old }
  const { context } = loadIconRuntime({
    api: () => Promise.resolve(response),
    __UPH_CATALOG_ARTWORK__: { format: 7, sourceId: 'fixture', updatedAt: 50, icons: current },
  })
  function Snapshot({ catalog }) {
    return React.createElement('output', null, JSON.stringify(context.artworkHook('fixture', catalog).icons))
  }
  let tree
  await act(async () => { tree = create(React.createElement(Snapshot, { catalog: rows })) })
  assert.deepEqual(JSON.parse(tree.toJSON().children[0]), current)
  response = { format: 6, revision: 'previous-version', updatedAt: 90, icons: old }
  await act(async () => { tree.update(React.createElement(Snapshot, { catalog: [...rows] })) })
  assert.deepEqual(JSON.parse(tree.toJSON().children[0]), current)
  act(() => tree.unmount())
})

test('the verified Codex Exa tile overrides legacy previews in known markets only', () => {
  const { context } = loadIconRuntime()
  const { Exa: { src } } = JSON.parse(readFileSync(new URL('../assets/catalog-brand-artwork.json', import.meta.url), 'utf8'))
  const legacy = 'data:image/png;base64,b2xk'
  const composer = 'data:image/png;base64,aW5wdXQ='
  const installed = { name: 'exa', sourceId: 'anthropics-knowledge-work-plugins', icons: { light: [legacy], composer: { light: [composer] } } }
  for (const dark of [false, true]) {
    const result = context.marketArtwork(installed, { src: legacy, product: true }, true, dark)
    assert.equal(result.props.children.props.src, src)
  }
  assert.equal(context.candidates(installed, false)[0], src)
  assert.equal(context.candidates(installed, false, true)[0], composer)
  const unrelated = { ...installed, sourceId: 'my-repo', source: { url: 'https://github.com/example/exa' } }
  assert.equal(context.marketArtwork(unrelated, { src: legacy }, true, false).props.children.props.src, legacy)
})

test('a new market uses opening artwork immediately and incorporates the complete snapshot in place', async () => {
  const requests = []
  let deliver
  const { context } = loadIconRuntime({ api: path => { requests.push(path); return new Promise(resolve => { deliver = resolve }) } })
  const opening = { sourceId: 'new', revision: 'opening', updatedAt: 1, icons: { first: { src: 'data:image/png;base64,YQ==' } } }
  const complete = { format: 7, revision: 'complete', updatedAt: 2, icons: { ...opening.icons, later: { src: 'data:image/png;base64,Yg==' } } }
  const rows = [{ name: 'first' }]
  const lastScroll = { current: 0 }
  context.rememberArtwork('new', opening)
  function Snapshot() {
    const { icons } = context.artworkHook('new', rows, lastScroll)
    return React.createElement('output', null, JSON.stringify(icons))
  }
  let tree
  act(() => { tree = create(React.createElement(Snapshot)) })
  assert.deepEqual(JSON.parse(tree.toJSON().children[0]), opening.icons)
  assert.deepEqual(requests, ['/market/artwork?sourceId=new'])
  await act(async () => { deliver(complete) })
  assert.deepEqual(JSON.parse(tree.toJSON().children[0]), complete.icons)
  act(() => { tree.unmount() })
})

test('prewarming retries a failed decode and reuses a successful one', async () => {
  let decodes = 0
  const { context } = loadIconRuntime({ Image: class {
    decode() {
      decodes++
      return decodes === 1 ? Promise.reject(new Error('temporary decode failure')) : Promise.resolve()
    }
  } })
  const src = 'data:image/png;base64,YQ=='
  for (const status of ['rejected', 'fulfilled', 'fulfilled']) {
    const [result] = await context.warmCatalogImages([src])
    assert.equal(result.status, status)
  }
  assert.equal(decodes, 2)
})

test('pending catalog artwork recovers from a failed poll', async () => {
  const requests = []
  const polls = []
  const first = { format: 7, revision: 'opening', updatedAt: 1, icons: {}, pending: true }
  const complete = { format: 7, revision: 'complete', updatedAt: 2, icons: { example: { src: 'data:image/png;base64,Yg==' } } }
  const { context } = loadIconRuntime({
    api(path) {
      requests.push(path)
      if (requests.length === 2) return Promise.reject(new Error('temporary request failure'))
      return Promise.resolve(requests.length === 1 ? first : complete)
    },
    setTimeout(callback) { polls.push(callback); return polls.length },
  })
  const rows = [{ name: 'example' }]
  function Snapshot() {
    const { icons } = context.artworkHook('fixture', rows)
    return React.createElement('output', null, JSON.stringify(icons))
  }
  let tree
  await act(async () => { tree = create(React.createElement(Snapshot)) })
  assert.deepEqual(JSON.parse(tree.toJSON().children[0]), first.icons)
  await act(async () => { polls.shift()() })
  await act(async () => { polls.shift()() })
  assert.deepEqual(requests.slice(1), Array(2).fill('/market/artwork?sourceId=fixture&revision=opening'))
  assert.deepEqual(JSON.parse(tree.toJSON().children[0]), complete.icons)
  act(() => tree.unmount())
})

test('catalog artwork prefers the original, keeps recognized publishers, and shares a single asset across themes', () => {
  const { context } = loadIconRuntime()
  const regular = 'data:image/png;base64,bWFya2V0'
  const dark = 'data:image/png;base64,ZGFyaw=='
  const composer = 'data:image/png;base64,Y29tcG9zZXI='
  const plugin = { name: 'fixture', icons: { light: [regular], dark: [dark], composer: { dark: [composer] } } }
  assert.deepEqual(Array.from(context.candidates(plugin, true)), Array.from(context.candidates(plugin, false)))
  assert.equal(context.candidates(plugin, true, true)[0], composer)
  assert.equal(context.candidates({ ...plugin, icons: { ...plugin.icons, themed: true } }, true)[0], dark)

  const mirror = { name: 'modern-web-guidance', icons: { light: [regular] } }
  const publisher = { src: dark, publisher: true }
  assert.equal(context.marketArtwork(mirror, publisher, true).props.children.props.src, regular)
  assert.equal(context.marketArtwork(mirror, { src: dark }, true).props.children.props.src, dark)
  const legal = context.marketArtwork({ name: 'legalzoom', sourceId: 'anthropic' }, publisher, true)
  assert.ok(!legal.props.style['--cpm-local-artwork'].includes(dark), 'the verified brand wins over a publisher avatar')
  const shared = { src: regular, dark }
  assert.equal(context.marketArtwork(mirror, shared, true, false).props.children.props.src, regular)
  assert.equal(context.marketArtwork(mirror, shared, true, true).props.children.props.src, dark)
  assert.equal(context.marketArtwork(plugin, null, true, true).props.children.props.src, regular)
  for (const name of ['code-modernization', 'code-simplifier']) {
    const tile = context.marketArtwork({ name, sourceId: 'anthropic', author: 'Anthropic' }, undefined, true)
    assert.match(decodeURIComponent(tile.props.style['--cpm-local-artwork']), /#f4f1ea/)
  }
})

test('catalog artwork centers its visible bounds and preserves full-bleed tiles', () => {
  const pixels = new Uint8ClampedArray(48 * 48 * 4)
  for (let y = 13; y <= 34; y++) for (let x = 16; x <= 31; x++) pixels[(y * 48 + x) * 4 + 3] = 255
  let decodes = 0
  const { context } = loadIconRuntime({ document: { createElement: () => ({ getContext: () => ({
    clearRect() {}, drawImage() {}, getImageData() { decodes++; return { data: pixels } },
  }) }) } })
  const padded = { naturalWidth: 1024, naturalHeight: 1280, src: 'data:image/svg+xml,padded' }
  const { transform, ink } = context.fitArtwork(padded)
  assert.match(transform, /scale\(1\.7/)
  assert.equal(ink, 'dark-monochrome')
  assert.equal(context.fitArtwork(padded).transform, transform)
  assert.equal(decodes, 1)

  pixels.fill(0)
  for (let y = 21; y <= 26; y++) {
    for (let x = 0; x < 48; x++) pixels.fill(255, (y * 48 + x) * 4, (y * 48 + x + 1) * 4)
  }
  const wide = context.fitArtwork({ ...padded, src: 'data:image/svg+xml,wide' })
  assert.equal(wide.transform, 'translate(0%, 0%) scale(0.9)')
  assert.equal(wide.ink, 'light')

  pixels.fill(0)
  for (let y = 0; y < 48; y++) {
    for (let x = 0; x < 48; x++) {
      if (Math.hypot(x - 23.5, y - 23.5) < 24) pixels[(y * 48 + x) * 4 + 3] = 255
    }
  }
  const circle = context.fitArtwork({ ...padded, src: 'data:image/svg+xml,circle' })
  assert.equal(circle.transform, 'translate(0%, 0%) scale(0.82)')
  assert.equal(circle.ink, undefined, 'an icon with a round dark backdrop does not get a pale tile')

  pixels.fill(255)
  const full = context.fitArtwork({ ...padded, src: 'data:image/svg+xml,full' })
  assert.equal(full.fill, true)
  assert.equal(full.transform, undefined)
  assert.equal(full.ink, undefined)
})

test('non-inline primary candidates deprioritize the mounted fallback <img> while leaving standalone PluginIconFallback unchanged', () => {
  const { context } = loadIconRuntime()
  const remoteUrl = '/universal-plugin-hub/api/icon?v=2&u=https%3A%2F%2Fgithub.com%2FExampleOrg.png%3Fsize%3D80'

  // 1. Inside PluginIcon with pending network candidate (eager: true)
  let pendingTree
  act(() => {
    pendingTree = create(React.createElement(context.PluginIcon, {
      plugin: {
        name: 'remote-plugin',
        icons: { light: [remoteUrl] },
      },
      isDark: false,
      eager: true,
    }))
  })

  const pendingJson = pendingTree.toJSON()
  const underlayDiv = pendingJson.children[0]
  assert.equal(underlayDiv.props.className, 'cpm-icon-underlay')
  assert.equal(underlayDiv.props.style.opacity, 1)
  const fallbackImg = underlayDiv.children[0].children[0]
  assert.equal(fallbackImg.type, 'img')
  assert.equal(fallbackImg.props.fetchPriority, 'low', 'underlay fallback behind pending network candidate must have fetchPriority="low"')
  assert.equal(fallbackImg.props.loading, 'lazy')

  const primaryImg = pendingJson.children[1]
  assert.equal(primaryImg.type, 'img')
  assert.equal(primaryImg.props.src, remoteUrl)
  assert.equal(primaryImg.props.loading, 'eager')
  assert.notEqual(primaryImg.props.fetchPriority, 'low')

  // When primary errors and no candidates remain, fallback is no longer behind a pending candidate
  act(() => {
    pendingTree.root.findAllByType('img')[1].props.onError()
  })
  const exhaustedJson = pendingTree.toJSON()
  assert.equal(exhaustedJson.children.length, 1)
  const promotedFallbackImg = exhaustedJson.children[0].children[0].children[0]
  assert.equal(promotedFallbackImg.props.fetchPriority, undefined)
  assert.equal(promotedFallbackImg.props.loading, 'eager')

  // 2. Standalone PluginIconFallback behavior (eager: false and eager: true) stays intact
  let standaloneLazy
  act(() => {
    standaloneLazy = create(React.createElement(context.OriginalFallback, {
      plugin: { name: 'research', sourceId: 'skills-local' },
      isDark: false,
    }))
  })
  const lazyImg = standaloneLazy.toJSON().children[0]
  assert.equal(lazyImg.props.fetchPriority, undefined)
  assert.equal(lazyImg.props.loading, 'lazy')
  assert.equal(lazyImg.props.decoding, 'async')

  let standaloneEager
  act(() => {
    standaloneEager = create(React.createElement(context.OriginalFallback, {
      plugin: { name: 'research', sourceId: 'skills-local' },
      isDark: false,
      eager: true,
    }))
  })
  const eagerImg = standaloneEager.toJSON().children[0]
  assert.equal(eagerImg.props.fetchPriority, undefined)
  assert.equal(eagerImg.props.loading, 'eager')
  assert.equal(eagerImg.props.decoding, 'sync')

  act(() => {
    pendingTree.unmount()
    standaloneLazy.unmount()
    standaloneEager.unmount()
  })
})
