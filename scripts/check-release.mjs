/**
 * Run from a clean development checkout with the release dependencies.
 * Keep the warm-route wall-time gate away from the I/O-heavy parallel tests.
 * Neither stage may fail: no test retries, source rewrites or relaxed budget.
 */
import { spawnSync } from 'node:child_process'
import { readdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const dir = dirname(fileURLToPath(import.meta.url))
const all = readdirSync(dir).filter(file => file.endsWith('.test.mjs')).sort()
const icons = 'icon-performance.test.mjs'
if (!all.includes(icons) || all.length < 2) throw new Error('Expected the release test suite and the icon benchmark')

function run(files, isolated) {
  const args = ['--test', ...files.map(file => join(dir, file))]
  const child = spawnSync(process.execPath, args, {
    cwd: dirname(dir),
    stdio: 'inherit',
    windowsHide: true,
    env: { ...process.env, UPH_ISOLATED_ICON_BENCHMARK: isolated ? '1' : '0' },
  })
  if (child.error) throw child.error
  if (child.status !== 0) process.exit(child.status ?? 1)
}

console.log('Release stage 1: isolated icon tests (500 ms wall-time gate)')
run([icons], true)
console.log('Release stage 2: all remaining tests')
run(all.filter(file => file !== icons), false)
