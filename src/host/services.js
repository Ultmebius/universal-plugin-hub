export function resolveOptionalService(ctx, name) {
    if (!ctx || typeof name !== 'string')
        return undefined;
    // Direct reads on a real Cordis proxy would bypass its inject contract.
    return typeof ctx.get === 'function' ? ctx.get(name) : ctx[name];
}
/** Lifetimes belong to the injected service, not the outer Hub fiber. */
export function bindHostIntegrations(ctx, { skills, loadScope, attachAtPluginsAgentHook, attachPluginHooksRuntime, attachAtPluginsSessionTitleHook, }) {
    ctx.inject(['skills'], host => {
        host.effect(() => skills.attach(host.skills, () => {
            host.emit('plugin-manager/changed');
        }), 'universal-plugin-hub: skills provider');
    });
    ctx.inject(['skills', 'agents'], host => {
        let createScope = null;
        try {
            createScope = loadScope();
        }
        catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            ctx.logger?.warn?.('[universal-plugin-hub] scoped skill switches unavailable: ' + message);
        }
        host.effect(() => skills.attachAgents(host, createScope), 'universal-plugin-hub: scoped skill switches');
    });
    ctx.inject(['agents'], host => {
        host.effect(() => attachAtPluginsAgentHook(host), 'universal-plugin-hub: @ plugins routing');
        host.effect(() => attachPluginHooksRuntime(host), 'universal-plugin-hub: native plugin hooks');
    });
    ctx.inject(['sessions'], host => {
        host.effect(() => attachAtPluginsSessionTitleHook(host), 'universal-plugin-hub: @ plugins session title');
    });
}
