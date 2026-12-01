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
const bundle = readSource(entry).replace(includeLine, (_, jsPath, cssPath) => {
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
