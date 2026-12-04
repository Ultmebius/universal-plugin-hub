import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { computeEtag } from './icons.js'

const files = new Map([
  ['plugin', new URL('../assets/plugin-brand-icons.json', import.meta.url)],
  ['verified', new URL('../assets/catalog-brand-artwork.json', import.meta.url)],
])
const collections = new Map()

function loadCollection(kind) {
  if (!files.has(kind)) return null
  if (!collections.has(kind)) {
    const pending = readFile(files.get(kind)).then(data => {
      const entries = Object.entries(JSON.parse(data))
      return { entries: new Map(entries), images: new Map(), version: createHash('sha256').update(data).digest('hex').slice(0, 16) }
    })
    collections.set(kind, pending)
    pending.catch(() => collections.delete(kind))
  }
  return collections.get(kind)
}

let verifiedBrands
export async function loadVerifiedBrands() {
  if (!verifiedBrands) {
    const { entries } = await loadCollection('verified')
    verifiedBrands = new Map([...entries.values()].flatMap(brand => brand.names.map(name => [name, brand])))
  }
  return verifiedBrands
}

export async function readBrandIcon(kind, name, version) {
  const collection = await loadCollection(kind)
  if (!collection?.entries.has(name)) return null
  let icon = collection.images.get(name)
  if (!icon) {
    const entry = collection.entries.get(name)
    const data = kind === 'verified' ? entry.src : entry
    const match = data.match(/^data:(image\/[a-z0-9.+-]+);base64,([a-z0-9+/=]+)$/i)
    if (!match) return null
    const buffer = Buffer.from(match[2], 'base64')
    icon = { buffer, contentType: match[1], etag: computeEtag(buffer) }
    collection.images.set(name, icon)
  }
  return { ...icon, immutable: version === collection.version }
}
