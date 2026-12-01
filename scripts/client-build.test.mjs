import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { runInNewContext } from 'node:vm'

const build = fileURLToPath(new URL('./build-client.mjs', import.meta.url))

test('the shipped DSH client matches its sources', () => {
  execFileSync(process.execPath, [build, '--check'])
})

test('client builds preserve CSS text and reject dropped or duplicate includes', t => {
  const root = mkdtempSync(join(tmpdir(), 'uph-build-test-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const source = join(root, 'client', 'src')
  const entry = join(source, 'index.js')
  const style = join(source, 'style.css')
  const output = join(root, 'client', 'client.js')
  const script = join(root, 'scripts', 'build-client.mjs')
  mkdirSync(source, { recursive: true })
  mkdirSync(join(root, 'scripts'))
  copyFileSync(build, script)
  const css = '/* ` ${token} */\n.is\\:open { opacity: 1; }'
  const include = '/* @include style.css */'
  const writeEntry = (...lines) => writeFileSync(entry, ['`', ...lines, '`', ''].join('\r\n'))
  const run = (...args) => spawnSync(process.execPath, [script, ...args], { encoding: 'utf8' })
  writeFileSync(style, css + '\n')
  writeEntry(include + ' \t')

  const result = run()
  assert.equal(result.status, 0, result.stderr)
  const bundle = readFileSync(output, 'utf8')
  assert.equal(runInNewContext(bundle), '\n' + css + '\n')

  writeFileSync(style, 'body { opacity: 0; }\n')
  assert.match(run('--check').stderr, /out of date/)
  assert.equal(readFileSync(output, 'utf8'), bundle)

  writeEntry()
  assert.match(run().stderr, /Missing client includes in index\.js: style\.css/)
  writeEntry(include, include)
  assert.match(run().stderr, /Invalid or duplicate client include: style\.css/)
  assert.equal(readFileSync(output, 'utf8'), bundle)
})
