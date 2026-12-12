	function createAtPluginsStore(ctx) {
		let plugins = [];
		let byLowerName = new Map();
		let byDisplayNameLower = new Map();
		let lexiconNames = [];
		let currentSignature = "";
		let hydrated = false;
		let disposed = false;
		let checkedAt = -Infinity;
		let fetchSeq = 0;
		let inFlight = null;
		let inFlightController = null;
		const listeners = new Set();
		const themeListeners = new Set();
		const iconComponents = new Map();
		const iconPluginRefs = new Map();
		const recentPicks = [];
		const refreshInterval = 10000;

		function readCurrentDark() {
			try {
				if (typeof document !== "undefined" && document.body?.hasAttribute?.("data-ds-dark-theme")) {
					return true;
				}
			} catch {}
			const root = typeof document !== "undefined" ? document.documentElement : null;
			return isDarkMode(ctx, root);
		}

		let lastDark = readCurrentDark();
		const onThemePotentiallyChanged = () => {
			if (disposed) return;
			const nextDark = readCurrentDark();
			if (nextDark === lastDark) return;
			lastDark = nextDark;
			for (const listener of Array.from(themeListeners)) {
				try { listener(nextDark); } catch {}
			}
		};

		let themeObserver = null;
		if (typeof document !== "undefined" && typeof MutationObserver === "function") {
			const watchAttrs = ["data-ds-dark-theme", "data-theme", "class"];
			themeObserver = new MutationObserver(onThemePotentiallyChanged);
			if (document.body) themeObserver.observe(document.body, { attributes: true, attributeFilter: watchAttrs });
			if (document.documentElement) themeObserver.observe(document.documentElement, { attributes: true, attributeFilter: watchAttrs });
		}
		const darkMedia = typeof window !== "undefined" && typeof window.matchMedia === "function"
			? window.matchMedia("(prefers-color-scheme: dark)")
			: null;
		darkMedia?.addEventListener?.("change", onThemePotentiallyChanged);

		function applyList(list) {
			const normalized = Array.isArray(list) ? list.filter((p) => p && typeof p.name === "string" && p.name) : [];
			const signature = JSON.stringify(normalized);
			hydrated = true;
			if (signature === currentSignature) return false;
			currentSignature = signature;
			plugins = normalized;
			byLowerName = new Map(normalized.map((p) => [p.name.toLowerCase(), p]));
			byDisplayNameLower = new Map();
			for (const p of normalized) {
				const dKey = String(p.displayName || p.name || "").trim().toLowerCase();
				if (dKey && !byDisplayNameLower.has(dKey)) byDisplayNameLower.set(dKey, p);
			}
			lexiconNames = normalized.map((p) => p.name);
			for (const listener of Array.from(listeners)) {
				try { listener(); } catch {}
			}
			return true;
		}

		function pruneRecentPicks(nowMs = Date.now()) {
			while (recentPicks.length && nowMs - recentPicks[0].at > 5000) {
				recentPicks.shift();
			}
		}

		function recordPick(name, displayName) {
			if (!name) return;
			const nowMs = Date.now();
			pruneRecentPicks(nowMs);
			recentPicks.push({
				name: String(name),
				displayNameLower: String(displayName || name).trim().toLowerCase(),
				at: nowMs,
			});
			if (recentPicks.length > 24) recentPicks.shift();
		}

		function resolveChipPlugin({ name, label, consumePick = false } = {}) {
			if (name) {
				const direct = byLowerName.get(String(name).trim().toLowerCase());
				if (direct) return direct;
			}
			const labelLower = String(label || "").trim().toLowerCase();
			if (!labelLower) return null;
			if (consumePick && recentPicks.length > 0) {
				pruneRecentPicks();
				for (let i = recentPicks.length - 1; i >= 0; i--) {
					if (recentPicks[i].displayNameLower === labelLower) {
						const candidate = byLowerName.get(recentPicks[i].name.toLowerCase()) || null;
						if (candidate) {
							recentPicks.splice(i, 1);
							return candidate;
						}
					}
				}
			}
			return byDisplayNameLower.get(labelLower) || byLowerName.get(labelLower) || null;
		}

		function getDescription(plugin, resolved = true) {
			if (!resolved || !plugin) return "该插件当前未启用或未安装";
			return plugin.shortDescription || plugin.description || plugin.summary || (plugin.author ? `by ${plugin.author}` : "暂无插件描述");
		}
		function subscribe(listener) {
			listeners.add(listener);
			return () => { listeners.delete(listener); };
		}
		function subscribeTheme(listener) {
			themeListeners.add(listener);
			return () => { themeListeners.delete(listener); };
		}

		function getIconComponent(plugin) {
			const lower = String(plugin?.name || "").toLowerCase();
			if (iconPluginRefs.size >= 512 && !iconPluginRefs.has(lower)) iconPluginRefs.clear();
			iconPluginRefs.set(lower, plugin);
			let Comp = iconComponents.get(lower);
			if (!Comp) {
				const readPlugin = () => byLowerName.get(lower) || iconPluginRefs.get(lower) || plugin;
				Comp = function AtPluginMenuIcon() {
					const current = React.useSyncExternalStore(subscribe, readPlugin);
					const isDark = React.useSyncExternalStore(subscribeTheme, readCurrentDark);
					return h("span", { className: "cpm-at-plugin-icon", "aria-hidden": "true" },
						h(PluginIcon, { plugin: current, isDark, eager: true, preferPreview: true, composer: true })
					);
				};
				if (iconComponents.size >= 512) iconComponents.clear();
				iconComponents.set(lower, Comp);
			}
			return Comp;
		}

		async function fetchFresh(force = false) {
			if (disposed) return plugins;
			if (inFlight && !force) return inFlight;
			if (force && inFlightController) {
				inFlightController.abort();
				inFlightController = null;
				inFlight = null;
			}
			const seq = ++fetchSeq;
			const controller = typeof AbortController === "function" ? new AbortController() : null;
			inFlightController = controller;
			checkedAt = Date.now();
			const run = (async () => {
				try {
					const data = await api("/at-plugins", controller ? { cache: "no-store", signal: controller.signal } : { cache: "no-store" });
					if (!disposed && seq === fetchSeq && (!controller || !controller.signal.aborted) && Array.isArray(data?.plugins)) {
						applyList(data.plugins);
						checkedAt = Date.now();
					}
				} catch {
					// Keep the last known snapshot when a background refresh fails or aborts.
				} finally {
					if (inFlight === run) {
						inFlightController = null;
						inFlight = null;
					}
				}
				return plugins;
			})();
			inFlight = run;
			return run;
		}

		function raceWithSignal(promise, signal) {
			if (!signal) return promise;
			if (signal.aborted) return Promise.resolve([]);
			return new Promise((resolve) => {
				const onAbort = () => {
					signal.removeEventListener?.("abort", onAbort);
					resolve([]);
				};
				signal.addEventListener?.("abort", onAbort, { once: true });
				void promise.then((value) => {
					signal.removeEventListener?.("abort", onAbort);
					resolve(signal.aborted ? [] : value);
				});
			});
		}

		const boot = globalThis.__UPH_AT_PLUGINS__;
		if (Array.isArray(boot)) {
			delete globalThis.__UPH_AT_PLUGINS__;
			applyList(boot);
			checkedAt = Date.now();
		}

		const onInvalidate = () => {
			if (disposed) return;
			checkedAt = -Infinity;
			void fetchFresh(true);
		};
		const onVisibility = () => {
			if (typeof document !== "undefined" && document.hidden) return;
			if (!hydrated || Date.now() - checkedAt >= refreshInterval) {
				void fetchFresh(false);
			}
		};

		if (typeof document !== "undefined" && typeof document.addEventListener === "function") {
			document.addEventListener("uph-at-plugins-changed", onInvalidate);
			document.addEventListener("uph-mcp-branding-changed", onInvalidate);
			document.addEventListener("visibilitychange", onVisibility);
		}
		const offReset = ctx.on?.("connection/reset", onInvalidate);
		const offChanged = ctx.on?.("plugin-manager/changed", onInvalidate);
		const offTheme = ctx.on?.("theme/change", onThemePotentiallyChanged);

		return {
			warm() {
				if (!hydrated || Date.now() - checkedAt >= refreshInterval) {
					void fetchFresh(false);
				}
			},
			async candidates({ query, quoted, signal } = {}) {
				if (quoted === true || signal?.aborted) return [];
				if (!hydrated) {
					await raceWithSignal(fetchFresh(false), signal);
					if (!hydrated && inFlight && !signal?.aborted) {
						await raceWithSignal(inFlight, signal);
					}
					if (signal?.aborted) return [];
				} else if (Date.now() - checkedAt >= refreshInterval) {
					void fetchFresh(false);
				}
				const matches = filterAtPluginCandidates(plugins, query);
				return matches.map((plugin) => {
					const title = plugin.displayName || plugin.name;
					const summary = plugin.summary || plugin.shortDescription || plugin.description || (plugin.author ? `by ${plugin.author}` : "");
					return {
						name: title,
						...(summary ? { description: summary } : {}),
						icon: getIconComponent(plugin),
						section: "插件",
						value: JSON.stringify({ name: plugin.name, displayName: title }),
					};
				});
			},
			lexicon() {
				return hydrated ? lexiconNames : undefined;
			},
			lexiconKey() {
				return lexiconNames.join("\0");
			},
			subscribe,
			subscribeTheme,
			invalidate: onInvalidate,
			getByLowerName() {
				return byLowerName;
			},
			isHydrated() {
				return hydrated;
			},
			recordPick,
			resolveChipPlugin,
			getDescription,
			isDark() {
				return readCurrentDark();
			},
			dispose() {
				disposed = true;
				fetchSeq += 1;
				inFlightController?.abort();
				inFlightController = null;
				inFlight = null;
				listeners.clear();
				themeListeners.clear();
				iconComponents.clear();
				iconPluginRefs.clear();
				recentPicks.length = 0;
				try { themeObserver?.disconnect?.(); } catch {}
				themeObserver = null;
				try { darkMedia?.removeEventListener?.("change", onThemePotentiallyChanged); } catch {}
				if (typeof document !== "undefined" && typeof document.removeEventListener === "function") {
					document.removeEventListener("uph-at-plugins-changed", onInvalidate);
					document.removeEventListener("uph-mcp-branding-changed", onInvalidate);
					document.removeEventListener("visibilitychange", onVisibility);
				}
				try { offReset?.(); } catch {}
				try { offChanged?.(); } catch {}
				try { offTheme?.(); } catch {}
			},
		};
	}
