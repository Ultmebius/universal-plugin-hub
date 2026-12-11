	// ────────────────────────────── Persistent Session & Local Storage Store ──────────────────────────────
	const STORAGE_KEY_STATE = "cpm_cached_state_v1";
	const STORAGE_KEY_ROWS = "cpm_cached_rows_v1";
	const STORAGE_KEY_SEEN_UPDATES = "cpm_seen_plugin_updates_v1";

	function loadCachedState() {
		try {
			const raw = localStorage.getItem(STORAGE_KEY_STATE);
			if (raw) {
				const parsed = JSON.parse(raw);
				if (parsed && Array.isArray(parsed.sources) && Array.isArray(parsed.plugins)) {
					return parsed;
				}
			}
		} catch {}
		return { sources: [], plugins: [] };
	}

	function loadCachedRows() {
		try {
			const raw = localStorage.getItem(STORAGE_KEY_ROWS);
			if (raw) {
				const parsed = JSON.parse(raw);
				if (parsed && typeof parsed === "object") {
					for (const [sourceId, plugins] of Object.entries(parsed)) {
						if (sourceId === "skills-local" || !Array.isArray(plugins)) continue;
						parsed[sourceId] = plugins.map((plugin) => {
							if (!plugin || plugin.iconsDeferred || plugin.sourceMissing) return plugin;
							const { icons, ...row } = plugin;
							return { ...row, iconsDeferred: true };
						});
					}
					return parsed;
				}
			}
		} catch {}
		return {};
	}

	function initializeHubSession() {
		if (SESSION_STORE.state) return;
		SESSION_STORE.state = loadCachedState();
		SESSION_STORE.rows = loadCachedRows();
		SESSION_STORE.seenPluginUpdates = loadSeenPluginUpdates();
		SESSION_STORE.activeSourceId ||= SESSION_STORE.state.sources[0]?.id || "";
	}

	function readCompactCatalog(sourceId, signal) {
		return api("/market?sourceId=" + encodeURIComponent(sourceId), {
			signal, headers: { "X-UPH-Catalog-View": "compact" },
		});
	}

	async function prepareInitialMarket(ctx, signal) {
		initializeHubSession();
		const initialState = SESSION_STORE.state;
		const initialId = SESSION_STORE.activeSourceId;
		let state = initialState;
		if (!state.sources.length) state = await api("/state", { signal });
		const visible = state.sources.filter(row => row.id !== "local" || (row.pluginCount ?? SESSION_STORE.rows?.local?.length) > 0);
		const source = visible.find(row => row.id === initialId) || visible[0];
		if (!source || source.id === "skills-local") return;
		const previous = SESSION_STORE.rows[source.id];
		let rows = previous;
		let preview;
		if (!Array.isArray(rows)) {
			const body = await readCompactCatalog(source.id, signal);
			if (!Array.isArray(body?.plugins)) return;
			preview = body.artworkPreview;
			rows = body.plugins;
		}
		if (signal.aborted || SESSION_STORE.state !== initialState || SESSION_STORE.activeSourceId !== initialId
			|| SESSION_STORE.rows[source.id] !== previous) return;
		rememberCatalogArtworkPreview(source.id, preview);
		SESSION_STORE.state = state;
		SESSION_STORE.rows = { ...SESSION_STORE.rows, [source.id]: rows };
		SESSION_STORE.activeSourceId = source.id;
		if (rows !== previous) (SESSION_STORE.checkedCatalogs ||= new Set()).add(source.id);
		scheduleBrowseRowsCache();
		const installed = new Map(state.plugins.map(plugin => [plugin.name, plugin]));
		const resolveIcon = createMarketplaceIconResolver(installed, state.sources);
		const screen = marketScreenRows(rankMarketRows(rows, "", "default", plugin => installed.has(plugin.name)));
		await prepareCatalogScreen(source.id, screen.map(resolveIcon), isDarkMode(ctx), signal);
	}

	let browseRowsCachePending = false;
	function scheduleBrowseRowsCache() {
		if (browseRowsCachePending) return;
		browseRowsCachePending = true;
		const persist = () => {
			browseRowsCachePending = false;
			try { localStorage.setItem(STORAGE_KEY_ROWS, JSON.stringify(SESSION_STORE.rows)); } catch {}
		};
		if (typeof globalThis.requestIdleCallback === "function") globalThis.requestIdleCallback(persist, { timeout: 1200 });
		else setTimeout(persist, 80);
	}

	function loadSeenPluginUpdates() {
		try {
			const entries = JSON.parse(localStorage.getItem(STORAGE_KEY_SEEN_UPDATES));
			return new Map(entries);
		} catch {
			return new Map();
		}
	}

	function normalizePanelInset(value) {
		if (!Number.isFinite(value) || value < 0.01) return 0;
		return Math.round(value * 100) / 100;
	}

	function computePanelHorizontalInsets(rootEl, doc = rootEl?.ownerDocument || globalThis.document) {
		if (!rootEl || typeof rootEl.getBoundingClientRect !== "function") {
			return { left: 0, right: 0 };
		}
		const rect = rootEl.getBoundingClientRect();
		const win = doc?.defaultView;
		const docWidth = doc?.documentElement?.clientWidth;
		const viewportWidth = Number.isFinite(docWidth) && docWidth > 0
			? docWidth
			: (Number.isFinite(win?.innerWidth) && win.innerWidth > 0 ? win.innerWidth : 0);
		if (!rect || !(rect.width > 0) || !(viewportWidth > 0)) {
			return { left: 0, right: 0 };
		}
		const left = normalizePanelInset(rect.left);
		const right = normalizePanelInset(Number.isFinite(rect.right) ? viewportWidth - rect.right : 0);
		// Guard degenerate narrow/transient rects so dialog padding never collapses usable width below 32px
		if (left + right >= viewportWidth - 32) {
			return { left: 0, right: 0 };
		}
		return { left, right };
	}

	function usePanelHorizontalInsets(rootRef) {
		useSafeLayoutEffect(() => {
			const rootEl = rootRef?.current;
			if (!rootEl || typeof rootEl.style?.setProperty !== "function") return undefined;
			const doc = rootEl.ownerDocument || (typeof document !== "undefined" ? document : null);
			const win = doc?.defaultView || (typeof window !== "undefined" ? window : null);
			let lastLeft = "";
			let lastRight = "";
			let rafId = 0;

			const sync = () => {
				const { left, right } = computePanelHorizontalInsets(rootEl, doc);
				const nextLeft = `${left}px`;
				const nextRight = `${right}px`;
				if (nextLeft !== lastLeft) {
					rootEl.style.setProperty("--cpm-dialog-inset-left", nextLeft);
					lastLeft = nextLeft;
				}
				if (nextRight !== lastRight) {
					rootEl.style.setProperty("--cpm-dialog-inset-right", nextRight);
					lastRight = nextRight;
				}
			};

			const scheduleSync = () => {
				if (rafId || typeof win?.requestAnimationFrame !== "function") {
					if (!rafId) sync();
					return;
				}
				rafId = win.requestAnimationFrame(() => {
					rafId = 0;
					sync();
				});
			};

			sync();

			const ResizeObserverCtor = win?.ResizeObserver || globalThis.ResizeObserver;
			let observer = null;
			const p1 = rootEl.parentElement;
			const p2 = p1?.parentElement;
			const p3 = p2?.parentElement;
			const frameRoot = p3 || p2 || p1 || rootEl;

			if (typeof ResizeObserverCtor === "function") {
				observer = new ResizeObserverCtor(() => { sync(); });
				const targets = new Set([
					rootEl,
					p1,
					p1?.previousElementSibling,
					p1?.nextElementSibling,
					p2,
					p2?.previousElementSibling,
					p2?.nextElementSibling,
					p3,
					doc?.documentElement,
				]);
				for (const target of targets) {
					if (target) observer.observe(target);
				}
			}

			if (typeof win?.addEventListener === "function") win.addEventListener("resize", sync);
			if (typeof frameRoot?.addEventListener === "function") frameRoot.addEventListener("transitionend", scheduleSync);

			return () => {
				if (rafId && typeof win?.cancelAnimationFrame === "function") {
					win.cancelAnimationFrame(rafId);
					rafId = 0;
				}
				if (observer) observer.disconnect();
				if (typeof win?.removeEventListener === "function") win.removeEventListener("resize", sync);
				if (typeof frameRoot?.removeEventListener === "function") frameRoot.removeEventListener("transitionend", scheduleSync);
				if (typeof rootEl.style?.removeProperty === "function") {
					rootEl.style.removeProperty("--cpm-dialog-inset-left");
					rootEl.style.removeProperty("--cpm-dialog-inset-right");
				}
			};
		}, [rootRef]);
	}

	const SESSION_STORE = {
		view: { type: "browse" },
		sourceViews: {},
		mcpView: { type: "mcp", expandedServers: new Set() },
		browseSortSnapshots: Object.create(null),
		query: "",
		installedFilterSources: new Set(),
		showingUpdates: false,
		seenPluginUpdates: null,
		sortBy: "default",
		activeSourceId: "",
		rows: null,
		state: null,
		scrollTops: {},
		tabsScrollLeft: null,
		// Keep the server catalog available for the first render on return.
		mcps: null,
	};
