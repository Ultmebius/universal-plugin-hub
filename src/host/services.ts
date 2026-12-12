// This is a capability boundary, not a DSH version table. Each short-lived
// scope is read afresh; no Cordis proxies are cached across reloads.
export interface DshContext {
  get?(name: string): unknown
  root?: DshContext
  [key: string]: unknown
}

interface ProfileReload {
  restartReason?: string
  pending?: { reason?: string }[]
}
export interface HmrService {
  reconcileProfile(ids: string[]): Promise<ProfileReload | void>
  manifests?: { invalidate(file: string): void }
  runExclusive?(operation: () => Promise<ProfileReload | void>): Promise<ProfileReload | void>
}

interface KnownServices {
  hmr: HmrService
  profileContext: { installAnchor?: string; patchPath?: string }
  pluginPackages: { packageOf(specifier: string, parentURL: string): { version?: string } | undefined }
  appReady: { onReady(listener: () => void): () => void }
}

export function resolveOptionalService<K extends keyof KnownServices>(
  ctx: DshContext | null | undefined, name: K,
): KnownServices[K] | undefined
export function resolveOptionalService(ctx: DshContext | null | undefined, name: string): unknown
export function resolveOptionalService(ctx: DshContext | null | undefined, name: string): unknown {
  if (!ctx || typeof name !== 'string') return undefined
  // Direct reads on a real Cordis proxy would bypass its inject contract.
  return typeof ctx.get === 'function' ? ctx.get(name) : ctx[name]
}

// In a 0.3 Cordis fiber even optional chaining on ctx.root throws: it is not
// a declared service. The scoped get() already consults the host store. Only
// older contexts with an explicit root data property need a second lookup.
export function resolveHostService<K extends keyof KnownServices>(
  ctx: DshContext | null | undefined, name: K,
): KnownServices[K] | undefined {
  const local = resolveOptionalService(ctx, name)
  if (local != null || !ctx) return local
  const root = Object.getOwnPropertyDescriptor(ctx, 'root')?.value
  return root && root !== ctx ? resolveOptionalService(root, name) : undefined
}

type Dispose = () => void
interface LiveContext extends DshContext {
  effect(start: () => Dispose | void, label: string): unknown
  emit(name: 'plugin-manager/changed'): unknown
  skills?: unknown
}
type ServiceName = 'skills' | 'agents' | 'sessions'
interface LifecycleContext {
  inject(services: ServiceName[], bind: (scope: LiveContext) => void): unknown
  logger?: { warn?(message: string): void }
}

interface Integrations {
  skills: {
    attach(registry: unknown, refresh: () => void): Dispose | void
    attachAgents(scope: LiveContext, createScope: unknown): Dispose | void
  }
  loadScope(): unknown
  attachAtPluginsAgentHook(scope: LiveContext): Dispose | void
  attachPluginHooksRuntime(scope: LiveContext): Dispose | void
  attachAtPluginsSessionTitleHook(scope: LiveContext): Dispose | void
}

/** Lifetimes belong to the injected service, not the outer Hub fiber. */
export function bindHostIntegrations(ctx: LifecycleContext, {
  skills, loadScope, attachAtPluginsAgentHook, attachPluginHooksRuntime, attachAtPluginsSessionTitleHook,
}: Integrations) {
  ctx.inject(['skills'], host => {
    host.effect(() => skills.attach(host.skills, () => {
      host.emit('plugin-manager/changed')
    }), 'universal-plugin-hub: skills provider')
  })
  ctx.inject(['skills', 'agents'], host => {
    let createScope = null
    try {
      createScope = loadScope()
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      ctx.logger?.warn?.('[universal-plugin-hub] scoped skill switches unavailable: ' + message)
    }
    host.effect(() => skills.attachAgents(host, createScope), 'universal-plugin-hub: scoped skill switches')
  })
  ctx.inject(['agents'], host => {
    host.effect(() => attachAtPluginsAgentHook(host), 'universal-plugin-hub: @ plugins routing')
    host.effect(() => attachPluginHooksRuntime(host), 'universal-plugin-hub: native plugin hooks')
  })
  ctx.inject(['sessions'], host => {
    host.effect(() => attachAtPluginsSessionTitleHook(host), 'universal-plugin-hub: @ plugins session title')
  })
}
