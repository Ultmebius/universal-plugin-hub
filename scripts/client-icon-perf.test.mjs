import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import vm from 'node:vm'
import React from 'react'
import { create, act } from 'react-test-renderer'
import { ARTWORK_FORMAT } from '../src/catalog-artwork.js'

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
      'globalThis.prepareCatalogScreen = prepareCatalogScreen;\n' +
      'globalThis.readPreparedCatalogScreen = readPreparedCatalogScreen;\n' +
      'globalThis.candidates = getPluginIconCandidates;\n' +
      'globalThis.markArtworkReady = markArtworkReady;\n' +
      'globalThis.saveArtworkHead = saveCatalogArtworkHead;\n' +
      'globalThis.readArtworkHead = sourceId => readCatalogArtworkSeed(sourceId)?.icons;\n' +
      'globalThis.forgetArtwork = forgetCatalogArtwork;\n' +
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
  const underlayImg = afterError.children[0].children[0]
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
    __UPH_CATALOG_ARTWORK__: { format: ARTWORK_FORMAT, sourceId: 'fixture', updatedAt: 50, icons: {} },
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
  await act(async () => { requests[1].resolve({ format: ARTWORK_FORMAT, revision: 'new', updatedAt: 200, icons: fresh }) })
  assert.deepEqual(shown(), first, 'a ready batch waits for scrolling to stop')
  clock += 200
  act(() => { deferred() })
  assert.deepEqual(shown(), fresh, 'the removed entry is discarded with the old snapshot')
  await act(async () => { requests[0].resolve({ format: ARTWORK_FORMAT, revision: 'old', updatedAt: 80, icons: first }) })
  assert.deepEqual(shown(), fresh)
  act(() => tree.unmount())
})

function loadIconSurfaces() {
  const { context } = loadIconRuntime({
    SmartHoverPopover: ({ children }) => children, SmartMarkdown: () => null,
    IconChevronLeft: () => null, ExpandableSection: () => null,
    useDetailScrollMask: () => ({}), useDialogEscape() {}, backdropDismissProps: () => ({}),
    api: () => assert.fail('opening another icon surface must not fetch artwork'),
  })
  for (const name of ['PluginCard', 'PluginPreviewPopover', 'DetailView', 'InstallDialog']) {
    const start = clientSource.indexOf('\tfunction ' + name + '(')
    const end = clientSource.indexOf('\n\t}\n', start)
    assert.ok(start >= 0 && end > start, 'cannot locate component ' + name)
    vm.runInContext(clientSource.slice(start, end + 3), context)
  }
  return context
}

test('hover, detail and install reuse a prepared listing even after discovery finds a publisher image', () => {
  const ui = loadIconSurfaces()
  const plugin = { name: 'aws-data-analytics', sourceId: 'aws', version: '1' }
  const tile = 'data:image/svg+xml;base64,dGlsZQ=='
  const publisher = '/universal-plugin-hub/api/brand-icon?name=publisher'
  const props = { plugin, iconPlugin: plugin, catalog: true, displayedIcons: new Map(),
    artwork: { src: publisher, publisher: true }, preview: { plugin, rect: {} } }
  let tree
  act(() => { tree = create(React.createElement(ui.PluginCard, { ...props, preparedIcon: tile })) })
  assert.equal(tree.root.findByType('img').props.src, tile)
  for (const surface of [ui.PluginPreviewPopover, ui.DetailView, ui.InstallDialog]) {
    act(() => tree.update(React.createElement(surface, props)))
    assert.equal(tree.root.findByType('img').props.src, tile, surface.name)
  }
  for (const other of [{ ...plugin, sourceId: 'other' }, { ...plugin, version: '2' }, { ...plugin, name: 'sibling' }]) {
    act(() => tree.update(React.createElement(ui.PluginPreviewPopover, { ...props, iconPlugin: { ...other, icons: { light: [publisher] } } })))
    assert.equal(tree.root.findByType('img').props.src, publisher)
  }
  act(() => tree.unmount())
})

test('a preview does not load a competing image while the listing waits for artwork', () => {
  const ui = loadIconSurfaces()
  const plugin = { name: 'pending', sourceId: 'demo' }
  const props = { plugin, catalog: true, displayedIcons: new Map() }
  const preview = React.createElement(ui.PluginPreviewPopover, {
    ...props, preview: { plugin, rect: {} }, artwork: { src: '/universal-plugin-hub/api/brand-icon?name=publisher' },
  })
  let tree
  act(() => { tree = create(React.createElement(React.Fragment, null,
    React.createElement(ui.PluginCard, { ...props, artworkPending: true }), preview)) })
  assert.equal(tree.root.findAllByType('img').length, 0)
  assert.equal(tree.root.findAllByProps({ 'data-cpm-icon-waiting': '' }).length, 2)
  act(() => tree.update(preview))
  assert.equal(tree.root.findByType('img').props.src, '/universal-plugin-hub/api/brand-icon?name=publisher')
  act(() => tree.unmount())
})

test('an open hover follows a retained image, a new theme and a failed listing without late decode regressions', async () => {
  const ui = loadIconSurfaces()
  const plugin = { name: 'fixture', sourceId: 'demo' }
  const light = 'data:image/svg+xml;base64,bGlnaHQ='
  const slow = 'data:image/svg+xml;base64,c2xvdw=='
  const dark = 'data:image/svg+xml;base64,ZGFyaw=='
  const image = (src, decode) => ({ src, complete: true, naturalWidth: 38, hasAttribute: () => false, setAttribute() {}, decode })
  const unrelated = '/universal-plugin-hub/api/brand-icon?name=publisher'
  const requested = new Set()
  const render = (preparedIcon, catalogKey, isDark = false) => {
    const props = { plugin, catalog: true, isDark, displayedIcons: new Map(), artwork: { src: unrelated } }
    return React.createElement(React.Fragment, null,
      React.createElement(ui.PluginCard, { ...props, preparedIcon, presentation: { catalogKey } }),
      React.createElement(ui.PluginPreviewPopover, { ...props, preview: { plugin, rect: {} } }))
  }
  let tree, finish
  const card = () => tree.root.findByType(ui.PluginCard).findAllByType('img').at(-1)
  const popup = () => tree.root.findByType(ui.PluginPreviewPopover)
  const shown = () => popup().findByType('img').props.src
  act(() => { tree = create(render(light, 'initial'), { createNodeMock(node) {
    if (node.type === 'img') requested.add(node.props.src)
    return null
  } }) })
  act(() => card().props.onLoad({ currentTarget: image(light) }))
  act(() => tree.update(render(slow, 'refresh')))
  act(() => card().props.onLoad({ currentTarget: image(slow, () => new Promise(resolve => { finish = resolve })) }))
  assert.equal(shown(), light)
  act(() => tree.update(render(dark, 'new-theme', true)))
  assert.equal(shown(), light)
  act(() => card().props.onLoad({ currentTarget: image(dark) }))
  assert.equal(shown(), dark)
  await act(async () => finish())
  assert.equal(shown(), dark)
  assert.ok(!requested.has(unrelated), 'a simultaneous refresh must not mount a different publisher image')
  act(() => tree.unmount())
  act(() => { tree = create(render(slow, 'fresh')) })
  act(() => card().props.onError({ currentTarget: image(slow) }))
  assert.equal(popup().findAllByType('img').length, 0)
  const badges = tree.root.findAll(node => typeof node.props?.['data-cpm-graphic'] === 'string')
  assert.equal(badges.length, 2)
  assert.equal(badges[0].props['data-cpm-graphic'], badges[1].props['data-cpm-graphic'])
  act(() => tree.unmount())
})

test('an in-flight decode that fails after a refresh advances the current candidate list', async () => {
  const ui = loadIconSurfaces()
  const first = '/universal-plugin-hub/api/plugin-icon?path=first.svg'
  const second = '/universal-plugin-hub/api/plugin-icon?path=second.svg'
  const plugin = { name: 'fixture', sourceId: 'demo', icons: { light: [first, second] } }
  const render = catalogKey => React.createElement(ui.PluginCard, { plugin, catalog: true, presentation: { catalogKey } })
  let tree, reject
  const attrs = new Set()
  const img = { src: first, complete: true, naturalWidth: 38,
    hasAttribute: key => attrs.has(key), setAttribute: key => attrs.add(key),
    decode: () => new Promise((_, fail) => { reject = fail }) }
  act(() => { tree = create(render('first'), { createNodeMock: node => node.props.src === first ? img : null }) })
  act(() => tree.update(render('refresh')))
  await act(async () => reject(new Error('invalid SVG')))
  assert.equal(tree.root.findByType('img').props.src, second)
  act(() => tree.unmount())
})

test('a lazy listing shares the pending replacement without retrying the failed URL on hover', () => {
  const ui = loadIconSurfaces()
  const first = '/universal-plugin-hub/api/plugin-icon?path=first.svg'
  const second = '/universal-plugin-hub/api/plugin-icon?path=second.svg'
  const plugin = { name: 'fixture', sourceId: 'demo', icons: { light: [first, second] } }
  const props = { plugin, catalog: true, displayedIcons: new Map() }
  let card, popup
  act(() => { card = create(React.createElement(ui.PluginCard, props)) })
  act(() => card.root.findByType('img').props.onError({ currentTarget: { setAttribute() {} } }))
  assert.equal(card.root.findByType('img').props.src, second)
  const mounted = new Set()
  act(() => { popup = create(React.createElement(ui.PluginPreviewPopover, { ...props, preview: { plugin, rect: {} } }), {
    createNodeMock(node) { if (node.type === 'img') mounted.add(node.props.src); return null },
  }) })
  assert.deepEqual([...mounted], [second])
  act(() => card.root.findByType('img').props.onError({ currentTarget: { setAttribute() {} } }))
  assert.equal(popup.root.findAllByType('img').length, 0)
  act(() => { popup.unmount(); card.unmount() })
})

test('background discovery keeps a visible listing stable and the next visit uses the latest artwork', () => {
  const { context } = loadIconRuntime()
  const plugin = { name: 'unlisted-fixture', sourceId: 'new-market' }
  const first = 'data:image/svg+xml;base64,YQ=='
  const fresh = 'data:image/svg+xml;base64,Yg=='
  const visit = {}
  const render = (src, presentation) => React.createElement(context.PluginIcon, {
    plugin, catalog: true, artwork: { src }, presentation,
  })
  let tree
  act(() => { tree = create(render(first, visit)) })
  act(() => tree.update(render(fresh, visit)))
  assert.equal(tree.root.findByType('img').props.src, first)
  act(() => tree.update(render(fresh, null)))
  assert.equal(tree.root.findByType('img').props.src, first)
  act(() => tree.update(render(fresh, {})))
  assert.equal(tree.root.findByType('img').props.src, fresh)
  act(() => tree.unmount())
})

test('settled catalogs survive tab changes and a changed listing revalidates by revision', async () => {
  const requests = []
  const { context } = loadIconRuntime({ api: async path => {
    requests.push(path)
    const url = new URL(path, 'http://localhost')
    const id = url.searchParams.get('sourceId')
    return { format: ARTWORK_FORMAT, revision: id, updatedAt: 7,
      ...(url.searchParams.has('revision') ? {} : { icons: { sample: { src: id } } }) }
  } })
  function View({ id, rows }) {
    return React.createElement('output', null, context.artworkHook(id, rows).icons?.sample.src)
  }
  const a = [{ name: 'first' }], b = [{ name: 'second' }]
  const render = (id, rows) => React.createElement(View, { id, rows })
  let tree
  await act(async () => { tree = create(render('a', a)) })
  await act(async () => tree.update(render('b', b)))
  await act(async () => tree.update(render('a', a)))
  assert.equal(tree.toJSON().children[0], 'a')
  assert.equal(requests.length, 2)
  await act(async () => tree.update(render('a', [...a])))
  assert.equal(requests[2], '/market/artwork?sourceId=a&revision=a')
  assert.equal(tree.toJSON().children[0], 'a')
  context.forgetArtwork('a')
  await act(async () => tree.update(render('b', b)))
  assert.equal(tree.toJSON().children[0], 'b')
  assert.equal(requests.length, 3, 'deleting another market must not invalidate this catalog')
  act(() => tree.unmount())
})

test('a painted catalog image survives returning to its tab and a refresh can replace it', () => {
  const { context } = loadIconRuntime()
  const plugin = { name: 'unlisted', sourceId: 'arbitrary-market' }
  const old = 'data:image/svg+xml;base64,YQ==', next = 'data:image/svg+xml;base64,Yg=='
  const render = (src, catalogKey) => React.createElement(context.PluginIcon, {
    plugin, catalog: true, artwork: { src }, presentation: { catalogKey },
  })
  let tree
  act(() => { tree = create(render(old, 'same-catalog')) })
  act(() => tree.root.findByType('img').props.onLoad({ currentTarget: {
    src: old, complete: true, naturalWidth: 38, hasAttribute: () => false, setAttribute() {},
  } }))
  act(() => tree.update(render(next, 'same-catalog')))
  assert.deepEqual(tree.root.findAllByType('img').map(image => image.props.src), [old])
  act(() => tree.update(render(next, 'refreshed-catalog')))
  assert.deepEqual(tree.root.findAllByType('img').map(image => image.props.src), [old, next])
  act(() => tree.unmount())
})

test('the first paint has brand or bundled artwork with no letter placeholder', () => {
  const { context } = loadIconRuntime()
  const exa = context.marketArtwork({ name: 'exa', sourceId: 'anthropic', iconsDeferred: true }, undefined, true)
  const active = context.marketArtwork({ name: 'activecampaign', iconsDeferred: true }, undefined, true)
  const agent = context.marketArtwork({ name: 'agent-sdk-dev', iconsDeferred: true }, undefined, true)
  assert.match(exa.props.style['--cpm-local-artwork'], /\/api\/brand-icon\?kind=verified&name=Exa&v=[a-f0-9]+/)
  assert.match(active.props.style['--cpm-local-artwork'], /\/api\/brand-icon\?kind=plugin&name=activecampaign&v=[a-f0-9]+/)
  assert.notEqual(agent.props['data-cpm-graphic'], undefined)
  for (const image of [exa, active, agent]) assert.ok(!Object.hasOwn(image.props, 'data-icon-initial'))
})

test('plugin artwork keeps the shared continuous clip and transparent background', () => {
  const frame = clientSource.match(/^\.cpm-card-icon\s*\{([^}]+)\}/m)?.[1] ?? ''

  assert.match(frame, /border-radius:\s*var\(--cpm-icon-radius, var\(--cpm-icon-tile-radius\)\)/)
  assert.match(clientSource, /--cpm-icon-tile-radius: calc\(100% \* 15 \/ 38\)/)
  assert.match(frame, /corner-shape:\s*var\(--cpm-icon-corner-shape\)/)
  assert.match(frame, /overflow:\s*hidden\s*;/)
  assert.match(clientSource, /\.cpm-card-icon img\s*\{[^}]*object-fit:\s*contain;/)
  assert.doesNotMatch(frame, /background|box-shadow|\bborder:/)
  assert.doesNotMatch(clientSource, /cpm-plugin-artwork|cpm-market-fallback-bg|corner-shape: initial !important/)
})

test('an unavailable themed icon tries the other authored version before settling on the shared badge', () => {
  const { context } = loadIconRuntime({
    document: { createElement: () => ({ getContext: () => ({
      clearRect() {}, drawImage() {}, getImageData: () => ({ data: new Uint8ClampedArray(48 * 48 * 4) }),
    }) }) },
  })
  const dark = '/universal-plugin-hub/api/plugin-icon?name=example&path=dark.svg'
  const light = '/universal-plugin-hub/api/plugin-icon?name=example&path=light.svg'
  const preview = 'data:image/png;base64,cHJldmlldw=='
  const plugin = { name: 'example', icons: { themed: true, dark: [dark], light: [light], previews: { [dark]: preview } } }
  let tree
  act(() => { tree = create(React.createElement(context.PluginIcon, { plugin, isDark: true })) })
  assert.deepEqual(tree.root.findAllByType('img').map(img => img.props.src), [preview, dark])
  act(() => tree.root.findAllByType('img').at(-1).props.onError())
  assert.equal(tree.root.findAllByType('img').at(-1).props.src, light)
  act(() => tree.root.findAllByType('img').at(-1).props.onError())
  assert.equal(tree.root.findByType('img').props.className, 'cpm-icon-badge')
  assert.notEqual(tree.root.findByType('img').props.src, preview)
  act(() => tree.unmount())

  const empty = 'data:image/png;base64,ZW1wdHk='
  act(() => { tree = create(React.createElement(context.PluginIcon, { plugin: { name: 'empty', icons: { light: [empty] } } })) })
  const flags = new Set()
  act(() => tree.root.findByType('img').props.onLoad({ currentTarget: {
    src: empty, complete: true, naturalWidth: 38, hasAttribute: key => flags.has(key), setAttribute: key => flags.add(key),
  } }))
  assert.ok(flags.has('data-failed'))
  assert.equal(tree.root.findByType('img').props.className, 'cpm-icon-badge')
  act(() => tree.unmount())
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
  assert.deepEqual(images().map(image => image.props.src), [first])

  act(() => tree.update(render(empty)))
  const transparent = loaded(empty)
  act(() => images()[1].props.onLoad({ currentTarget: transparent }))
  assert.ok(transparent.hasAttribute('data-failed'))
  assert.ok(!transparent.hasAttribute('data-ready'))
  assert.deepEqual(images().map(image => image.props.src), [first])

  const replacement = 'data:image/png;base64,dGhpcmQ='
  act(() => tree.update(render(replacement)))
  act(() => images()[1].props.onLoad({ currentTarget: loaded(replacement) }))
  assert.deepEqual(images().map(image => image.props.src), [replacement])
  act(() => tree.unmount())
})

test('catalog changes theme before falling back to the other authored variant and never retains another source’s icon', () => {
  const { context } = loadIconRuntime()
  const light = 'data:image/png;base64,bGlnaHQ='
  const dark = '/universal-plugin-hub/api/plugin-icon?sourceId=first&name=item&path=dark.png&v=1'
  const publisher = 'data:image/png;base64,cHVibGlzaGVy'
  const render = (sourceId, artwork, isDark) => React.createElement(context.PluginIcon, {
    plugin: { name: 'item', sourceId }, artwork, isDark, catalog: true,
  })
  let tree
  const images = () => tree.root.findAllByType('img')
  act(() => { tree = create(render('first', { src: light, dark }, false)) })
  const decoded = { src: light, complete: true, naturalWidth: 38, hasAttribute: () => false, setAttribute() {} }
  act(() => images()[0].props.onLoad({ currentTarget: decoded }))
  act(() => tree.update(render('first', { src: light, dark }, true)))
  assert.equal(tree.root.findByType('span').props['data-cpm-icon-theme'], 'dark')
  assert.deepEqual(images().map(image => image.props.src), [light, dark])
  act(() => images()[1].props.onError({ currentTarget: { setAttribute() {} } }))
  assert.deepEqual(images().map(image => image.props.src), [light])

  act(() => tree.update(render('second', { src: publisher, publisher: true }, true)))
  assert.deepEqual(images().map(image => image.props.src), [publisher])
  act(() => images()[0].props.onError({ currentTarget: { setAttribute() {} } }))
  assert.equal(images().length, 0)
  assert.equal(typeof tree.root.findByType('span').props['data-cpm-graphic'], 'string')
  act(() => tree.unmount())
})

test('older icon storage and late snapshots cannot override current artwork', () => {
  const old = { src: 'data:image/png;base64,b2xk' }
  const fresh = { src: 'data:image/png;base64,bmV3' }
  const storage = new Map([
    ['cpm_catalog_artwork_head_v4', JSON.stringify(['fixture'])],
    ['cpm_catalog_artwork_head_v4:fixture', JSON.stringify({ updatedAt: 9999, icons: { plugin: old } })],
    ['cpm_catalog_artwork_head_v5:fixture', JSON.stringify({ updatedAt: 9999, icons: { plugin: old } })],
    ['cpm_catalog_artwork_head_v6:fixture', JSON.stringify({ updatedAt: 200, icons: { plugin: old, other: old } })],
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
    __UPH_CATALOG_ARTWORK__: { format: ARTWORK_FORMAT, sourceId: 'fixture', updatedAt: 200, icons: { plugin: fresh } },
  })
  assert.equal(context.readArtworkHead('fixture').plugin, fresh, 'server wins a timestamp tie')
  assert.equal(context.readArtworkHead('fixture').other.src, old.src, 'the browser cache fills gaps from a different display order')
  assert.equal(storage.has('cpm_catalog_artwork_head_v4:fixture'), false)
  assert.equal(storage.has('cpm_catalog_artwork_head_v5:fixture'), false)
  assert.equal(storage.has('cpm_catalog_artwork_head_v4'), false)
  assert.equal(storage.get('unrelated'), 'keep')
  context.saveArtworkHead('fixture', { plugin: fresh }, [{ name: 'plugin' }], 300)
  context.saveArtworkHead('fixture', { plugin: old }, [{ name: 'plugin' }], 250)
  assert.equal(context.readArtworkHead('fixture').plugin.src, fresh.src)
  const latest = { revision: 'latest', updatedAt: 300, icons: { plugin: fresh } }
  assert.equal(context.rememberArtwork('fixture', latest), latest)
  assert.equal(context.rememberArtwork('fixture', { revision: 'older', updatedAt: 250, icons: { plugin: old } }), latest)
  context.forgetArtwork('fixture')
  assert.equal(context.readArtworkHead('fixture'), undefined, 'removing the source evicts both browser and boot artwork')
  assert.equal(context.rememberArtwork('fixture', { ...latest, updatedAt: 250 }).updatedAt, 250, 'a re-added source can start a new revision')
})

test('saved browser previews cannot block a fresh host snapshot after cache reset', async () => {
  const old = { example: { src: 'data:image/png;base64,b2xk' } }
  const fresh = { example: { src: 'data:image/png;base64,bmV3' } }
  const cacheKey = 'cpm_catalog_artwork_head_v6:fixture'
  const storage = new Map([[cacheKey, JSON.stringify({ updatedAt: 900, icons: old })]])
  let deliver
  const { context } = loadIconRuntime({
    localStorage: { getItem: key => storage.get(key), removeItem: key => storage.delete(key) },
    api: () => new Promise(resolve => { deliver = resolve }),
  })
  const rows = [{ name: 'example' }]
  function Snapshot() {
    return React.createElement('output', null, JSON.stringify(context.artworkHook('fixture', rows).icons))
  }
  let tree
  act(() => { tree = create(React.createElement(Snapshot)) })
  assert.deepEqual(JSON.parse(tree.toJSON().children[0]), old)
  await act(async () => { deliver({ format: ARTWORK_FORMAT, revision: 'new-host', updatedAt: 100, icons: fresh }) })
  assert.deepEqual(JSON.parse(tree.toJSON().children[0]), fresh)
  assert.equal(storage.has(cacheKey), false)
  act(() => tree.unmount())
})

test('catalog artwork responses cannot replace a newer startup icon with older bytes', async () => {
  const current = { example: { src: 'data:image/png;base64,bmV3' } }
  const old = { example: { src: 'data:image/png;base64,b2xk' } }
  const rows = [{ name: 'example' }]
  let response = { format: ARTWORK_FORMAT, revision: 'older', updatedAt: 40, icons: old }
  const { context } = loadIconRuntime({
    api: () => Promise.resolve(response),
    __UPH_CATALOG_ARTWORK__: { format: ARTWORK_FORMAT, sourceId: 'fixture', updatedAt: 50, icons: current },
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
  const src = context.candidates({ name: 'exa', sourceId: 'anthropics-knowledge-work-plugins' }, false)[0]
  assert.match(src, /\/api\/brand-icon\?kind=verified&name=Exa&v=[a-f0-9]+/)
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
  const complete = { format: ARTWORK_FORMAT, revision: 'complete', updatedAt: 2, icons: { ...opening.icons, later: { src: 'data:image/png;base64,Yg==' } } }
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

test('a compact catalog preview paints before the full response and cannot truncate a complete snapshot', async () => {
  const icon = { src: 'data:image/png;base64,YQ==' }
  const preview = { format: ARTWORK_FORMAT, sourceId: 'fresh', icons: { first: icon }, updatedAt: 3, partial: true }
  const complete = { format: ARTWORK_FORMAT, revision: 'full', updatedAt: 3, icons: { first: icon, second: icon } }
  let deliver
  const { context } = loadIconRuntime({ api: () => new Promise(resolve => { deliver = resolve }) })
  context.rememberArtwork('fresh', preview)
  const rows = [{ name: 'first' }, { name: 'second' }]
  function Snapshot() {
    const { icons, ready } = context.artworkHook('fresh', rows)
    return React.createElement('output', null, JSON.stringify({ names: Object.keys(icons), ready }))
  }
  let tree
  const read = () => JSON.parse(tree.toJSON().children[0])
  act(() => { tree = create(React.createElement(Snapshot)) })
  assert.deepEqual(read(), { names: ['first'], ready: false })
  await act(async () => { deliver(complete) })
  assert.deepEqual(read(), { names: ['first', 'second'], ready: true })
  assert.deepEqual(context.rememberArtwork('fresh', preview).icons, complete.icons)
  act(() => tree.unmount())
})

test('partial responses for different screens keep previously resolved tiles until the full snapshot arrives', () => {
  const { context } = loadIconRuntime()
  const first = { src: 'data:image/svg+xml,first' }
  const second = { src: 'data:image/svg+xml,second' }
  const part = { sourceId: 'pages', partial: true, revision: 'rev', updatedAt: 2 }
  context.rememberArtwork('pages', { ...part, icons: { first } })
  const combined = context.rememberArtwork('pages', { ...part, icons: { second } })
  assert.equal(combined.icons.first?.src, first.src)
  assert.equal(combined.icons.second?.src, second.src)
  const fresh = context.rememberArtwork('pages', { ...part, partial: false, icons: { second } })
  assert.equal(fresh.icons.first, undefined, 'authoritative snapshots can remove tiles')
})

test('prewarming retries a failed decode and reuses a successful one', async () => {
  let decodes = 0
  const { context } = loadIconRuntime({ Image: class {
    complete = true
    naturalWidth = 38
    hasAttribute() { return false }
    setAttribute() {}
    decode() {
      decodes++
      return decodes === 1 ? Promise.reject(new Error('temporary decode failure')) : Promise.resolve()
    }
  } })
  const src = 'data:image/png;base64,YQ=='
  for (const success of [false, true, true]) {
    const [result] = await context.warmCatalogImages([src])
    assert.equal(result, success)
  }
  assert.equal(decodes, 2)
})

test('a cold market covers the restored desktop beyond its initial 32 cached cards', async () => {
  const rows = Array.from({ length: 316 }, (_, i) => ({ name: 'tile-' + i, sourceId: 'desktop' }))
  const icons = Object.fromEntries(rows.map(({ name }) => [name, { src: 'data:image/svg+xml,' + name }]))
  const requests = []
  const { context } = loadIconRuntime({
    window: { innerHeight: 822, matchMedia: () => ({ matches: false }) },
    __UPH_CATALOG_ARTWORK__: { format: ARTWORK_FORMAT, sourceId: 'desktop', updatedAt: 1,
      icons: Object.fromEntries(Object.entries(icons).slice(0, 32)) },
    Image: class {
      complete = true
      naturalWidth = 38
      hasAttribute() { return false }
      setAttribute() {}
      async decode() {}
    },
    api: async path => {
      const names = new URL(path, 'http://fixture').searchParams.getAll('name')
      requests.push(names)
      return { format: ARTWORK_FORMAT, revision: 'opening', updatedAt: 1,
        icons: Object.fromEntries(names.map(name => [name, icons[name]])) }
    },
  })
  const screen = vm.runInNewContext(readFileSync(new URL('../client/src/market/market-grid.js', import.meta.url), 'utf8') +
    '\nmarketScreenRows', context)
  await context.prepareCatalogScreen('desktop', screen(rows), true, new AbortController().signal)
  context.window.innerHeight = 1392
  assert.equal(requests.length, 1)
  assert.ok(requests[0].length < 100, 'only request the opening screen')
  const prepared = context.readPreparedCatalogScreen('desktop', true)
  for (const { name } of rows.slice(0, 2 * Math.ceil(context.window.innerHeight / 62))) {
    assert.equal(prepared.get(name)?.src, icons[name].src)
  }
  assert.doesNotMatch(clientSource, /\[data-cpm-icon-waiting\][^{]*\{[^}]*background-image: none/)
})

test('restoring a 4K desktop covers the bottom visible cards before the window has resized', () => {
  const window = { innerHeight: 822, screen: { availHeight: 2160, availWidth: 3840 }, matchMedia: () => ({ matches: false }) }
  const screen = vm.runInNewContext(readFileSync(new URL('../client/src/market/market-grid.js', import.meta.url), 'utf8') +
    '\nmarketScreenRows', { window })
  const rows = Array.from({ length: 316 }, (_, id) => id)
  // Two columns and 32 visible rows after allowing for the desktop header.
  assert.ok(screen(rows).includes(63), 'the last row must be in the prepared screen')
  assert.ok(screen(rows).length < 100, 'leave off-screen pages lazy')
})

test('the opening screen settles decoded images and slow tiles before revealing the list', async () => {
  const ready = 'data:image/svg+xml,one'
  const slow = 'data:image/svg+xml,two'
  let startedSlow, finishSlow
  const slowStarted = new Promise(resolve => { startedSlow = resolve })
  const { context } = loadIconRuntime({ Image: class {
    complete = true
    naturalWidth = 38
    hasAttribute() { return false }
    setAttribute() {}
    decode() {
      if (this.src !== slow) return Promise.resolve()
      startedSlow()
      return new Promise(resolve => { finishSlow = resolve })
    }
  } })
  const rows = [{ name: 'fixture-ready' }, { name: 'fixture-slow' }]
  context.rememberArtwork('arbitrary', { icons: {
    'fixture-ready': { src: ready }, 'fixture-slow': { src: slow },
  } })
  const timeout = new AbortController()
  const prepare = context.prepareCatalogScreen('arbitrary', rows, false, timeout.signal)
  await slowStarted
  assert.equal(context.readPreparedCatalogScreen('arbitrary', false), undefined)
  await Promise.resolve()
  timeout.abort(new DOMException('Test deadline', 'TimeoutError'))
  await prepare
  const icons = context.readPreparedCatalogScreen('arbitrary', false)
  assert.equal(icons.get('fixture-ready').src, ready)
  assert.equal(icons.get('fixture-slow').src, null)
  assert.equal(context.readPreparedCatalogScreen('arbitrary', true), undefined)
  let tree
  act(() => { tree = create(React.createElement(context.PluginIcon, {
    plugin: rows[1], catalog: true, preparedIcon: null, artwork: { src: slow },
  })) })
  assert.ok(tree.root.findByType('span').props['data-cpm-graphic'])
  assert.equal(tree.root.findAllByType('img').length, 0)
  await act(async () => { finishSlow() })
  assert.equal(context.readPreparedCatalogScreen('arbitrary', false).get('fixture-slow').src, null,
    'late decode does not repaint the open screen')
  await context.prepareCatalogScreen('arbitrary', rows, false, new AbortController().signal)
  assert.equal(context.readPreparedCatalogScreen('arbitrary', false).get('fixture-slow').src, slow,
    'the next visit uses the decoded artwork instead of pinning the badge forever')
  act(() => tree.unmount())
})

test('artwork preparation uses the new plugin identity and a deleted source ignores late results', async () => {
  const old = 'data:image/svg+xml,old'
  const fresh = 'data:image/svg+xml,new'
  const row = { name: 'fixture', version: '1.0.0' }
  let finish
  const { context } = loadIconRuntime({ Image: class {
    complete = true
    naturalWidth = 38
    hasAttribute() { return false }
    setAttribute() {}
    decode() {
      return this.src === old ? Promise.resolve() : new Promise(resolve => { finish = resolve })
    }
  } })
  const id = 'replaceable'
  const signal = new AbortController().signal
  context.rememberArtwork(id, { updatedAt: 1, icons: { fixture: { src: old } } })
  await context.prepareCatalogScreen(id, [row], false, signal)
  assert.equal(context.readPreparedCatalogScreen(id, false).get(row.name).src, old)
  context.rememberArtwork(id, { updatedAt: 2, icons: { fixture: { src: fresh } } })
  const pending = context.prepareCatalogScreen(id, [{ ...row, version: '2.0.0' }], false, signal)
  assert.equal(typeof finish, 'function', 'a new version must try its own artwork')
  context.forgetArtwork(id)
  finish()
  await pending
  assert.equal(context.readPreparedCatalogScreen(id, false), undefined)
})

test('pending catalog artwork recovers from a failed poll', async () => {
  const requests = []
  const polls = []
  const first = { format: ARTWORK_FORMAT, revision: 'opening', updatedAt: 1, icons: {}, pending: true }
  const complete = { format: ARTWORK_FORMAT, revision: 'complete', updatedAt: 2, icons: { example: { src: 'data:image/png;base64,Yg==' } } }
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
  assert.deepEqual(requests.slice(1), ['/market/artwork?sourceId=fixture&revision=opening', '/market/artwork?sourceId=fixture'])
  assert.deepEqual(JSON.parse(tree.toJSON().children[0]), complete.icons)
  act(() => tree.unmount())
})

test('catalog decodes the cached icon immediately and keeps it visible during revalidation', async () => {
  const { context } = loadIconRuntime()
  const plugin = { name: 'example' }
  const src = 'data:image/svg+xml;base64,cHJldmlldw=='
  const render = artworkPending => React.createElement(context.PluginIcon, { plugin, catalog: true, artworkPending, artwork: { src } })
  let tree
  let decoded
  const attrs = new Set()
  const image = { src, complete: true, naturalWidth: 38, hasAttribute: name => attrs.has(name), setAttribute: name => attrs.add(name),
    decode: () => new Promise(resolve => { decoded = resolve }),
  }
  act(() => { tree = create(render(true)) })
  assert.equal(tree.root.findByType('span').props['data-cpm-icon-pending'], '')
  assert.equal(tree.root.findByType('img').props.src, src)
  act(() => tree.root.findByType('img').props.onLoad({ currentTarget: image }))
  assert.equal(tree.root.findByType('span').props['data-cpm-icon-pending'], '')
  await act(async () => decoded())
  assert.equal(tree.root.findByType('span').props['data-cpm-icon-pending'], undefined)
  assert.ok(attrs.has('data-ready'))
  act(() => tree.update(render(true)))
  assert.equal(tree.root.findByType('img').props.src, src, 'a background check keeps the committed artwork visible')
  act(() => tree.unmount())
})

test('settled names are updated even when the artwork revision has identical bytes', async () => {
  const polls = []
  const first = { format: ARTWORK_FORMAT, revision: 'same', updatedAt: 1, icons: {}, pending: true, pendingNames: ['first', 'second'] }
  const replies = [first, { ...first, icons: undefined, pendingNames: ['second'] }, { ...first, icons: undefined, pending: false, pendingNames: undefined }]
  const { context } = loadIconRuntime({ api: async () => replies.shift(), setTimeout(callback) { polls.push(callback); return polls.length } })
  function Snapshot() {
    const { pending, ready } = context.artworkHook('fixture', true)
    return React.createElement('output', null, JSON.stringify([typeof pending === 'boolean' ? pending : [...pending], ready]))
  }
  let tree
  await act(async () => { tree = create(React.createElement(Snapshot)) })
  const read = () => JSON.parse(tree.toJSON().children[0])
  assert.deepEqual(read(), [['first', 'second'], false])
  await act(async () => polls.shift()())
  assert.deepEqual(read(), [['second'], false])
  await act(async () => polls.shift()())
  assert.deepEqual(read(), [false, true])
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

test('a single authored SVG follows the Hub theme without an inferred color or crop', () => {
  const { context } = loadIconRuntime({ document: { createElement: () => assert.fail('adaptive SVG must not be sampled') } })
  const src = 'data:image/svg+xml,<svg xmlns="http://www.w3.org/2000/svg"/>'
  const attrs = new Map()
  const decoded = { src, complete: true, naturalWidth: 96, naturalHeight: 32, style: {},
    hasAttribute: key => attrs.has(key), setAttribute: (key, value) => attrs.set(key, value) }
  for (const [theme, isDark] of [['light', false], ['dark', true]]) {
    const tile = context.marketArtwork({ name: 'fixture' }, { src }, true, isDark)
    assert.equal(tile.props['data-cpm-icon-theme'], theme)
    assert.equal(tile.props.children.props.src, src)
    assert.equal(context.markArtworkReady(decoded), true)
    assert.deepEqual(Object.keys(decoded.style), [])
    assert.deepEqual([...attrs.keys()], ['data-ready'])
  }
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
  const fallbackImg = underlayDiv.children[0]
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
  const promotedFallbackImg = exhaustedJson.children[0]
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
