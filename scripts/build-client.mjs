import { randomUUID } from 'node:crypto'
import { existsSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join, relative, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Script } from 'node:vm'

const sourceDir = fileURLToPath(new URL('../client/src/', import.meta.url))
const output = fileURLToPath(new URL('../client/client.js', import.meta.url))

function readSource(path) {
  return readFileSync(join(sourceDir, path), 'utf8').replace(/\r\n/g, '\n')
}

async function catalogFallbackArtwork() {
  const { PNG } = await import('pngjs')
  const assets = new URL('../assets/fluent-3d/', import.meta.url)
  const { icons } = JSON.parse(readFileSync(new URL('manifest.json', assets), 'utf8'))
  return Object.fromEntries(Object.entries(icons).map(([name, { file }]) => {
    const image = PNG.sync.read(readFileSync(new URL(file, assets)))
    const size = 64
    const tile = new PNG({ width: size, height: size })
    for (let y = 0; y < size; y++) {
      const firstY = Math.floor(y * image.height / size)
      const endY = Math.ceil((y + 1) * image.height / size)
      for (let x = 0; x < size; x++) {
        const firstX = Math.floor(x * image.width / size)
        const endX = Math.ceil((x + 1) * image.width / size)
        let red = 0, green = 0, blue = 0, alpha = 0
        for (let row = firstY; row < endY; row++) {
          for (let col = firstX; col < endX; col++) {
            const offset = (row * image.width + col) * 4
            const opacity = image.data[offset + 3]
            red += image.data[offset] * opacity
            green += image.data[offset + 1] * opacity
            blue += image.data[offset + 2] * opacity
            alpha += opacity
          }
        }
        if (!alpha) continue
        const offset = (y * size + x) * 4
        tile.data[offset] = Math.round(red / alpha)
        tile.data[offset + 1] = Math.round(green / alpha)
        tile.data[offset + 2] = Math.round(blue / alpha)
        tile.data[offset + 3] = Math.round(alpha / ((endY - firstY) * (endX - firstX)))
      }
    }
    return [name, 'data:image/png;base64,' + PNG.sync.write(tile, { deflateLevel: 9 }).toString('base64')]
  }))
}

// Expand entire lines in the entry only. JavaScript parts share the DSH factory
// scope. CSS parts live inside a template literal, so quote their text for JS.
const entry = 'index.js'
const pending = new Set(
  readdirSync(sourceDir, { recursive: true, withFileTypes: true })
    .filter(file => file.isFile() && /\.(js|css)$/.test(file.name))
    .map(file => relative(sourceDir, join(file.parentPath, file.name)).split(sep).join('/')),
)
pending.delete(entry)

const includeLine = /^[\t ]*(?:\/\/[\t ]*@include[\t ]+([\w./-]+\.js)|\/\*[\t ]*@include[\t ]+([\w./-]+\.css)[\t ]*\*\/)[\t ]*$/gm
let bundle = readSource(entry).replace(includeLine, (_, jsPath, cssPath) => {
  const path = jsPath ?? cssPath
  if (!pending.delete(path)) {
    throw new Error(`Invalid or duplicate client include: ${path}`)
  }
  const part = readSource(path).replace(/\n$/, '')
  return cssPath ? part.replace(/\\|`|\$\{/g, '\\$&') : part
})
if (pending.size > 0) {
  throw new Error(`Missing client includes in ${entry}: ${[...pending].sort().join(', ')}`)
}
const artworkMarker = '/* @embed catalog-fallback-art */ {}'
if (bundle.includes(artworkMarker)) {
  const artwork = JSON.stringify(await catalogFallbackArtwork(), null, '\t')
  bundle = bundle.replace(artworkMarker, () => artwork)
}
const brandMarker = '/* @embed verified-brand-art */ {}'
if (bundle.includes(brandMarker)) {
  const brands = JSON.parse(readFileSync(new URL('../assets/catalog-brand-artwork.json', import.meta.url), 'utf8'))
  const entries = Object.values(brands)
  const artwork = entries.map(({ src, repositories, sources, directory }) => ({ src, repositories, sources, directory }))
  const byName = Object.fromEntries(entries.flatMap((brand, index) => brand.names.map(name => [name, index])))
  bundle = bundle.replace(brandMarker, () => `((artwork) => Object.fromEntries(Object.entries(${JSON.stringify(byName)}).map(([name, index]) => [name, artwork[index]])))(${JSON.stringify(artwork)})`)
}
new Script(bundle, { filename: output })

const current = existsSync(output) ? readFileSync(output, 'utf8') : null
if (current !== bundle) {
  if (process.argv.includes('--check')) {
    throw new Error('client/client.js is out of date. Run npm run build:client.')
  }
  const temporary = `${output}.${randomUUID()}.tmp`
  try {
    writeFileSync(temporary, bundle, { flag: 'wx' })
    renameSync(temporary, output)
  } finally {
    rmSync(temporary, { force: true })
  }
}
