#!/usr/bin/env node
/**
 * Manually provision the host packages used by DSH's LSP provider.
 * Run with Node.js from the installed Hub directory when troubleshooting
 * startup provisioning.
 */
import { installProfilePackages, LSP_HOST_PACKAGES } from '../src/host/lsp.js'

const ALL_HOST_PACKAGES = [...LSP_HOST_PACKAGES]

try {
  const result = await installProfilePackages(ALL_HOST_PACKAGES)
  if (!result.ok) {
    console.warn(`universal-plugin-hub: host package provisioning skipped: ${result.error}`)
    process.exitCode = 1
  } else if (result.installed?.length > 0) {
    console.log(`universal-plugin-hub: installed host packages (${result.installed.join(', ')})`)
  } else {
    console.log('universal-plugin-hub: host packages already present, nothing to do')
  }
} catch (err) {
  console.warn(`universal-plugin-hub: host package provisioning skipped (${err.message})`)
  process.exitCode = 1
}
