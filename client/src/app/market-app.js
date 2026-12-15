	// ────────────────────────────── Root App ──────────────────────────────
	function MarketApp({ ctx }) {
		initializeHubSession();
		const rootRef = useRef(null);
		usePanelHorizontalInsets(rootRef);
		const getEffectiveTheme = useCallback(() => {
			return isDarkMode(ctx, rootRef.current);
		}, [ctx]);

		const [isDark, setIsDark] = useState(getEffectiveTheme);
		const [view, setViewRaw] = useState(() => SESSION_STORE.view);

		// Persistent browse state across views and sidebar tab switching
		const [query, setQueryRaw] = useState(() => SESSION_STORE.query);
		const [sortBy, setSortByRaw] = useState(() => SESSION_STORE.sortBy);
		const [activeSourceId, setActiveSourceIdRaw] = useState(() => SESSION_STORE.activeSourceId);
		const [rows, setRowsRaw] = useState(() => SESSION_STORE.rows || loadCachedRows());
		const [state, setStateRaw] = useState(() => SESSION_STORE.state || loadCachedState());

		const setView = useCallback((v) => {
			SESSION_STORE.view = v;
			// Global pages and their management dialogs never replace a source's saved view.
			if (!["mcp", "updates"].includes(v.type) && !["mcp", "updates"].includes(v.returnView?.type)) {
				const sourceId = v.sourceId || SESSION_STORE.activeSourceId;
				if (sourceId) SESSION_STORE.sourceViews[sourceId] = v;
			}
			setViewRaw(v);
		}, []);

		const setActiveSourceId = useCallback((newSourceId) => {
			SESSION_STORE.activeSourceId = newSourceId;
			setActiveSourceIdRaw(newSourceId);
			const targetView = SESSION_STORE.sourceViews[newSourceId] || { type: "browse", sourceId: newSourceId };
			setView(targetView);
		}, [setView]);

		const setQuery = useCallback((q) => {
			SESSION_STORE.query = q;
			setQueryRaw(q);
		}, []);

		const setSortBy = useCallback((s) => {
			SESSION_STORE.sortBy = s;
			setSortByRaw(s);
		}, []);

		const setRows = useCallback((r) => {
			setRowsRaw((prev) => {
				const next = typeof r === "function" ? r(prev) : r;
				if (next === prev) return prev;
				SESSION_STORE.rows = next || {};
				scheduleBrowseRowsCache();
				return next;
			});
		}, []);

		const setState = useCallback((s) => {
			setStateRaw((prev) => {
				const next = typeof s === "function" ? s(prev) : s;
				SESSION_STORE.state = next || { sources: [], plugins: [] };
				try {
					localStorage.setItem(STORAGE_KEY_STATE, JSON.stringify(SESSION_STORE.state));
				} catch {}
				return next;
			});
		}, []);

		useEffect(() => {
			const update = () => setIsDark(getEffectiveTheme());
			update();
			const raf = requestAnimationFrame(update);

			if (ctx && typeof ctx.on === "function") {
				const off = ctx.on("theme/change", update);
				return () => {
					cancelAnimationFrame(raf);
					if (typeof off === "function") off();
				};
			}
			return () => cancelAnimationFrame(raf);
		}, [ctx, getEffectiveTheme]);

		useEffect(() => {
			const update = () => setIsDark(getEffectiveTheme());
			const observer = new MutationObserver(update);
			observer.observe(document.documentElement, { attributes: true, attributeFilter: ["class", "data-theme", "style"] });
			observer.observe(document.body, { attributes: true, attributeFilter: ["class", "data-theme", "style"] });
			if (rootRef.current && rootRef.current.parentElement) {
				observer.observe(rootRef.current.parentElement, { attributes: true, attributeFilter: ["class", "data-theme", "style"] });
			}
			return () => observer.disconnect();
		}, [getEffectiveTheme]);

		const [toast, setToast] = useState(null);
		const toastTimerRef = useRef(null);

		const showToast = useCallback((title, body, options = {}) => {
			if (toastTimerRef.current) {
				clearTimeout(toastTimerRef.current);
				toastTimerRef.current = null;
			}
			setToast({
				title,
				body,
				...options,
			});
			const duration = options.duration || 3200;
			toastTimerRef.current = setTimeout(() => {
				setToast(null);
			}, duration);
		}, []);

		const [tipMounted, setTipMounted] = useState(false);
		const [activeTooltip, setActiveTooltip] = useState(null);
		const activeTipTargetRef = useRef(null);
		activeTipTargetRef.current = activeTooltip ? activeTooltip.target : null;
		const tipTimerRef = useRef(null);
		const pendingTipTargetRef = useRef(null);
		const tipPointerTypeRef = useRef("");

		const dismissTooltip = useCallback(() => {
			pendingTipTargetRef.current = null;
			if (tipTimerRef.current) {
				clearTimeout(tipTimerRef.current);
				tipTimerRef.current = null;
			}
			setActiveTooltip(null);
		}, []);

		const scheduleTooltip = useCallback((target, delayMs, source) => {
			if (delayMs > 0 && tipTimerRef.current && pendingTipTargetRef.current === target) {
				return;
			}
			pendingTipTargetRef.current = null;
			if (tipTimerRef.current) {
				clearTimeout(tipTimerRef.current);
				tipTimerRef.current = null;
			}
			const text = target && typeof target.getAttribute === "function" ? target.getAttribute("data-cpm-tip") : "";
			if (!target || !text) {
				setActiveTooltip(null);
				return;
			}
			setTipMounted(true);
			if (delayMs <= 0) {
				setActiveTooltip((prev) => (prev && prev.target === target && prev.text === text && prev.source === source ? prev : { target, text, source }));
				return;
			}
			pendingTipTargetRef.current = target;
			tipTimerRef.current = setTimeout(() => {
				tipTimerRef.current = null;
				pendingTipTargetRef.current = null;
				if (target.isConnected === false) return;
				const latestText = target.getAttribute("data-cpm-tip");
				if (!latestText) {
					setActiveTooltip(null);
					return;
				}
				setActiveTooltip((prev) => (prev && prev.target === target && prev.text === latestText && prev.source === source ? prev : { target, text: latestText, source }));
			}, delayMs);
		}, []);

		const handleRootPointerOverCapture = useCallback((e) => {
			tipPointerTypeRef.current = e.pointerType || "";
		}, []);

		const handleRootPointerDownCapture = useCallback((e) => {
			if (e.pointerType) tipPointerTypeRef.current = e.pointerType;
			if (e.pointerType === "touch") dismissTooltip();
		}, [dismissTooltip]);

		const handleRootScrollCapture = useCallback(() => {
			if (tipTimerRef.current || activeTipTargetRef.current) dismissTooltip();
		}, [dismissTooltip]);

		const handleRootMouseOver = useCallback((e) => {
			if (tipPointerTypeRef.current === "touch") return;
			const target = e.target && e.target.closest && e.target.closest("[data-cpm-tip]");
			if (!target) {
				dismissTooltip();
				return;
			}
			if (activeTipTargetRef.current === target) return;
			scheduleTooltip(target, 45, "pointer");
		}, [dismissTooltip, scheduleTooltip]);

		const handleRootMouseOut = useCallback((e) => {
			const leaving = e.target && e.target.closest && e.target.closest("[data-cpm-tip]");
			const related = e.relatedTarget;
			const entering = related && related.closest && related.closest("[data-cpm-tip]");
			if (entering && (!leaving || entering === leaving)) return;
			dismissTooltip();
		}, [dismissTooltip]);

		const handleRootFocus = useCallback((e) => {
			const target = e.target && e.target.closest && e.target.closest("[data-cpm-tip]");
			if (!target) return;
			let isFocusVisible = true;
			try {
				isFocusVisible = typeof target.matches === "function" ? target.matches(":focus-visible") : true;
			} catch {
				// Fallback to showing on focus when :focus-visible is unsupported.
			}
			if (!isFocusVisible) return;
			scheduleTooltip(target, 0, "focus");
		}, [scheduleTooltip]);

		const handleRootBlur = useCallback((e) => {
			const related = e.relatedTarget;
			if (related && related.closest && related.closest("[data-cpm-tip]")) return;
			dismissTooltip();
		}, [dismissTooltip]);

		useEffect(() => {
			const target = activeTooltip && activeTooltip.target;
			if (!target) return undefined;
			const rootEl = rootRef.current;

			const handleScroll = () => dismissTooltip();
			const handleWindowBlur = () => dismissTooltip();
			const handleKeyDown = (e) => {
				if (e.key === "Escape") dismissTooltip();
			};

			let attrObs = null;
			let treeObs = null;
			if (typeof window !== "undefined" && typeof window.MutationObserver === "function") {
				attrObs = new window.MutationObserver(() => {
					if (target.isConnected === false) {
						dismissTooltip();
						return;
					}
					const nextText = target.getAttribute("data-cpm-tip");
					if (!nextText) {
						dismissTooltip();
						return;
					}
					setActiveTooltip((prev) => (prev && prev.target === target && prev.text !== nextText ? { ...prev, text: nextText } : prev));
				});
				if (typeof target.nodeType === "number") {
					attrObs.observe(target, { attributes: true, attributeFilter: ["data-cpm-tip"] });
				}
				if (rootEl && typeof rootEl.nodeType === "number") {
					treeObs = new window.MutationObserver(() => {
						if (target.isConnected === false) dismissTooltip();
					});
					treeObs.observe(rootEl, { childList: true, subtree: true });
				}
			}

			if (typeof window !== "undefined" && typeof window.addEventListener === "function") {
				window.addEventListener("scroll", handleScroll, { passive: true });
				window.addEventListener("blur", handleWindowBlur);
				window.addEventListener("keydown", handleKeyDown, true);
			}

			return () => {
				if (attrObs) attrObs.disconnect();
				if (treeObs) treeObs.disconnect();
				if (typeof window !== "undefined" && typeof window.removeEventListener === "function") {
					window.removeEventListener("scroll", handleScroll);
					window.removeEventListener("blur", handleWindowBlur);
					window.removeEventListener("keydown", handleKeyDown, true);
				}
			};
		}, [activeTooltip && activeTooltip.target, dismissTooltip]);

		useEffect(() => () => {
			if (tipTimerRef.current) clearTimeout(tipTimerRef.current);
		}, []);

		const stateSeqRef = useRef(0);
		const mountedRef = useRef(true);
		useEffect(() => {
			mountedRef.current = true;
			return () => {
				mountedRef.current = false;
			};
		}, []);

		const refreshState = useCallback(async ({ quiet = false, signal } = {}) => {
			const seq = ++stateSeqRef.current;
			try {
				const res = await api("/state", signal ? { signal } : undefined);
				if (mountedRef.current && !signal?.aborted && seq === stateSeqRef.current) {
					setState(prev => newerChecks(prev.updateChecks, res.updateChecks)
						? { ...res, updateChecks: prev.updateChecks } : res);
					if (typeof document !== "undefined") document.dispatchEvent(new Event("uph-at-plugins-changed"));
				}
				return res;
			} catch (e) {
				if (!quiet && mountedRef.current) showToast("加载状态失败", e.message, { restart: false });
				return null;
			}
		}, [showToast]);

		const patchPluginInState = useCallback((updatedPlugin) => {
			if (!updatedPlugin || !updatedPlugin.name) return;
			const pluginName = updatedPlugin.name;
			stateSeqRef.current += 1;
			setState((prev) => ({
				...prev,
				plugins: Array.isArray(prev.plugins)
					? prev.plugins.map((p) => (p.name === pluginName ? updatedPlugin : p))
					: prev.plugins,
			}));
			if (typeof document !== "undefined") document.dispatchEvent(new Event("uph-at-plugins-changed"));
		}, []);

		const hasPendingConnectors = (state.plugins || []).some(plugin =>
			plugin.enabled !== false && plugin.connectors?.some(connector => connector.pending));
		useEffect(() => {
			if (!hasPendingConnectors) return;
			const controller = new AbortController();
			let delay = 250;
			const refreshPending = async () => {
				await refreshState({ quiet: true, signal: controller.signal });
				if (controller.signal.aborted) return;
				delay = Math.min(delay * 2, 3000);
				timer = setTimeout(refreshPending, delay);
			};
			let timer = setTimeout(refreshPending, delay);
			return () => {
				controller.abort();
				clearTimeout(timer);
			};
		}, [hasPendingConnectors, refreshState]);

		useEffect(() => {
			refreshState();
		}, [refreshState]);

		function newerChecks(a, b) {
			return a && b && (a.instance > b.instance || (a.instance === b.instance && a.revision > b.revision));
		}
		const acceptChecks = useCallback(next => {
			if (!mountedRef.current || !Array.isArray(next?.entries)) return;
			setState(prev => newerChecks(prev.updateChecks, next) ? prev : { ...prev, updateChecks: next });
		}, [setState]);
		// Panel navigation only changes the consumer. Git work and retry timers
		// belong to the server and continue after this view has gone away.
		const checkKey = state.updateChecks && JSON.stringify([
			state.sources.map(s => s.id), state.plugins.map(p => [p.sourceId, p.name, p.version]),
		]);
		useEffect(() => {
			if (!checkKey) return;
			let closed = false, seq = 0;
			const read = async (reconnect = false) => {
				const request = ++seq;
				try {
					const next = await api("/updates", { method: "POST", body: JSON.stringify({ reconnect }) });
					if (closed || request !== seq) return;
					acceptChecks(next);
				} catch {
					if (!closed && request === seq) setState(prev => ({ ...prev, updateChecks: { ...prev.updateChecks, unavailable: true } }));
				}
			};
			const visible = () => { if (!document.hidden) void read(); };
			const online = () => { void read(true); };
			void read();
			document.addEventListener("visibilitychange", visible);
			window.addEventListener("online", online);
			window.addEventListener("focus", visible);
			return () => {
				closed = true;
				document.removeEventListener("visibilitychange", visible);
				window.removeEventListener("online", online);
				window.removeEventListener("focus", visible);
			};
		}, [checkKey, acceptChecks, setState]);
		// Monitor the latest accepted snapshot, including manual refreshes.
		useEffect(() => {
			const current = state.updateChecks;
			if (!current || current.unavailable) return;
			const delay = current.checking?.length ? 1200 : current.retryAt ? Math.max(500, current.retryAt - Date.now() + 200) : 0;
			if (!delay) return;
			let closed = false;
			const timer = setTimeout(async () => {
				try {
					const result = await api("/updates");
					if (!closed) acceptChecks(result);
				} catch {
					if (!closed) setState(prev => ({ ...prev, updateChecks: { ...prev.updateChecks, unavailable: true } }));
				}
			}, delay);
			return () => { closed = true; clearTimeout(timer); };
		}, [state.updateChecks, acceptChecks, setState]);
		const refreshedCatalogs = useRef(new Map());
		useEffect(() => {
			for (const [id, stamp] of Object.entries(state.updateChecks?.refreshed || {})) {
				const before = SESSION_STORE.rows?.[id];
				if (!before || refreshedCatalogs.current.get(id) >= stamp) continue;
				refreshedCatalogs.current.set(id, stamp);
				readCompactCatalog(id).then(body => {
					if (mountedRef.current && refreshedCatalogs.current.get(id) === stamp && Array.isArray(body?.plugins)) {
						setRows(prev => prev[id] === before ? { ...prev, [id]: body.plugins } : prev);
					}
				}).catch(() => refreshedCatalogs.current.delete(id));
			}
		}, [state.updateChecks, setRows]);
		const marketRefreshesRef = useRef(new Map());
		const marketReadsRef = useRef(new Map());
		const loadMarketSource = useCallback((sourceId, signal) => {
			// A cancellable navigation owns its request. The active list load
			// must not inherit a different click's cancellation or deadline.
			if (signal) return readCompactCatalog(sourceId, signal);
			const pending = marketReadsRef.current;
			if (pending.has(sourceId)) return pending.get(sourceId);
			const request = readCompactCatalog(sourceId).finally(() => pending.delete(sourceId));
			pending.set(sourceId, request);
			return request;
		}, []);
		const refreshMarketSource = useCallback((sourceId, refreshArtwork = false) => {
			const inFlight = marketRefreshesRef.current;
			const pending = inFlight.get(sourceId);
			if (pending && (!refreshArtwork || pending.refreshArtwork)) return pending.promise;
			const refresh = () => api("/market/refresh", {
				method: "POST",
				headers: { "X-UPH-Catalog-View": "compact", ...(refreshArtwork && { "X-UPH-Refresh-Artwork": "1" }) },
				body: JSON.stringify({ sourceId }),
			});
			const entry = { refreshArtwork, promise: pending ? pending.promise.then(refresh, refresh) : refresh() };
			inFlight.set(sourceId, entry);
			const clear = () => { if (inFlight.get(sourceId) === entry) inFlight.delete(sourceId); };
			entry.promise.then(clear, clear);
			return entry.promise;
		}, []);

		const addedGitSourceIds = useRef(new Set());
		const installedSourceIds = new Set((state.plugins || []).map(plugin => plugin.sourceId));
		const backgroundSourceIds = (state.sources || [])
			.filter(source => !source.virtual && source.id !== "local" && !addedGitSourceIds.current.has(source.id)
				&& (state.updateChecks ? source.id === activeSourceId && !installedSourceIds.has(source.id)
					: source.id === activeSourceId || installedSourceIds.has(source.id)))
			.map(source => source.id);
		const backgroundSourcesKey = JSON.stringify(backgroundSourceIds);
		useEffect(() => {
			if (view.type !== "browse" || !activeSourceId) return;
			const ids = JSON.parse(backgroundSourcesKey);
			if (!ids.length) return;
			const checkedAt = SESSION_STORE.marketRefreshTimes ||= new Map();
			const cooldown = 5 * 60_000;
			let isMounted = true;
			const timer = setTimeout(async () => {
				const ordered = ids.includes(activeSourceId) ? [activeSourceId, ...ids.filter(id => id !== activeSourceId)] : ids;
				for (const id of ordered) {
					if (!isMounted || document.hidden) break;
					if (Date.now() - (checkedAt.get(id) ?? -Infinity) < cooldown) continue;
					try {
						const res = await refreshMarketSource(id);
						if (isMounted && Array.isArray(res?.plugins)) {
							checkedAt.set(id, Date.now());
							setRows(prev => ({ ...prev, [id]: res.plugins }));
						}
					} catch {}
				}
			}, 1500);
			return () => { isMounted = false; clearTimeout(timer); };
		}, [activeSourceId, backgroundSourcesKey, view.type, refreshMarketSource, setRows]);

		const onInstalled = useCallback(() => {
			refreshState();
		}, [refreshState]);

		// Marketplace lists and the tab strip start fresh on panel reopen.
		// The current view and its own scroll positions survive the unmount.
		useEffect(() => {
			SESSION_STORE.panelUnmounting = false;
			return () => {
				SESSION_STORE.panelUnmounting = true;
				if (SESSION_STORE.scrollTops) SESSION_STORE.scrollTops = {};
				SESSION_STORE.tabsScrollLeft = null;
			};
		}, []);

		const openManage = useCallback((record, fromView, tab, connector) => {
			if (!record) return;
			setView({ type: "manage", sourceId: activeSourceId, pluginName: record.name,
				initialTab: tab || null, initialConnector: connector || null,
				returnView: ["mcp", "detail", "updates"].includes(fromView?.type) ? fromView : undefined });
		}, [activeSourceId, setView]);

		return h("div", {
			ref: rootRef,
			className: "cpm-root" + (isDark ? " cpm-dark" : ""),
			onPointerOverCapture: handleRootPointerOverCapture,
			onPointerDownCapture: handleRootPointerDownCapture,
			onScrollCapture: handleRootScrollCapture,
			onMouseOver: handleRootMouseOver,
			onMouseOut: handleRootMouseOut,
			onFocus: handleRootFocus,
			onBlur: handleRootBlur,
		},
			h(BrowseView, {
				ctx,
				view,
				setView,
				state,
				setState,
				refreshState,
				loadMarketSource,
				refreshMarketSource,
				acceptChecks,
				patchPluginInState,
				showToast,
				openManage,
				onInstalled,
				isDark,
				query: view.type === "updates" ? view.query : query,
				setQuery: view.type === "updates" ? query => setView({ ...view, query }) : setQuery,
				sortBy: view.type === "updates" ? view.sortBy : sortBy,
				setSortBy: view.type === "updates" ? sortBy => setView({ ...view, sortBy }) : setSortBy,
				activeSourceId,
				setActiveSourceId,
				rows,
				setRows,
				addedGitSourceIds,
			}),
			toast && h("div", {
				className: "cpm-toast", role: "status", "aria-live": "polite", "aria-atomic": "true",
			},
				h("div", { className: "cpm-toast-content" },
					h("div", { className: "cpm-toast-title" },
						toast.restarting && h("span", { className: "cpm-spin-ring", style: { marginRight: 8 } }),
						toast.title,
					),
					toast.body && h("div", { className: "cpm-toast-body" }, toast.body),
				),
			),
			(tipMounted || activeTooltip) && h(CustomTooltip, { tooltip: activeTooltip, isDark }),
		);
	}
