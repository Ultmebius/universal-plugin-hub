import test from 'node:test'
import assert from 'node:assert/strict'
import * as installer from '../src/install.js'
import * as transactions from '../src/install/transaction.js'
import * as patch from '../src/host/patch.js'
import * as files from '../src/install/files.js'
import * as mirror from '../src/host/skill-mirror.js'
import * as registration from '../src/host/lsp-registration.js'

test('legacy installer exports share state with host and projection modules', () => {
  for (const module of [transactions, patch, files, mirror, registration]) {
    for (const [key, fn] of Object.entries(module)) {
      if (key in installer) assert.equal(installer[key], fn, key)
    }
  }
  assert.equal(installer.withPluginLock, transactions.withPluginLock)
  assert.equal(installer.readCordisPatch, patch.readCordisPatch)
  assert.equal(installer.syncAllInstalledSkillsToDsh, mirror.syncAllInstalledSkillsToDsh)
})

test('failed preflight releases a mutation; concurrent case aliases cannot install over an update', async () => {
  const { withPluginMutation, currentPluginEpoch, isPluginLocked } = transactions
  const name = 'fixture-transaction'
  const noop = () => {}
  await assert.rejects(withPluginMutation(name, 'install', () => { throw new Error('preflight') }, noop), /preflight/)
  assert.equal(isPluginLocked(name), false)
  assert.equal(currentPluginEpoch(name), 1)
  await withPluginMutation(name, 'update', noop, async () => {
    assert.equal(isPluginLocked(name.toUpperCase()), true)
    await assert.rejects(withPluginMutation(name.toUpperCase(), 'install', noop, noop), { status: 409 })
    assert.equal(currentPluginEpoch(name), 2)
  })
  assert.equal(isPluginLocked(name), false)
})
