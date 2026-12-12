/** Native ESM host adapter. Nothing in the installed plugin requires a TS loader. */
export interface HostPackageManifest {
  name?: string
  version?: string
  engines?: { dsh?: string }
  peerDependencies?: Record<string, string>
  dist?: { tarball?: string }
}

export interface HostPackageOptions {
  /** Omitted: discover the running loader. null: use the shared profile only. */
  runtimeModules?: string | null
  /** Version supplied by DSH's live pluginPackages service, before disk fallback. */
  dshVersion?: string
}

export type ProvisionResult =
  | { ok: true; installed: string[] }
  | { ok: false; installed: string[]; error: string }

export const LSP_CORE_ID: 'lsp-core'
export const LSP_TOOL_ID: 'lsp-tool'
export const LSP_DEF_PKG: '@deepseek-ai/dsh-lsp'
export const LSP_STDIO_PKG: '@deepseek-ai/dsh-lsp-stdio'
export const LSP_TOOL_PKG: '@deepseek-ai/dsh-tool-lsp'
export const LSP_HOST_PACKAGES: readonly [typeof LSP_DEF_PKG, typeof LSP_STDIO_PKG, typeof LSP_TOOL_PKG]

export function resolveActiveProfileName(): string
export function cordisPatchPath(): string
export function findDshMainNodeModules(): string | null
export function findDshVersion(runtimeModules?: string | null): string
export function resolveHostPackageRoot(runtimeModules?: string | null): string
export function evaluateHostPackageCompatibility(
  manifest: HostPackageManifest | null, dshVersion?: string,
): { compatible: boolean; explicit: boolean }
export function hasHostPackagesInstalled(
  packageNames: readonly string[], runtimeModules?: string | null, dshVersion?: string,
): boolean
export function selectMatchingVersion(
  versionsOrMap: readonly string[] | Record<string, HostPackageManifest>, dshVersion?: string,
): string
export function matchingPublishedVersion(packageName: string, dshVersion?: string): Promise<string>
export function semverGt(a: string, b: string): boolean
export function installProfilePackages(
  packageNames: readonly string[], options?: HostPackageOptions,
): Promise<ProvisionResult>
